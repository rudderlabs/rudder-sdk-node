import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import type { DeliveryOutcome, RetryOptions } from './retry.js';

export type { DeliveryOutcome, RetryOptions } from './retry.js';

/** @internal */
export type LogMethod = 'log' | 'debug' | 'info' | 'warn' | 'error';

export type KnownLogLevel = 'log' | 'debug' | 'info' | 'warn' | 'error' | 'none';

export type LogLevel = KnownLogLevel | (string & {});

/** @internal */
export type LogProvider = Record<LogMethod, (...args: unknown[]) => void>;

export type EventType = 'identify' | 'group' | 'track' | 'page' | 'screen' | 'alias';

export type BeforeEnqueueOnError = 'send' | 'drop';

/** @internal */
export type AnalyticsState = 'idle' | 'running';

/** @internal */
export type TimerHandle = object | number;

/**
 * The error passed to event callbacks, `errorHandler` and the flush callback. A failed
 * delivery passes a `DeliveryError`, which sets the delivery fields below; other failures,
 * such as a persistent-queue (Redis) error, pass a plain `Error`.
 */
export type AnalyticsError = Error & {
  /** Transport error code, for example `ECONNREFUSED`. */
  code?: string;
  /** HTTP status code of the last attempt. */
  statusCode?: number;
  /** HTTP status text of the last attempt. */
  statusText?: string;
  /** The server's reason from the response body. */
  reason?: string;
  /** The spec reason of the last attempt, for example `invalid-write-key` or `server-503`. */
  failureReason?: string;
  /** How the delivery ended, or `retrying` for a non-final notification. */
  outcome?: DeliveryOutcome;
  /** `false` while the SDK still retries the batch; `true` once delivery has ended. */
  final?: boolean;
  attempts?: number;
  retryAfterMs?: number;
};

/**
 * Represents a generic object in the APIs.
 * Use for parameters like context, traits, and properties.
 */
export interface apiObject {
  [index: string]:
    | string
    | number
    | boolean
    | undefined
    | apiObject
    | Date
    | null
    | (string | number | boolean | apiObject | Date | null | undefined)[];
}

/**
 * Represents the integration options object.
 * Example usages:
 * integrationOptions { All: false, "Google Analytics": true, "Braze": true }
 * integrationOptions { All: true, "Chartbeat": false, "Customer.io": false }
 */
export interface integrationOptions {
  // Defaults to true.
  // If set to false, specific integration should be set to true to send the event.
  All?: boolean;
  // Destination name: true/false/integration specific information.
  [index: string]: boolean | apiObject | undefined;
}

export type IdentityOptions =
  { userId: string; anonymousId?: string } | { userId?: string; anonymousId: string };

export type IdentifyParams = {
  context?: apiObject;
  traits?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type PageParams = {
  name?: string;
  category?: string;
  context?: apiObject;
  properties?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type TrackParams = {
  event: string;
  context?: apiObject;
  properties?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type GroupParams = {
  groupId: string;
  context?: apiObject;
  traits?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type ScreenParams = {
  name: string;
  context?: apiObject;
  properties?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type AliasParams = {
  previousId: string;
  context?: apiObject;
  properties?: apiObject;
  integrations?: integrationOptions;
  timestamp?: Date;
  originalTimestamp?: Date | string;
  messageId?: string;
  _metadata?: apiObject;
} & IdentityOptions;

export type AnalyticsMessage =
  IdentifyParams | PageParams | TrackParams | GroupParams | ScreenParams | AliasParams;

/**
 * Represents the event passed to and returned by beforeEnqueue.
 */
export type BeforeEnqueueEvent = apiObject & {
  messageId: string;
  channel: string;
  context: apiObject;
  originalTimestamp: Date | string;
  _metadata: apiObject;
} & (
    | (IdentifyParams & { type: 'identify' })
    | (TrackParams & { type: 'track' })
    | (PageParams & { type: 'page' })
    | (ScreenParams & { type: 'screen' })
    | (GroupParams & { type: 'group' })
    | (AliasParams & { type: 'alias' })
  );

export type BeforeEnqueueCallback = (
  this: { readonly writeKey: string; readonly enable: boolean },
  event: BeforeEnqueueEvent,
) => BeforeEnqueueEvent | null;

export interface BatchPayload {
  batch: BeforeEnqueueEvent[];
  timestamp: Date;
  sentAt: Date;
}

export type FlushData = BatchPayload | Uint8Array;

/**
 * Represents the callback in the event APIs.
 */
export type apiCallback = (error?: AnalyticsError, data?: FlushData) => void;

export type FlushCallback = (error?: AnalyticsError, data?: FlushData) => void;

export type ErrorHandler = (error: AnalyticsError) => unknown;

interface ConstructorOptionsBase {
  flushAt?: number;
  flushInterval?: number;
  enable?: boolean;
  maxQueueSize?: number;
  maxInternalQueueSize?: number;
  logLevel?: LogLevel;
  path?: string;
  /**
   * Timeout of each HTTP attempt, in ms or as an `ms` string such as `'10s'`. Default 10000.
   * Each attempt is also bounded by the batch's remaining retry budget.
   */
  timeout?: number | string | false;
  /**
   * The longest flush() waits, in ms: one retry cycle of the current batch. Default 45000,
   * bounds 100–59000. A batch still failing then keeps retrying in the background.
   */
  flushTimeout?: number;
  axiosConfig?: AxiosRequestConfig;
  axiosInstance?: AxiosInstance;
  /** Retry settings of the SDK-owned retry loop. Values are clamped to SDK-owned bounds. */
  retryConfig?: RetryOptions;
  /** Shorthand for `retryConfig.maxRetries`; `retryConfig.maxRetries` wins when both are set. */
  retryCount?: number;
  errorHandler?: ErrorHandler;
  gzip?: boolean;
  /**
   * Called once per event, after enrichment and before queueing. Gets its own copy of
   * the event; return it (edited or not) to send it, or null to drop it.
   */
  beforeEnqueue?: BeforeEnqueueCallback;
  /**
   * What to do with the event when beforeEnqueue throws or returns an invalid event.
   * Defaults to 'send' (the original event). Use 'drop' when the hook redacts PII.
   */
  beforeEnqueueOnError?: BeforeEnqueueOnError;
}

/**
 * Represents the constructor options object.
 * Requires `dataPlaneUrl` (or the legacy `host` alias).
 * Example usage:
 * `{ dataPlaneUrl: "https://your-dataplane-url.example", flushAt: 20, flushInterval: 20000 }`
 */
export type constructorOptions =
  | (ConstructorOptionsBase & {
      dataPlaneUrl: string;
      host?: string;
    })
  | (ConstructorOptionsBase & {
      dataPlaneUrl?: string;
      host: string;
    });

export interface PersistenceQueueRedisOptions {
  port?: number;
  host?: string;
  db?: number;
  password?: string;
  [key: string]: unknown;
}

export interface PersistenceQueueJobOptions {
  /** HTTP attempts per job before it fails. Default 10. */
  maxAttempts?: number;
  /**
   * Milliseconds a job is kept, from when it is added, before it fails as expired. Waiting
   * for a 429 pause does not count an attempt, so this bounds a job's life. Default 24 h.
   */
  maxAge?: number;
}

export interface PersistenceQueueOptions {
  queueName?: string;
  prefix?: string;
  isMultiProcessor?: boolean;
  redisOpts: PersistenceQueueRedisOptions;
  jobOpts?: PersistenceQueueJobOptions;
}

export type PersistenceQueueCallback = (error?: Error | string) => void;

/** @internal */
export interface QueueItem {
  message: BeforeEnqueueEvent;
  callback: apiCallback;
}

/** @internal */
export interface SerializedPersistenceJobPayload {
  version: number;
  eventData: string;
}

/** @internal */
export interface PersistenceRequestPayload {
  auth?: {
    username: string;
    password?: string;
  };
  headers: Record<string, string>;
  timeout?: number;
  data: BatchPayload;
}

/** @internal */
export interface PersistenceJobData {
  jobId: string;
  description: string;
  request: PersistenceRequestPayload;
  attempts: number;
  /** When the job was first added, in epoch milliseconds. Absent on jobs from before v4. */
  enqueuedAt?: number;
  /** Retry metadata, set after the first failed attempt. Times are epoch milliseconds. */
  retry?: {
    firstAttemptAt: number;
    lastAttemptAt: number;
    reason: string;
    retryAt?: number;
    /** Includes request setup failures before transport dispatch. */
    failedRuns?: number;
    failure?: Pick<
      AnalyticsError,
      'statusCode' | 'statusText' | 'reason' | 'retryAfterMs' | 'code'
    >;
  };
}

/** @internal */
export interface BullJob {
  data?: Partial<SerializedPersistenceJobPayload>;
  remove(): Promise<void>;
}

/** @internal */
export type BullDoneCallback = (error?: Error | null, result?: unknown) => void;

/** @internal */
export interface BullQueue {
  isReady(): Promise<unknown>;
  getActive(): Promise<BullJob[]>;
  add(
    data: SerializedPersistenceJobPayload,
    options?: { lifo?: boolean; delay?: number },
  ): Promise<BullJob | unknown>;
  on(event: 'failed', listener: (job: BullJob, error: Error) => void): unknown;
  on(event: 'completed', listener: (job: BullJob, result?: unknown) => void): unknown;
  on(event: 'stalled', listener: (job: BullJob) => void): unknown;
  process(handler: (job: BullJob, done: BullDoneCallback) => void): void;
}

/** @internal */
export interface BullQueueOptions {
  redis: PersistenceQueueRedisOptions;
  prefix?: string;
}

/** @internal */
export type BullConstructor = new (queueName: string, options?: BullQueueOptions) => BullQueue;
