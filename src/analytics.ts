import assert from 'assert';
import axios from 'axios';
import type {
  AxiosError,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios';
import axiosRetry, { exponentialDelay, isNetworkError } from 'axios-retry';
import type { IAxiosRetryConfig } from 'axios-retry';
import { randomUUID as uuid } from 'crypto';
import ms from 'ms';
import { isDeepStrictEqual } from 'util';
import zlib from 'zlib';
import { loadBull } from './load-bull.js';
import { LOG_LEVEL_MAP, Logger } from './Logger.js';
import looselyValidate, {
  isOversizedBeforeFlush,
  SENT_AT_FIELD_BYTES,
} from './loosely-validate-event/index.js';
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

// Returned by _flushBatch() when the persistent queue rejected the batch, so flush()
// stops instead of retrying the re-queued events straight away.
const BATCH_NOT_SENT = Symbol('batch not sent');

type FlushBatchResult = FlushData | typeof BATCH_NOT_SENT | undefined;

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

// Retry hooks get snapshots so redaction cannot remove credentials from the next request.
function retryErrorSnapshot(error: ErrorWithTransport): AxiosError {
  const config = requestSnapshot(error.config);
  const response = error.response
    ? (diagnosticSnapshot({
        ...error.response,
        config: undefined,
        request: undefined,
      }) as AxiosResponse | undefined)
    : undefined;
  if (response && config) {
    response.config = config;
  }
  return new axios.AxiosError(error.message, error.code, config, undefined, response);
}

function safeRetryConfig(config: IAxiosRetryConfig = {}): IAxiosRetryConfig {
  const safe: IAxiosRetryConfig = { ...config };
  const { onRetry, retryDelay, onMaxRetryTimesExceeded, validateResponse } = config;
  if (typeof onRetry === 'function') {
    safe.onRetry = (count, error) => {
      const snapshot = retryErrorSnapshot(error);
      return onRetry.call(config, count, snapshot, snapshot.config as AxiosRequestConfig);
    };
  }
  if (typeof retryDelay === 'function') {
    safe.retryDelay = (count, error) => retryDelay.call(config, count, retryErrorSnapshot(error));
  }
  if (typeof onMaxRetryTimesExceeded === 'function') {
    safe.onMaxRetryTimesExceeded = (error, count) =>
      onMaxRetryTimesExceeded.call(config, retryErrorSnapshot(error), count);
  }
  if (typeof validateResponse === 'function') {
    safe.validateResponse = (response) =>
      validateResponse.call(
        config,
        retryErrorSnapshot({ config: response.config, response }).response as AxiosResponse,
      );
  }
  return safe;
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

const SIZE_ERROR = 'Your message must be < 32kb.';
const SIZE_WARNING = `${SIZE_ERROR} This is currently surfaced as a warning. Please update your code`;

export class Analytics {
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
  private timeout: number | string | false;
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
  private flushing: Promise<FlushData | undefined> | null;
  /** @internal */
  private nextFlush: Promise<FlushData | undefined> | null;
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
      axiosRetryConfig,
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
    this.timeout = timeout || false;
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

    if (retryCount !== 0) {
      axiosRetry(this.axiosInstance, {
        retries: retryCount || 3,
        retryDelay: exponentialDelay,
        ...safeRetryConfig(axiosRetryConfig),
        // retryCondition is below optional config to ensure it does not get overridden
        retryCondition: this._isErrorRetryable.bind(this),
      });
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

  /** @internal */
  private addPersistentQueueProcessor(): void {
    const _isErrorRetryable = this._isErrorRetryable.bind(this);
    const rdone = (callbacks: apiCallback[], err?: AnalyticsError): void => {
      callbacks.forEach((callback_) => {
        callback_(err);
      });
    };

    const payloadQueue = this.pQueue;
    if (!payloadQueue) {
      return;
    }
    const jobOpts = this.pJobOpts;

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
      // job failed for maxAttempts or more times, push to failed queue
      // starting with attempt = 0
      const maxAttempts = jobOpts.maxAttempts || 10;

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

      if (jobData.attempts >= maxAttempts) {
        // Clean up callbacks after max attempts exceeded
        this.pCallbacksMap.delete(jobData.jobId);

        const error = new Error(
          `job : ${jobData.description} pushed to failed queue after attempts ${jobData.attempts} skipping further retries...`,
        );
        rdone(callbacks, error);
        done(error);
      } else {
        // process the job after exponential delay, if it's the 0th attempt, setTimeout will fire immediately
        // max delay is 30 sec, it is mostly in sync with a bull queue job max lock time
        setTimeout(
          (axiosInstance: AxiosInstance, host: string, path: string, gzipOption: boolean) => {
            const req = jobData.request;
            req.data.sentAt = new Date();

            // Prepare request payload without mutating original data
            let requestData: FlushData = req.data;
            const requestHeaders: Record<string, string> = { ...req.headers };

            if (gzipOption) {
              requestData = gzip(JSON.stringify(req.data));
              requestHeaders['Content-Encoding'] = 'gzip';
            }

            // if request succeeded, mark the job done and move to completed
            axiosInstance
              .post(`${host}${path}`, requestData, {
                ...req,
                auth: req.auth
                  ? {
                      username: req.auth.username,
                      password: req.auth.password ?? '',
                    }
                  : undefined,
                headers: requestHeaders,
              })
              .then(() => {
                // Clean up callbacks after successful processing
                this.pCallbacksMap.delete(jobData.jobId);
                rdone(callbacks);
                done();
              })
              .catch((err: AxiosError) => {
                // check if request is retryable
                const isRetryable = _isErrorRetryable(err);
                this.logger.debug(`Request is ${isRetryable ? '' : 'not'} to be retried`);
                if (isRetryable) {
                  const { attempts, description, jobId } = jobData;
                  jobData.attempts = attempts + 1;
                  this.logger.debug(`Request retry attempt ${attempts}`);
                  // increment attempt
                  // add a new job to queue in lifo
                  // Callbacks remain in map for retry (same jobId)
                  // if able to add, mark the earlier job done with push to completed with a msg
                  // if add to redis queue gives exception, not catching it
                  // in case of redis queue error, mark the job as failed ? i.e add the catch block in below promise ?
                  payloadQueue
                    .add(this._getDataForPersistenceQueue(jobData), { lifo: true })
                    .then(() => {
                      done(null, `job : ${description} failed for attempt ${attempts} ${err}`);
                    })
                    .catch((error: AnalyticsError) => {
                      this.logger.error(`failed to requeue job ${description}`);
                      // Clean up callbacks after requeue failure
                      this.pCallbacksMap.delete(jobId);
                      rdone(callbacks, error);
                      done(error);
                    });
                } else {
                  // if not retryable, mark the job failed and to failed queue for user to retry later
                  // Clean up callbacks after non-retryable failure
                  this.pCallbacksMap.delete(jobData.jobId);
                  redactCredentials(err);
                  rdone(callbacks, err);
                  done(err);
                }
              });
          },
          Math.min(30000, 2 ** jobData.attempts * 1000),
          this.axiosInstance,
          this.host,
          this.path,
          this.gzip,
        );
      }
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

                      jobData.attempts = 0;
                      // Note: callbacks will be empty for requeued jobs after restart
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
        scheduleImmediate(callback, error);
      }
      return;
    }
    // Clone the incoming message object
    // before altering the data
    const clonedMessage = cloneDeep(message) as MutableObject;
    const eventCallback = callback || noop;

    if (!this.enable) {
      scheduleImmediate(eventCallback);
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
        scheduleImmediate(eventCallback);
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
   * Flush the current queue: send every event queued when flush() is called, one batch
   * at a time, and resolve once they are all sent. Events enqueued while it runs are
   * left to the next flush, so it settles even while events keep arriving. A failed
   * batch is reported to its events' callbacks (and errorHandler), not to flush(), which
   * carries on with the rest and does not reject.
   */
  async flush(callback?: FlushCallback): Promise<FlushData | undefined> {
    // check if earlier flush was pushed to queue
    this.logger.debug('in flush');
    this.state = 'running';
    const flushCallback = callback || noop;

    if (!this.enable) {
      scheduleImmediate(flushCallback);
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
      scheduleImmediate(flushCallback);
      return Promise.resolve(undefined);
    }

    const data = await this._scheduleDrain();
    scheduleImmediate(() => flushCallback(undefined, data));
    return data;
  }

  /**
   * Run one drain at a time, so a single request is in flight. Callers arriving during a
   * drain share the next one, which starts once it settles and sends everything queued
   * by then, so any number of them costs one extra drain.
   *
   * @internal
   */
  private _scheduleDrain(): Promise<FlushData | undefined> {
    if (this.nextFlush) {
      return this.nextFlush;
    }
    if (!this.flushing) {
      return this._startDrain();
    }
    this.nextFlush = this.flushing.then(() => {
      this.nextFlush = null;
      return this._startDrain();
    });
    return this.nextFlush;
  }

  /**
   * Start a drain and track it as the one in flight until it settles.
   *
   * @internal
   */
  private _startDrain(): Promise<FlushData | undefined> {
    // Reserve the slot first: _drain() reaches post() synchronously, and a request hook
    // calling flush() from there must see a drain in flight.
    let settle!: (value: PromiseLike<FlushData | undefined> | FlushData | undefined) => void;
    // eslint-disable-next-line compat/compat
    this.flushing = new Promise<FlushData | undefined>((resolve) => {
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
   * last batch sent.
   *
   * @internal
   */
  private async _drain(): Promise<FlushData | undefined> {
    const lastQueued = this.queue[this.queue.length - 1];
    let data: FlushData | undefined;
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
        // Already reported to the batch's callbacks and logged; send the rest.
        this.logger.debug(`batch failed, flushing the rest: ${err}`);
        continue;
      }
      if (sent === BATCH_NOT_SENT) {
        break;
      }
      data = sent;
    }
    return data;
  }

  /**
   * Send the next batch. Resolves with the batch sent, or BATCH_NOT_SENT if the
   * persistent queue rejected it.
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

    const done = (err?: AnalyticsError): void => {
      scheduleImmediate(() => {
        callbacks.forEach((eventCallback) => eventCallback(err, data));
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

    const req: {
      auth: { username: string; password: string };
      headers: Record<string, string>;
      timeout?: number;
    } = {
      auth: {
        username: this.writeKey,
        password: '',
      },
      headers,
    };

    if (this.timeout) {
      req.timeout = typeof this.timeout === 'string' ? ms(this.timeout) : this.timeout;
    }

    if (this.pQueue && this.pQueueInitialized) {
      const request = {
        ...req,
        data: batchPayload,
      };
      const jobId = uuid();
      const eventData: PersistenceJobData = {
        jobId,
        description: `node-${md5Hex(JSON.stringify(request))}-${jobId}`,
        request,
        attempts: 0,
      };
      // Store callbacks in memory map (v3.0.0 security fix - no more serialize-javascript)
      this.pCallbacksMap.set(jobId, callbacks);

      return this.pQueue
        .add(this._getDataForPersistenceQueue(eventData))
        .then(() => {
          this.logger.debug('pushed job to queue');
          // flush() may push several batches in a row; keep a single retry timer
          if (this.timer) {
            clearTimeout(this.timer as ReturnType<typeof setTimeout>);
          }
          this.timer = setTimeout(() => {
            void this._flushFromTimer();
          }, this.flushInterval);
          this.state = 'idle';
          return data;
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
          if (typeof this.errorHandler === 'function') {
            const result = this.errorHandler(error);
            if (isPromiseLike(result)) {
              Promise.resolve(result).catch((handlerError: unknown) => {
                this.logger.debug(`errorHandler failed: ${handlerError}`);
              });
            }
          }
          return BATCH_NOT_SENT;
        });
    }
    if (!this.pQueue) {
      return this.axiosInstance
        .post(`${this.host}${this.path}`, data, req)
        .then(() => {
          done();
          return Promise.resolve(data);
        })
        .catch(async (err: AxiosError): Promise<FlushBatchResult> => {
          redactCredentials(err);
          this.logger.error(`Error: ${err.response ? err.response.statusText : err.code}`);
          const isDuringTestExecution =
            Boolean(err) &&
            Boolean(err.response) &&
            err.response?.status === 404 &&
            Boolean(process.env.AVA_MODE_ON) &&
            this.path === '/v1/batch' &&
            !this.timeout;

          if (typeof this.errorHandler === 'function') {
            done(isDuringTestExecution ? undefined : err);
            await this.errorHandler(err);
            return undefined;
          }

          // Retry invalid write key while during unit test run. Server responds with 404 status for invalid key
          if (isDuringTestExecution) {
            done();
            return undefined;
          }

          if (err.response) {
            const error = new Error(err.response.statusText);
            done(error);
            throw error;
          }

          done(err);
          throw err;
        });
    }
    return undefined;
  }

  /** @internal */
  private _isErrorRetryable(error: AxiosError): boolean {
    if (error.response) {
      this.logger.error(
        `Response error status: ${error.response.status}\nResponse error code: ${error.code}`,
      );
    } else {
      this.logger.error(`Response error code: ${error.code}`);
    }

    // Retry Network Errors.
    if (isNetworkError(error)) {
      return true;
    }

    if (!error.response) {
      // Cannot determine if the request can be retried
      return false;
    }

    // Retry Server Errors (5xx).
    if (error.response.status >= 500 && error.response.status <= 599) {
      return true;
    }

    // Retry if rate limited.
    return error.response.status === 429;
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
  export type KnownLogLevel = Types.KnownLogLevel;
}

export default Analytics;
