/**
 * Delivery classification and retry scheduling for the shared RudderStack `http-error-retry`
 * spec (queued profile). Classification is independent from scheduling: a response or
 * transport failure is first turned into a decision, and the retry loop then decides when,
 * and whether, to send the batch again.
 */

/** Retry settings a caller can pass as the `retryConfig` option. All durations are in ms. */
export interface RetryOptions {
  /** Retries after the first attempt. Default 3, bounds 0–10. */
  maxRetries?: number;
  /**
   * Maximum time, from a batch's first attempt, during which the SDK keeps retrying it in
   * the background. Default 300000 (5 minutes), bounds 100–600000.
   */
  maxElapsedRetryTime?: number;
  /** Delay before the first retry; later retries double it. Default 100, bounds 10–30000. */
  baseDelay?: number;
  /** Upper bound of the exponential backoff. Default 30000, bounds baseDelay–300000. */
  maxBackoffDelay?: number;
  /** Positive jitter added to each delay, as a ratio of it. Default 0.2, bounds 0–1. */
  jitterRatio?: number;
  /** Minimum delay after an HTTP 429 without a usable Retry-After. Default 30000, bounds 100–300000. */
  rateLimitFallbackDelay?: number;
}

/** @internal */
export interface RetryConfig {
  maxRetries: number;
  maxElapsedRetryTime: number;
  baseDelay: number;
  maxBackoffDelay: number;
  jitterRatio: number;
  rateLimitFallbackDelay: number;
}

/** @internal */
export const DEFAULT_RETRY_CONFIG: Readonly<RetryConfig> = Object.freeze({
  maxRetries: 3,
  maxElapsedRetryTime: 300_000,
  baseDelay: 100,
  maxBackoffDelay: 30_000,
  jitterRatio: 0.2,
  rateLimitFallbackDelay: 30_000,
});

/** @internal Default time flush() waits for the current batch: one retry cycle. */
export const DEFAULT_FLUSH_TIMEOUT = 45_000;
/** @internal flush() always returns in under a minute. */
export const MAX_FLUSH_TIMEOUT = 59_000;
/** @internal */
export const MIN_FLUSH_TIMEOUT = 100;
/** @internal Default per-attempt request timeout. */
export const DEFAULT_REQUEST_TIMEOUT = 10_000;
/** @internal */
export const MIN_REQUEST_TIMEOUT = 10;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

/**
 * Validate caller retry settings against SDK-owned bounds. Out-of-range numbers are clamped
 * and non-numbers fall back to the default, so no setting can disable the Retry-After floor,
 * terminal classification or the elapsed-time budget.
 *
 * @internal
 */
export function resolveRetryConfig(options?: RetryOptions, retryCount?: number): RetryConfig {
  const source: RetryOptions = options && typeof options === 'object' ? options : {};
  const defaults = DEFAULT_RETRY_CONFIG;
  const rawRetries = source.maxRetries ?? retryCount;
  const maxRetries = Math.floor(clamp(rawRetries, 0, 10, defaults.maxRetries));
  const baseDelay = clamp(source.baseDelay, 10, 30_000, defaults.baseDelay);
  return {
    maxRetries,
    maxElapsedRetryTime: clamp(
      source.maxElapsedRetryTime,
      100,
      600_000,
      defaults.maxElapsedRetryTime,
    ),
    baseDelay,
    maxBackoffDelay: clamp(
      source.maxBackoffDelay,
      baseDelay,
      300_000,
      Math.max(baseDelay, defaults.maxBackoffDelay),
    ),
    jitterRatio: clamp(source.jitterRatio, 0, 1, defaults.jitterRatio),
    rateLimitFallbackDelay: clamp(
      source.rateLimitFallbackDelay,
      100,
      300_000,
      defaults.rateLimitFallbackDelay,
    ),
  };
}

/** @internal */
export type DeliveryClassification = 'success' | 'retryable' | 'terminal';

/** @internal */
export interface DeliveryDecision {
  classification: DeliveryClassification;
  /** Spec reason: `server-503`, `client-timeout`, `invalid-write-key`, ... */
  reason?: string;
  statusCode?: number;
  retryAfterMs?: number;
}

/** @internal Known terminal statuses: retrying the unchanged payload cannot succeed. */
export const TERMINAL_STATUS_REASONS: Readonly<Record<number, string>> = Object.freeze({
  400: 'bad-request',
  401: 'invalid-write-key',
  403: 'forbidden',
  404: 'not-found',
  413: 'payload-too-large',
  415: 'unsupported-media-type',
  422: 'unprocessable-payload',
});

/**
 * Parse a delay-seconds `Retry-After` value into milliseconds. HTTP-date and any other
 * value are unsupported in V1 and return undefined, so the caller falls back to backoff.
 *
 * @internal
 */
export function parseRetryAfter(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, raw * 1000)
      : undefined;
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Number(trimmed) * 1000);
}

/** Read one header from Axios headers, a plain object, or a fetch Headers object. @internal */
export function readHeader(headers: unknown, name: string): unknown {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const { get } = headers as { get?: unknown };
  if (typeof get === 'function') {
    try {
      const value: unknown = (get as (header: string) => unknown).call(headers, name);
      if (value !== undefined && value !== null) {
        return value;
      }
    } catch {
      // Fall back to the own properties below.
    }
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

/**
 * Classify a final HTTP status and its headers. 2xx succeeds; known terminal 4xx and
 * unfollowed 1xx/3xx responses are terminal; 429, other 4xx and all 5xx are retryable.
 *
 * @internal
 */
export function classifyResponse(statusCode: number, headers?: unknown): DeliveryDecision {
  if (statusCode >= 200 && statusCode < 300) {
    return { classification: 'success', statusCode };
  }
  const terminalReason = TERMINAL_STATUS_REASONS[statusCode];
  if (terminalReason) {
    return { classification: 'terminal', reason: terminalReason, statusCode };
  }
  if (statusCode >= 400 && statusCode < 600) {
    return {
      classification: 'retryable',
      reason: `server-${statusCode}`,
      statusCode,
      retryAfterMs: parseRetryAfter(readHeader(headers, 'retry-after')),
    };
  }
  return { classification: 'terminal', reason: 'protocol-incompatible', statusCode };
}

const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);

/**
 * Classify a failure that produced no HTTP response.
 *
 * @internal
 */
export function classifyTransportError(error: unknown, timedOut: boolean): DeliveryDecision {
  const { code, isAxiosError } = (error ?? {}) as { code?: unknown; isAxiosError?: unknown };
  if (timedOut || (typeof code === 'string' && TIMEOUT_CODES.has(code))) {
    return { classification: 'retryable', reason: 'client-timeout' };
  }
  if (code === 'ERR_CANCELED') {
    // Cancelled by the caller's own interceptor or adapter, not by the SDK's deadline.
    return { classification: 'terminal', reason: 'caller-cancelled' };
  }
  if (isAxiosError === true || typeof code === 'string') {
    return { classification: 'retryable', reason: 'client-network' };
  }
  return { classification: 'retryable', reason: 'client-unknown' };
}

/**
 * Select the next retry delay: exponential backoff with a zero-based retry index, raised
 * to `Retry-After` (or the 429 fallback), then extended by positive jitter.
 *
 * @internal
 */
export function computeRetryDelay(
  config: RetryConfig,
  retryIndex: number,
  decision: Pick<DeliveryDecision, 'statusCode' | 'retryAfterMs'>,
  jitterUnit: number,
): number {
  const exponent = Math.min(Math.max(0, Math.floor(retryIndex)), 30);
  const backoff = Math.min(config.maxBackoffDelay, config.baseDelay * 2 ** exponent);
  let floor = backoff;
  if (decision.retryAfterMs !== undefined) {
    floor = Math.max(backoff, decision.retryAfterMs);
  } else if (decision.statusCode === 429) {
    floor = Math.max(backoff, config.rateLimitFallbackDelay);
  }
  const unit = Number.isFinite(jitterUnit) ? Math.max(0, Math.min(1, jitterUnit)) : 0;
  return floor + floor * config.jitterRatio * unit;
}

/** @internal */
export const RETRY_HEADERS = Object.freeze({
  attempt: 'Rsa-Retry-Attempt',
  sinceLast: 'Rsa-Since-Last-Attempt',
  sinceFirst: 'Rsa-Since-First-Attempt',
  reason: 'Rsa-Retry-Reason',
});

/**
 * Retry metadata headers for a retry attempt. The first attempt (retry 0) has none.
 *
 * @internal
 */
export function buildRetryHeaders(
  retryAttempt: number,
  sinceLastAttemptMs: number,
  sinceFirstAttemptMs: number,
  reason: string,
): Record<string, string> {
  if (retryAttempt <= 0) {
    return {};
  }
  return {
    [RETRY_HEADERS.attempt]: String(Math.floor(retryAttempt)),
    [RETRY_HEADERS.sinceLast]: String(Math.max(0, Math.round(sinceLastAttemptMs))),
    [RETRY_HEADERS.sinceFirst]: String(Math.max(0, Math.round(sinceFirstAttemptMs))),
    [RETRY_HEADERS.reason]: reason,
  };
}

/**
 * Rate-limit cooldowns by delivery scope (data plane URL plus write key). Deadlines use
 * the monotonic clock of the process.
 *
 * @internal
 */
export class CooldownRegistry {
  private readonly until = new Map<string, number>();

  pause(scope: string, untilMs: number): void {
    const current = this.until.get(scope);
    if (current === undefined || untilMs > current) {
      this.until.set(scope, untilMs);
    }
  }

  remaining(scope: string, nowMs: number): number {
    const until = this.until.get(scope);
    if (until === undefined) {
      return 0;
    }
    if (nowMs >= until) {
      this.until.delete(scope);
      return 0;
    }
    return until - nowMs;
  }

  clear(): void {
    this.until.clear();
  }
}

const REGISTRY_KEY = Symbol.for('@rudderstack/rudder-sdk-node/cooldown-registry');

/**
 * One registry per process, shared by every client and by both the ESM and CommonJS
 * builds, so a 429 on one client pauses all clients that send to the same scope.
 *
 * @internal
 */
export function sharedCooldownRegistry(): CooldownRegistry {
  const holder = globalThis as unknown as Record<symbol, CooldownRegistry | undefined>;
  const existing = holder[REGISTRY_KEY];
  if (existing && typeof existing.pause === 'function') {
    return existing;
  }
  const registry = new CooldownRegistry();
  Object.defineProperty(holder, REGISTRY_KEY, { value: registry, configurable: true });
  return registry;
}

// Node runs a timer longer than this after 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A setTimeout delay Node honours: at most about 24.8 days. A longer wait sleeps in steps,
 * and every caller rechecks its deadline or cooldown after waking.
 *
 * @internal
 */
export function timerDelay(ms: number): number {
  return Math.min(MAX_TIMER_MS, Math.max(0, ms));
}

/** How a failed delivery ended. */
export type DeliveryOutcome = 'terminal' | 'retry-exhausted' | 'retrying';

/** The fields of a `DeliveryError`, as passed to its constructor. */
export interface DeliveryErrorDetails {
  outcome: DeliveryOutcome;
  failureReason: string;
  attempts: number;
  statusCode?: number;
  statusText?: string;
  reason?: string;
  retryAfterMs?: number;
  code?: string;
  cause?: unknown;
}

/**
 * The error passed to event callbacks, `errorHandler` and the `flush()` callback when a
 * batch is not delivered.
 */
export class DeliveryError extends Error {
  /**
   * `terminal`: the server rejected the batch and it is not retried. `retry-exhausted`: the
   * retry budget ran out. `retrying`: flush() stopped waiting while the SDK keeps retrying
   * the batch in the background; a final outcome follows.
   */
  readonly outcome: DeliveryOutcome;
  /**
   * `false` for a `retrying` notification: the batch is still being retried, so do not
   * resend its events. `true` when delivery has ended and no further callback follows.
   */
  readonly final: boolean;
  /** The spec reason of the last attempt, for example `invalid-write-key` or `server-503`. */
  readonly failureReason: string;
  /** HTTP attempts made for the batch. */
  readonly attempts: number;
  /** HTTP status code of the last attempt, when the server responded. */
  readonly statusCode?: number;
  /** HTTP status text of the last attempt, when the server responded. */
  readonly statusText?: string;
  /** The reason given by the server in the response body, when it gave one. */
  readonly reason?: string;
  /** The server's `Retry-After` delay, in milliseconds, when it sent one. */
  readonly retryAfterMs?: number;
  /** The transport error code, for example `ECONNREFUSED`, when there was no response. */
  readonly code?: string;

  constructor(details: DeliveryErrorDetails) {
    super(
      describeDelivery(details),
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.name = 'DeliveryError';
    this.outcome = details.outcome;
    this.final = details.outcome !== 'retrying';
    this.failureReason = details.failureReason;
    this.attempts = details.attempts;
    if (details.statusCode !== undefined) this.statusCode = details.statusCode;
    if (details.statusText) this.statusText = details.statusText;
    if (details.reason) this.reason = details.reason;
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
    if (details.code) this.code = details.code;
  }
}

function describeDelivery(details: DeliveryErrorDetails): string {
  const prefix = {
    terminal: 'RudderStack rejected the batch',
    'retry-exhausted': `RudderStack delivery failed after ${details.attempts} attempt(s)`,
    retrying: `RudderStack delivery is still retrying after ${details.attempts} attempt(s)`,
  }[details.outcome];
  let cause: string;
  if (details.statusCode !== undefined) {
    cause = `HTTP ${details.statusCode}${details.statusText ? ` ${details.statusText}` : ''}`;
    if (details.reason) cause += `: ${details.reason}`;
  } else {
    const transportMessage = (details.cause as { message?: unknown } | undefined)?.message;
    cause = [details.code, typeof transportMessage === 'string' ? transportMessage : undefined]
      .filter(Boolean)
      .join(': ');
  }
  return `${prefix} (${details.failureReason})${cause ? `: ${cause}` : ''}`;
}

const MAX_REASON_LENGTH = 1024;

/**
 * Extract the server's reason from a response body: `error`, `message` or `reason` from a
 * JSON body, or the plain text, trimmed and truncated.
 *
 * @internal
 */
export function extractServerReason(body: string): string | undefined {
  const text = body.trim();
  if (!text) {
    return undefined;
  }
  let reason: unknown = text;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const candidate = parsed.error ?? parsed.message ?? parsed.reason;
      if (typeof candidate === 'string') {
        reason = candidate;
      } else if (candidate && typeof candidate === 'object') {
        const nested = (candidate as Record<string, unknown>).message;
        reason = typeof nested === 'string' ? nested : JSON.stringify(candidate);
      }
    } catch {
      // Not JSON: keep the text.
    }
  }
  const value = String(reason).trim();
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}
