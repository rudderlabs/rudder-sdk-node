## [![Releases](https://img.shields.io/github/release/rudderlabs/rudder-sdk-node.svg)](https://github.com/rudderlabs/rudder-sdk-node/releases) [![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=rudderlabs_rudder-sdk-node&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=rudderlabs_rudder-sdk-node) [![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=rudderlabs_rudder-sdk-node&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=rudderlabs_rudder-sdk-node) [![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=rudderlabs_rudder-sdk-node&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=rudderlabs_rudder-sdk-node) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=rudderlabs_rudder-sdk-node&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=rudderlabs_rudder-sdk-node) [![Coverage](https://sonarcloud.io/api/project_badges/measure?project=rudderlabs_rudder-sdk-node&metric=coverage)](https://sonarcloud.io/summary/new_code?id=rudderlabs_rudder-sdk-node) [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/rudderlabs/rudder-sdk-node)

<p align="center">
  <a href="https://rudderstack.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://cdn.rudderlabs.com/brand/logo_watermark_dark.png">
      <img alt="RudderStack" width="512" src="https://cdn.rudderlabs.com/brand/logo_watermark_light.png">
    </picture>
  </a>
</p>

<p align="center"><b>The Customer Data Platform for Developers</b></p>

<p align="center">
  <b>
    <a href="https://rudderstack.com">Website</a>
    ·
    <a href="https://rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/">Documentation</a>
    ·
    <a href="https://rudderstack.com/join-rudderstack-slack-community">Community Slack</a>
  </b>
</p>

---

# RudderStack Node.js SDK

The RudderStack Node.js SDK lets you track your customer event data from your Node.js applications and send it to your specified destinations.

Refer to the [**documentation**](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/) for more details.

## Installing the SDK

Run the following command to install the Node.js SDK via **npm**:

```bash
$ npm install @rudderstack/rudder-sdk-node
```

## Using the SDK

To create a global RudderStack client object and use it for the subsequent event calls, import the SDK using either **ESM** or **CommonJS**.

### ESM (JavaScript / TypeScript)

```javascript
import Analytics from '@rudderstack/rudder-sdk-node';

const client = new Analytics(WRITE_KEY, {
  dataPlaneUrl: DATA_PLANE_URL,
});
```

TypeScript projects can also import the package types directly:

```typescript
import Analytics, { type TrackParams } from '@rudderstack/rudder-sdk-node';

const client = new Analytics(WRITE_KEY, {
  dataPlaneUrl: DATA_PLANE_URL,
});

const event: TrackParams = {
  userId: 'user-123',
  event: 'Order Completed',
};

client.track(event);
```

### CommonJS

```javascript
const Analytics = require('@rudderstack/rudder-sdk-node');

const client = new Analytics(WRITE_KEY, {
  dataPlaneUrl: DATA_PLANE_URL,
});
```

## Upgrading to v4

v4.0.0 preserves the existing analytics API, wire payloads, and both `import Analytics from '@rudderstack/rudder-sdk-node'` and `const Analytics = require('@rudderstack/rudder-sdk-node')`.

### Breaking changes

- **Minimum Node.js version**: raised from `>=16.13.0` to `>=22.0.0` (active Node.js LTS releases).
- **Native ESM artifact**: `dist/esm/` now ships genuine ESM (`export default Analytics`) instead of CommonJS (`module.exports`).
- **Separate ESM and CommonJS classes**: `import` and `require()` now load different builds. If one process loads the SDK both ways, it gets two `Analytics` classes. Each client works independently, but `instanceof Analytics` fails across the two builds. Load the SDK through one module system in each process.
- **Conditional `exports` map**: package imports are encapsulated to `@rudderstack/rudder-sdk-node` and `@rudderstack/rudder-sdk-node/package.json`. Undocumented deep imports into internal files are no longer supported.
- **Required `dataPlaneUrl`**: removed the default `https://hosted.rudderlabs.com` fallback. `new Analytics(writeKey, { dataPlaneUrl })` now requires a non-empty `dataPlaneUrl` (or legacy `host` alias) and throws an `AssertionError` naming `dataPlaneUrl` when missing or blank. Because `constructorOptions` is now a union type enforcing `dataPlaneUrl` or `host`, TypeScript consumers that previously wrote `interface AppOptions extends constructorOptions` should use an intersection type instead (for example, `type AppOptions = constructorOptions & { appName: string }`).
  - Supply a URL even when initializing with `enable: false`. To use the legacy `host` option, omit `dataPlaneUrl` or set it to `undefined` or `null`. An empty string fails validation even when `host` is set. A scheme alone (such as `https://`) also fails validation.
  - In TypeScript, validate environment variables before passing them to the constructor. For example, `const url = process.env.DATA_PLANE_URL; if (!url) throw new Error('DATA_PLANE_URL is required');` narrows `url` to `string` for `new Analytics(writeKey, { dataPlaneUrl: url })`.
- **Generated TypeScript declarations**: declarations are generated from strict TypeScript source instead of a handwritten `index.d.ts`. `FlushCallback` types `data` as `BatchPayload | Uint8Array`, and Axios options use strict `axios` types.
- **`flush()` return type**: `flush()` now resolves to `FlushData | undefined` instead of `void`. Typed callers that declare `Promise<void>` no longer compile. For example, `(): Promise<void> => client.flush()` fails. Use `async (): Promise<void> => { await client.flush(); }` or widen the declared type.
- **SDK-owned retries replace `axios-retry`**: the SDK implements the shared RudderStack HTTP retry policy itself, and `axios-retry` is no longer a dependency. See [Retries and failed deliveries](#retries-and-failed-deliveries).
  - `axiosRetryConfig` is removed. TypeScript callers get a compile error; JavaScript callers get a warning, and the option is ignored. Use `retryConfig` instead. Its values are clamped to SDK-owned bounds.
  - `retryCount` still sets the number of retries (default 3, now at most 10). `retryConfig.maxRetries` wins when both are set.
  - Status policy: `400`, `401`, `403`, `404`, `413`, `415`, `422`, and unfollowed `1xx`/`3xx` responses are not retried. `408`, `429`, other `4xx`, all `5xx`, timeouts, and network errors are retried. Before v4, other `4xx` statuses were not retried.
  - `Retry-After` (delay-seconds) is a minimum delay for every retryable response. A `429` pauses every client in the process that sends to the same data plane URL and write key. Without `Retry-After`, a `429` waits at least 30 seconds.
  - Retry attempts send the `Rsa-Retry-Attempt`, `Rsa-Since-Last-Attempt`, `Rsa-Since-First-Attempt`, and `Rsa-Retry-Reason` headers. The first attempt sends none.
  - A batch stops retrying after `retryConfig.maxRetries` retries or `retryConfig.maxElapsedRetryTime` (5 minutes) from its first attempt, whichever comes first.
  - If you pass your own `axiosInstance` with `axios-retry` attached, the SDK turns `axios-retry` off for its requests, so retries are not doubled. The SDK also accepts every status in its requests (`validateStatus`) and reads the response as a stream.
  - The SDK classifies the response that the Axios adapter returns. A response interceptor that replaces the response (for example with `response.data`) does not change the outcome.
  - An abort `signal` in `axiosConfig` or on your `axiosInstance` still cancels the SDK's requests. A cancelled batch fails with `failureReason: 'caller-cancelled'` and is not retried.
- **Default request timeout**: each HTTP attempt now times out after 10 seconds by default. `timeout: false` and `timeout: 0` no longer turn the timeout off; they select the default. Each attempt is also bounded by the time left in the batch's retry budget. A positive `axiosConfig.timeout` or `axiosInstance.defaults.timeout` is ignored; set the SDK `timeout` option instead.
- **`flush()` returns within one retry cycle**: `flush()` waits at most `flushTimeout` (45 seconds by default, always under a minute). A batch that is still failing then keeps retrying in the background within its budget. `flush()` still never rejects.
  - A background retry keeps the Node.js process running until the batch is delivered or its retry budget ends (5 minutes by default). Therefore, a script can exit later than `flush()` returns. To end sooner, lower `retryConfig.maxElapsedRetryTime` or `retryConfig.maxRetries`.
- **Failure details in callbacks**: event callbacks, `errorHandler`, and the `flush()` callback receive a `DeliveryError` instead of an Axios error. Read `error.statusCode` instead of `error.response.status`.
  - `DeliveryError` has `statusCode`, `statusText`, `reason` (the server's reason from the response body), `failureReason` (for example `invalid-write-key` or `server-503`), `outcome`, `final`, `attempts`, `retryAfterMs`, and `code` (for example `ECONNREFUSED`).
  - A transport failure keeps the credential-redacted Axios error as `error.cause`.
  - The `AnalyticsError` type no longer has `response` or `config`.
- **The `flush()` callback receives failures**: `flush(callback)` passes the newest failed batch's error as the first argument. This includes a batch that an earlier flush (for example, the first `track()`) started while `flush()` waited. If `flush()` stops waiting while a batch is still retrying, the error has `outcome: 'retrying'` and `final: false`. With the persistent queue, it passes the error of a failed Redis add; the events stay in memory for the next flush. Before v4, the callback never got an error. A `util.promisify(client.flush)` wrapper now rejects in these cases.
- **One final outcome per event, after at most one non-final failure per `flush()`**: callbacks do not run for each failed attempt.
  - An event callback gets exactly one final outcome: success (no error), or a `DeliveryError` with `final: true` when the batch is rejected or out of retries.
  - `errorHandler` gets only failures. It gets one final failure for each batch that is not delivered, and nothing when a batch is delivered.
  - If `flush()` stops waiting while a batch has a failed attempt, both first get that newest failure with `outcome: 'retrying'` and `final: false`. The batch keeps retrying in the background. Use the event callback to learn whether a background retry delivered the batch.
  - The callback data of a non-final failure is a copy. Changing it does not change the retried payload.
  - With the persistent queue, the event callbacks get the outcome of the Redis job, and `errorHandler` gets only a failed Redis add. See [Retries with the persistent queue](#retries-with-the-persistent-queue).

  An event callback can therefore run twice:
  - success only, or a final failure only;
  - a non-final failure, then success: a background retry delivered the batch;
  - a non-final failure, then a final failure: the background retries also failed.
  - A later `flush()` that stops waiting reports a non-final failure again only if a newer attempt failed. A batch with no failed attempt yet gets no non-final failure.
  - Do not resend events from a callback unless `error.final` is `true`. Otherwise the data plane can receive them twice.
  - A callback that throws or rejects is logged. It does not affect delivery, the process, or the other callbacks of the batch. This includes the `flush()` callback of an empty or disabled client.

- **Persistent queue retries**: see [Retries with the persistent queue](#retries-with-the-persistent-queue).

### Key improvements in v4

- Native ESM and first-class CommonJS support, plus Deno type checking without `@ts-ignore` or `--allow-read`.
- Direct runtime dependencies reduced from 10 to 2 (`axios`, `ms`, plus optional `bull`), removing legacy CJS micro-dependencies and reducing install size and alert churn.
- The SDK implements the shared RudderStack HTTP error and retry policy: status classification, `Retry-After`, a shared `429` pause, retry metadata headers, bounded budgets, and failure details.

## Using the SDK with Deno

Core in-memory event delivery has been verified with Deno 2.9.6 and the published
SDK version 3.0.12. See the [Deno example](examples/deno/README.md) for a runnable
npm import, required permissions, and current limitations.

The example requires network access and unrestricted `--allow-env` permission.
Bull/Redis persistence is not fully supported on Deno and is not recommended.
Deno can resend timed-out requests, and queue recovery and shutdown have known limitations.

## SDK Initialization Options

`dataPlaneUrl` is required during SDK initialization. All other parameters are optional.

| Name                   | Type             | Default value | Description                                                                                                         |
| :--------------------- | :--------------- | :------------ | :------------------------------------------------------------------------------------------------------------------ |
| `dataPlaneUrl`         | String           | _Required_    | Required data plane URL (no default host). Throws `AssertionError` when missing or blank.                           |
| `path`                 | String           | `/v1/batch`   | Path to batch endpoint.                                                                                             |
| `flushAt`              | Number           | 20            | The number of events to be flushed when reached this limit.                                                         |
| `flushInterval`        | Number           | 10000         | The maximum timespan (in milliseconds) after which the events from the in-memory queue is flushed                   |
| `maxQueueSize`         | Number           | 460800(500kb) | Maximum size in bytes (UTF-8, including the batch envelope) of a batch request body                                 |
| `maxInternalQueueSize` | Number           | 20000         | The maximum length of the in-memory queue                                                                           |
| `logLevel`             | String           | 'info'        | Log level. `Ex: 'debug', 'error'`                                                                                   |
| `timeout`              | Number or String | 10000         | Timeout of each HTTP attempt, in ms or as a string such as `'10s'`                                                  |
| `flushTimeout`         | Number           | 45000         | The longest `flush()` waits, in ms (100–59000). See [Retries and failed deliveries](#retries-and-failed-deliveries) |
| `retryConfig`          | Object           | See below     | Retry settings. See [Retries and failed deliveries](#retries-and-failed-deliveries)                                 |
| `retryCount`           | Number           | 3             | Shorthand for `retryConfig.maxRetries`                                                                              |
| `axiosConfig`          | Object           | N/A           | Axios config                                                                                                        |
| `axiosInstance`        | Object           | N/A           | Axios instance                                                                                                      |
| `errorHandler`         | Function         | N/A           | Called once when a batch is not delivered, and when a persistent-queue add fails                                    |
| `gzip`                 | Boolean          | true          | Whether to compress request with gzip or not                                                                        |
| `beforeEnqueue`        | Function         | N/A           | Edits or drops each event before it is queued. See [Before-enqueue hook](#before-enqueue-hook)                      |
| `beforeEnqueueOnError` | String           | 'send'        | `'send'` the original event or `'drop'` it when `beforeEnqueue` fails                                               |

## Before-enqueue hook

`beforeEnqueue` runs synchronously once per event, after the SDK adds `messageId`, `originalTimestamp`, `context` and `channel`, and before the event is queued. It gets its own copy of the event. Return the event, edited or not, to send it, or `null` to drop it. A dropped event still calls the callback, without an error. The hook must be synchronous, and it does not run again for retries or persistent-queue replays.

```js
const client = new Analytics(WRITE_KEY, {
  dataPlaneUrl: DATA_PLANE_URL,
  beforeEnqueue: (event) => {
    // Drop events from internal test accounts
    if (typeof event.userId === 'string' && event.userId.startsWith('test-')) return null;
    // Strip the email before it leaves the process
    for (const traits of [event.traits, event.context?.traits]) {
      if (traits && typeof traits === 'object') delete traits.email;
    }
    return event;
  },
  // The hook redacts PII, so never fall back to the unredacted original
  beforeEnqueueOnError: 'drop',
});
```

If the hook throws, returns anything other than an event or `null`, or returns an event that fails the call's validation (for example, no `userId` or `anonymousId`), the SDK logs the error and sends the original event, or drops it with `beforeEnqueueOnError: 'drop'`. An event of 32KB or larger is sent with the usual size warning, as without a hook.

The hook may change `messageId`; the changed value is kept. If it is missing or empty, the original is restored without a warning. Changes to `channel` and `context.library` are reverted with one warning. A non-function `beforeEnqueue` or a `beforeEnqueueOnError` other than `'send'` or `'drop'` throws when the client is created.

## Retries and failed deliveries

The SDK follows the shared RudderStack HTTP error and retry policy for queued SDKs.

- `2xx` responses complete the batch.
- `400`, `401`, `403`, `404`, `413`, `415`, `422`, and unfollowed `1xx`/`3xx` responses are terminal. The SDK does not resend the unchanged batch.
- `408`, `429`, other `4xx`, all `5xx`, timeouts, and network errors are retried with exponential backoff and positive jitter.
- A delay-seconds `Retry-After` header is the minimum delay before the next attempt. HTTP-date values are not supported and fall back to the backoff.
- A `429` pauses delivery for its data plane URL and write key, for every client in the process. Waiting for the pause does not count as an attempt.
- Every retry sends the same payload with the same `messageId`, and the `Rsa-Retry-Attempt`, `Rsa-Since-Last-Attempt`, `Rsa-Since-First-Attempt`, and `Rsa-Retry-Reason` headers.

The SDK uses the HTTP status and headers as soon as they arrive. For diagnostics it decodes at most the first 65,536 bytes (64 KiB) of the body. If a custom Axios adapter supplies a parsed object, the SDK takes the same UTF-8 byte limit from its `error`, `message`, or `reason` string, including a nested `message`. The original wire bytes are unavailable in that case.

`retryConfig` options. All durations are in milliseconds. Out-of-range values are clamped.

| Name                     | Default | Bounds           | Description                                                           |
| :----------------------- | :------ | :--------------- | :-------------------------------------------------------------------- |
| `maxRetries`             | 3       | 0–10             | Retries after the first attempt                                       |
| `maxElapsedRetryTime`    | 300000  | 100–600000       | Time from a batch's first attempt after which it is not retried again |
| `baseDelay`              | 100     | 10–30000         | Delay before the first retry; each later retry doubles it             |
| `maxBackoffDelay`        | 30000   | baseDelay–300000 | Upper bound of the backoff. `Retry-After` can exceed it               |
| `jitterRatio`            | 0.2     | 0–1              | Random extra delay, as a ratio of the delay                           |
| `rateLimitFallbackDelay` | 30000   | 100–300000       | Minimum delay after a `429` without a usable `Retry-After`            |

`flush()` waits at most `flushTimeout` (45 seconds by default, always under a minute), then returns. A batch that is still failing keeps retrying in the background until it is delivered, rejected, or out of retries. `flush()` never rejects, and the SDK never exits the process or sets its exit code.

When a batch is not delivered, its event callbacks and `errorHandler` receive one final `DeliveryError` (`final: true`). If `flush()` stops waiting while the batch has a failed attempt, they first receive that failure as non-final (`outcome: 'retrying'`, `final: false`); the final outcome follows when the background retries end, and it can be a success. The `flush()` callback receives the newest failure, or an error with `outcome: 'retrying'` when `flush()` stopped waiting before any attempt failed. Do not resend events for a non-final error. The persistent queue does not send non-final errors: `flush()` returns once the batches are in Redis.

```js
const client = new Analytics(WRITE_KEY, {
  dataPlaneUrl: DATA_PLANE_URL,
  errorHandler: (error) => {
    // For example: "RudderStack rejected the batch (invalid-write-key): HTTP 401 Unauthorized: Invalid write key"
    console.error(error.message, error.statusCode, error.statusText, error.reason);
    if (error.final === false) {
      // The SDK is still retrying this batch; a final outcome follows.
    }
  },
});

client.flush((error) => {
  if (error?.final === false) {
    // flush() stopped waiting; the SDK keeps retrying in the background.
  } else if (error) {
    // error.outcome is 'terminal' or 'retry-exhausted'.
    process.exitCode = 1; // The app decides; the SDK never changes the exit code.
  }
});
```

`DeliveryError` fields:

| Field           | Description                                                                                  |
| :-------------- | :------------------------------------------------------------------------------------------- |
| `outcome`       | `terminal`, `retry-exhausted`, or `retrying` (non-final: the SDK is still retrying)          |
| `final`         | `false` for a `retrying` error; `true` when delivery has ended and no other callback follows |
| `failureReason` | Reason of the last attempt, for example `invalid-write-key`, `server-503`, `client-timeout`  |
| `statusCode`    | HTTP status code of the last attempt, when the server responded                              |
| `statusText`    | HTTP status text of the last attempt, when the server responded                              |
| `reason`        | Up to 1024 UTF-16 code units of the server reason, followed by `…` when truncated            |
| `attempts`      | HTTP attempts made for the batch                                                             |
| `retryAfterMs`  | The server's `Retry-After` delay, when it sent one                                           |
| `code`          | Transport error code, such as `ECONNREFUSED`, when there was no response                     |
| `cause`         | The credential-redacted transport error, when there was no response                          |

`DeliveryError` is a named export of the ESM build and `Analytics.DeliveryError` in both builds.

## Supported calls

Refer to the [**SDK documentation**](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/) for more information on the supported calls.

## Initializing the SDK for data persistence

> **This is a beta feature. Contact us on our [Community Slack](https://rudderstack.com/join-rudderstack-slack-community) in case you face any issues.**

RudderStack has a data persistence feature to persist the events in Redis, leading to better event delivery guarantees. Also, the SDK can retry event delivery multiple times as the queue is maintained in a different process space(Redis).

| To use this feature, you will need to host a Redis server and use it as the intermediary data storage queue. |
| :----------------------------------------------------------------------------------------------------------- |

A sample SDK initialization is shown below:

```
const client = new Analytics(
  "write_key",
  {
    dataPlaneUrl: DATA_PLANE_URL, // required; default path is /v1/batch
    flushAt: <number> = 20,
    flushInterval: <ms> = 20000
    maxInternalQueueSize: <number> = 20000 // the max number of elements that the SDK can hold in memory,
                                                                // this is different than the Redis list created when persistence is enabled
  }
);
client.createPersistenceQueue({ redisOpts: { host: "localhost" } }, err => {})
```

To initialize the data persistence queue, you need to call the `createPersistenceQueue` method which takes two parameters as input - `queueOpts` and a `callback`. The `createPersistenceQueue` method will initialize a Redis list by calling [Bull's](https://github.com/OptimalBits/bull) utility methods.

> **If you do not call `createPersistenceQueue` after initializing the SDK, the SDK will not implement data persistence.**

Read the detailed [documentation](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/#nodejs-sdk-data-persistence) for more information on `createPersistenceQueue` and the other [configurable parameters](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/#configurable-parameters).

### Retries with the persistent queue

The Redis-backed queue uses the durable-queue profile of the shared retry policy. Retry state is stored in each job, so it survives a restart of the process.

- Each job run makes at most one HTTP attempt. A retryable failure adds the job back to the front of the queue with its attempt count, retry reason, first and last attempt times, and the earliest time of the next attempt.
- The delay before the next attempt is `min(30 s, 2^attempts s)` with positive jitter, raised to `Retry-After` and to the `429` fallback delay. With one processor, the retry keeps its place ahead of newer batches while Bull renews its lock. With multiple processors, a wait longer than 25 seconds releases the worker and schedules a delayed job. Waiting does not count as an attempt.
- A job is kept for `jobOpts.maxAge` milliseconds (default 24 hours) from when it was first added. Waiting for a `429` pause does not count an attempt, but the job's age keeps counting. An older job fails with `outcome: 'retry-exhausted'`. Jobs stored by v3 count their age from their first run in v4.
- Terminal responses, expired jobs, and jobs that reach `jobOpts.maxAttempts` (default 10) fail into Bull's failed set with a `DeliveryError`. The event callbacks of the job get the same error. No event is dropped silently. `errorHandler` is not called for job failures; listen to Bull's `failed` event or the event callbacks.
- A `429` pauses the data plane URL and the write key that the job is sent with, also when the job has no attempt left. The pause is kept in the memory of each process. It is not stored in Redis and is not shared between processes (`isMultiProcessor`).
- When the queue starts, the active job of a previous process is added back with its attempt count and retry state.
- Retry attempts send the retry headers, computed from the stored retry state.

### Event flow

For more information on how the event flow occurs with data persistence enabled, refer to the [documentation](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/#event-flow).

### Limitations around data persistence

- Refer to this [page](https://gitter.im/OptimalBits/bull/archives/2018/04/17) to understand the limitations
- For more details on the limitations, read: https://redis.io/topics/cluster-tutorial#redis-cluster-data-sharding
- As a workaround, refer to this page: https://gitter.im/OptimalBits/bull/archives/2018/04/17. We pass a prefix with default value as {rudder}.

## Contact us

If you come across any issues while configuring or using the RudderStack Node.js SDK, you can [**contact us**](https://rudderstack.com/contact/) or start a conversation in our [**Slack**](https://resources.rudderstack.com/join-rudderstack-slack) community.
