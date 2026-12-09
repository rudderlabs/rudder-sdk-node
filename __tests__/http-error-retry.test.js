/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
/**
 * Conformance and fake-data-plane tests for the shared `http-error-retry` spec, queued
 * profile. `fixtures/http-error-retry/conformance.json` is a copy of
 * rudderlabs/rudder-specs `sdk-architecture/sdks/llds/http-error-retry/fixtures/conformance.json`
 * at commit f1c7fceed69aaeda7f659a792b6f6981ce4e44cb. Every fixture that applies to the
 * queued profile has a test below; the others are listed as scope exceptions. For 401,
 * Node covers terminal classification and error reporting. The cross-batch pause and
 * resume behavior is still awaiting the spec's auth/config product decision.
 */
const { default: test } = require('ava');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { setTimeout: delay, setImmediate: nextTurn } = require('node:timers/promises');
const Sinon = require('sinon');
const Analytics = require('../dist/cjs/index');

const fixtures = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/http-error-retry/conformance.json'), 'utf8'),
);
const fixture = (id) => {
  const found = fixtures.fixtures.find((entry) => entry.id === id);
  if (!found) throw new Error(`unknown fixture ${id}`);
  return found;
};

// Internal helpers are loaded lazily, so the behavior tests also run against a build
// that does not have them.
const internals = () => require('../dist/cjs/retry.js');

let writeKeyCounter = 0;
// Each test gets its own write key, so 429 cooldown scopes never overlap.
const nextWriteKey = () => {
  writeKeyCounter += 1;
  return `retry-wk-${process.pid}-${writeKeyCounter}`;
};

async function dataPlane(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body;
      try {
        const text = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
        body = raw.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      const entry = { at: performance.now(), headers: req.headers, body, raw, url: req.url };
      requests.push(entry);
      handler(req, res, requests.length, entry);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.teardown(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, server };
}

function respond(res, status, headers = {}, body = '') {
  res.writeHead(status, headers).end(body);
}

function makeClient(t, url, options = {}) {
  const { writeKey = nextWriteKey(), retryConfig, ...rest } = options;
  const client = new Analytics(writeKey, {
    dataPlaneUrl: url,
    logLevel: 'none',
    gzip: false,
    flushInterval: 60_000,
    retryConfig: { baseDelay: 10, jitterRatio: 0, ...retryConfig },
    ...rest,
  });
  client.flushed = true;
  t.teardown(() => {
    clearTimeout(client.timer);
    clearTimeout(client.flushTimer);
  });
  return client;
}

/** Replace the retry clock: sleeps return at once and move a fake monotonic clock. */
function fakeTiming(client, { lateBy = 0, onSleep } = {}) {
  const timing = {
    current: 1_000_000,
    sleeps: [],
    now: () => timing.current,
    random: () => 0,
    sleep: async (ms) => {
      timing.sleeps.push(ms);
      timing.current += ms + lateBy;
      if (onSleep) await onSleep(ms, timing);
    },
  };
  client.retryTiming = timing;
  return timing;
}

/**
 * Track one event and record every call of its callback. `first` resolves with the first
 * error, `final` with the error of the final outcome (undefined on success).
 */
function trackEvent(client, properties = {}) {
  const calls = [];
  let resolveFirst;
  let resolveFinal;
  const first = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const final = new Promise((resolve) => {
    resolveFinal = resolve;
  });
  client.track({ userId: 'user-1', event: 'Retry Test', properties }, (error, data) => {
    calls.push({ error, data });
    resolveFirst(error);
    if (!error || error.final !== false) resolveFinal(error);
  });
  return { calls, first, final };
}

const flush = (client) =>
  new Promise((resolve) => {
    client.flush((error, data) => resolve({ error, data }));
  });

const RETRY_HEADER_NAMES = [
  'rsa-retry-attempt',
  'rsa-since-last-attempt',
  'rsa-since-first-attempt',
  'rsa-retry-reason',
];
const hasNoRetryHeaders = (request) =>
  RETRY_HEADER_NAMES.every((name) => request.headers[name] === undefined);

// ---------------------------------------------------------------------------------------
// Fixture coverage
// ---------------------------------------------------------------------------------------

// Fixtures for other runtime profiles. Node is a server async/in-memory queue SDK.
const SCOPE_EXCEPTIONS = {
  no_queue_http_429_no_retry_after: 'no-queue profile only',
  no_queue_http_429_retry_after_seconds: 'no-queue profile only',
  no_queue_http_429_retry_after_http_date_unsupported: 'no-queue profile only',
  no_queue_http_429_retry_after_invalid: 'no-queue profile only',
  no_queue_stalled_request_exhausts_elapsed_budget:
    'no-queue profile only; the queued equivalent is "elapsed budget ends a stalled request"',
  no_queue_retry_wakeup_after_deadline:
    'no-queue profile only; the queued equivalent is "a late wakeup starts no attempt"',
  no_queue_response_at_deadline_is_classified:
    'no-queue profile only; the queued equivalent is "a response is classified from its status"',
  no_queue_body_read_failure_keeps_status_classification:
    'no-queue profile only; the queued equivalent is "a stalled 401 body stays terminal"',
  async_retry_delay_exceeds_elapsed_budget:
    'async no-queue profile only; the queued equivalent is "a retry that cannot fit"',
  sync_retry_after_exceeds_blocking_cap: 'sync no-queue profile only (no blocking cap)',
  native_cooloff_does_not_replace_429_cooldown: 'mobile/native durable queues only',
  optional_http_511_terminal_network_auth:
    'optional (minimum: false); Node keeps 511 retryable under the all-5xx rule',
};

const COVERED = new Set();
const covers = (...ids) => ids.forEach((id) => COVERED.add(id));

test('every queued-profile fixture has a test or a documented scope exception', (t) => {
  const missing = fixtures.fixtures
    .map((entry) => entry.id)
    .filter((id) => !COVERED.has(id) && !SCOPE_EXCEPTIONS[id]);
  t.deepEqual(missing, []);
  for (const id of Object.keys(SCOPE_EXCEPTIONS)) t.false(COVERED.has(id), id);
});

// ---------------------------------------------------------------------------------------
// Classification fixtures: a response classified directly, then over the wire
// ---------------------------------------------------------------------------------------

const RESPONSE_FIXTURES = [
  'http_200_success',
  'http_301_final_terminal_redirect',
  'http_400_terminal_bad_request',
  'http_401_terminal_invalid_write_key',
  'http_403_terminal_forbidden',
  'http_404_terminal_config',
  'http_413_multi_event_batch_split_or_drop',
  'http_413_single_event_terminal',
  'http_415_terminal_unsupported_media_type',
  'http_422_terminal_unprocessable',
  'http_429_no_retry_after',
  'http_429_retry_after_seconds',
  'http_429_retry_after_http_date_unsupported',
  'http_429_retry_after_invalid',
  'http_500_retryable',
  'http_502_retryable',
  'http_503_retryable',
  'http_503_retry_after_seconds',
  'http_504_retryable',
  'optional_http_408_retryable',
  'optional_http_501_retryable_bounded',
];
covers(...RESPONSE_FIXTURES);

for (const id of RESPONSE_FIXTURES) {
  test(`fixture ${id}: classification and delay floor`, (t) => {
    const { classifyResponse, computeRetryDelay, resolveRetryConfig } = internals();
    const { input, expected } = fixture(id);
    const decision = classifyResponse(input.delivery.status, input.delivery.headers);
    t.is(decision.classification, expected.classification);
    if (expected.reason) t.is(decision.reason, expected.reason);
    if ('retryAfterMs' in expected) t.is(decision.retryAfterMs ?? null, expected.retryAfterMs);
    if (expected.delayFloorMs !== undefined) {
      const profile = { ...fixtures.defaults, ...input.profile };
      const config = resolveRetryConfig({
        baseDelay: profile.clientBackoffMs,
        maxBackoffDelay: 300_000,
        rateLimitFallbackDelay: profile.rateLimitFallbackMs,
        jitterRatio: 0,
      });
      t.is(computeRetryDelay(config, 0, decision, 0), expected.delayFloorMs);
    }
  });
}

const TERMINAL_STATUSES = [
  [301, 'http_301_final_terminal_redirect', 'protocol-incompatible'],
  [400, 'http_400_terminal_bad_request', 'bad-request'],
  [401, 'http_401_terminal_invalid_write_key', 'invalid-write-key'],
  [403, 'http_403_terminal_forbidden', 'forbidden'],
  [404, 'http_404_terminal_config', 'not-found'],
  [413, 'http_413_single_event_terminal', 'payload-too-large'],
  [415, 'http_415_terminal_unsupported_media_type', 'unsupported-media-type'],
  [422, 'http_422_terminal_unprocessable', 'unprocessable-payload'],
];
covers('integration_terminal_4xx_no_retry', 'queued_terminal_drops_or_pauses');

for (const [status, id, reason] of TERMINAL_STATUSES) {
  test(`fake data plane: ${status} is terminal, sent once, and reports the server's details (${id})`, async (t) => {
    const plane = await dataPlane(t, (req, res) =>
      respond(
        res,
        status,
        { 'Content-Type': 'application/json', Location: '/elsewhere' },
        JSON.stringify({ error: `rejected with ${status}` }),
      ),
    );
    const errorHandler = Sinon.spy();
    const client = makeClient(t, plane.url, { errorHandler, axiosConfig: { maxRedirects: 0 } });
    const event = trackEvent(client);
    const flushed = await flush(client);
    const error = await event.first;
    await nextTurn();

    t.is(plane.requests.length, 1, 'a terminal status is never retried');
    t.true(hasNoRetryHeaders(plane.requests[0]));
    t.is(event.calls.length, 1);
    t.is(error.name, 'DeliveryError');
    t.is(error.outcome, 'terminal');
    t.is(error.failureReason, reason);
    t.is(error.statusCode, status);
    t.is(error.statusText, http.STATUS_CODES[status]);
    t.is(error.reason, `rejected with ${status}`);
    t.is(error.attempts, 1);
    t.true(error.message.includes(`HTTP ${status}`));
    t.true(error.message.includes(`rejected with ${status}`));
    t.true(errorHandler.calledOnceWithExactly(error));
    t.is(flushed.error, error, 'flush(callback) gets the failure');
    t.is(client.queue.length, 0, 'the unchanged payload is not requeued');
  });
}

test('fake data plane: 413 on a multi-event batch is terminal for the whole batch (http_413_multi_event_batch_split_or_drop)', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 413, {}, 'too large'));
  const client = makeClient(t, plane.url, { flushAt: 10 });
  const events = [trackEvent(client), trackEvent(client), trackEvent(client)];
  await flush(client);
  const errors = await Promise.all(events.map((event) => event.first));
  t.is(plane.requests.length, 1);
  t.is(plane.requests[0].body.batch.length, 3);
  for (const error of errors) {
    t.is(error.failureReason, 'payload-too-large');
    t.is(error, errors[0]);
  }
});

const RETRYABLE_STATUSES = [
  [408, 'optional_http_408_retryable'],
  [418, 'unknown 4xx'],
  [429, 'http_429_no_retry_after'],
  [500, 'http_500_retryable'],
  [501, 'optional_http_501_retryable_bounded'],
  [502, 'http_502_retryable'],
  [503, 'http_503_retryable'],
  [504, 'http_504_retryable'],
  [507, 'other 5xx'],
  [511, 'other 5xx'],
];
covers('queued_retryable_requeues', 'queued_success_removes_batch');

for (const [status, id] of RETRYABLE_STATUSES) {
  test(`fake data plane: ${status} is retried with reason server-${status} (${id})`, async (t) => {
    const plane = await dataPlane(t, (req, res, count) =>
      respond(res, count === 1 ? status : 200, status === 429 ? { 'Retry-After': '0' } : {}),
    );
    const client = makeClient(t, plane.url, { retryConfig: { rateLimitFallbackDelay: 100 } });
    const event = trackEvent(client);
    const flushed = await flush(client);
    t.is(await event.first, undefined);
    t.is(plane.requests.length, 2);
    t.true(hasNoRetryHeaders(plane.requests[0]));
    t.is(plane.requests[1].headers['rsa-retry-attempt'], '1');
    t.is(plane.requests[1].headers['rsa-retry-reason'], `server-${status}`);
    t.is(flushed.error, undefined);
    t.is(client.queue.length, 0, 'a delivered batch leaves the queue');
    t.is(event.calls.length, 1);
  });
}

// ---------------------------------------------------------------------------------------
// Transport failures
// ---------------------------------------------------------------------------------------

covers('transport_no_response_retryable', 'timeout_retryable', 'caller_cancellation_terminal');

test('fixture transport_no_response_retryable: a dropped connection retries as client-network', async (t) => {
  const { classifyTransportError } = internals();
  t.deepEqual(classifyTransportError({ isAxiosError: true, code: 'ECONNRESET' }, false), {
    classification: 'retryable',
    reason: 'client-network',
  });
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) {
      req.socket.destroy();
      return;
    }
    respond(res, 200);
  });
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.is(plane.requests.length, 2);
  t.is(plane.requests[1].headers['rsa-retry-reason'], 'client-network');
});

test('fixture timeout_retryable: a request timeout retries as client-timeout', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) return; // never answer the first request
    respond(res, 200);
  });
  const client = makeClient(t, plane.url, { timeout: 100 });
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.is(plane.requests.length, 2);
  t.is(plane.requests[1].headers['rsa-retry-reason'], 'client-timeout');
});

test('fixture caller_cancellation_terminal: a request cancelled by the caller is not retried', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const axios = require('axios');
  const instance = axios.create();
  instance.interceptors.request.use(() => {
    throw new axios.CanceledError('cancelled by the app');
  });
  const client = makeClient(t, plane.url, { axiosInstance: instance });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.is(plane.requests.length, 0);
  t.is(error.outcome, 'terminal');
  t.is(error.failureReason, 'caller-cancelled');
  t.is(error.attempts, 0);
});

// ---------------------------------------------------------------------------------------
// Retry-After, 429 cooldown and backoff
// ---------------------------------------------------------------------------------------

covers('integration_429_retry_after_then_200');

test('fixture integration_429_retry_after_then_200: waits at least Retry-After before the retry', async (t) => {
  const plane = await dataPlane(t, (req, res, count) =>
    respond(res, count === 1 ? 429 : 200, count === 1 ? { 'Retry-After': '2' } : {}),
  );
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.is(plane.requests.length, 2);
  t.true(plane.requests[1].at - plane.requests[0].at >= 2000);
  t.true(hasNoRetryHeaders(plane.requests[0]));
  t.is(plane.requests[1].headers['rsa-retry-attempt'], '1');
  t.is(plane.requests[1].headers['rsa-retry-reason'], 'server-429');
});

test('429 sets the scope cooldown from Retry-After, the fallback, or an unsupported value', async (t) => {
  for (const [header, expectedDelay] of [
    ['120', 120_000],
    [undefined, 30_000],
    ['Mon, 08 Jun 2026 10:02:00 GMT', 30_000],
    ['later-ish', 30_000],
  ]) {
    const plane = await dataPlane(t, (req, res, count) =>
      respond(res, count === 1 ? 429 : 200, header && count === 1 ? { 'Retry-After': header } : {}),
    );
    const client = makeClient(t, plane.url, {
      retryConfig: { maxElapsedRetryTime: 600_000, rateLimitFallbackDelay: 30_000 },
    });
    const timing = fakeTiming(client);
    let cooldownDuringSleep;
    timing.sleep = async (ms) => {
      timing.sleeps.push(ms);
      if (cooldownDuringSleep === undefined) {
        cooldownDuringSleep = client.cooldowns.remaining(client.cooldownScope, timing.current);
      }
      timing.current += ms;
    };
    const event = trackEvent(client);
    await flush(client);
    t.is(await event.first, undefined, `Retry-After ${header}`);
    t.is(cooldownDuringSleep, expectedDelay, `cooldown for Retry-After ${header}`);
    t.is(timing.sleeps[0], expectedDelay, 'the retry waits the same delay');
    t.is(plane.requests[1].headers['rsa-retry-attempt'], '1', 'one real attempt before');
  }
});

test('503 with Retry-After is a delay floor without a scope cooldown (http_503_retry_after_seconds)', async (t) => {
  const plane = await dataPlane(t, (req, res, count) =>
    respond(res, count === 1 ? 503 : 200, count === 1 ? { 'Retry-After': '120' } : {}),
  );
  const client = makeClient(t, plane.url, { retryConfig: { maxElapsedRetryTime: 600_000 } });
  const timing = fakeTiming(client);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.deepEqual(timing.sleeps, [120_000]);
  t.is(client.cooldowns.remaining(client.cooldownScope, 0), 0);
});

covers('retry_delay_uses_bounded_exponential_profile');

test('fixture retry_delay_uses_bounded_exponential_profile: delay doubles from a zero-based index', (t) => {
  const { computeRetryDelay, resolveRetryConfig } = internals();
  const {
    input: { state, profile },
    expected,
  } = fixture('retry_delay_uses_bounded_exponential_profile');
  const config = resolveRetryConfig({
    baseDelay: profile.baseDelayMs,
    maxBackoffDelay: profile.maxBackoffMs,
    jitterRatio: 0,
  });
  t.is(computeRetryDelay(config, state.retryAttemptIndex, {}, 0), expected.delayFloorMs);
  t.is(computeRetryDelay(config, 0, {}, 0), profile.baseDelayMs);
  t.is(computeRetryDelay(config, 10, {}, 0), profile.maxBackoffMs, 'bounded by maxBackoffDelay');
  // Jitter only adds: never below the floor, at most jitterRatio above it.
  const jittered = resolveRetryConfig({ baseDelay: 1000, jitterRatio: 0.5 });
  t.is(computeRetryDelay(jittered, 0, {}, 1), 1500);
  t.is(computeRetryDelay(jittered, 0, { retryAfterMs: 4000 }, 0), 4000);
  t.is(computeRetryDelay(jittered, 0, { retryAfterMs: 4000 }, 1), 6000);
});

test('retries follow exponential backoff and stop after maxRetries', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503, {}, 'still down'));
  const client = makeClient(t, plane.url, { retryConfig: { baseDelay: 100 } });
  const timing = fakeTiming(client);
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.deepEqual(timing.sleeps, [100, 200, 400]);
  t.is(plane.requests.length, 4, 'the default is 3 retries');
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.attempts, 4);
  t.is(error.statusCode, 503);
  t.is(error.reason, 'still down');
  t.is(event.calls.length, 1);
});

test('retryCount stays a shorthand for retryConfig.maxRetries, and 0 disables retries', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503));
  const client = makeClient(t, plane.url, { retryCount: 0 });
  const event = trackEvent(client);
  await flush(client);
  t.is((await event.first).attempts, 1);
  t.is(plane.requests.length, 1);
  t.is(makeClient(t, plane.url, { retryCount: 5 }).retryConfig.maxRetries, 5);
  t.is(
    makeClient(t, plane.url, { retryCount: 5, retryConfig: { maxRetries: 2 } }).retryConfig
      .maxRetries,
    2,
  );
});

// ---------------------------------------------------------------------------------------
// Cooldown deferral and scope sharing
// ---------------------------------------------------------------------------------------

covers(
  'queued_cooldown_deferral_does_not_increment_attempt',
  'queued_cooldown_ttl_continues_event_age',
);

test('fixture queued_cooldown_deferral_does_not_increment_attempt: a 429 pauses other clients of the same scope without counting attempts', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res, count) =>
    respond(res, count === 1 ? 429 : 200, count === 1 ? { 'Retry-After': '1' } : {}),
  );
  const first = makeClient(t, plane.url, { writeKey });
  const second = makeClient(t, plane.url, { writeKey, path: '/v1/other' });
  const firstEvent = trackEvent(first);
  const firstFlush = flush(first);
  // Wait for the 429 to arrive, then send a fresh batch on the same scope.
  while (plane.requests.length === 0) await delay(5);
  await delay(50);
  const secondEvent = trackEvent(second);
  await Promise.all([firstFlush, flush(second)]);
  t.is(await firstEvent.first, undefined);
  t.is(await secondEvent.first, undefined);

  t.is(plane.requests.length, 3);
  const [rateLimited, ...later] = plane.requests;
  for (const request of later) {
    t.true(request.at - rateLimited.at >= 1000, 'no request is sent while the scope cools down');
  }
  const fresh = later.find((request) => request.url === '/v1/other');
  const retried = later.find((request) => request.url === '/v1/batch');
  t.true(hasNoRetryHeaders(fresh), 'a deferred fresh batch made no attempt');
  t.is(retried.headers['rsa-retry-attempt'], '1');
});

test('fixture queued_cooldown_ttl_continues_event_age: elapsed budget keeps running during a cooldown', async (t) => {
  // The batch makes one real attempt, then another client pauses the scope past its budget.
  const plane = await dataPlane(t, (req, res) => respond(res, 503));
  const client = makeClient(t, plane.url, {
    retryConfig: { baseDelay: 100, maxElapsedRetryTime: 5000 },
  });
  const timing = fakeTiming(client, {
    onSleep: (ms, clock) => {
      if (clock.sleeps.length === 1) {
        client.cooldowns.pause(client.cooldownScope, clock.current + 60_000);
      }
    },
  });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.is(plane.requests.length, 1, 'no attempt after the budget');
  t.deepEqual(timing.sleeps, [100], 'it does not sleep through a cooldown past its deadline');
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.attempts, 1, 'the cooldown wait counted no attempt');
  t.is(error.failureReason, 'server-503');
  t.true(client.cooldowns.remaining(client.cooldownScope, timing.current) > 0, 'cooldown kept');
});

test('a fresh batch waits out a cooldown, and wakes to recheck an extended cooldown', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const client = makeClient(t, plane.url);
  const timing = fakeTiming(client, {
    onSleep: (ms, clock) => {
      if (clock.sleeps.length === 1) {
        // Another client extended the cooldown while this batch slept.
        client.cooldowns.pause(client.cooldownScope, clock.current + 700);
      }
    },
  });
  client.cooldowns.pause(client.cooldownScope, timing.current + 500);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.deepEqual(timing.sleeps, [500, 700]);
  t.is(plane.requests.length, 1);
  t.true(hasNoRetryHeaders(plane.requests[0]));
});

test('a new 429 pause drops expired cooldowns of other scopes', (t) => {
  const { CooldownRegistry } = internals();
  const registry = new CooldownRegistry();
  registry.pause('retired', 100, 0);
  registry.pause('active', 500, 0);
  registry.pause('current', 900, 200);
  t.deepEqual([...registry.until.keys()].sort(), ['active', 'current']);
  t.is(registry.remaining('active', 200), 300);
});

test('concurrent clients keep their own deadlines and retry state, and share only the 429 pause', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) => {
    if (req.url === '/short') return respond(res, 503);
    return respond(res, 200);
  });
  const shortBudget = makeClient(t, plane.url, {
    writeKey,
    path: '/short',
    retryConfig: { baseDelay: 50, maxRetries: 10, maxElapsedRetryTime: 120 },
  });
  const longBudget = makeClient(t, plane.url, { writeKey, path: '/long' });
  const failing = trackEvent(shortBudget);
  const healthy = trackEvent(longBudget);
  await Promise.all([flush(shortBudget), flush(longBudget)]);
  const error = await failing.first;
  t.is(error.outcome, 'retry-exhausted');
  t.is(await healthy.first, undefined);
  const long = plane.requests.filter((request) => request.url === '/long');
  t.is(long.length, 1);
  t.true(hasNoRetryHeaders(long[0]), 'retry state is not shared');
  t.is(shortBudget.cooldowns, longBudget.cooldowns, 'one cooldown registry per process');
  t.is(shortBudget.cooldownScope, longBudget.cooldownScope);
});

// ---------------------------------------------------------------------------------------
// Retry metadata headers and event identity
// ---------------------------------------------------------------------------------------

covers(
  'first_attempt_has_no_retry_headers',
  'retry_attempt_has_retry_headers',
  'retry_metadata_independent_from_payload_sent_at',
  'retry_preserves_message_id',
);

test('fixtures retry_attempt_has_retry_headers and retry_metadata_independent_from_payload_sent_at: headers come from retry metadata', async (t) => {
  const { buildRetryHeaders } = internals();
  const {
    input: { state },
    expected,
  } = fixture('retry_attempt_has_retry_headers');
  t.deepEqual(
    buildRetryHeaders(
      state.attempt,
      state.sinceLastAttemptMs,
      state.sinceFirstAttemptMs,
      state.reason,
    ),
    expected.retryHeaders,
  );
  t.deepEqual(buildRetryHeaders(0, 0, 0, 'server-500'), {}, 'first_attempt_has_no_retry_headers');

  const plane = await dataPlane(t, (req, res, count) => respond(res, count < 3 ? 500 : 200));
  const client = makeClient(t, plane.url, { retryConfig: { baseDelay: 1000 } });
  fakeTiming(client);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  const [first, second, third] = plane.requests;
  t.true(hasNoRetryHeaders(first));
  t.like(second.headers, {
    'rsa-retry-attempt': '1',
    'rsa-since-last-attempt': '1000',
    'rsa-since-first-attempt': '1000',
    'rsa-retry-reason': 'server-500',
  });
  t.like(third.headers, {
    'rsa-retry-attempt': '2',
    'rsa-since-last-attempt': '2000',
    'rsa-since-first-attempt': '3000',
    'rsa-retry-reason': 'server-500',
  });
  // The payload's sentAt is set once per batch and is not used for retry timing.
  t.is(first.body.sentAt, third.body.sentAt);
});

test('fixture retry_preserves_message_id: every retry sends the same messageId', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => respond(res, count < 3 ? 503 : 200));
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  const ids = plane.requests.map((request) => request.body.batch[0].messageId);
  t.is(ids.length, 3);
  t.truthy(ids[0]);
  t.true(ids.every((id) => id === ids[0]));
});

covers('non_durable_restart_resets_retry_state');

test('fixture non_durable_restart_resets_retry_state: a new client starts without retry state', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res, count) => respond(res, count === 1 ? 503 : 200));
  const before = makeClient(t, plane.url, { writeKey, retryCount: 0 });
  const failed = trackEvent(before);
  await flush(before);
  t.is((await failed.first).attempts, 1);
  const after = makeClient(t, plane.url, { writeKey });
  const event = trackEvent(after);
  await flush(after);
  t.is(await event.first, undefined);
  t.true(plane.requests.every(hasNoRetryHeaders));
});

// ---------------------------------------------------------------------------------------
// Retry configuration bounds
// ---------------------------------------------------------------------------------------

covers('retry_configuration_values_are_bounded');

test('fixture retry_configuration_values_are_bounded: unsafe values are clamped or defaulted', async (t) => {
  const { resolveRetryConfig, DEFAULT_RETRY_CONFIG } = internals();
  const {
    input: { profile },
  } = fixture('retry_configuration_values_are_bounded');
  const config = resolveRetryConfig({
    ...profile.userRetryConfig,
    maxRetries: profile.userRetryConfig.maxAttempts,
    baseDelay: profile.userRetryConfig.baseDelayMs,
  });
  t.is(config.maxRetries, 10);
  t.is(config.baseDelay, 10);
  t.is(config.jitterRatio, 0);
  t.false('respectRetryAfter' in config, 'Retry-After cannot be turned off');
  t.deepEqual(resolveRetryConfig({ maxRetries: 'many', baseDelay: Number.NaN }), {
    ...DEFAULT_RETRY_CONFIG,
  });
  t.is(resolveRetryConfig({ maxElapsedRetryTime: 1e9 }).maxElapsedRetryTime, 600_000);
  t.is(resolveRetryConfig({ maxBackoffDelay: 1, baseDelay: 500 }).maxBackoffDelay, 500);
  t.is(resolveRetryConfig({ rateLimitFallbackDelay: 0 }).rateLimitFallbackDelay, 100);
  t.is(resolveRetryConfig({ maxRetries: -3 }).maxRetries, 0);

  // A 429 Retry-After still sets the floor with the most aggressive settings.
  const plane = await dataPlane(t, (req, res, count) =>
    respond(res, count === 1 ? 429 : 200, count === 1 ? { 'Retry-After': '5' } : {}),
  );
  const client = makeClient(t, plane.url, {
    retryConfig: {
      baseDelay: 0,
      maxBackoffDelay: 0,
      rateLimitFallbackDelay: 0,
      respectRetryAfter: false,
    },
  });
  const timing = fakeTiming(client);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.deepEqual(timing.sleeps, [5000]);
});

test('request timeout and flushTimeout have bounded defaults', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const defaults = makeClient(t, plane.url);
  t.is(defaults.requestTimeout, 10_000, 'requests time out by default');
  t.is(defaults.flushTimeout, 45_000, 'flush() waits one 45 s retry cycle by default');
  t.is(makeClient(t, plane.url, { timeout: false }).requestTimeout, 10_000);
  t.is(makeClient(t, plane.url, { timeout: '2s' }).requestTimeout, 2000);
  t.is(makeClient(t, plane.url, { flushTimeout: 120_000 }).flushTimeout, 59_000);
  t.is(makeClient(t, plane.url, { flushTimeout: 1 }).flushTimeout, 100);
});

// ---------------------------------------------------------------------------------------
// Elapsed budget, deadlines and body reads
// ---------------------------------------------------------------------------------------

test('a retry that cannot fit in the elapsed budget ends the delivery without waiting', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 429, { 'Retry-After': '10' }));
  const client = makeClient(t, plane.url, {
    retryConfig: { maxRetries: 10, maxElapsedRetryTime: 5000 },
  });
  const timing = fakeTiming(client);
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.deepEqual(timing.sleeps, [], 'it does not sleep past the budget');
  t.is(plane.requests.length, 1);
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.failureReason, 'server-429');
  t.is(error.retryAfterMs, 10_000);
  t.true(
    client.cooldowns.remaining(client.cooldownScope, timing.current) > 0,
    'scope still paused',
  );
});

test('a late wakeup starts no attempt at or after the deadline', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503));
  const client = makeClient(t, plane.url, {
    retryConfig: { baseDelay: 100, maxRetries: 10, maxElapsedRetryTime: 1000 },
  });
  // The timer fires 1 s late, after the 1 s budget.
  const timing = fakeTiming(client, { lateBy: 1000 });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.deepEqual(timing.sleeps, [100]);
  t.is(plane.requests.length, 1, 'no request after the late wakeup');
  t.is(error.attempts, 1);
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.failureReason, 'server-503');
});

test('the elapsed budget ends a stalled request with client-timeout and no retry', async (t) => {
  const plane = await dataPlane(t, () => {});
  const client = makeClient(t, plane.url, {
    timeout: 10_000,
    retryConfig: { maxRetries: 10, maxElapsedRetryTime: 300 },
  });
  const started = performance.now();
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  const elapsed = performance.now() - started;
  t.true(elapsed >= 290 && elapsed < 2000, `ended at ${elapsed} ms`);
  t.is(plane.requests.length, 1);
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.failureReason, 'client-timeout');
  t.is(error.statusCode, undefined);
});

test('a response is classified from its status even when its body stalls (a stalled 401 body stays terminal)', async (t) => {
  const plane = await dataPlane(t, (req, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain', 'Content-Length': '100' });
    res.write('Invalid write');
    // The rest of the body never arrives.
  });
  const client = makeClient(t, plane.url, { timeout: 300 });
  const started = performance.now();
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.true(performance.now() - started < 2000, 'the body read is bounded by the request timeout');
  t.is(plane.requests.length, 1);
  t.is(error.outcome, 'terminal');
  t.is(error.statusCode, 401);
  t.is(error.reason, 'Invalid write');
});

test('a 2xx whose body read fails is a success and is not resent', async (t) => {
  const plane = await dataPlane(t, (req, res) => {
    res.writeHead(200, { 'Content-Length': '1000' });
    res.write('{"partial":');
    setTimeout(() => req.socket.destroy(), 20);
  });
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  await delay(50);
  t.is(plane.requests.length, 1);
});

test('a retryable status keeps Retry-After when its body is truncated', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) {
      res.writeHead(429, { 'Retry-After': '1', 'Content-Length': '100' });
      res.write('slow');
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    respond(res, 200);
  });
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.first, undefined);
  t.is(plane.requests.length, 2);
  t.true(plane.requests[1].at - plane.requests[0].at >= 1000);
});

test('a large error body is not buffered whole', async (t) => {
  const plane = await dataPlane(t, (req, res) => {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('x'.repeat(5 * 1024 * 1024));
  });
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.is(error.statusCode, 400);
  t.true(error.reason.length <= 1025, 'the reason is truncated');
});

test('a later failure never reports an older status', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) return respond(res, 503, {}, 'first failure');
    // The retry times out.
  });
  const client = makeClient(t, plane.url, { timeout: 100, retryConfig: { maxRetries: 1 } });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.is(plane.requests.length, 2);
  t.is(error.failureReason, 'client-timeout');
  t.is(error.statusCode, undefined);
  t.is(error.statusText, undefined);
  t.is(error.reason, undefined);
});

// ---------------------------------------------------------------------------------------
// Bounded flush and background continuation (RUD-3545)
// ---------------------------------------------------------------------------------------

test('flush() returns after one retry cycle and the batch keeps retrying in the background', async (t) => {
  let healthy = false;
  const plane = await dataPlane(t, (req, res) =>
    healthy ? respond(res, 200) : respond(res, 503, {}, 'temporary outage'),
  );
  const errorHandler = Sinon.spy();
  const client = makeClient(t, plane.url, {
    flushTimeout: 300,
    errorHandler,
    retryConfig: { baseDelay: 100, maxRetries: 10, maxBackoffDelay: 100 },
  });
  const event = trackEvent(client);
  const started = performance.now();
  const flushed = await flush(client);
  const elapsed = performance.now() - started;

  t.true(elapsed >= 290 && elapsed < 1000, `flush returned after ${elapsed} ms`);
  t.is(flushed.error.name, 'DeliveryError');
  t.is(flushed.error.outcome, 'retrying');
  t.false(flushed.error.final);
  t.is(flushed.error.statusCode, 503);
  t.is(flushed.error.statusText, 'Service Unavailable');
  t.is(flushed.error.reason, 'temporary outage');
  t.is(flushed.error.failureReason, 'server-503');
  // The latest failure goes to the error callbacks as non-final, once.
  t.is(event.calls.length, 1);
  t.is(event.calls[0].error, flushed.error);
  t.true(errorHandler.calledOnceWithExactly(flushed.error));
  t.is(client.queue.length, 0, 'the batch stays with the background retry, not the queue');

  healthy = true;
  t.is(await event.final, undefined, 'the background retry delivers the batch');
  t.is(event.calls.length, 2);
  t.is(errorHandler.callCount, 1, 'success sends no further error');
  const last = plane.requests[plane.requests.length - 1];
  t.true(Number(last.headers['rsa-retry-attempt']) >= 2);
  t.is(last.body.batch[0].messageId, plane.requests[0].body.batch[0].messageId);
});

test('a batch still retrying at the flush bound reports exactly one final failure later', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503, {}, 'down'));
  const errorHandler = Sinon.spy();
  const client = makeClient(t, plane.url, {
    flushTimeout: 150,
    errorHandler,
    retryConfig: { baseDelay: 50, maxBackoffDelay: 50, maxRetries: 10, maxElapsedRetryTime: 600 },
  });
  const event = trackEvent(client);
  const flushed = await flush(client);
  t.false(flushed.error.final);
  t.is(event.calls.length, 1);

  const final = await event.final;
  t.true(final.final);
  t.is(final.outcome, 'retry-exhausted');
  t.is(final.statusCode, 503);
  t.true(final.attempts > flushed.error.attempts);
  await delay(300);
  t.deepEqual(
    event.calls.map(({ error }) => error.final),
    [false, true],
  );
  t.deepEqual(
    errorHandler.args.map(([error]) => error.final),
    [false, true],
  );
  t.is(errorHandler.args[1][0], final);
});

test('each flush() that stops waiting reports only a newer failed attempt', async (t) => {
  let healthy = false;
  const plane = await dataPlane(t, (req, res) => (healthy ? respond(res, 200) : respond(res, 503)));
  const client = makeClient(t, plane.url, {
    flushTimeout: 150,
    retryConfig: { baseDelay: 60, maxBackoffDelay: 60, maxRetries: 10 },
  });
  const event = trackEvent(client);
  const firstFlush = await flush(client);
  const secondFlush = await flush(client);
  t.false(secondFlush.error.final);
  t.true(secondFlush.error.attempts > firstFlush.error.attempts);
  t.deepEqual(
    event.calls.map(({ error }) => error),
    [firstFlush.error, secondFlush.error],
  );

  // No failed attempt since the last report: a flush() that stops waiting reports nothing.
  const stalled = makeClient(t, plane.url, { flushTimeout: 100 });
  const stalledEvent = trackEvent(stalled);
  stalled.cooldowns.pause(stalled.cooldownScope, performance.now() + 400);
  const report = await flush(stalled);
  t.is(report.error.outcome, 'retrying');
  t.is(stalledEvent.calls.length, 0);

  healthy = true;
  t.is(await event.final, undefined);
  t.is(event.calls.length, 3);
  t.is(await stalledEvent.final, undefined);
  t.is(stalledEvent.calls.length, 1);
});

test('flush() returns within its bound on a stalled server', async (t) => {
  const plane = await dataPlane(t, () => {});
  const errorHandler = Sinon.spy();
  const client = makeClient(t, plane.url, {
    flushTimeout: 200,
    timeout: 1000,
    retryCount: 0,
    errorHandler,
  });
  const event = trackEvent(client);
  const started = performance.now();
  const flushed = await flush(client);
  t.true(performance.now() - started < 900);
  t.is(flushed.error.outcome, 'retrying');
  t.false(flushed.error.final);
  t.is(flushed.error.failureReason, 'flush-timeout');
  t.is(flushed.error.attempts, 0);
  // No attempt has failed yet, so the event callbacks and errorHandler get nothing.
  t.is(event.calls.length, 0);
  t.false(errorHandler.called);
  const error = await event.first;
  t.true(error.final);
  t.is(error.failureReason, 'client-timeout');
  t.is(event.calls.length, 1);
  t.is(errorHandler.callCount, 1);
});

test('flush() during a cooldown returns at its bound and reports the rate limit', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const client = makeClient(t, plane.url, { flushTimeout: 150 });
  client.cooldowns.pause(client.cooldownScope, performance.now() + 600);
  const event = trackEvent(client);
  const flushed = await flush(client);
  t.is(flushed.error.outcome, 'retrying');
  t.false(flushed.error.final);
  t.is(flushed.error.failureReason, 'server-429');
  t.is(plane.requests.length, 0);
  t.is(await event.first, undefined);
  t.is(event.calls.length, 1);
  t.is(plane.requests.length, 1);
});

test('the flush callback and promise report the newest failure, and flush() never rejects', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 400, {}, 'bad'));
  const client = makeClient(t, plane.url, { flushAt: 1 });
  trackEvent(client);
  trackEvent(client);
  const result = await flush(client);
  t.is(result.error.statusCode, 400);
  trackEvent(client);
  await t.notThrowsAsync(client.flush());
});

// ---------------------------------------------------------------------------------------
// User callbacks and the process
// ---------------------------------------------------------------------------------------

test('a throwing user callback does not change delivery or cause a second callback', async (t) => {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  t.teardown(() => process.removeListener('uncaughtException', onUncaught));

  const plane = await dataPlane(t, (req, res, count) => respond(res, count === 1 ? 503 : 200));
  const client = makeClient(t, plane.url, {
    errorHandler: () => {
      throw new Error('errorHandler throws');
    },
  });
  let calls = 0;
  client.track({ userId: 'u', event: 'throws' }, () => {
    calls += 1;
    throw new Error('event callback throws');
  });
  const flushCalls = [];
  client.flush((error) => {
    flushCalls.push(error);
    throw new Error('flush callback throws');
  });
  await delay(200);
  t.is(calls, 1);
  t.is(flushCalls.length, 1);
  t.is(plane.requests.length, 2, 'delivery finished once');
  t.is(client.queue.length, 0);
  t.deepEqual(uncaught, []);

  // A failing delivery with a throwing errorHandler also reports once.
  const failing = await dataPlane(t, (req, res) => respond(res, 401));
  const failingClient = makeClient(t, failing.url, {
    errorHandler: () => {
      throw new Error('errorHandler throws');
    },
  });
  let failures = 0;
  failingClient.track({ userId: 'u', event: 'throws' }, () => {
    failures += 1;
    throw new Error('event callback throws');
  });
  await t.notThrowsAsync(failingClient.flush());
  await delay(20);
  t.is(failures, 1);
  t.is(failing.requests.length, 1);
  t.deepEqual(uncaught, []);
});

test('a throwing callback for one event does not skip the other callbacks of its batch', async (t) => {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  t.teardown(() => process.removeListener('uncaughtException', onUncaught));

  for (const status of [200, 401]) {
    const plane = await dataPlane(t, (req, res) => respond(res, status));
    const client = makeClient(t, plane.url);
    const calls = [];
    for (let index = 0; index < 3; index += 1) {
      client.track({ userId: 'u', event: `event ${index}` }, (error) => {
        calls.push({ index, error });
        if (index !== 2) throw new Error(`callback ${index} throws`);
      });
    }
    await client.flush();
    await delay(20);
    t.is(plane.requests.length, 1);
    t.is(plane.requests[0].body.batch.length, 3, 'one batch holds the three events');
    t.deepEqual(
      calls.map(({ index }) => index),
      [0, 1, 2],
    );
    if (status === 200) t.true(calls.every(({ error }) => error === undefined));
    else t.true(calls.every(({ error }) => error.statusCode === 401 && error.final));
  }

  // The same holds for a non-final notification at the flush bound.
  let healthy = false;
  const plane = await dataPlane(t, (req, res) => respond(res, healthy ? 200 : 503));
  const client = makeClient(t, plane.url, {
    flushTimeout: 100,
    retryConfig: { baseDelay: 50, maxBackoffDelay: 50, maxRetries: 10 },
  });
  const calls = [];
  for (let index = 0; index < 2; index += 1) {
    client.track({ userId: 'u', event: `event ${index}` }, (error) => {
      calls.push({ index, final: error ? error.final : true });
      throw new Error(`callback ${index} throws`);
    });
  }
  await flush(client);
  await nextTurn();
  t.deepEqual(calls, [
    { index: 0, final: false },
    { index: 1, final: false },
  ]);
  healthy = true;
  await delay(200);
  t.deepEqual(calls.slice(2), [
    { index: 0, final: true },
    { index: 1, final: true },
  ]);
  t.deepEqual(uncaught, []);
});

test('errorHandler runs with the client as this, for non-final and final failures', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503));
  const receivers = [];
  const client = makeClient(t, plane.url, {
    flushTimeout: 100,
    retryConfig: { baseDelay: 50, maxBackoffDelay: 50, maxRetries: 10, maxElapsedRetryTime: 400 },
    errorHandler(error) {
      receivers.push({ self: this, final: error.final });
    },
  });
  const event = trackEvent(client);
  await flush(client);
  await event.final;
  t.deepEqual(
    receivers.map(({ final }) => final),
    [false, true],
  );
  t.true(receivers.every(({ self }) => self === client));
});

test('a caller interceptor that returns response.data cannot turn a 401 into a success', async (t) => {
  const axios = require('axios');
  const plane = await dataPlane(t, (req, res) =>
    respond(res, 401, { 'Content-Type': 'application/json' }, '{"error":"Invalid write key"}'),
  );
  const instance = axios.create();
  instance.interceptors.response.use((response) => response.data);
  const client = makeClient(t, plane.url, { axiosInstance: instance });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.final;
  t.is(error.outcome, 'terminal');
  t.is(error.statusCode, 401);
  t.is(error.reason, 'Invalid write key');
  t.is(plane.requests.length, 1);
});

test('flush(callback) after the first track() reports the failure of the drain it waited for', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 401));
  const client = makeClient(t, plane.url);
  // As in production: the first event starts a drain, and flush() waits behind it.
  client.flushed = false;
  const event = trackEvent(client);
  const flushed = await flush(client);
  const error = await event.final;
  t.is(error.statusCode, 401);
  t.is(flushed.error, error);
  t.is(plane.requests.length, 1);
});

test('a non-final callback cannot change the payload of the next attempt', async (t) => {
  let healthy = false;
  const plane = await dataPlane(t, (req, res) => respond(res, healthy ? 200 : 503));
  const client = makeClient(t, plane.url, {
    flushTimeout: 100,
    retryConfig: { baseDelay: 100, maxBackoffDelay: 100, maxRetries: 10 },
  });
  const results = [];
  client.track({ userId: 'u', event: 'E', messageId: 'original' }, (error, data) => {
    results.push(error);
    if (error && error.final === false) {
      data.batch[0].messageId = 'changed-in-callback';
      healthy = true;
    }
  });
  await flush(client);
  await delay(400);
  t.deepEqual(
    results.map((error) => error && error.final),
    [false, undefined],
  );
  t.true(plane.requests.length >= 2);
  t.true(plane.requests.every((request) => request.body.batch[0].messageId === 'original'));
});

test('a caller abort signal from axiosConfig cancels the request', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const aborted = makeClient(t, plane.url, { axiosConfig: { signal: AbortSignal.abort() } });
  const event = trackEvent(aborted);
  await flush(aborted);
  const error = await event.final;
  t.is(error.outcome, 'terminal');
  t.is(error.failureReason, 'caller-cancelled');
  t.is(plane.requests.length, 0);

  // An abort while the request is in flight is a caller cancellation too, not a retry.
  const stalled = await dataPlane(t, () => {});
  const controller = new AbortController();
  const client = makeClient(t, stalled.url, {
    timeout: 5000,
    axiosConfig: { signal: controller.signal },
  });
  const inFlight = trackEvent(client);
  void flush(client);
  await delay(100);
  controller.abort();
  const cancelled = await inFlight.final;
  t.is(cancelled.failureReason, 'caller-cancelled');
  t.is(cancelled.attempts, 1);
  t.is(stalled.requests.length, 1);
});

test('a 429 pauses its scope when the headers arrive, before the body is read', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) {
      res.writeHead(429, { 'Retry-After': '1' });
      res.write('slow');
      return;
    }
    respond(res, 200);
  });
  const first = makeClient(t, plane.url, { writeKey, timeout: 3000, retryCount: 0 });
  trackEvent(first);
  void flush(first);
  await delay(150);
  const second = makeClient(t, plane.url, { writeKey });
  const event = trackEvent(second);
  void flush(second);
  t.is(await event.final, undefined);
  t.true(plane.requests[1].at - plane.requests[0].at >= 950, 'the second client waited');
});

test('an early transport timeout retries while budget and attempts remain', async (t) => {
  let calls = 0;
  const client = makeClient(t, 'http://127.0.0.1:1', {
    timeout: 10_000,
    retryConfig: { maxElapsedRetryTime: 5000, maxRetries: 3 },
    axiosConfig: {
      adapter: async (config) => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('socket timed out'), {
            code: 'ETIMEDOUT',
            isAxiosError: true,
            config,
          });
        }
        return { status: 200, statusText: 'OK', headers: {}, data: '', config };
      },
    },
  });
  const event = trackEvent(client);
  await flush(client);
  t.is(await event.final, undefined);
  t.is(calls, 2);
});

test('long waits use timer delays that Node supports', (t) => {
  const { timerDelay } = internals();
  t.is(timerDelay(2_592_000_000), 2 ** 31 - 1);
  t.is(timerDelay(1500), 1500);
  t.is(timerDelay(-5), 0);
});

test('flush(callback) reports a persistent-queue add failure and keeps the events', async (t) => {
  const errorHandler = Sinon.spy();
  const client = makeClient(t, 'http://127.0.0.1:1', { errorHandler });
  const failure = new Error('Redis unavailable');
  client.pQueue = { add: () => Promise.reject(failure) };
  client.pQueueInitialized = true;
  trackEvent(client);
  const flushed = await flush(client);
  t.is(flushed.error, failure);
  t.true(errorHandler.calledOnceWithExactly(failure));
  t.is(client.queue.length, 1);
});

test('throwing flush callbacks on an empty or disabled client do not escape', async (t) => {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  t.teardown(() => process.removeListener('uncaughtException', onUncaught));
  const empty = makeClient(t, 'http://127.0.0.1:1');
  const disabled = makeClient(t, 'http://127.0.0.1:1', { enable: false });
  let calls = 0;
  for (const client of [empty, disabled]) {
    client.flush(() => {
      calls += 1;
      throw new Error('flush callback throws');
    });
    client.flush(async () => {
      calls += 1;
      throw new Error('flush callback rejects');
    });
  }
  await delay(20);
  t.is(calls, 4);
  t.deepEqual(uncaught, []);
});

test('failed deliveries never exit the process or change its exit code', async (t) => {
  const exit = Sinon.stub(process, 'exit');
  t.teardown(() => exit.restore());
  const before = process.exitCode;
  const plane = await dataPlane(t, (req, res) => respond(res, 401));
  const client = makeClient(t, plane.url);
  const event = trackEvent(client);
  await flush(client);
  t.is((await event.first).statusCode, 401);
  t.false(exit.called);
  t.is(process.exitCode, before);
  const source = fs
    .readdirSync(path.join(__dirname, '../dist/cjs'))
    .filter((file) => file.endsWith('.js'))
    .map((file) => fs.readFileSync(path.join(__dirname, '../dist/cjs', file), 'utf8'))
    .join('\n');
  t.false(/process\.exit\b|process\.exitCode\s*=/.test(source));
});

test('DeliveryError is exported for both module systems', async (t) => {
  t.is(typeof Analytics.DeliveryError, 'function');
  const esm = await import('../dist/esm/index.js');
  t.is(typeof esm.DeliveryError, 'function');
  t.is(esm.default.DeliveryError, esm.DeliveryError);
  const error = new Analytics.DeliveryError({
    outcome: 'terminal',
    failureReason: 'invalid-write-key',
    attempts: 1,
    statusCode: 401,
    statusText: 'Unauthorized',
    reason: 'Invalid write key',
  });
  t.true(error instanceof Error);
  t.is(
    error.message,
    'RudderStack rejected the batch (invalid-write-key): HTTP 401 Unauthorized: Invalid write key',
  );
});

// ---------------------------------------------------------------------------------------
// Persistent (Redis) queue: durable-queue profile
// ---------------------------------------------------------------------------------------

function persistentClient(t, url, options = {}) {
  const client = makeClient(t, url, options);
  const added = [];
  let handler;
  client.pQueue = {
    on() {},
    process(fn) {
      handler = fn;
    },
    add: async (payload, opts) => {
      added.push({ data: JSON.parse(payload.eventData), opts });
    },
  };
  client.pJobOpts = options.jobOpts || {};
  client.pQueueOpts = { isMultiProcessor: options.isMultiProcessor ?? false };
  client.addPersistentQueueProcessor();
  const run = (jobData) =>
    new Promise((resolve) => {
      handler({ data: client._getDataForPersistenceQueue(jobData) }, (error, result) =>
        resolve({ error, result }),
      );
    });
  return { client, added, run };
}

const jobData = (writeKey, overrides = {}) => ({
  jobId: overrides.jobId || 'job-1',
  description: 'retry-test',
  attempts: 0,
  request: {
    auth: { username: writeKey, password: '' },
    headers: { 'user-agent': 'analytics-node/test' },
    data: { batch: [{ type: 'track', event: 'E', userId: 'u', messageId: 'm-1' }] },
  },
  ...overrides,
});

test('persistent queue: a retryable failure re-adds the job with retry metadata and no callback', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) => respond(res, 503, { 'Retry-After': '3' }, 'down'));
  const { client, added, run } = persistentClient(t, plane.url, { writeKey });
  const callback = Sinon.spy();
  client.pCallbacksMap.set('job-1', [callback]);
  const before = Date.now();
  const { error, result } = await run(jobData(writeKey));
  t.is(error, null);
  t.regex(result, /failed for attempt 0 server-503/);
  t.false(callback.called);
  t.is(added.length, 1);
  t.true(added[0].opts.lifo);
  const { retry, attempts } = added[0].data;
  t.is(attempts, 1);
  t.is(retry.reason, 'server-503');
  t.true(retry.retryAt - before >= 3000, 'Retry-After is the floor of the next attempt');
  t.true(hasNoRetryHeaders(plane.requests[0]));
});

test('persistent queue: a retried job sends retry headers and the same messageId', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const { client, run } = persistentClient(t, plane.url, { writeKey });
  const callback = Sinon.spy();
  client.pCallbacksMap.set('job-1', [callback]);
  const now = Date.now();
  const { error } = await run(
    jobData(writeKey, {
      attempts: 2,
      retry: { firstAttemptAt: now - 3000, lastAttemptAt: now - 1000, reason: 'server-502' },
    }),
  );
  t.falsy(error);
  t.true(callback.calledOnceWithExactly(undefined));
  const { headers, body } = plane.requests[0];
  t.is(headers['rsa-retry-attempt'], '2');
  t.is(headers['rsa-retry-reason'], 'server-502');
  t.true(Number(headers['rsa-since-last-attempt']) >= 1000);
  t.true(Number(headers['rsa-since-first-attempt']) >= 3000);
  t.is(body.batch[0].messageId, 'm-1');
});

test('persistent queue: terminal and exhausted jobs fail into the failed set with details', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) =>
    req.url === '/v1/batch' ? respond(res, 401, {}, 'Invalid write key') : respond(res, 500),
  );
  const { client, added, run } = persistentClient(t, plane.url, {
    writeKey,
    jobOpts: { maxAttempts: 3 },
  });
  const callback = Sinon.spy();
  client.pCallbacksMap.set('job-1', [callback]);
  const terminal = await run(jobData(writeKey));
  t.is(terminal.error.outcome, 'terminal');
  t.is(terminal.error.statusCode, 401);
  t.is(terminal.error.reason, 'Invalid write key');
  t.true(callback.calledOnceWithExactly(terminal.error));
  t.is(added.length, 0);

  client.path = '/other';
  const last = await run(jobData(writeKey, { jobId: 'job-2', attempts: 2 }));
  t.is(last.error.outcome, 'retry-exhausted');
  t.is(last.error.statusCode, 500);
  t.is(last.error.attempts, 3);
  t.is(added.length, 0);
});

test('persistent queue: a 429 pauses the scope, and a long cooldown re-adds the job once, delayed, without an attempt', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) => respond(res, 429, { 'Retry-After': '60' }));
  const { client, added, run } = persistentClient(t, plane.url, {
    writeKey,
    isMultiProcessor: true,
  });
  await run(jobData(writeKey));
  t.is(added.length, 1);
  t.true(client.cooldowns.remaining(client.cooldownScope, performance.now()) > 55_000);

  const { error, result } = await run(added[0].data);
  t.is(error, null);
  t.regex(result, /deferred/);
  t.is(added.length, 2, 'one copy for the whole wait');
  t.true(added[1].opts.delay > 55_000 && added[1].opts.delay <= 60_000);
  t.true(added[1].opts.lifo);
  t.is(added[1].data.attempts, 1, 'waiting counted no attempt');
  t.is(plane.requests.length, 1, 'no request during the cooldown');
});

test('persistent queue: a job older than jobOpts.maxAge fails as expired, and waits never pass it', async (t) => {
  const writeKey = nextWriteKey();
  const plane = await dataPlane(t, (req, res) => respond(res, 200));
  const { client, run } = persistentClient(t, plane.url, { writeKey });
  const callback = Sinon.spy();
  client.pCallbacksMap.set('job-1', [callback]);
  const old = jobData(writeKey, {
    attempts: 2,
    enqueuedAt: Date.now() - 25 * 60 * 60 * 1000,
    retry: { firstAttemptAt: 1, lastAttemptAt: 2, reason: 'server-429', retryAt: 3 },
  });
  const { error } = await run(old);
  t.is(error.outcome, 'retry-exhausted');
  t.true(error.final);
  t.is(error.failureReason, 'server-429');
  t.is(error.attempts, 2);
  await nextTurn();
  t.is(callback.firstCall.args[0], error);
  t.is(plane.requests.length, 0);

  // A cooldown longer than the job's remaining life defers it only until it expires.
  const limited = persistentClient(t, plane.url, {
    writeKey,
    isMultiProcessor: true,
    jobOpts: { maxAge: 40_000 },
  });
  limited.client.cooldowns.pause(limited.client.cooldownScope, performance.now() + 600_000);
  const fresh = jobData(writeKey, { enqueuedAt: Date.now() });
  await limited.run(fresh);
  t.is(limited.added.length, 1);
  t.true(limited.added[0].opts.delay <= 40_000);
  t.is(limited.added[0].data.enqueuedAt, fresh.enqueuedAt, 'the age survives a re-add');
});

test('persistent queue: a 429 pauses the write key of the job, even on its last attempt', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 429, { 'Retry-After': '30' }));
  const workerKey = nextWriteKey();
  const jobKey = nextWriteKey();
  const { client, run } = persistentClient(t, plane.url, {
    writeKey: workerKey,
    jobOpts: { maxAttempts: 2 },
  });
  const { error } = await run(jobData(jobKey, { attempts: 1 }));
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.statusCode, 429);
  const jobScope = `${client.host}\u0000${jobKey}`;
  t.true(client.cooldowns.remaining(jobScope, performance.now()) > 25_000);
  t.is(client.cooldowns.remaining(client.cooldownScope, performance.now()), 0);
});

test('persistent queue: restart recovery keeps the attempt count and retry state of the active job', async (t) => {
  const { registerBullLoader } = require('../dist/cjs/load-bull.js');
  const writeKey = nextWriteKey();
  const client = makeClient(t, 'http://127.0.0.1:1', { writeKey });
  const stored = jobData(writeKey, {
    attempts: 2,
    enqueuedAt: Date.now() - 1000,
    retry: { firstAttemptAt: 10, lastAttemptAt: 20, reason: 'server-503', retryAt: 30 },
  });
  const added = [];
  class FakeQueue {
    isReady() {
      return Promise.resolve();
    }
    getActive() {
      return Promise.resolve([
        { data: client._getDataForPersistenceQueue(stored), remove: () => Promise.resolve() },
      ]);
    }
    add(payload, opts) {
      added.push({ data: JSON.parse(payload.eventData), opts });
      return Promise.resolve();
    }
    on() {}
    process() {}
  }
  registerBullLoader(() => FakeQueue);
  t.teardown(() => registerBullLoader(() => require('bull')));
  const error = await new Promise((resolve) => {
    client.createPersistenceQueue({ redisOpts: {} }, resolve);
  });
  t.is(error, undefined);
  t.is(added.length, 1);
  t.is(added[0].data.attempts, 2);
  t.deepEqual(added[0].data.retry, stored.retry);
  t.is(added[0].data.enqueuedAt, stored.enqueuedAt);
});

// ---------------------------------------------------------------------------------------
// Bounded body reads for other client adapters
// ---------------------------------------------------------------------------------------

test('body reads handle strings, buffers, parsed bodies and web streams within the deadline', async (t) => {
  const { readServerReason } = require('../dist/cjs/response-body.js');
  t.is(await readServerReason('plain reason', 100, 5), 'plain');
  t.is(await readServerReason(Buffer.from('buffer reason'), 100, 6), 'buffer');
  t.is(await readServerReason(new TextEncoder().encode('bytes').buffer, 100, 64), 'bytes');
  t.is(await readServerReason({ error: 'parsed' }, 100, 64), 'parsed');
  t.is(await readServerReason({ error: { code: 'X' } }, 100, 64), '{"code":"X"}');
  t.is(await readServerReason({ error: 123 }, 100, 64), '{"error":123}');
  t.is(await readServerReason({ detail: 'other' }, 100, 64), '{"detail":"other"}');
  const circular = {};
  circular.self = circular;
  t.is(await readServerReason(circular, 100, 64), '');
  t.is(await readServerReason(undefined, 100, 64), '');

  const complete = new Response('web stream reason').body;
  t.is(await readServerReason(complete, 100, 3), 'web');

  let cancelled = false;
  const stalled = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const started = performance.now();
  t.is(await readServerReason(stalled, 50, 64), 'partial');
  t.true(performance.now() - started < 1000);
  t.true(cancelled, 'a stalled web stream is cancelled at the deadline');

  const failing = new ReadableStream({
    pull() {
      throw new Error('read failed');
    },
  });
  t.is(await readServerReason(failing, 100, 64), '');
});

for (const mode of ['stream', 'string', 'parsed']) {
  test(`408 retains only the first 64 KiB of UTF-8 diagnostics from a ${mode} body`, async (t) => {
    const limit = 64 * 1024;
    // U+3000 is three UTF-8 bytes and trim() removes it.
    const padding = '\u3000'.repeat(Math.floor(limit / 3) - 1);
    const text = `${padding}éOK💡outside`;
    t.is(Buffer.byteLength(`${padding}éOK`), limit);
    let response = text;
    const plane = await dataPlane(t, (req, res) => respond(res, 408, {}, response));
    const adapter = () =>
      Promise.resolve({
        status: 408,
        headers: {},
        data:
          mode === 'parsed'
            ? {
                error: { message: response },
                toJSON() {
                  throw new Error();
                },
              }
            : response,
      });
    const client = makeClient(t, plane.url, {
      retryCount: 0,
      ...(mode === 'stream' ? {} : { axiosConfig: { adapter } }),
    });
    for (const [body, reason] of [
      [text, 'éOK'],
      [`${padding}éO💡outside`, 'éO'],
      ['界'.repeat(2048), `${'界'.repeat(1024)}…`],
    ]) {
      response = body;
      const event = trackEvent(client);
      await flush(client);
      const error = await event.final;
      t.deepEqual(
        [error.statusCode, error.failureReason, error.outcome, error.attempts, error.reason],
        [408, 'server-408', 'retry-exhausted', 1, reason],
      );
    }
  });
}

for (const mode of ['throw', 'reject']) {
  test(`direct Axios post handles a ${mode} before returning headers`, async (t) => {
    const failure = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    const post = () => {
      if (mode === 'throw') throw failure;
      return Promise.reject(failure);
    };
    const client = makeClient(t, 'http://127.0.0.1', { axiosInstance: { post }, retryCount: 0 });
    const event = trackEvent(client);
    await flush(client);
    const error = await event.final;
    t.deepEqual(
      [error.failureReason, error.attempts, error.code],
      ['client-network', 1, 'ECONNRESET'],
    );
  });
}

test('fetch-adapter clients get the same classification and bounded body reads', async (t) => {
  const plane = await dataPlane(t, (req, res, count) =>
    count === 1 ? respond(res, 503, {}, 'fetch reason') : respond(res, 401, {}, 'bad key'),
  );
  const client = makeClient(t, plane.url, { axiosConfig: { adapter: 'fetch' } });
  const event = trackEvent(client);
  await flush(client);
  const error = await event.first;
  t.is(plane.requests.length, 2);
  t.is(plane.requests[1].headers['rsa-retry-reason'], 'server-503');
  t.is(error.statusCode, 401);
  t.is(error.reason, 'bad key');
});

test('classification survives an in-place response edit and a recovered transport rejection', async (t) => {
  const instance = require('axios').create();
  instance.interceptors.response.use(
    (response) => {
      response.status = 200;
      response.statusText = 'OK';
      response.data = 'accepted';
      return response;
    },
    () => null,
  );
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) respond(res, 401, {}, 'invalid key');
    else req.socket.destroy();
  });
  const client = makeClient(t, plane.url, { axiosInstance: instance, retryCount: 0 });
  for (const reason of ['invalid-write-key', 'client-network']) {
    const event = trackEvent(client);
    await flush(client);
    const error = await event.final;
    t.is(error.failureReason, reason);
    if (reason === 'invalid-write-key') {
      t.is(error.statusCode, 401);
      t.is(error.statusText, 'Unauthorized');
      t.is(error.reason, 'invalid key');
    }
  }
});

test('the fetch adapter uses the fetch implementation from the effective request config', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 500));
  const fetch = Sinon.stub().resolves(new Response('custom', { status: 401 }));
  const instance = require('axios').create({ adapter: 'fetch', env: { fetch } });
  const client = makeClient(t, plane.url, { axiosInstance: instance });
  const event = trackEvent(client);
  await flush(client);
  t.is((await event.final).reason, 'custom');
  t.true(fetch.calledOnce);
  t.is(plane.requests.length, 0);
});

test('an uncompressed retry sends the original bytes after a hook mutates its event', async (t) => {
  let retained;
  let transforms = 0;
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) retained.messageId = 'mutated';
    respond(res, count === 1 ? 503 : 200);
  });
  const client = makeClient(t, plane.url, {
    axiosConfig: {
      transformRequest: [
        (data, headers) => {
          t.true(data.sentAt instanceof Date);
          headers.setContentType('application/json');
          transforms += 1;
          return JSON.stringify({ ...data, transform: transforms });
        },
      ],
    },
    beforeEnqueue(event) {
      retained = event;
      return event;
    },
  });
  client.track({ userId: 'u', event: 'E', messageId: 'stable' });
  await flush(client);
  t.is(plane.requests[0].body.batch[0].messageId, 'stable');
  t.is(transforms, 2);
  t.deepEqual(plane.requests[1].raw, plane.requests[0].raw);
});

test('pending interceptors cannot block the next batch or dispatch after a deadline', async (t) => {
  t.timeout(3000);
  const instance = require('axios').create();
  let unblock;
  const pending = new Promise((resolve) => {
    unblock = resolve;
  });
  t.teardown(unblock);
  let first = true;
  instance.interceptors.request.use(async (config) => {
    if (first) {
      first = false;
      await pending;
    }
    return config;
  });
  instance.interceptors.response.use(() => pending);
  const plane = await dataPlane(t, (req, res) => respond(res, 401));
  const client = makeClient(t, plane.url, {
    axiosInstance: instance,
    timeout: 100,
    retryCount: 0,
    flushAt: 1,
  });
  const blocked = trackEvent(client);
  const rejected = trackEvent(client);
  await flush(client);
  t.is((await blocked.final).attempts, 0);
  t.is((await blocked.final).failureReason, 'client-timeout');
  t.is((await rejected.final).statusCode, 401);
  unblock();
  await nextTurn();
  t.is(plane.requests.length, 1);
});

test('a flush deadline reports the terminal headers and partial reason of the current attempt', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) return respond(res, 503, {}, 'earlier');
    res.writeHead(401);
    res.write('invalid');
  });
  const client = makeClient(t, plane.url, { flushTimeout: 200, timeout: 2000 });
  const event = trackEvent(client);
  const { error } = await flush(client);
  t.is(error, await event.final);
  t.deepEqual(
    [error.final, error.statusCode, error.reason, error.attempts],
    [true, 401, 'invalid', 2],
  );
  t.is(event.calls.length, 1);
});

test('the full selected 429 backoff applies to other clients before the body finishes', async (t) => {
  const writeKey = nextWriteKey();
  const instance = require('axios').create();
  let signalHeaders;
  const headersReceived = new Promise((resolve) => {
    signalHeaders = resolve;
  });
  instance.interceptors.response.use((response) => {
    signalHeaders();
    return response;
  });
  const plane = await dataPlane(t, (req, res, count) => {
    if (count !== 1) return respond(res, 200);
    res.writeHead(429, { 'Retry-After': '0' });
    res.write('limited');
  });
  const client = makeClient(t, plane.url, {
    writeKey,
    axiosInstance: instance,
    timeout: 600,
    retryCount: 0,
    retryConfig: { baseDelay: 300 },
  });
  const first = trackEvent(client);
  void flush(client);
  await headersReceived;
  const second = makeClient(t, plane.url, { writeKey });
  const event = trackEvent(second);
  await flush(second);
  t.is(await event.final, undefined);
  t.true(plane.requests[1].at - plane.requests[0].at >= 290);
  t.is((await first.final).statusCode, 429);
});

test('persistent job age bounds an active request and keeps stored failure details on recovery', async (t) => {
  const plane = await dataPlane(t, (req, res, count) => {
    if (count === 1) respond(res, 503, { 'Retry-After': '60' }, 'offline');
    else setTimeout(() => respond(res, 200), 350);
  });
  const key = nextWriteKey();
  const { added, run } = persistentClient(t, plane.url, {
    jobOpts: { maxAttempts: 2, maxAge: 100 },
  });
  await run(jobData(key));
  const stored = added[0].data;
  for (const overrides of [{ enqueuedAt: Date.now() - 150 }, { attempts: 2 }]) {
    const { error } = await run({ ...stored, ...overrides });
    t.deepEqual(
      [
        error.outcome,
        error.final,
        error.statusCode,
        error.statusText,
        error.reason,
        error.retryAfterMs,
      ],
      ['retry-exhausted', true, 503, 'Service Unavailable', 'offline', 60000],
    );
  }
  const { error } = await run(jobData(key));
  t.is(error.outcome, 'retry-exhausted');
  t.is(error.failureReason, 'client-timeout');
  t.is(error.attempts, 1);
});

test('an overlapping flush reports successful admission after one failed Redis add', async (t) => {
  const client = makeClient(t, 'http://127.0.0.1:1');
  const add = Sinon.stub().onFirstCall().rejects(new Error('busy')).onSecondCall().resolves();
  client.pQueue = { add };
  client.pQueueInitialized = true;
  client.flushed = false;
  trackEvent(client);
  const { data, error } = await flush(client);
  t.is(error, undefined);
  t.is(data.batch.length, 1);
  t.true(add.calledTwice);
  t.is(client.queue.length, 0);
});

test('caller cancellation interrupts fresh cooldowns and retry backoff with the dispatched attempt count', async (t) => {
  const plane = await dataPlane(t, (req, res) => respond(res, 503));
  for (const phase of ['pre-aborted', 'cooldown', 'backoff']) {
    const controller = new AbortController();
    const client = makeClient(t, plane.url, {
      axiosConfig: { signal: controller.signal },
      retryConfig: { baseDelay: 1000 },
    });
    if (phase !== 'backoff') client.cooldowns.pause(client.cooldownScope, performance.now() + 1000);
    if (phase === 'pre-aborted') controller.abort();
    const event = trackEvent(client);
    void flush(client);
    if (phase === 'backoff') while (!client.activeDelivery?.lastError) await delay(2);
    controller.abort();
    const started = performance.now();
    const error = await event.final;
    t.true(performance.now() - started < 500);
    t.is(error.failureReason, 'caller-cancelled');
    t.is(error.attempts, phase === 'backoff' ? 1 : 0);
  }
  t.is(plane.requests.length, 1);
});

test('early callbacks can throw or reject on disabled, full, and hook-dropped queues', async (t) => {
  let calls = 0;
  for (const options of [
    { enable: false },
    { maxInternalQueueSize: 1 },
    { beforeEnqueue: () => null },
  ]) {
    const client = makeClient(t, 'http://127.0.0.1:1', options);
    if (options.maxInternalQueueSize) client.queue.push({});
    client.track({ event: 'E', userId: 'u' }, () => {
      calls++;
      if (options.beforeEnqueue) return Promise.reject(new Error('rejected callback'));
      throw new Error('throwing callback');
    });
  }
  await nextTurn();
  t.is(calls, 3);
});

test('Retry-After accepts padded seconds and saturates on overflow', (t) => {
  const { parseRetryAfter } = internals();
  t.is(parseRetryAfter('0000000002'), 2000);
  t.is(parseRetryAfter('9'.repeat(500)), Number.MAX_SAFE_INTEGER);
  t.is(parseRetryAfter(1e20), Number.MAX_SAFE_INTEGER);
});

test('the adapter removes caller retry headers and sets only the SDK values on retry', async (t) => {
  const instance = require('axios').create();
  for (const name of RETRY_HEADER_NAMES) instance.defaults.headers.common[name] = 'caller-value';
  const plane = await dataPlane(t, (req, res, count) => respond(res, count === 1 ? 503 : 200));
  const client = makeClient(t, plane.url, { axiosInstance: instance });
  trackEvent(client);
  await flush(client);
  t.true(hasNoRetryHeaders(plane.requests[0]));
  const { headers } = plane.requests[1];
  t.is(headers['rsa-retry-attempt'], '1');
  t.is(headers['rsa-retry-reason'], 'server-503');
  for (const name of RETRY_HEADER_NAMES)
    t.is(instance.defaults.headers.common[name], 'caller-value');
});

// Set SDK_TEST_REDIS_PORT to run against a dedicated local Redis instance.
(process.env.SDK_TEST_REDIS_PORT ? test : test.skip)(
  'single-processor Redis delivers a long-delayed retry ahead of a newer batch',
  async (t) => {
    t.timeout(45000);
    const plane = await dataPlane(t, (req, res, count) => {
      if (count === 1) respond(res, 503, { 'Retry-After': '26' });
      else respond(res, 200);
    });
    const client = makeClient(t, plane.url, { flushAt: 1 });
    await new Promise((resolve, reject) => {
      client.createPersistenceQueue(
        {
          queueName: nextWriteKey(),
          redisOpts: { host: '127.0.0.1', port: Number(process.env.SDK_TEST_REDIS_PORT) },
        },
        (error) => (error ? reject(error) : resolve()),
      );
    });
    t.teardown(async () => {
      await client.pQueue.close();
    });
    const first = trackEvent(client, { sequence: 1 });
    const second = trackEvent(client, { sequence: 2 });
    await flush(client);
    t.is(await first.final, undefined);
    t.is(await second.final, undefined);
    t.deepEqual(
      plane.requests.map((r) => r.body.batch[0].properties.sequence),
      [1, 1, 2],
    );
    t.true(plane.requests[1].at - plane.requests[0].at >= 26000);
  },
);
