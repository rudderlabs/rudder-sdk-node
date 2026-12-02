import type { BullConstructor } from './types.js';

let bullLoader: (() => BullConstructor) | undefined;

/** @internal */
export function registerBullLoader(loader: () => BullConstructor): void {
  bullLoader = loader;
}

/** @internal */
export function loadBull(): BullConstructor {
  if (!bullLoader) {
    throw new Error('Persistent queue module loader is not initialized.');
  }
  return bullLoader();
}
