import Analytics from './analytics.js';
import { registerBullLoader } from './load-bull.js';
import type { BullConstructor } from './types.js';

registerBullLoader(() => require('bull') as BullConstructor);

export = Analytics;
