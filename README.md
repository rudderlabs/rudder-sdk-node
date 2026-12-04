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
  - Supply a URL even when initializing with `enable: false`. To use the legacy `host` option, omit `dataPlaneUrl` or leave it `undefined`. An explicit `null` or empty string fails validation even when `host` is set. A scheme alone (such as `https://`) also fails validation.
  - In TypeScript, validate environment variables before passing them to the constructor. For example, `const url = process.env.DATA_PLANE_URL; if (!url) throw new Error('DATA_PLANE_URL is required');` narrows `url` to `string` for `new Analytics(writeKey, { dataPlaneUrl: url })`.
- **Generated TypeScript declarations**: declarations are generated from strict TypeScript source instead of a handwritten `index.d.ts`. `FlushCallback` types `data` as `BatchPayload | Uint8Array`, and Axios options use strict `axios` / `axios-retry` types.
- **`flush()` return type**: `flush()` now resolves to `FlushData | undefined` instead of `void`. The runtime behavior is unchanged, but typed callers that declare `Promise<void>` no longer compile. For example, `(): Promise<void> => client.flush()` fails. Use `async (): Promise<void> => { await client.flush(); }` or widen the declared type.

### Key improvements in v4

- Native ESM and first-class CommonJS support, plus Deno type checking without `@ts-ignore` or `--allow-read`.
- Direct runtime dependencies reduced from 10 to 3 (`axios`, `axios-retry`, `ms`, plus optional `bull`), removing legacy CJS micro-dependencies and reducing install size and alert churn.

## Using the SDK with Deno

Core in-memory event delivery has been verified with Deno 2.9.6 and the published
SDK version 3.0.12. See the [Deno example](examples/deno/README.md) for a runnable
npm import, required permissions, and current limitations.

The example requires network access and unrestricted `--allow-env` permission.
Bull/Redis persistence is not fully supported on Deno and is not recommended.
Deno can resend timed-out requests, and queue recovery and shutdown have known limitations.

## SDK Initialization Options

`dataPlaneUrl` is required during SDK initialization. All other parameters are optional.

| Name                   | Type     | Default value | Description                                                                                       |
| :--------------------- | :------- | :------------ | :------------------------------------------------------------------------------------------------ |
| `dataPlaneUrl`         | String   | *Required*    | Required data plane URL (no default host). Throws `AssertionError` when missing or blank.         |
| `path`                 | String   | `/v1/batch`                     | Path to batch endpoint.                                                                           |
| `flushAt`              | Number   | 20                              | The number of events to be flushed when reached this limit.                                       |
| `flushInterval`        | Number   | 10000                           | The maximum timespan (in milliseconds) after which the events from the in-memory queue is flushed |
| `maxQueueSize`         | Number   | 460800(500kb)                   | Maximum size in bytes (UTF-8, including the batch envelope) of a batch request body               |
| `maxInternalQueueSize` | Number   | 20000                           | The maximum length of the in-memory queue                                                         |
| `logLevel`             | String   | 'info'                          | Log level. `Ex: 'debug', 'error'`                                                                 |
| `axiosConfig`          | Object   | N/A                             | Axios config                                                                                      |
| `axiosInstance`        | Object   | N/A                             | Axios instance                                                                                    |
| `axiosRetryConfig`     | Object   | N/A                             | Axios retry configuration                                                                         |
| `retryCount`           | Number   | 3                               | Number of times requests will be retried by axios if failed                                       |
| `errorHandler`         | Function | N/A                             | Called when a server request or persistent-queue add fails; without it, the latter is only logged |
| `gzip`                 | Boolean  | true                            | Whether to compress request with gzip or not                                                      |
| `beforeEnqueue`        | Function | N/A                             | Edits or drops each event before it is queued. See [Before-enqueue hook](#before-enqueue-hook)    |
| `beforeEnqueueOnError` | String   | 'send'                          | `'send'` the original event or `'drop'` it when `beforeEnqueue` fails                             |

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

Retry hooks in `axiosRetryConfig` receive credential-redacted error and request snapshots.
The snapshots omit authentication, raw requests, agents, functions, and other live transport objects.
Payload buffers and nested diagnostic data are independent copies. Changes to snapshot fields do not
change the live retry request. Retry decisions, delays, and asynchronous hook results still apply.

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

### Event flow

For more information on how the event flow occurs with data persistence enabled, refer to the [documentation](https://www.rudderstack.com/docs/stream-sources/rudderstack-sdk-integration-guides/rudderstack-node-sdk/#event-flow).

### Limitations around data persistence

- Refer to this [page](https://gitter.im/OptimalBits/bull/archives/2018/04/17) to understand the limitations
- For more details on the limitations, read: https://redis.io/topics/cluster-tutorial#redis-cluster-data-sharding
- As a workaround, refer to this page: https://gitter.im/OptimalBits/bull/archives/2018/04/17. We pass a prefix with default value as {rudder}.

## Contact us

If you come across any issues while configuring or using the RudderStack Node.js SDK, you can [**contact us**](https://rudderstack.com/contact/) or start a conversation in our [**Slack**](https://resources.rudderstack.com/join-rudderstack-slack) community.
