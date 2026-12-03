/* eslint-disable unicorn/filename-case, import-x/no-unresolved */
// Verify that Deno type-checks the packaged ESM default export and public types without @ts-ignore.
import Analytics, {
  Analytics as NamedAnalytics,
  type BeforeEnqueueCallback,
  type BeforeEnqueueEvent,
  type TrackParams,
} from '@rudderstack/rudder-sdk-node';

const hook: BeforeEnqueueCallback = (event: BeforeEnqueueEvent) => event;
const namespacedHook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) =>
  event;

const client = new Analytics('deno-type-check-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: hook,
  beforeEnqueueOnError: 'drop',
});

const namedClient = new NamedAnalytics('deno-type-check-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: namespacedHook,
});

const trackPayload: TrackParams = {
  userId: 'user-1',
  event: 'Deno Type Check',
  properties: { ok: true },
};

client.identify({ userId: 'user-1', traits: { plan: 'pro' } });
client.track(trackPayload);
client.page({ anonymousId: 'anon-1', name: 'Home' });
client.screen({ anonymousId: 'anon-1', name: 'Dashboard' });
client.group({ userId: 'user-1', groupId: 'group-1' });
client.alias({ userId: 'user-1', previousId: 'anon-1' });
void client.flush();
void namedClient.flush();
