import assert from 'assert';
import axios from 'axios';
import type {
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios';
import { randomUUID as uuid } from 'crypto';
import { STATUS_CODES } from 'http';
import ms from 'ms';
import { isDeepStrictEqual } from 'util';
import zlib from 'zlib';
import { loadBull } from './load-bull.js';
import { LOG_LEVEL_MAP, Logger } from './Logger.js';
import looselyValidate, {
  isOversizedBeforeFlush,
  SENT_AT_FIELD_BYTES,
} from './loosely-validate-event/index.js';
import { readBoundedBody } from './response-body.js';
import {
  buildRetryHeaders,
  classifyResponse,
  classifyTransportError,
  computeRetryDelay,
  DEFAULT_FLUSH_TIMEOUT,
  DEFAULT_REQUEST_TIMEOUT,
  DeliveryError,
  extractServerReason,
  MAX_FLUSH_TIMEOUT,
  MIN_FLUSH_TIMEOUT,
  MIN_REQUEST_TIMEOUT,
  resolveRetryConfig,
  RETRY_HEADERS,
  sharedCooldownRegistry,
  timerDelay,
} from './retry.js';
import type { CooldownRegistry, DeliveryDecision, DeliveryOutcome, RetryConfig } from './retry.js';
import { cloneDeep } from './utils/clone-deep.js';
import { isString, md5Hex, removeTrailingSlash as removeSlash } from './utils/string-utils.js';
import { valueType } from './utils/value-type.js';
import type * as Types from './types.js';
import type {
  AliasParams,
  AnalyticsError,
  AnalyticsMessage,
  AnalyticsState,
  apiCallback,
  apiObject,
  BatchPayload,
  BeforeEnqueueCallback,
  BeforeEnqueueEvent,
  BeforeEnqueueOnError,
  BullJob,
  BullQueue,
  constructorOptions,
  ErrorHandler,
  EventType,
  FlushCallback,
  FlushData,
  GroupParams,
  IdentifyParams,
  KnownLogLevel,
  LogLevel,
  PageParams,
  PersistenceJobData,
  PersistenceQueueCallback,
  PersistenceQueueJobOptions,
  PersistenceQueueOptions,
  QueueItem,
  ScreenParams,
  SerializedPersistenceJobPayload,
  TimerHandle,
  TrackParams,
} from './types.js';
import { SDK_VERSION as version } from './version.js';

const gzip = zlib.gzipSync;
const scheduleImmediate: typeof setImmediate =
  typeof globalThis.setImmediate === 'function'
    ? globalThis.setImmediate
    : (((fn: (...args: unknown[]) => void, ...args: unknown[]) => {
        process.nextTick(fn, ...args);
      }) as unknown as typeof setImmediate);
const noop = (): void => {};

const JOB_DATA_VERSION = 3;

// Bytes flush() adds to the request after an event is queued: `,"sentAt":"<ISO date>"`
// on each event plus the comma between events, and the batch envelope around them.
// Counted so batches are sized as they are sent.
const BATCH_EVENT_OVERHEAD_BYTES = SENT_AT_FIELD_BYTES + 1;
const BATCH_ENVELOPE_BYTES = Buffer.byteLength(
  JSON.stringify({ batch: [], timestamp: new Date(0), sentAt: new Date(0) }),
);

// Returned by _flushBatch() when the persistent queue is not ready, so flush() stops
// instead of retrying the queued events straight away.
const BATCH_NOT_SENT = Symbol('batch not sent');

// `retained`: the batch went back to the in-memory queue (the persistent queue rejected it).
type BatchOutcome = { data?: FlushData; error?: AnalyticsError; retained?: boolean };
type FlushBatchResult = BatchOutcome | typeof BATCH_NOT_SENT | undefined;
type DrainResult = { data?: FlushData; error?: AnalyticsError; retainedError?: AnalyticsError };

// Bytes of a failed response body kept to extract the server's reason.
const MAX_REASON_BODY_BYTES = 4096;
// Multi-processor queues can release a worker while a long delay runs.
const MAX_JOB_WAIT_MS = 25_000;
// How long a persistent-queue job is kept before it fails as expired (`jobOpts.maxAge`).
const DEFAULT_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** One HTTP attempt, classified from its status and headers (or its transport failure). */
type AttemptResult = {
  decision: DeliveryDecision;
  statusText?: string;
  serverReason?: string;
  code?: string;
  cause?: unknown;
  retryAt?: number;
  dispatched: boolean;
};

type AttemptOptions = {
  scope: string;
  config: RetryConfig;
  retryIndex: number;
  bodySignal?: AbortSignal;
  onFailureHeaders?: () => void;
  // Axios transforms objects before dispatch. Preserve those first encoded bytes for retries.
  encoded?: { data?: string | Buffer };
};

/**
 * The delivery the drain is working on, so flush() can report it when it stops waiting.
 * `notifyRetrying` reports a non-final failure to the batch's callbacks; `notified` is the
 * failure last reported that way, so the same attempt is not reported twice.
 */
type ActiveDelivery = {
  lastError?: DeliveryError;
  coolingDown: boolean;
  notifyRetrying?: (error: DeliveryError) => void;
  notified?: DeliveryError;
  finishBody?: () => Promise<DeliveryError | undefined>;
};

/** Clock, timers and randomness of the retry loop; replaced in tests. */
type RetryTiming = {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
};

const defaultRetryTiming: RetryTiming = {
  // eslint-disable-next-line compat/compat
  now: () => performance.now(),
  sleep: (ms, signal) =>
    // eslint-disable-next-line compat/compat
    new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, timerDelay(ms));
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    }),
  random: () => Math.random(),
};

function attemptError(
  result: AttemptResult,
  outcome: DeliveryOutcome,
  attempts: number,
): DeliveryError {
  return new DeliveryError({
    outcome,
    failureReason: result.decision.reason ?? 'client-unknown',
    attempts,
    statusCode: result.decision.statusCode,
    statusText: result.statusText,
    reason: result.serverReason,
    retryAfterMs: result.decision.retryAfterMs,
    code: result.code,
    cause: result.cause,
  });
}

/** A copy of a batch payload, so a callback cannot change the bytes of a later retry. */
function detachPayload(data: FlushData): FlushData {
  if (data instanceof Uint8Array) {
    return Uint8Array.prototype.slice.call(data) as Uint8Array;
  }
  return cloneDeep(data);
}

// Every status resolves: the SDK classifies responses itself.
const acceptEveryStatus = (): boolean => true;

function resolveRequestTimeout(timeout: number | string | false | undefined): number {
  const value = typeof timeout === 'string' ? ms(timeout) : timeout;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_REQUEST_TIMEOUT;
  }
  return Math.max(MIN_REQUEST_TIMEOUT, value);
}

function resolveFlushTimeout(flushTimeout: unknown): number {
  if (typeof flushTimeout !== 'number' || !Number.isFinite(flushTimeout)) {
    return DEFAULT_FLUSH_TIMEOUT;
  }
  return Math.max(MIN_FLUSH_TIMEOUT, Math.min(MAX_FLUSH_TIMEOUT, flushTimeout));
}

type MutableObject = Record<string, unknown>;
type AxiosHeadersInstance = InstanceType<typeof axios.AxiosHeaders>;

type ErrorWithTransport = {
  message?: string;
  code?: string;
  config?: AxiosRequestConfig;
  request?: unknown;
  response?: AxiosResponse & {
    config?: AxiosRequestConfig;
    request?: unknown;
  };
};

const AXIOS_HEADERS_METHODS = ['get', 'set', 'has', 'delete', 'normalize', 'toJSON'] as const;

// A caller-supplied Axios client can come from another module format than this build, for
// example an ESM client passed to the CommonJS SDK. That client has its own AxiosHeaders
// class, so `instanceof axios.AxiosHeaders` is false for its headers. Match the class shape.
function isAxiosHeaders(value: unknown): value is AxiosHeadersInstance {
  if (value instanceof axios.AxiosHeaders) return true;
  if (!value || typeof value !== 'object') return false;
  const constructor: unknown = (value as { constructor?: unknown }).constructor;
  if (typeof constructor !== 'function') return false;
  const statics = constructor as unknown as Record<string, unknown>;
  return (
    typeof statics.from === 'function' &&
    typeof statics.accessor === 'function' &&
    AXIOS_HEADERS_METHODS.every(
      (method) => typeof (value as Record<string, unknown>)[method] === 'function',
    )
  );
}

// Create empty headers of the same class as `source`, so a snapshot of headers from a
// caller-supplied client keeps that client's AxiosHeaders class.
function emptyAxiosHeadersLike(source: AxiosHeadersInstance): AxiosHeadersInstance {
  if (!(source instanceof axios.AxiosHeaders)) {
    try {
      const HeadersClass = (source as { constructor: unknown })
        .constructor as new () => AxiosHeadersInstance;
      const headers = new HeadersClass();
      if (isAxiosHeaders(headers)) return headers;
    } catch {
      // Fall back to this build's AxiosHeaders class.
    }
  }
  return new axios.AxiosHeaders();
}

// Copy diagnostic data only. Live transports, streams and functions are not snapshots.
function diagnosticSnapshot(
  value: unknown,
  seen: WeakMap<object, unknown> = new WeakMap(),
): unknown {
  if (!value || typeof value !== 'object') {
    return typeof value === 'function' ? undefined : value;
  }
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (seen.has(value)) return seen.get(value);
  const isArray = Array.isArray(value);
  const isHeaders = isAxiosHeaders(value);
  if (
    !isArray &&
    !isHeaders &&
    ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)
  ) {
    return undefined;
  }
  let snapshot: unknown[] | AxiosHeadersInstance | MutableObject;
  if (isArray) {
    snapshot = [];
  } else if (isHeaders) {
    snapshot = emptyAxiosHeadersLike(value);
  } else {
    snapshot = {};
  }
  seen.set(value, snapshot);
  for (const [key, entry] of Object.entries(value)) {
    const copy = diagnosticSnapshot(entry, seen);
    if (copy !== undefined) {
      Object.defineProperty(snapshot, key, {
        value: copy,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return snapshot;
}

function stripAuthorization(target: MutableObject | AxiosHeadersInstance): void {
  if (isAxiosHeaders(target)) {
    target.delete('authorization');
  }
  for (const [name, entry] of Object.entries(target)) {
    if (name.toLowerCase() === 'authorization') {
      delete (target as MutableObject)[name];
    } else if (
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      !Buffer.isBuffer(entry) &&
      !(entry instanceof Date)
    ) {
      stripAuthorization(entry as MutableObject | AxiosHeadersInstance);
    }
  }
}

function requestSnapshot(config: unknown): InternalAxiosRequestConfig | undefined {
  if (!config || typeof config !== 'object') return undefined;
  // Omit transport fields even when a custom implementation uses plain objects.
  const omitted = new Set([
    'auth',
    'httpAgent',
    'httpsAgent',
    'transport',
    'adapter',
    'env',
    'signal',
    'cancelToken',
  ]);
  const snapshot = diagnosticSnapshot(
    Object.fromEntries(Object.entries(config).filter(([key]) => !omitted.has(key))),
  ) as MutableObject | undefined;
  if (!snapshot) return undefined;
  if (
    snapshot.headers &&
    typeof snapshot.headers === 'object' &&
    !Array.isArray(snapshot.headers)
  ) {
    let headers = snapshot.headers as MutableObject | AxiosHeadersInstance;
    if (!isAxiosHeaders(headers)) {
      const wrapped = new axios.AxiosHeaders();
      for (const [key, entry] of Object.entries(headers)) {
        Object.defineProperty(wrapped, key, {
          value: entry,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      headers = wrapped;
    }
    stripAuthorization(headers);
    snapshot.headers = headers;
  } else {
    snapshot.headers = new axios.AxiosHeaders();
  }
  return snapshot as unknown as InternalAxiosRequestConfig;
}

/**
 * Removes the write key from an axios error in place so it is safe to log or dump,
 * keeping its class, message, code and response intact.
 */
function redactCredentials<T>(error: T): T {
  if (!error || typeof error !== 'object') {
    return error;
  }
  const candidate = error as ErrorWithTransport;
  [candidate, candidate.response].forEach((source) => {
    if (!source || typeof source !== 'object') {
      return;
    }
    if (source.config) source.config = requestSnapshot(source.config);
    // The raw request holds the Authorization header; keep it reachable but out of dumps and JSON.
    if (Object.getOwnPropertyDescriptor(source, 'request')?.configurable) {
      Object.defineProperty(source, 'request', { enumerable: false });
    }
  });
  return error;
}

function resolveLogLevel(logLevel: LogLevel): number | undefined {
  if (Object.prototype.hasOwnProperty.call(LOG_LEVEL_MAP, logLevel)) {
    return LOG_LEVEL_MAP[logLevel as KnownLogLevel];
  }
  return undefined;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Call a user callback without letting it change delivery: a throw or a rejected promise is
 * logged, never rethrown, so it cannot crash the process or cause a second callback.
 */
function invokeUserCallback(
  logger: Logger,
  name: string,
  callback: (...args: never[]) => unknown,
  ...args: unknown[]
): unknown {
  try {
    const result = (callback as (...callbackArgs: unknown[]) => unknown)(...args);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).catch((error: unknown) => {
        logger.error(`${name} failed: ${error}`);
      });
    }
    return result;
  } catch (error) {
    logger.error(`${name} failed: ${error}`);
    return undefined;
  }
}

const SIZE_ERROR = 'Your message must be < 32kb.';
const SIZE_WARNING = `${SIZE_ERROR} This is currently surfaced as a warning. Please update your code`;

export class Analytics {
  /** The error class of failed deliveries (also a named export of the ESM build). */
  static readonly DeliveryError = DeliveryError;

  /** @internal */
  private queue: QueueItem[];
  /** @internal */
  private queueBytes: number;
  /** @internal */
  private queueItemBytes: WeakMap<QueueItem, number>;
  /** @internal */
  private pQueue: BullQueue | undefined;
  /** @internal */
  private pQueueInitialized: boolean;
  /** @internal */
  private pQueueOpts: PersistenceQueueOptions | undefined;
  /** @internal */
  private pJobOpts: PersistenceQueueJobOptions;
  /** @internal */
  private pCallbacksMap: Map<string, apiCallback[]>;
  readonly writeKey: string;
  /** @internal */
  private host: string;
  /** @internal */
  private path: string;
  /** @internal */
  private axiosInstance: AxiosInstance;
  /** @internal */
  private requestTimeout: number;
  /** @internal */
  private flushTimeout: number;
  /** @internal */
  private retryConfig: RetryConfig;
  /** @internal */
  private retryTiming: RetryTiming;
  /** @internal */
  private cooldowns: CooldownRegistry;
  /** @internal */
  private cooldownScope: string;
  /** @internal */
  private activeDelivery: ActiveDelivery | undefined;
  /** @internal */
  private flushAt: number;
  /** @internal */
  private maxQueueSize: number;
  /** @internal */
  private maxInternalQueueSize: number;
  /** @internal */
  private flushInterval: number;
  /** @internal */
  private flushed: boolean;
  /** @internal */
  private errorHandler: ErrorHandler | undefined;
  /** @internal */
  private flushing: Promise<DrainResult> | null;
  /** @internal */
  private nextFlush: Promise<DrainResult> | null;
  /** @internal */
  private logLevel: LogLevel;
  /** @internal */
  private gzip: boolean;
  readonly enable!: boolean;
  /** @internal */
  private logger: Logger;
  /** @internal */
  private beforeEnqueue: BeforeEnqueueCallback | undefined;
  /** @internal */
  private beforeEnqueueOnError: BeforeEnqueueOnError;
  /** @internal */
  private timer?: TimerHandle | null;
  /** @internal */
  private flushTimer?: TimerHandle | null;
  /** @internal */
  state?: AnalyticsState;

  /**
   * Initialize a new `Analytics` with your RudderStack source's `writeKey` and
   * `options` including your `dataPlaneUrl`.
   */
  constructor(writeKey: string, options: constructorOptions) {
    const loadOptions = (options ?? {}) as Partial<constructorOptions>;
    const {
      dataPlaneUrl,
      host,
      path,
      axiosConfig,
      retryConfig,
      flushTimeout,
      timeout,
      flushAt,
      flushInterval,
      maxQueueSize,
      maxInternalQueueSize,
      errorHandler,
      logLevel,
      enable,
      retryCount,
      beforeEnqueue,
      beforeEnqueueOnError,
    } = loadOptions;
    let { axiosInstance } = loadOptions;

    assert(writeKey, "You must pass your RudderStack project's write key.");
    const rawDataPlaneUrl = dataPlaneUrl !== undefined ? dataPlaneUrl : host;
    assert(
      typeof rawDataPlaneUrl === 'string' && rawDataPlaneUrl.trim().length > 0,
      'You must pass your RudderStack data plane URL via the dataPlaneUrl option.',
    );
    const normalizedHost = removeSlash(rawDataPlaneUrl.trim());
    assert(
      normalizedHost.length > 0 && !/^[a-z][a-z\d+.-]*:$/i.test(normalizedHost),
      'You must pass your RudderStack data plane URL via the dataPlaneUrl option.',
    );
    assert(
      beforeEnqueue == null || typeof beforeEnqueue === 'function',
      'beforeEnqueue must be a function.',
    );
    assert(
      beforeEnqueueOnError == null || ['send', 'drop'].includes(beforeEnqueueOnError),
      "beforeEnqueueOnError must be 'send' or 'drop'.",
    );

    this.queue = [];
    // Running byte size of the queue, so enqueue() doesn't re-serialize every
    // queued item to check it. Per-item sizes are kept outside the queue entries.
    this.queueBytes = 0;
    this.queueItemBytes = new WeakMap();
    this.pQueue = undefined;
    this.pQueueInitialized = false;
    this.pQueueOpts = undefined;
    this.pJobOpts = {};
    // Store callbacks in memory by job ID (v3.0.0 - security fix)
    // NOTE: Callbacks are NOT persisted to Redis. They will be lost on process restart.
    // This is intentional to prevent serializing functions (RCE vulnerability).
    this.pCallbacksMap = new Map();
    this.writeKey = writeKey;
    this.host = normalizedHost;
    this.path = removeSlash(path || '/v1/batch');
    if (axiosInstance == null) {
      axiosInstance = axios.create(axiosConfig);
    }
    this.axiosInstance = axiosInstance;
    this.requestTimeout = resolveRequestTimeout(timeout);
    this.flushTimeout = resolveFlushTimeout(flushTimeout);
    this.retryConfig = resolveRetryConfig(retryConfig, retryCount);
    this.retryTiming = defaultRetryTiming;
    this.cooldowns = sharedCooldownRegistry();
    // 429 cooldowns apply per data plane URL and write key, across clients in the process.
    this.cooldownScope = `${normalizedHost}\u0000${writeKey}`;
    this.activeDelivery = undefined;
    this.flushAt = flushAt !== undefined ? Math.max(flushAt, 1) || 20 : 20;
    this.maxQueueSize = maxQueueSize || 1024 * 450; // 500kb is the API limit, if we approach the limit i.e., 450kb, we'll flush
    this.maxInternalQueueSize = maxInternalQueueSize || 20000;
    this.flushInterval = flushInterval || 10000;
    this.flushed = false;
    this.errorHandler = errorHandler;
    // The drain in flight, and the one queued to follow it (see _scheduleDrain())
    this.flushing = null;
    this.nextFlush = null;
    this.logLevel = logLevel || 'info';
    this.gzip = true;
    if (loadOptions.gzip === false) {
      this.gzip = false;
    }
    Object.defineProperty(this, 'enable', {
      configurable: false,
      writable: false,
      enumerable: true,
      value: typeof enable === 'boolean' ? enable : true,
    });

    this.logger = new Logger(resolveLogLevel(this.logLevel));

    this.beforeEnqueue = beforeEnqueue || undefined;
    this.beforeEnqueueOnError = beforeEnqueueOnError || 'send';

    if ((loadOptions as { axiosRetryConfig?: unknown }).axiosRetryConfig !== undefined) {
      this.logger.warn(
        'axiosRetryConfig is no longer supported and is ignored; use retryConfig instead.',
      );
    }
  }

  /** @internal */
  private _deserializeJobData(job: BullJob): PersistenceJobData | undefined {
    try {
      if (job.data?.version === JOB_DATA_VERSION && typeof job.data.eventData === 'string') {
        return JSON.parse(job.data.eventData) as PersistenceJobData;
      }

      this.logger.error(
        'Job data format is not supported. Please drain your Redis queue before upgrading to v3.x.x.',
      );
      // <= v2.x jobs are not supported
    } catch (error) {
      this.logger.error('Cannot parse the job data.', error);
    }
    return undefined;
  }

  /**
   * Process persistent-queue jobs. The Redis queue uses the durable-queue profile of the
   * http-error-retry spec: each job run makes at most one HTTP attempt, retry state lives in
   * the job (attempts, first and last attempt time, reason, earliest next attempt), and the
   * job is retried by re-adding it until `jobOpts.maxAttempts`. Terminal and exhausted jobs
   * fail into Bull's failed set, so no event is dropped silently.
   *
   * @internal
   */
  private addPersistentQueueProcessor(): void {
    const payloadQueue = this.pQueue;
    if (!payloadQueue) {
      return;
    }
    const jobOpts = this.pJobOpts;
    const notify = (callbacks: apiCallback[], err?: AnalyticsError): void => {
      callbacks.forEach((callback_) => {
        invokeUserCallback(this.logger, 'event callback', callback_, err);
      });
    };

    payloadQueue.on('failed', (job, error) => {
      const jobData = this._deserializeJobData(job);
      if (jobData) {
        this.logger.error(`job : ${jobData.description} ${error}`);
      }
    });

    // tapping on queue events
    payloadQueue.on('completed', (job, result) => {
      const jobData = this._deserializeJobData(job);
      if (jobData) {
        const displayResult = result || 'completed';
        this.logger.debug(`job : ${jobData.description} ${displayResult}`);
      }
    });

    payloadQueue.on('stalled', (job) => {
      const jobData = this._deserializeJobData(job);
      if (jobData) {
        this.logger.warn(`job : ${jobData.description} is stalled...`);
      }
    });

    payloadQueue.process((job, done) => {
      const maxAttempts = jobOpts.maxAttempts || 10;
      const maxAge = jobOpts.maxAge || DEFAULT_JOB_MAX_AGE_MS;

      const jobData = this._deserializeJobData(job);
      if (!jobData) {
        done(new Error('Skipping the job because the job data could not be parsed.'));
        return;
      }

      // Retrieve callbacks from in-memory map
      // NOTE: Callbacks will be empty if process restarted, as they are stored in-memory only.
      // This is a security trade-off to prevent serializing functions (RCE vulnerability).
      // Users will not receive callback notifications for jobs in-flight during restart.
      const callbacks = this.pCallbacksMap.get(jobData.jobId) || [];

      if (callbacks.length === 0 && jobData.attempts === 0) {
        this.logger.warn(
          `No callbacks found for job ${jobData.jobId}. This may indicate the process restarted with jobs in Redis queue.`,
        );
      }

      const fail = (error: AnalyticsError): void => {
        this.pCallbacksMap.delete(jobData.jobId);
        notify(callbacks, error);
        done(error);
      };

      const exhausted = (): DeliveryError =>
        new DeliveryError({
          ...jobData.retry?.failure,
          outcome: 'retry-exhausted',
          failureReason:
            jobData.retry?.reason ?? (jobData.attempts ? 'client-unknown' : 'event-expired'),
          attempts: jobData.attempts,
        });

      const failedRuns = jobData.retry?.failedRuns ?? jobData.attempts;
      if (failedRuns >= maxAttempts || jobData.attempts >= maxAttempts) {
        fail(exhausted());
        return;
      }

      // Jobs stored before v4 have no enqueue time: their age counts from now.
      jobData.enqueuedAt = jobData.enqueuedAt ?? Date.now();
      const expiresAt = jobData.enqueuedAt + maxAge;
      // The 429 cooldown of the write key the job is sent with.
      const username = jobData.request.auth?.username;
      const scope = username ? `${this.host}\u0000${username}` : this.cooldownScope;

      const requeue = (result: string, delayMs = 0): void => {
        // LIFO keeps the retried batch ahead of newer ones. Callbacks stay mapped (same jobId).
        // Only multi-processor queues can defer a job and let newer batches run first.
        payloadQueue
          .add(
            this._getDataForPersistenceQueue(jobData),
            delayMs > 0 ? { lifo: true, delay: Math.ceil(delayMs) } : { lifo: true },
          )
          .then(() => {
            done(null, result);
          })
          .catch((error: AnalyticsError) => {
            this.logger.error(`failed to requeue job ${jobData.description}`);
            fail(error);
          });
      };

      const send = async (): Promise<void> => {
        const req = jobData.request;
        req.data.sentAt ??= new Date();
        let requestData: FlushData = req.data;
        const attemptStart = Date.now();
        const { retry } = jobData;
        const requestHeaders: Record<string, string> = {
          ...req.headers,
          ...(retry && jobData.attempts > 0
            ? buildRetryHeaders(
                jobData.attempts,
                attemptStart - retry.lastAttemptAt,
                attemptStart - retry.firstAttemptAt,
                retry.reason,
              )
            : {}),
        };
        if (this.gzip) {
          requestData = gzip(JSON.stringify(req.data));
          requestHeaders['Content-Encoding'] = 'gzip';
        }
        const legacyBackoff = Math.min(30_000, 2 ** jobData.attempts * 1000);
        const result = await this._attempt(
          requestData,
          requestHeaders,
          req.auth ? { username: req.auth.username, password: req.auth.password ?? '' } : undefined,
          Math.min(this.requestTimeout, expiresAt - Date.now()),
          {
            scope,
            config: {
              ...this.retryConfig,
              baseDelay: legacyBackoff,
              maxBackoffDelay: legacyBackoff,
            },
            retryIndex: 0,
          },
        );
        const { decision } = result;
        const attempts = jobData.attempts + Number(result.dispatched);
        if (decision.classification === 'success') {
          // Clean up callbacks after successful processing
          this.pCallbacksMap.delete(jobData.jobId);
          notify(callbacks);
          done();
          return;
        }
        if (
          decision.classification === 'terminal' ||
          failedRuns + 1 >= maxAttempts ||
          Date.now() >= expiresAt
        ) {
          const outcome = decision.classification === 'terminal' ? 'terminal' : 'retry-exhausted';
          const error = attemptError(result, outcome, attempts);
          this.logger.error(`job : ${jobData.description} ${error.message}`);
          fail(error);
          return;
        }
        const reason = decision.reason ?? 'client-unknown';
        this.logger.debug(`Request retry attempt ${attempts} (${reason})`);
        jobData.attempts = attempts;
        jobData.retry = {
          firstAttemptAt: retry?.firstAttemptAt ?? attemptStart,
          lastAttemptAt: attemptStart,
          reason,
          retryAt: Date.now() + Math.ceil(Math.max(0, result.retryAt! - this.retryTiming.now())),
          failedRuns: failedRuns + 1,
          failure: {
            statusCode: decision.statusCode,
            statusText: result.statusText,
            reason: result.serverReason,
            retryAfterMs: decision.retryAfterMs,
            code: result.code,
          },
        };
        requeue(`job : ${jobData.description} failed for attempt ${attempts - 1} ${reason}`);
      };

      // Wait for the job's retry time and any 429 cooldown of the scope. Waiting does not
      // count an attempt, but the job's age keeps counting: an expired job fails. A wait
      // in a single-processor queue holds the worker to preserve order. Bull renews its lock.
      const signal = this._callerSignal();
      const waitedSince = Date.now();
      const waitUntilDue = (): void => {
        if (signal?.aborted) {
          fail(
            new DeliveryError({
              outcome: 'terminal',
              failureReason: 'caller-cancelled',
              attempts: jobData.attempts,
            }),
          );
          return;
        }
        const now = Date.now();
        if (now >= expiresAt) {
          const error = exhausted();
          this.logger.error(`job : ${jobData.description} expired: ${error.message}`);
          fail(error);
          return;
        }
        const wait = Math.min(
          Math.max(
            (jobData.retry?.retryAt ?? 0) - now,
            this.cooldowns.remaining(scope, this.retryTiming.now()),
            0,
          ),
          expiresAt - now,
        );
        if (wait <= 0) {
          send().catch((error: AnalyticsError) => {
            fail(error);
          });
          return;
        }
        if (this.pQueueOpts?.isMultiProcessor && now - waitedSince + wait > MAX_JOB_WAIT_MS) {
          requeue(`job : ${jobData.description} deferred`, wait);
          return;
        }
        void this.retryTiming.sleep(Math.ceil(wait), signal).then(waitUntilDue);
      };
      waitUntilDue();
    });
  }

  /**
   * Initialize Redis-backed persistence queue using the optional `bull` dependency.
   */
  createPersistenceQueue(
    queueOpts: PersistenceQueueOptions,
    callback: PersistenceQueueCallback,
  ): void {
    if (this.pQueueInitialized) {
      this.logger.debug('a persistent queue is already initialized, skipping...');
      return;
    }

    const Queue = loadBull();

    this.pQueueOpts = queueOpts || ({} as PersistenceQueueOptions);
    this.pQueueOpts.isMultiProcessor = this.pQueueOpts.isMultiProcessor || false;
    if (!this.pQueueOpts.redisOpts) {
      throw new Error('redis connection parameters not present. Cannot make a persistent queue');
    }
    this.pJobOpts = this.pQueueOpts.jobOpts || {};
    const queue = new Queue(this.pQueueOpts.queueName || 'rudderEventsQueue', {
      redis: this.pQueueOpts.redisOpts,
      prefix: this.pQueueOpts.prefix ? `{${this.pQueueOpts.prefix}}` : '{rudder}',
    });
    this.pQueue = queue;

    this.logger.debug(`isMultiProcessor: ${this.pQueueOpts.isMultiProcessor}`);

    queue
      .isReady()
      .then(() => {
        // at startup get active job, remove it, then add it in front of queue to retried first
        // then add the queue processor
        // if queue is isMultiProcessor, skip the above and add the queue processor
        if (this.pQueueOpts?.isMultiProcessor) {
          this.addPersistentQueueProcessor();
          this.pQueueInitialized = true;
          callback();
        } else {
          queue
            .getActive()
            .then((jobs) => {
              this.logger.debug('success getting active jobs');
              if (jobs.length === 0) {
                this.logger.debug('there are no active jobs while starting up queue');
                this.addPersistentQueueProcessor();
                this.logger.debug('success adding process');
                this.pQueueInitialized = true;
                callback();
              } else {
                // since there is only once process, the count of active jobs will be 1 at max
                // moving active job is important as this job doesn't have a process function
                // and will later be retried which will mess event ordering
                if (jobs.length > 1) {
                  this.logger.debug('number of active jobs at starting up queue > 1 ');
                  callback(
                    new Error(
                      'queue has more than 1 active job, move them to failed and try again',
                    ),
                  );
                  return;
                }
                this.logger.debug(`number of active jobs at starting up queue = ${jobs.length}`);
                jobs.forEach((job) => {
                  job
                    .remove()
                    .then(() => {
                      this.logger.debug('success removed active job');
                      const jobData = this._deserializeJobData(job);

                      if (!jobData) {
                        this.logger.error('Cannot parse the job data. Skipping the job.');
                        return;
                      }

                      // Keep the attempt count with the retry state, so the restart does not
                      // reset the retry budget. Callbacks are empty after a restart.
                      queue
                        .add(this._getDataForPersistenceQueue(jobData), { lifo: true })
                        .then(() => {
                          this.logger.debug('success adding removed job back to queue');
                          this.addPersistentQueueProcessor();
                          this.logger.debug('success adding process');
                          this.pQueueInitialized = true;
                          callback();
                        })
                        .catch((error: Error) => {
                          this.logger.error('failed to add removed job back to queue');
                          callback(error);
                        });
                    })
                    .catch((error: Error) => {
                      this.logger.error('failed to remove active job');
                      callback(error);
                    });
                });
              }
            })
            .catch((error: Error) => {
              this.logger.error('failed getting active jobs');
              callback(error);
            });
        }
      })
      .catch((error: Error) => {
        this.logger.error('queue not ready');
        callback(error);
      });
  }

  /** @internal */
  private _getDataForPersistenceQueue(
    jobData: PersistenceJobData,
  ): SerializedPersistenceJobPayload {
    return {
      version: JOB_DATA_VERSION,
      eventData: JSON.stringify(jobData),
    };
  }

  /** @internal */
  private _validate(message: unknown, type?: string, afterHook: boolean = false): void {
    // With a hook, its result is validated instead (see _beforeEnqueue())
    if (this.beforeEnqueue && !afterHook) {
      return;
    }
    this._validateMessage(message, type, afterHook);
  }

  /** @internal */
  private _validateMessage(message: unknown, type?: string, afterHook: boolean = false): void {
    try {
      looselyValidate(message, type);
    } catch (e) {
      if (e instanceof Error && e.message === SIZE_ERROR) {
        // Only events already oversized before flush can use the legacy validation shortcut.
        if (afterHook || !isOversizedBeforeFlush(message)) {
          looselyValidate(message, type, { skipSize: true });
        }
        this.logger.info(SIZE_WARNING, message);
        return;
      }
      throw e;
    }
  }

  /**
   * Send an identify `message`.
   */
  identify(message: IdentifyParams, callback?: apiCallback): this {
    this._validate(message, 'identify');
    this.enqueue('identify', message, callback);
    return this;
  }

  /**
   * Send a group `message`.
   */
  group(message: GroupParams, callback?: apiCallback): this {
    this._validate(message, 'group');
    this.enqueue('group', message, callback);
    return this;
  }

  /**
   * Send a track `message`.
   */
  track(message: TrackParams, callback?: apiCallback): this {
    this._validate(message, 'track');
    this.enqueue('track', message, callback);
    return this;
  }

  /**
   * Send a page `message`.
   */
  page(message: PageParams, callback?: apiCallback): this {
    this._validate(message, 'page');
    this.enqueue('page', message, callback);
    return this;
  }

  /**
   * Send a screen `message`.
   */
  screen(message: ScreenParams, callback?: apiCallback): this {
    this._validate(message, 'screen');
    this.enqueue('screen', message, callback);
    return this;
  }

  /**
   * Send an alias `message`.
   */
  alias(message: AliasParams, callback?: apiCallback): this {
    this._validate(message, 'alias');
    this.enqueue('alias', message, callback);
    return this;
  }

  /**
   * Add a `message` of type `type` to the queue and
   * check whether it should be flushed.
   *
   * @internal
   */
  private enqueue(type: EventType, message: AnalyticsMessage, callback?: apiCallback): void {
    if (this.queue.length >= this.maxInternalQueueSize) {
      const error = new Error(
        `not adding events for processing as queue size ${this.queue.length} >= than max configuration ${this.maxInternalQueueSize}`,
      );
      this.logger.error(error.message);
      if (typeof callback === 'function') {
        scheduleImmediate(() => invokeUserCallback(this.logger, 'event callback', callback, error));
      }
      return;
    }
    // Clone the incoming message object
    // before altering the data
    const clonedMessage = cloneDeep(message) as MutableObject;
    const eventCallback = callback || noop;

    if (!this.enable) {
      scheduleImmediate(() => invokeUserCallback(this.logger, 'event callback', eventCallback));
      return;
    }

    if (type === 'identify' && clonedMessage.traits) {
      if (!clonedMessage.context || typeof clonedMessage.context !== 'object') {
        clonedMessage.context = {};
      }
      (clonedMessage.context as MutableObject).traits = clonedMessage.traits;
    }

    const lMessage: MutableObject = { ...clonedMessage };
    lMessage.type = type;

    lMessage.context = {
      ...(lMessage.context as apiObject | undefined),
      library: {
        name: 'analytics-node',
        version,
      },
    };

    lMessage.channel = 'server';

    lMessage._metadata = {
      nodeVersion: process.versions.node,
      ...(lMessage._metadata as apiObject | undefined),
    };

    if (!lMessage.originalTimestamp) {
      lMessage.originalTimestamp = new Date();
    }

    if (!lMessage.messageId) {
      // Previously `node-${md5(JSON.stringify(lMessage))}-${uuid()}` this was being used
      lMessage.messageId = uuid();
    }

    // Historically this library has accepted strings and numbers as IDs.
    // However, our spec only allows strings. To avoid breaking compatibility,
    // we'll coerce these to strings if they aren't already.
    if (lMessage.anonymousId && !isString(lMessage.anonymousId)) {
      lMessage.anonymousId = JSON.stringify(lMessage.anonymousId);
    }
    if (lMessage.userId && !isString(lMessage.userId)) {
      lMessage.userId = JSON.stringify(lMessage.userId);
    }

    let queuedMessage: BeforeEnqueueEvent | null = lMessage as BeforeEnqueueEvent;

    if (this.beforeEnqueue) {
      queuedMessage = this._beforeEnqueue(type, queuedMessage, message);
      if (queuedMessage === null) {
        scheduleImmediate(() => invokeUserCallback(this.logger, 'event callback', eventCallback));
        return;
      }
    }

    const item: QueueItem = { message: queuedMessage, callback: eventCallback };
    const itemBytes = this._measureItemBytes(item);
    this.queue.push(item);
    this.queueItemBytes.set(item, itemBytes);
    this.queueBytes += itemBytes;

    if (!this.flushed) {
      this.flushed = true;
      void this.flush();
      return;
    }

    if (this._isBatchReady()) {
      // A drain already queued to follow the one in flight will send this event too.
      if (!this.nextFlush) {
        this.logger.debug('flushAt reached, trying flush...');
        void this.flush();
      }
      return;
    }

    this.setupFlushTimer();
  }

  /**
   * Run `beforeEnqueue` on a copy of the enriched `message`. Returns the event to queue, or
   * null to drop it. Hook errors follow `beforeEnqueueOnError` and never leave the SDK.
   *
   * @internal
   */
  private _beforeEnqueue(
    type: EventType,
    message: BeforeEnqueueEvent,
    rawMessage: AnalyticsMessage,
  ): BeforeEnqueueEvent | null {
    let event: BeforeEnqueueEvent | null;
    try {
      const hook = this.beforeEnqueue as BeforeEnqueueCallback;
      event = hook.call(this, cloneDeep(message));
      if (event === null) {
        this.logger.debug(`beforeEnqueue dropped ${type} event ${message.messageId}`);
        return null;
      }
      if (isPromiseLike(event)) {
        event.then(noop, noop); // A rejected async hook must not crash the process
        throw new Error('beforeEnqueue must be synchronous; it returned a Promise.');
      }
      assert(valueType(event) === 'object', 'beforeEnqueue must return an event object or null.');
      // Same validation as the call itself; computing the size also rejects cycles
      this._validate(event, event.type, true); // The hook may change the type
      const { channel } = message;
      const { library } = message.context;
      if (
        !isDeepStrictEqual(event.channel, channel) ||
        !isDeepStrictEqual(event.context?.library, library)
      ) {
        this.logger.warn('beforeEnqueue changed channel or context.library; they were restored.');
      }
      event.channel = channel;
      event.context = { ...event.context, library };
      if (!event.messageId) {
        event.messageId = message.messageId;
      }
    } catch (err) {
      const failed = `beforeEnqueue failed for ${type} event ${message.messageId}`;
      if (this.beforeEnqueueOnError === 'drop') {
        this.logger.error(`${failed}, dropping the event. ${err}`);
        return null;
      }
      this.logger.error(`${failed}, sending the original event. ${err}`);
      this._validateMessage(rawMessage, type);
      return message;
    }
    return event;
  }

  /**
   * Whether the queue holds a full batch, by event count or by bytes.
   *
   * @internal
   */
  private _isBatchReady(): boolean {
    return (
      this.queue.length >= this.flushAt ||
      BATCH_ENVELOPE_BYTES + this.queueBytes >= this.maxQueueSize
    );
  }

  /**
   * UTF-8 bytes a queue item adds to the request body, including the `sentAt` that
   * flush() sets on it.
   *
   * @internal
   */
  private _measureItemBytes(item: QueueItem): number {
    const json = JSON.stringify(item.message);
    // undefined is serialized as null inside the batch array
    const bytes = Buffer.byteLength(json ?? 'null', 'utf8');
    return bytes + BATCH_EVENT_OVERHEAD_BYTES;
  }

  /**
   * Size of a queue item as measured on enqueue(). Items pushed onto `this.queue`
   * directly were never measured, so they are measured here.
   *
   * @internal
   */
  private _itemBytes(item: QueueItem): number {
    const bytes = this.queueItemBytes.get(item);
    return bytes === undefined ? this._measureItemBytes(item) : bytes;
  }

  /**
   * Remove the next batch from the queue: up to `flushAt` items, and a request body of
   * no more than `maxQueueSize` bytes. The first item is always taken, so an item
   * larger than `maxQueueSize` is still sent, on its own.
   *
   * @internal
   */
  private _takeBatch(): QueueItem[] {
    let count = 0;
    let batchBytes = 0;
    while (count < this.flushAt && count < this.queue.length) {
      const itemBytes = this._itemBytes(this.queue[count]);
      if (count > 0 && BATCH_ENVELOPE_BYTES + batchBytes + itemBytes > this.maxQueueSize) {
        break;
      }
      batchBytes += itemBytes;
      count += 1;
    }
    this.queueBytes = Math.max(0, this.queueBytes - batchBytes);
    return this.queue.splice(0, count);
  }

  /** @internal */
  private setupFlushTimer(): void {
    if (this.flushInterval && !this.flushTimer) {
      this.logger.debug('no existing flush timer, creating new one');
      this.flushTimer = setTimeout(() => {
        void this._flushFromTimer();
      }, this.flushInterval);
    }
  }

  /**
   * flush() for a timer. Nothing awaits it, and a failed batch is already reported to
   * its events' callbacks (and errorHandler) and logged, so its rejection is consumed
   * here instead of becoming an unhandled rejection.
   *
   * @internal
   */
  private async _flushFromTimer(): Promise<void> {
    try {
      await this.flush();
    } catch (err) {
      this.logger.debug(`flush from timer failed: ${err}`);
    }
  }

  /**
   * Flush the current queue: send every event queued when flush() is called, one batch at a
   * time. Events enqueued while it runs are left to the next flush, so it settles even while
   * events keep arriving.
   *
   * flush() never rejects and returns within `flushTimeout` (45 s by default, always under a
   * minute). A batch that is still failing then keeps retrying in the background, within its
   * `retryConfig.maxElapsedRetryTime` budget. When flush() stops waiting for a batch that
   * already has a failed attempt, its events' callbacks and `errorHandler` get that failure
   * as a non-final `retrying` error (`final: false`). Every batch then gets exactly one final
   * outcome: success, or a failure with `final: true`. The flush callback gets the newest
   * failure, or a `retrying` error when flush() stopped waiting.
   */
  async flush(callback?: FlushCallback): Promise<FlushData | undefined> {
    // check if earlier flush was pushed to queue
    this.logger.debug('in flush');
    this.state = 'running';
    const flushCallback = callback || noop;

    if (!this.enable) {
      scheduleImmediate(() => {
        invokeUserCallback(this.logger, 'flush callback', flushCallback);
      });
      return Promise.resolve(undefined);
    }

    if (this.timer) {
      this.logger.debug('cancelling existing timer...');
      clearTimeout(this.timer as ReturnType<typeof setTimeout>);
      this.timer = null;
    }

    if (this.flushTimer) {
      this.logger.debug('cancelling existing flushTimer...');
      clearTimeout(this.flushTimer as ReturnType<typeof setTimeout>);
      this.flushTimer = null;
    }

    if (this.queue.length === 0 && !this.flushing && !this.nextFlush) {
      this.logger.debug('queue is empty, nothing to flush');
      scheduleImmediate(() => {
        invokeUserCallback(this.logger, 'flush callback', flushCallback);
      });
      return Promise.resolve(undefined);
    }

    const { data, error, retainedError } = await this._waitForDrain(this._scheduleDrain());
    scheduleImmediate(() => {
      invokeUserCallback(
        this.logger,
        'flush callback',
        flushCallback,
        retainedError ?? error,
        data,
      );
    });
    return data;
  }

  /**
   * Wait for a drain for at most `flushTimeout`. The drain itself is not stopped: a batch
   * that is still retrying carries on in the background.
   *
   * @internal
   */
  private _waitForDrain(drain: Promise<DrainResult>): Promise<DrainResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // eslint-disable-next-line compat/compat
    const expired = new Promise<DrainResult>((resolve) => {
      timer = setTimeout(() => {
        const active = this.activeDelivery;
        if (active?.finishBody) {
          // Headers already arrived. Stop collecting the reason and report this attempt.
          void active.finishBody().then((error) => {
            if (error && !error.final) this._notifyRetrying(active);
            resolve({ error });
          });
        } else {
          this._notifyRetrying(active);
          resolve({ error: this._pendingError() });
        }
      }, this.flushTimeout);
    });
    // eslint-disable-next-line compat/compat
    return Promise.race([drain, expired]).finally(() => clearTimeout(timer));
  }

  /**
   * When flush() stops waiting for a batch that has a failed attempt, report that newest
   * failure to the batch's callbacks as non-final. A failure already reported is skipped, so
   * a later flush() reports again only after a newer failed attempt.
   *
   * @internal
   */
  private _notifyRetrying(active?: ActiveDelivery): void {
    if (!active?.lastError || active.notified === active.lastError) {
      return;
    }
    active.notified = active.lastError;
    active.notifyRetrying?.(active.lastError);
  }

  /**
   * The error the flush callback gets when flush() stops waiting: the newest attempt of the
   * batch in flight, so a later failure never reports an older status.
   *
   * @internal
   */
  private _pendingError(): DeliveryError {
    const active = this.activeDelivery;
    if (active?.lastError) {
      return active.lastError;
    }
    return new DeliveryError({
      outcome: 'retrying',
      failureReason: active?.coolingDown ? 'server-429' : 'flush-timeout',
      attempts: 0,
    });
  }

  /**
   * Run one drain at a time, so a single request is in flight. Callers arriving during a
   * drain share the next one, which starts once it settles and sends everything queued
   * by then, so any number of them costs one extra drain.
   *
   * @internal
   */
  private _scheduleDrain(): Promise<DrainResult> {
    if (this.nextFlush) {
      return this.nextFlush;
    }
    if (!this.flushing) {
      return this._startDrain();
    }
    // A caller waiting here may have events in the running drain: report its failure too,
    // unless the next drain has a newer one.
    this.nextFlush = this.flushing.then(async (current) => {
      this.nextFlush = null;
      const next = await this._startDrain();
      return {
        data: next.data ?? current.data,
        error: next.error ?? current.error,
        // A successful next drain admitted the previously retained batch.
        retainedError: next.retainedError ?? (next.data ? undefined : current.retainedError),
      };
    });
    return this.nextFlush;
  }

  /**
   * Start a drain and track it as the one in flight until it settles.
   *
   * @internal
   */
  private _startDrain(): Promise<DrainResult> {
    // Reserve the slot first: _drain() reaches post() synchronously, and a request hook
    // calling flush() from there must see a drain in flight.
    let settle!: (value: PromiseLike<DrainResult> | DrainResult) => void;
    // eslint-disable-next-line compat/compat
    this.flushing = new Promise<DrainResult>((resolve) => {
      settle = resolve;
    });
    const drain = this._drain().finally(() => {
      this.flushing = null;
      // Events the persistent queue couldn't take, or pushed onto the queue directly, go out with the timer.
      if (this.queue.length > 0 && !this.nextFlush) {
        this.setupFlushTimer();
      }
    });
    settle(drain);
    return drain;
  }

  /**
   * Send the events queued now, one batch at a time. Events enqueued meanwhile are left
   * to the next drain, so it settles even while events keep arriving. Resolves with the
   * last batch sent and the newest batch failure.
   *
   * @internal
   */
  private async _drain(): Promise<DrainResult> {
    const lastQueued = this.queue[this.queue.length - 1];
    const result: DrainResult = {};
    while (this.queue.includes(lastQueued)) {
      const head = this.queue[0];
      let sent: FlushBatchResult;
      try {
        sent = await this._flushBatch();
      } catch (err) {
        // A batch put back at the front (persistent queue) is left to the retry timer.
        if (this.queue[0] === head) {
          break;
        }
        this.logger.debug(`batch failed, flushing the rest: ${err}`);
        result.error = err as AnalyticsError;
        continue;
      }
      if (sent === BATCH_NOT_SENT) {
        break;
      }
      if (sent?.retained) {
        return { ...result, retainedError: sent.error };
      }
      if (sent?.error) {
        result.error = sent.error;
      } else if (sent?.data) {
        result.data = sent.data;
      }
    }
    return result;
  }

  /**
   * Send the next batch. Resolves with the batch sent or its final error, or BATCH_NOT_SENT
   * if the persistent queue rejected it.
   *
   * @internal
   */
  private async _flushBatch(): Promise<FlushBatchResult> {
    if (this.pQueue && !this.pQueueInitialized) {
      // Keep the events queued, rather than drop them, until the persistent queue is ready.
      this.logger.error('persistent queue not ready');
      return BATCH_NOT_SENT;
    }
    const items = this._takeBatch();
    // Do not proceed in case the items array is empty
    if (items.length === 0) {
      return undefined;
    }
    const callbacks = items.map((item) => item.callback);
    const messages = items.map((item) => {
      // if someone mangles directly with queue
      if (typeof item.message === 'object' && item.message !== null) {
        item.message.sentAt = new Date();
      }
      return item.message;
    });

    const batchPayload: BatchPayload = {
      batch: messages,
      timestamp: new Date(),
      sentAt: new Date(),
    };
    let data: FlushData = batchPayload;

    // Event callbacks get one final outcome, and before it at most one non-final failure per
    // flush() that stopped waiting. A throwing callback does not skip the others.
    const done = (err?: AnalyticsError, callbackData: FlushData = data): void => {
      scheduleImmediate(() => {
        callbacks.forEach((eventCallback) => {
          invokeUserCallback(this.logger, 'event callback', eventCallback, err, callbackData);
        });
      });
    };

    // Don't set the user agent if we're on a browser. The latest spec allows
    // the User-Agent header (see https://fetch.spec.whatwg.org/#terminology-headers
    // and https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequest/setRequestHeader),
    // but browsers such as Chrome and Safari have not caught up.
    const headers: Record<string, string> = {};
    if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
      headers['user-agent'] = `analytics-node/${version}`;
    }

    // If gzip feature is enabled compress the request payload
    // Note: the server version should be 1.4 and above
    if (this.gzip && !this.pQueue) {
      data = gzip(JSON.stringify(data));
      headers['Content-Encoding'] = 'gzip';
    }

    if (this.pQueue && this.pQueueInitialized) {
      const request = {
        auth: { username: this.writeKey, password: '' },
        headers,
        timeout: this.requestTimeout,
        data: batchPayload,
      };
      const jobId = uuid();
      const eventData: PersistenceJobData = {
        jobId,
        description: `node-${md5Hex(JSON.stringify(request))}-${jobId}`,
        request,
        attempts: 0,
        enqueuedAt: Date.now(),
      };
      // Store callbacks in memory map (v3.0.0 security fix - no more serialize-javascript)
      this.pCallbacksMap.set(jobId, callbacks);

      return this.pQueue
        .add(this._getDataForPersistenceQueue(eventData))
        .then((): FlushBatchResult => {
          this.logger.debug('pushed job to queue');
          // flush() may push several batches in a row; keep a single retry timer
          if (this.timer) {
            clearTimeout(this.timer as ReturnType<typeof setTimeout>);
          }
          this.timer = setTimeout(() => {
            void this._flushFromTimer();
          }, this.flushInterval);
          this.state = 'idle';
          return { data };
        })
        .catch((error: AnalyticsError): FlushBatchResult => {
          if (this.timer) {
            clearTimeout(this.timer as ReturnType<typeof setTimeout>);
          }
          this.timer = setTimeout(() => {
            void this._flushFromTimer();
          }, this.flushInterval);
          this.queue.unshift(...items);
          this.queueBytes += items.reduce((acc, item) => acc + this._itemBytes(item), 0);
          this.state = 'idle';
          // Clean up callbacks if push to queue failed
          this.pCallbacksMap.delete(jobId);
          this.logger.error(
            `failed to push to redis queue, in-memory queue size: ${this.queue.length}: ${error}`,
          );
          // The items are back in the queue for the retry above; report the error
          // instead of rejecting, so flush() stops here rather than retrying at once.
          void this._callErrorHandler(error);
          return { error, retained: true };
        });
    }

    const notifyRetrying = (retrying: DeliveryError): void => {
      this.logger.warn(retrying.message);
      // The batch is still being retried: callbacks get a copy, so a change to it cannot
      // reach the payload of the next attempt.
      done(retrying, detachPayload(data));
      void this._callErrorHandler(retrying);
    };
    const error = await this._deliver(data, headers, notifyRetrying);
    if (!error) {
      done();
      return { data };
    }
    this.logger.error(error.message);
    done(error);
    await this._callErrorHandler(error);
    return { error };
  }

  /**
   * Call `errorHandler` with the client as `this`, as before v4. A throwing or rejecting
   * handler is logged and does not affect delivery.
   *
   * @internal
   */
  private async _callErrorHandler(error: AnalyticsError): Promise<void> {
    const handler = this.errorHandler;
    if (typeof handler !== 'function') {
      return;
    }
    await invokeUserCallback(
      this.logger,
      'errorHandler',
      (handlerError: AnalyticsError) => handler.call(this, handlerError),
      error,
    );
  }

  /**
   * Deliver one batch under the queued profile of the http-error-retry spec. Resolves with
   * undefined on success, or the final error: terminal, or retry-exhausted once
   * `maxRetries` or the elapsed budget (from the first attempt) runs out. Each delivery has
   * its own attempts and deadline; deliveries share only the 429 cooldown of their scope.
   *
   * @internal
   */
  private async _deliver(
    body: FlushData,
    baseHeaders: Record<string, string>,
    notifyRetrying?: (error: DeliveryError) => void,
  ): Promise<DeliveryError | undefined> {
    const config = this.retryConfig;
    const timing = this.retryTiming;
    const active: ActiveDelivery = { coolingDown: false, notifyRetrying };
    this.activeDelivery = active;
    const auth = { username: this.writeKey, password: '' };
    // A hook can retain the original event, and a request transform can mutate its input.
    // Keep an independent batch with the original types for each call to post().
    const snapshot = detachPayload(body);
    const encoded: AttemptOptions['encoded'] = {};
    const signal = this._callerSignal();
    let attempts = 0;
    let failures = 0;
    let firstAttemptAt = 0;
    let lastAttemptAt = 0;
    let deadline = Number.POSITIVE_INFINITY;
    let last: AttemptResult | undefined;
    const cancelled = (): DeliveryError =>
      new DeliveryError({ outcome: 'terminal', failureReason: 'caller-cancelled', attempts });
    try {
      for (;;) {
        for (;;) {
          if (signal?.aborted) return cancelled();
          const wait = this.cooldowns.remaining(this.cooldownScope, timing.now());
          if (wait <= 0) break;
          if (last && timing.now() + wait >= deadline)
            return attemptError(last, 'retry-exhausted', attempts);
          active.coolingDown = true;
          await timing.sleep(Math.ceil(wait), signal);
        }
        active.coolingDown = false;
        const attemptStart = timing.now();
        if (last && attemptStart >= deadline)
          return attemptError(last, 'retry-exhausted', attempts);
        if (!last) {
          firstAttemptAt = attemptStart;
          deadline = attemptStart + config.maxElapsedRetryTime;
        }
        const retryHeaders = buildRetryHeaders(
          attempts,
          attemptStart - lastAttemptAt,
          attemptStart - firstAttemptAt,
          last?.decision.reason ?? 'client-unknown',
        );
        lastAttemptAt = attemptStart;
        const timeout = Math.min(this.requestTimeout, deadline - attemptStart);
        const bodyController = new AbortController();
        const report: Promise<DeliveryError | undefined> = this._attempt(
          detachPayload(snapshot),
          { ...baseHeaders, ...retryHeaders },
          auth,
          timeout,
          {
            scope: this.cooldownScope,
            config,
            retryIndex: failures,
            encoded,
            bodySignal: bodyController.signal,
            onFailureHeaders: () => {
              active.finishBody = () => {
                bodyController.abort();
                return report;
              };
            },
          },
        ).then((result) => {
          attempts += Number(result.dispatched);
          last = result;
          const { decision } = result;
          if (decision.classification === 'success') return undefined;
          if (decision.classification === 'terminal')
            return attemptError(result, 'terminal', attempts);
          failures += 1;
          if (failures > config.maxRetries || Math.max(timing.now(), result.retryAt!) >= deadline) {
            return attemptError(result, 'retry-exhausted', attempts);
          }
          active.lastError = attemptError(result, 'retrying', attempts);
          return active.lastError;
        });
        const error = await report;
        active.finishBody = undefined;
        if (!error || error.final) return error;
        const wait = Math.ceil(last!.retryAt! - timing.now());
        if (wait > 0) await timing.sleep(wait, signal);
      }
    } finally {
      if (this.activeDelivery === active) {
        this.activeDelivery = undefined;
      }
    }
  }

  private _callerSignal(): AbortSignal | undefined {
    return this.axiosInstance.defaults?.signal as AbortSignal | undefined;
  }

  /**
   * Capture the first adapter outcome before Axios hands it to response interceptors.
   * A stalled interceptor or adapter cannot extend the attempt deadline.
   */
  private async _attempt(
    body: FlushData,
    headers: Record<string, string>,
    auth: { username: string; password: string } | undefined,
    timeoutMs: number,
    options: AttemptOptions,
  ): Promise<AttemptResult> {
    const timing = this.retryTiming;
    const deadline = timing.now() + timeoutMs;
    const controller = new AbortController();
    const callerSignal = this._callerSignal();
    const defaults = this.axiosInstance.defaults;
    let dispatched = false;
    let captured = false;
    let timedOut = false;
    let settle!: (result: AttemptResult | Promise<AttemptResult>) => void;
    // eslint-disable-next-line compat/compat
    const outcome = new Promise<AttemptResult>((resolve) => {
      settle = resolve;
    });

    const schedule = (decision: DeliveryDecision): number | undefined => {
      if (decision.classification !== 'retryable') return undefined;
      const retryAt =
        timing.now() +
        computeRetryDelay(options.config, options.retryIndex, decision, timing.random());
      if (decision.statusCode === 429) this.cooldowns.pause(options.scope, retryAt);
      return retryAt;
    };
    const receive = (response?: AxiosResponse): void => {
      if (captured) return;
      captured = true;
      if (!response || typeof response.status !== 'number') {
        settle({ decision: { classification: 'success' }, dispatched });
        return;
      }
      const decision = classifyResponse(response.status, response.headers);
      const result = {
        decision,
        dispatched,
        statusText: response.statusText || STATUS_CODES[response.status],
        retryAt: schedule(decision),
      };
      const remaining = timerDelay(deadline - timing.now());
      if (decision.classification === 'success') {
        void readBoundedBody(response.data, remaining, 0);
        settle(result);
        return;
      }
      options.onFailureHeaders?.();
      settle(
        readBoundedBody(response.data, remaining, MAX_REASON_BODY_BYTES, options.bodySignal).then(
          (text) => ({ ...result, serverReason: extractServerReason(text) }),
        ),
      );
    };
    const reject = (err: unknown): void => {
      if (captured) return;
      const response = (err as ErrorWithTransport | undefined)?.response;
      if (typeof response?.status === 'number') {
        receive(response);
        return;
      }
      captured = true;
      redactCredentials(err);
      const decision = classifyTransportError(err, timedOut);
      const code = (err as ErrorWithTransport | undefined)?.code;
      settle({
        decision,
        dispatched,
        retryAt: schedule(decision),
        code: typeof code === 'string' && !timedOut ? code : undefined,
        cause:
          decision.reason === 'client-timeout'
            ? new Error(`timeout of ${Math.ceil(timeoutMs)}ms exceeded`, { cause: err })
            : err,
      });
    };
    const abort = (): void => {
      controller.abort();
      reject(new axios.CanceledError('canceled'));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, timerDelay(timeoutMs));
    callerSignal?.addEventListener('abort', abort, { once: true });
    try {
      if (callerSignal?.aborted) abort();
      else {
        const config: AxiosRequestConfig & Record<string, unknown> = {
          auth,
          headers,
          timeout: Math.max(1, Math.ceil(timeoutMs)),
          signal: controller.signal,
          responseType: 'stream',
          validateStatus: acceptEveryStatus,
          'axios-retry': { retries: 0 },
        };
        if (defaults) {
          config.adapter = async (effective: InternalAxiosRequestConfig) => {
            try {
              // Axios resolves fetch from the request's env. Its public declaration omits
              // the second argument that dispatchRequest passes to getAdapter at runtime.
              const getAdapter = axios.getAdapter as (
                adapters: AxiosRequestConfig['adapter'],
                config: InternalAxiosRequestConfig,
              ) => ReturnType<typeof axios.getAdapter>;
              const adapter = getAdapter(defaults.adapter ?? axios.defaults.adapter, effective);
              for (const name of Object.values(RETRY_HEADERS)) {
                effective.headers.delete(name);
                if (headers[name] !== undefined) effective.headers.set(name, headers[name]);
              }
              if (controller.signal.aborted) throw new axios.CanceledError('canceled');
              if (options.encoded) {
                if (typeof effective.data === 'string') options.encoded.data ??= effective.data;
                else if (Buffer.isBuffer(effective.data))
                  options.encoded.data ??= Buffer.from(effective.data);
                const stored = options.encoded.data;
                if (stored !== undefined)
                  effective.data = typeof stored === 'string' ? stored : Buffer.from(stored);
              }
              dispatched = true;
              const response = await adapter(effective);
              receive(response);
              return response;
            } catch (error) {
              reject(error);
              throw error;
            }
          };
        } else {
          dispatched = true;
        }
        // Also handle clients implementing post() directly and pre-dispatch failures.
        try {
          void Promise.resolve(
            this.axiosInstance.post(`${this.host}${this.path}`, body, config),
          ).then(receive, reject);
        } catch (error) {
          reject(error);
        }
      }
      return await outcome;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abort);
    }
  }
}

// Preserve namespace-scoped types (e.g. `Analytics.BeforeEnqueueCallback`) for backwards compatibility.
export namespace Analytics {
  export type apiObject = Types.apiObject;
  export type integrationOptions = Types.integrationOptions;
  export type constructorOptions = Types.constructorOptions;
  export type apiCallback = Types.apiCallback;
  export type FlushCallback = Types.FlushCallback;
  export type FlushData = Types.FlushData;
  export type BatchPayload = Types.BatchPayload;
  export type AnalyticsError = Types.AnalyticsError;
  export type ErrorHandler = Types.ErrorHandler;
  export type BeforeEnqueueEvent = Types.BeforeEnqueueEvent;
  export type BeforeEnqueueCallback = Types.BeforeEnqueueCallback;
  export type BeforeEnqueueOnError = Types.BeforeEnqueueOnError;
  export type IdentityOptions = Types.IdentityOptions;
  export type IdentifyParams = Types.IdentifyParams;
  export type PageParams = Types.PageParams;
  export type TrackParams = Types.TrackParams;
  export type GroupParams = Types.GroupParams;
  export type ScreenParams = Types.ScreenParams;
  export type AliasParams = Types.AliasParams;
  export type AnalyticsMessage = Types.AnalyticsMessage;
  export type EventType = Types.EventType;
  export type PersistenceQueueOptions = Types.PersistenceQueueOptions;
  export type PersistenceQueueRedisOptions = Types.PersistenceQueueRedisOptions;
  export type PersistenceQueueJobOptions = Types.PersistenceQueueJobOptions;
  export type PersistenceQueueCallback = Types.PersistenceQueueCallback;
  export type LogLevel = Types.LogLevel;
  export type RetryOptions = Types.RetryOptions;
  export type DeliveryOutcome = Types.DeliveryOutcome;
  export type DeliveryError = InstanceType<typeof Analytics.DeliveryError>;
  export type KnownLogLevel = Types.KnownLogLevel;
}

export default Analytics;
