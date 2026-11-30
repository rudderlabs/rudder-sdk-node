function cloneArrayBufferView(view: ArrayBufferView): ArrayBufferView {
  if (Buffer.isBuffer(view)) {
    return Buffer.from(view);
  }
  const clonedBuffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
  if (view instanceof DataView) {
    return new DataView(clonedBuffer);
  }
  const TypedArrayCtor = view.constructor as new (buffer: ArrayBufferLike) => ArrayBufferView;
  return new TypedArrayCtor(clonedBuffer);
}

/**
 * Recursively clones plain data, arrays, Dates, Buffers, TypedArrays, RegExps,
 * Maps, Sets, and objects while preserving circular references and functions.
 */
export function cloneDeep<T>(value: T, seen: WeakMap<object, unknown> = new WeakMap()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return seen.get(value) as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }

  if (value instanceof RegExp) {
    const cloned = new RegExp(value.source, value.flags);
    cloned.lastIndex = value.lastIndex;
    return cloned as T;
  }

  if (ArrayBuffer.isView(value)) {
    return cloneArrayBufferView(value) as T;
  }

  if (value instanceof ArrayBuffer) {
    return value.slice(0) as T;
  }

  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    seen.set(value, cloned);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    return cloned as T;
  }

  if (value instanceof Map) {
    const cloned = new Map<unknown, unknown>();
    seen.set(value, cloned);
    for (const [key, entry] of value.entries()) {
      cloned.set(cloneDeep(key, seen), cloneDeep(entry, seen));
    }
    return cloned as T;
  }

  if (value instanceof Set) {
    const cloned = new Set<unknown>();
    seen.set(value, cloned);
    for (const entry of value.values()) {
      cloned.add(cloneDeep(entry, seen));
    }
    return cloned as T;
  }

  const prototype = Object.getPrototypeOf(value) as object | null;
  const cloned = Object.create(prototype) as Record<PropertyKey, unknown>;
  seen.set(value, cloned);

  const source = value as Record<PropertyKey, unknown>;
  const keys: PropertyKey[] = [
    ...Object.keys(source),
    ...Object.getOwnPropertySymbols(source).filter((sym) =>
      Object.prototype.propertyIsEnumerable.call(source, sym),
    ),
  ];

  for (const key of keys) {
    Object.defineProperty(cloned, key, {
      value: cloneDeep(source[key], seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return cloned as T;
}
