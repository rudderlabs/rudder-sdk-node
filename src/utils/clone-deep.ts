const { toString: objectToString, hasOwnProperty, propertyIsEnumerable } = Object.prototype;
const {
  defineProperty,
  getOwnPropertyDescriptor,
  getOwnPropertySymbols,
  getPrototypeOf,
  isExtensible,
  keys: objectKeys,
  setPrototypeOf,
} = Object;

const getGetter = (proto: object, key: string) => getOwnPropertyDescriptor(proto, key)!.get!;
const getRegExpSource = getGetter(RegExp.prototype, 'source');
const getRegExpFlags = getGetter(RegExp.prototype, 'flags');
const getMapSize = getGetter(Map.prototype, 'size');
const getSetSize = getGetter(Set.prototype, 'size');
const getArrayBufferByteLength = getGetter(ArrayBuffer.prototype, 'byteLength');

type AnyConstructor<R = unknown> = new (...args: unknown[]) => R;
type TypedArrayConstructor = new (
  buffer: ArrayBufferLike,
  byteOffset?: number,
  length?: number,
) => ArrayBufferView;

const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

const TYPED_ARRAY_NAMES = new Set([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);

const BOXED_PRIMITIVES: Readonly<
  Record<
    string,
    { Ctor: new (value: never) => object; passSource?: boolean; skipIndexes?: boolean } | undefined
  >
> = {
  '[object Number]': { Ctor: Number, passSource: true },
  '[object Boolean]': { Ctor: Boolean },
  '[object String]': { Ctor: String, passSource: true, skipIndexes: true },
};

function ownEnumerableKeys(target: object): PropertyKey[] {
  return [
    ...objectKeys(target),
    ...getOwnPropertySymbols(target).filter((sym) => propertyIsEnumerable.call(target, sym)),
  ];
}

function isSkippedIndexKey(key: PropertyKey, skipExistingIndexes: boolean): boolean {
  return skipExistingIndexes && typeof key === 'string' && INDEX_KEY.test(key);
}

function removeExtraOwnProperties(
  source: object,
  target: object,
  skipExistingIndexes: boolean,
): void {
  const targetRecord = target as Record<PropertyKey, unknown>;
  for (const key of ownEnumerableKeys(target)) {
    if (
      !hasOwnProperty.call(source, key) &&
      !isSkippedIndexKey(key, skipExistingIndexes) &&
      getOwnPropertyDescriptor(target, key)?.configurable
    ) {
      delete targetRecord[key];
    }
  }
}

function copyOwnEnumerableProperties(
  source: object,
  target: object,
  seen: WeakMap<object, unknown>,
  skipExistingIndexes: boolean = false,
): void {
  removeExtraOwnProperties(source, target, skipExistingIndexes);

  const targetRecord = target as Record<PropertyKey, unknown>;
  const sourceRecord = source as Record<PropertyKey, unknown>;
  for (const key of ownEnumerableKeys(source)) {
    const existing = getOwnPropertyDescriptor(target, key);
    if (existing && isSkippedIndexKey(key, skipExistingIndexes)) {
      continue;
    }
    const copy = cloneDeep(sourceRecord[key], seen);
    if (existing && !existing.configurable) {
      if (existing.writable) {
        targetRecord[key] = copy;
      }
      continue;
    }
    if (!existing && !isExtensible(target)) {
      continue;
    }
    defineProperty(target, key, {
      value: copy,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function prepareClone<C extends object>(
  source: object,
  cloned: C,
  prototype: object | null,
  seen: WeakMap<object, unknown>,
): C {
  if (getPrototypeOf(cloned) !== prototype) {
    setPrototypeOf(cloned, prototype);
  }
  seen.set(source, cloned);
  return cloned;
}

function finalizeClone<T>(
  source: object,
  cloned: object,
  prototype: object | null,
  seen: WeakMap<object, unknown>,
  skipExistingIndexes: boolean = false,
): T {
  prepareClone(source, cloned, prototype, seen);
  copyOwnEnumerableProperties(source, cloned, seen, skipExistingIndexes);
  return cloned as T;
}

function getPrototypeConstructor(prototype: object | null): AnyConstructor | undefined {
  if (prototype === null) {
    return undefined;
  }
  try {
    const ctor = (prototype as { constructor?: unknown }).constructor;
    return typeof ctor === 'function' ? (ctor as AnyConstructor) : undefined;
  } catch {
    return undefined;
  }
}

function constructWithOwnCtor<R extends object>(
  source: object,
  prototype: object | null,
  argSets: readonly (readonly unknown[])[],
  validate: (candidate: unknown) => candidate is R,
  fallback: () => R,
): R {
  const Ctor = getPrototypeConstructor(prototype);
  if (!Ctor) {
    return fallback();
  }
  for (const args of argSets) {
    try {
      const candidate = new Ctor(...args);
      if (candidate !== source && validate(candidate)) {
        return candidate;
      }
    } catch {
      // Try next argument shape or fall back.
    }
  }
  return fallback();
}

function cloneDate(source: object, prototype: object | null): Date {
  const time = Date.prototype.getTime.call(source);
  return constructWithOwnCtor(
    source,
    prototype,
    [[time]],
    (candidate): candidate is Date => {
      if (objectToString.call(candidate) !== '[object Date]') {
        return false;
      }
      if (!Object.is(Date.prototype.getTime.call(candidate), time)) {
        Date.prototype.setTime.call(candidate, time);
      }
      return true;
    },
    () => new Date(time),
  );
}

function cloneRegExp(source: RegExp, prototype: object | null): RegExp {
  const pattern = getRegExpSource.call(source) as string;
  const flags = getRegExpFlags.call(source) as string;
  const argSets: [string, string][] = [];
  try {
    if (typeof source.source === 'string' && typeof source.flags === 'string') {
      argSets.push([source.source, source.flags]);
    }
  } catch {
    // Ignore throwing public getters.
  }
  if (argSets.length === 0 || argSets[0][0] !== pattern || argSets[0][1] !== flags) {
    argSets.push([pattern, flags]);
  }
  return constructWithOwnCtor(
    source,
    prototype,
    argSets,
    (candidate): candidate is RegExp => {
      if (
        objectToString.call(candidate) !== '[object RegExp]' ||
        getRegExpSource.call(candidate) !== pattern ||
        getRegExpFlags.call(candidate) !== flags
      ) {
        return false;
      }
      if ((candidate as RegExp).lastIndex !== source.lastIndex) {
        (candidate as RegExp).lastIndex = source.lastIndex;
      }
      return true;
    },
    () => {
      const fallback = new RegExp(pattern, flags);
      fallback.lastIndex = source.lastIndex;
      return fallback;
    },
  );
}

function cloneArrayBuffer(source: ArrayBuffer, prototype: object | null): ArrayBuffer {
  const cloned = constructWithOwnCtor(
    source,
    prototype,
    [[source.byteLength]],
    (candidate): candidate is ArrayBuffer =>
      objectToString.call(candidate) === '[object ArrayBuffer]' &&
      getArrayBufferByteLength.call(candidate) === source.byteLength,
    () => new ArrayBuffer(source.byteLength),
  );
  new Uint8Array(cloned).set(new Uint8Array(source));
  return cloned;
}

function cloneArrayShell(source: unknown[], prototype: object | null): unknown[] {
  if (prototype === Array.prototype) {
    return [];
  }
  return constructWithOwnCtor(
    source,
    prototype,
    [[source.length]],
    (candidate): candidate is unknown[] => {
      if (
        !Array.isArray(candidate) ||
        !isExtensible(candidate) ||
        !getOwnPropertyDescriptor(candidate, 'length')?.writable
      ) {
        return false;
      }
      candidate.length = 0;
      return true;
    },
    () => [],
  );
}

function cloneCollection(
  source: object,
  prototype: object | null,
  tag: string,
  seen: WeakMap<object, unknown>,
): Map<unknown, unknown> | Set<unknown> {
  const isMap = tag === '[object Map]';
  const Ctor = (isMap ? Map : Set) as new () => Map<unknown, unknown> | Set<unknown>;
  const getSize = isMap ? getMapSize : getSetSize;
  const rawEntries = Array.from(
    (isMap ? Map.prototype.entries : Set.prototype.values).call(source) as Iterable<unknown>,
  );
  const cloneItem = (item: unknown): unknown =>
    isMap
      ? [
          cloneDeep((item as [unknown, unknown])[0], seen),
          cloneDeep((item as [unknown, unknown])[1], seen),
        ]
      : cloneDeep(item, seen);
  const addItem = (
    target: Map<unknown, unknown> | Set<unknown>,
    item: unknown,
    intrinsic: boolean,
  ): void => {
    if (isMap) {
      const [key, val] = item as [unknown, unknown];
      (intrinsic ? Map.prototype.set : (target as Map<unknown, unknown>).set).call(
        target,
        key,
        val,
      );
    } else {
      (intrinsic ? Set.prototype.add : (target as Set<unknown>).add).call(target, item);
    }
  };

  let cloned = prepareClone(
    source,
    constructWithOwnCtor(
      source,
      prototype,
      [[]],
      (candidate): candidate is Map<unknown, unknown> | Set<unknown> => {
        if (objectToString.call(candidate) !== tag) {
          return false;
        }
        const col = candidate as Map<unknown, unknown> | Set<unknown>;
        if ((getSize.call(col) as number) > 0) {
          (typeof col.clear === 'function' ? col.clear : Ctor.prototype.clear).call(col);
        }
        return getSize.call(col) === 0;
      },
      () => new Ctor(),
    ),
    prototype,
    seen,
  );
  try {
    for (const item of rawEntries) {
      addItem(cloned, cloneItem(item), false);
    }
  } catch {
    const clonedItems = rawEntries.map(cloneItem);
    cloned = prepareClone(
      source,
      constructWithOwnCtor(
        source,
        prototype,
        [[clonedItems]],
        (candidate): candidate is Map<unknown, unknown> | Set<unknown> =>
          objectToString.call(candidate) === tag && getSize.call(candidate) === rawEntries.length,
        () => {
          const fallback = prepareClone(source, new Ctor(), prototype, seen);
          for (const item of rawEntries) {
            addItem(fallback, cloneItem(item), true);
          }
          return fallback;
        },
      ),
      prototype,
      seen,
    );
  }
  copyOwnEnumerableProperties(source, cloned, seen);
  return cloned;
}

function getBuiltInViewConstructor(tag: string): TypedArrayConstructor | undefined {
  if (tag === '[object DataView]') {
    return DataView;
  }
  const name = tag.slice(8, -1);
  if (!TYPED_ARRAY_NAMES.has(name)) {
    return undefined;
  }
  return (globalThis as unknown as Record<string, TypedArrayConstructor | undefined>)[name];
}

function cloneArrayBufferView(
  view: ArrayBufferView,
  tag: string,
  prototype: object | null,
): ArrayBufferView {
  if (Buffer.isBuffer(view)) {
    return Buffer.from(view);
  }
  const { buffer, byteOffset, byteLength } = view;
  const clonedBuffer =
    objectToString.call(buffer) === '[object ArrayBuffer]'
      ? cloneArrayBuffer(buffer as ArrayBuffer, getPrototypeOf(buffer) as object | null)
      : buffer.slice(0);
  const length =
    tag === '[object DataView]' ? byteLength : (view as unknown as { length: number }).length;
  return constructWithOwnCtor(
    view,
    prototype,
    [[clonedBuffer, byteOffset, length]],
    (candidate): candidate is ArrayBufferView => {
      if (
        !ArrayBuffer.isView(candidate) ||
        objectToString.call(candidate) !== tag ||
        candidate.byteOffset !== byteOffset ||
        candidate.byteLength !== byteLength ||
        candidate.buffer.byteLength !== buffer.byteLength
      ) {
        return false;
      }
      return (
        Buffer.compare(
          new Uint8Array(buffer, byteOffset, byteLength),
          new Uint8Array(candidate.buffer, candidate.byteOffset, candidate.byteLength),
        ) === 0
      );
    },
    () => {
      const BuiltInCtor = getBuiltInViewConstructor(tag);
      return BuiltInCtor ? new BuiltInCtor(clonedBuffer, byteOffset, length) : view;
    },
  );
}

/**
 * Recursively clones plain data and built-in types while preserving prototypes, private fields,
 * circular references, and functions.
 */
export function cloneDeep<T>(value: T, seen: WeakMap<object, unknown> = new WeakMap()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return seen.get(value) as T;
  }

  const tag = objectToString.call(value);
  const prototype = getPrototypeOf(value) as object | null;

  if (tag === '[object Date]') {
    return finalizeClone(value, cloneDate(value, prototype), prototype, seen);
  }

  if (tag === '[object RegExp]') {
    return finalizeClone(
      value,
      cloneRegExp(value as unknown as RegExp, prototype),
      prototype,
      seen,
    );
  }

  const boxed = BOXED_PRIMITIVES[tag];
  if (boxed) {
    const primitive = boxed.Ctor.prototype.valueOf.call(value);
    const cloned = constructWithOwnCtor(
      value,
      prototype,
      boxed.passSource ? [[value], [primitive]] : [[primitive]],
      (candidate): candidate is object =>
        objectToString.call(candidate) === tag &&
        Object.is(boxed.Ctor.prototype.valueOf.call(candidate), primitive),
      () => new boxed.Ctor(primitive as never),
    );
    return finalizeClone(value, cloned, prototype, seen, boxed.skipIndexes);
  }

  if (ArrayBuffer.isView(value)) {
    return finalizeClone(value, cloneArrayBufferView(value, tag, prototype), prototype, seen, true);
  }

  if (tag === '[object ArrayBuffer]') {
    return finalizeClone(
      value,
      cloneArrayBuffer(value as unknown as ArrayBuffer, prototype),
      prototype,
      seen,
    );
  }

  if (Array.isArray(value)) {
    const cloned = prepareClone(value, cloneArrayShell(value, prototype), prototype, seen);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    copyOwnEnumerableProperties(value, cloned, seen, true);
    return cloned as T;
  }

  if (tag === '[object Map]' || tag === '[object Set]') {
    return cloneCollection(value, prototype, tag, seen) as T;
  }

  if (tag !== '[object Object]' && tag !== '[object Arguments]') {
    return value;
  }

  const cloned = Object.create(prototype) as Record<PropertyKey, unknown>;
  seen.set(value, cloned);
  copyOwnEnumerableProperties(value, cloned, seen);
  return cloned as T;
}
