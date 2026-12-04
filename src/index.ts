import { createRequire } from 'module';
import { registerBullLoader } from './load-bull.js';
import type { BullConstructor } from './types.js';

registerBullLoader(() => {
  const requireModule = createRequire(import.meta.url);
  return requireModule('bull') as BullConstructor;
});

export type {
  AliasParams,
  AnalyticsError,
  AnalyticsMessage,
  apiCallback,
  apiObject,
  BatchPayload,
  BeforeEnqueueCallback,
  BeforeEnqueueEvent,
  BeforeEnqueueOnError,
  constructorOptions,
  DeliveryOutcome,
  ErrorHandler,
  EventType,
  FlushCallback,
  FlushData,
  GroupParams,
  IdentifyParams,
  IdentityOptions,
  integrationOptions,
  KnownLogLevel,
  LogLevel,
  PageParams,
  PersistenceQueueCallback,
  PersistenceQueueJobOptions,
  PersistenceQueueOptions,
  PersistenceQueueRedisOptions,
  RetryOptions,
  ScreenParams,
  TrackParams,
} from './types.js';
export { Analytics, default } from './analytics.js';
export { DeliveryError } from './retry.js';
