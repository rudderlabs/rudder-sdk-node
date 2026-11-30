import { createRequire } from 'module';
import { registerBullLoader } from './load-bull.js';
import type { BullConstructor } from './types.js';

registerBullLoader(() => {
  const requireModule = createRequire(import.meta.url);
  return requireModule('bull') as BullConstructor;
});

export * from './types.js';
export { Analytics, default } from './analytics.js';
