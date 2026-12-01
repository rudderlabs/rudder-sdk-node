const objectToString = Object.prototype.toString;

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

function cloneArrayBufferView(view: ArrayBufferView): ArrayBufferView {
  if (Buffer.isBuffer(view)) {
    return Buffer.from(view);
  }
  const clonedBuffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
  if (objectToString.call(view) === '[object DataView]') {
    return new DataView(clonedBuffer);
  }
  const TypedArrayCtor = view.constructor as new (buffer: ArrayBufferLike) => ArrayBufferView;
  return new TypedArrayCtor(clonedBuffer);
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
    const cloned = new Date(Date.prototype.getTime.call(value));
    if (prototype !== Date.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object RegExp]') {
    const sourceRegExp = value as unknown as RegExp;
    const cloned = new RegExp(sourceRegExp.source, sourceRegExp.flags);
    cloned.lastIndex = sourceRegExp.lastIndex;
    if (prototype !== RegExp.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object Number]') {
    const cloned = new Number(Number.prototype.valueOf.call(value));
    if (prototype !== Number.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object Boolean]') {
    const cloned = new Boolean(Boolean.prototype.valueOf.call(value));
    if (prototype !== Boolean.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object String]') {
    const cloned = new String(String.prototype.valueOf.call(value));
    if (prototype !== String.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    copyOwnEnumerableProperties(value, cloned, seen, true);
    return cloned as T;
  }

  if (ArrayBuffer.isView(value)) {
    return cloneArrayBufferView(value) as T;
  }

  if (tag === '[object ArrayBuffer]') {
    return ArrayBuffer.prototype.slice.call(value, 0) as T;
  }

  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    if (prototype !== Array.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    return cloned as T;
  }

  if (tag === '[object Map]') {
    const cloned = new Map<unknown, unknown>();
    if (prototype !== Map.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    for (const [key, entry] of Map.prototype.entries.call(value)) {
      cloned.set(cloneDeep(key, seen), cloneDeep(entry, seen));
    }
    return cloned as T;
  }

  if (tag === '[object Set]') {
    const cloned = new Set<unknown>();
    if (prototype !== Set.prototype) {
      Object.setPrototypeOf(cloned, prototype);
    }
    seen.set(value, cloned);
    for (const entry of Set.prototype.values.call(value)) {
      cloned.add(cloneDeep(entry, seen));
    }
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
