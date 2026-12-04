/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
import Analytics, {
  Analytics as NamedAnalytics,
  type BeforeEnqueueCallback,
  type BeforeEnqueueEvent,
  type TrackParams,
} from '../dist/esm/index.js';
import type * as SdkModule from '../dist/esm/index.js';

declare const client: Analytics;

client.identify({ userId: 'user-123' });
client.track({ anonymousId: 'anonymous-123', event: 'Product Viewed' });
client.group({ userId: 'user-123', groupId: 'group-123' });
client.page({ userId: 'user-123' });
client.page({ anonymousId: 'anonymous-123', category: 'Marketing' });
client.page({ userId: 'user-123', name: 'Pricing' });
client.screen({ anonymousId: 'anonymous-123', name: 'Home' });
client.alias({ userId: 'user-123', previousId: 'anonymous-123' });

// @ts-expect-error A page event requires a userId or anonymousId.
client.page({});

// @ts-expect-error The page category must be a string.
client.page({ userId: 'user-123', category: true });

const dataPlaneUrl = 'https://dataplane.test';

// @ts-expect-error dataPlaneUrl (or host) is required.
new Analytics('write-key');
// @ts-expect-error dataPlaneUrl (or host) is required.
new Analytics('write-key', {});
new Analytics('write-key', { host: dataPlaneUrl });

const params: TrackParams = { userId: 'user-123', event: 'Purchased' };
const instance: NamedAnalytics = new NamedAnalytics('write-key', { dataPlaneUrl, enable: false });
instance.track(params);

new Analytics('write-key', {
  dataPlaneUrl,
  beforeEnqueue: (event) => {
    if (event.type === 'track' && event.event === 'Noise') return null;
    event.properties = { redacted: true };
    return event;
  },
  beforeEnqueueOnError: 'drop',
});

new Analytics('write-key', {
  dataPlaneUrl,
  beforeEnqueue: (event) => {
    if (event.type === 'track') {
      const name: string = event.event;
      void name;
    }
    if (event.type === 'group') {
      const groupId: string = event.groupId;
      void groupId;
    }
    // @ts-expect-error event is a string only on track events.
    const invalidName: string = event.event;
    void invalidName;
    // @ts-expect-error type is one of the API call types.
    if (event.type === 'batch') return null;
    return event;
  },
});

const hook: BeforeEnqueueCallback = (event: BeforeEnqueueEvent) => event;
const namespacedHook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) =>
  event;
new Analytics('write-key', { dataPlaneUrl, beforeEnqueue: hook, beforeEnqueueOnError: 'send' });
new Analytics('write-key', {
  dataPlaneUrl,
  beforeEnqueue: namespacedHook,
  beforeEnqueueOnError: 'send',
});

// @ts-expect-error beforeEnqueueOnError only takes 'send' or 'drop'.
new Analytics('write-key', { dataPlaneUrl, beforeEnqueueOnError: 'retry' });

// @ts-expect-error beforeEnqueue must return an event or null.
new Analytics('write-key', { dataPlaneUrl, beforeEnqueue: () => 'event' });

const asyncErrorHandler: Analytics.ErrorHandler = async () => {};
new Analytics('write-key', { dataPlaneUrl, errorHandler: asyncErrorHandler });
new Analytics('write-key', { dataPlaneUrl, errorHandler: () => {} });
new Analytics('write-key', { dataPlaneUrl, errorHandler: (err) => err.message });
new Analytics('write-key', { dataPlaneUrl, errorHandler: async (err) => err.message });

new Analytics('write-key', {
  dataPlaneUrl,
  axiosRetryConfig: {
    onRetry: (_count, error) => {
      const contentType = error.config?.headers.get('Content-Type');
      void contentType;
    },
  },
});

new Analytics('write-key', {
  dataPlaneUrl,
  beforeEnqueue(event) {
    const key: string = this.writeKey;
    const isEnabled: boolean = this.enable;
    void key;
    void isEnabled;
    return event;
  },
});

const writeKey: string = client.writeKey;
const enabled: boolean = client.enable;
void writeKey;
void enabled;

// @ts-expect-error Internal fields are not exposed in generated declarations.
void client.queue;

// @ts-expect-error Internal methods are not exposed in generated declarations.
void client._flushBatch;

// @ts-expect-error Internal types are not exported on the Analytics namespace.
type LeakedQueueItem = Analytics.QueueItem;
// @ts-expect-error Internal Bull types are not exported from the ESM entry point.
type LeakedBullQueue = SdkModule.BullQueue;
void (undefined as unknown as LeakedQueueItem | LeakedBullQueue);
