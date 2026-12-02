const objectToString = Object.prototype.toString;

type TypedArrayConstructor = new (buffer: ArrayBuffer) => ArrayBufferView;

const TYPED_ARRAY_CONSTRUCTORS: Readonly<Record<string, TypedArrayConstructor | undefined>> = {
  '[object Int8Array]': Int8Array,
  '[object Uint8Array]': Uint8Array,
  '[object Uint8ClampedArray]': Uint8ClampedArray,
  '[object Int16Array]': Int16Array,
  '[object Uint16Array]': Uint16Array,
  '[object Int32Array]': Int32Array,
  '[object Uint32Array]': Uint32Array,
  '[object Float16Array]': (globalThis as { Float16Array?: TypedArrayConstructor }).Float16Array,
  '[object Float32Array]': Float32Array,
  '[object Float64Array]': Float64Array,
  '[object BigInt64Array]': BigInt64Array,
  '[object BigUint64Array]': BigUint64Array,
};

function copyOwnEnumerableProperties(
  source: object,
  target: object,
  seen: WeakMap<object, unknown>,
  skipExistingOwn: boolean = false,
): void {
  const record = source as Record<PropertyKey, unknown>;
  const keys: PropertyKey[] = [
    ...Object.keys(record),
    ...Object.getOwnPropertySymbols(record).filter((sym) =>
      Object.prototype.propertyIsEnumerable.call(record, sym),
    ),
  ];

  for (const key of keys) {
    if (skipExistingOwn && Object.prototype.hasOwnProperty.call(target, key)) {
      continue;
    }
    Object.defineProperty(target, key, {
      value: cloneDeep(record[key], seen),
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
  defaultPrototype: object,
  seen: WeakMap<object, unknown>,
): C {
  if (prototype !== defaultPrototype) {
    Object.setPrototypeOf(cloned, prototype);
  }
  seen.set(source, cloned);
  return cloned;
}

function finalizeClone<T>(
  source: object,
  cloned: object,
  prototype: object | null,
  defaultPrototype: object,
  seen: WeakMap<object, unknown>,
  skipExistingOwn: boolean = false,
): T {
  prepareClone(source, cloned, prototype, defaultPrototype, seen);
  copyOwnEnumerableProperties(source, cloned, seen, skipExistingOwn);
  return cloned as T;
}

function cloneArrayBufferView(
  view: ArrayBufferView,
  tag: string,
): { cloned: ArrayBufferView; defaultPrototype: object } {
  if (Buffer.isBuffer(view)) {
    return { cloned: Buffer.from(view), defaultPrototype: Buffer.prototype };
  }
  const clonedBuffer = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer;
  if (tag === '[object DataView]') {
    return { cloned: new DataView(clonedBuffer), defaultPrototype: DataView.prototype };
  }
  const TypedArrayCtor =
    TYPED_ARRAY_CONSTRUCTORS[tag] ??
    (view.constructor as new (buffer: ArrayBufferLike) => ArrayBufferView);
  return {
    cloned: new TypedArrayCtor(clonedBuffer),
    defaultPrototype: TypedArrayCtor.prototype as object,
  };
}

/**
 * Recursively clones plain data, arrays, Dates (including cross-realm Dates and Date subclasses),
 * boxed primitives, Buffers, TypedArrays, RegExps, Maps, Sets, and objects while preserving
 * circular references and functions.
 */
export function cloneDeep<T>(value: T, seen: WeakMap<object, unknown> = new WeakMap()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return seen.get(value) as T;
  }

  const tag = objectToString.call(value);
  const prototype = Object.getPrototypeOf(value) as object | null;

  if (tag === '[object Date]') {
    return finalizeClone(
      value,
      new Date(Date.prototype.getTime.call(value)),
      prototype,
      Date.prototype,
      seen,
    );
  }

  if (tag === '[object RegExp]') {
    const sourceRegExp = value as unknown as RegExp;
    const cloned = new RegExp(sourceRegExp.source, sourceRegExp.flags);
    cloned.lastIndex = sourceRegExp.lastIndex;
    return finalizeClone(value, cloned, prototype, RegExp.prototype, seen);
  }

  if (tag === '[object Number]') {
    return finalizeClone(
      value,
      new Number(Number.prototype.valueOf.call(value)),
      prototype,
      Number.prototype,
      seen,
    );
  }

  if (tag === '[object Boolean]') {
    return finalizeClone(
      value,
      new Boolean(Boolean.prototype.valueOf.call(value)),
      prototype,
      Boolean.prototype,
      seen,
    );
  }

  if (tag === '[object String]') {
    return finalizeClone(
      value,
      new String(String.prototype.valueOf.call(value)),
      prototype,
      String.prototype,
      seen,
      true,
    );
  }

  if (ArrayBuffer.isView(value)) {
    const { cloned, defaultPrototype } = cloneArrayBufferView(value, tag);
    return finalizeClone(value, cloned, prototype, defaultPrototype, seen, true);
  }

  if (tag === '[object ArrayBuffer]') {
    const cloned = ArrayBuffer.prototype.slice.call(value, 0);
    return finalizeClone(value, cloned, prototype, ArrayBuffer.prototype, seen);
  }

  if (Array.isArray(value)) {
    const cloned = prepareClone(value, [] as unknown[], prototype, Array.prototype, seen);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    copyOwnEnumerableProperties(value, cloned, seen, true);
    return cloned as T;
  }

  if (tag === '[object Map]') {
    const cloned = prepareClone(value, new Map<unknown, unknown>(), prototype, Map.prototype, seen);
    for (const [key, entry] of Map.prototype.entries.call(value)) {
      cloned.set(cloneDeep(key, seen), cloneDeep(entry, seen));
    }
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object Set]') {
    const cloned = prepareClone(value, new Set<unknown>(), prototype, Set.prototype, seen);
    for (const entry of Set.prototype.values.call(value)) {
      cloned.add(cloneDeep(entry, seen));
    }
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag !== '[object Object]' && tag !== '[object Arguments]') {
    return value;
  }

  const cloned = Object.create(prototype) as Record<PropertyKey, unknown>;
  seen.set(value, cloned);
  copyOwnEnumerableProperties(value, cloned, seen);
  return cloned as T;
}
