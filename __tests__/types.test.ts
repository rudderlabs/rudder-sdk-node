/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
import Analytics = require('../dist/cjs/index.js');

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
    }
    if (event.type === 'group') {
      const groupId: string = event.groupId;
    }
    // @ts-expect-error event is a string only on track events.
    const name: string = event.event;
    // @ts-expect-error type is one of the API call types.
    if (event.type === 'batch') return null;
    return event;
  },
});

const hook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) => event;
new Analytics('write-key', { dataPlaneUrl, beforeEnqueue: hook, beforeEnqueueOnError: 'send' });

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
type CheckLeaked = LeakedQueueItem;
void (undefined as unknown as CheckLeaked);
