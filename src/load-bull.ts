import type { BullConstructor } from './types.js';

let bullLoader: (() => BullConstructor) | undefined;

export function registerBullLoader(loader: () => BullConstructor): void {
  bullLoader = loader;
}

export function loadBull(): BullConstructor {
  if (!bullLoader) {
    throw new Error('Persistent queue module loader is not initialized.');
  }
  return bullLoader();
}
