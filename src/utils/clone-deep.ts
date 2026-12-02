const objectToString = Object.prototype.toString;

type TypedArrayConstructor = new (
  buffer: ArrayBufferLike,
  byteOffset?: number,
  length?: number,
) => ArrayBufferView;

// Integer-index keys, such as typed array elements or array entries.
const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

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

/**
 * Copies the own enumerable properties of `source` to `target`.
 *
 * With `skipExistingIndexes`, integer-index keys that `target` already has are skipped, because
 * the clone already holds those elements. Other keys are always copied, so a caller's value
 * replaces a value that a subclass constructor set on the clone.
 */
function copyOwnEnumerableProperties(
  source: object,
  target: object,
  seen: WeakMap<object, unknown>,
  skipExistingIndexes: boolean = false,
): void {
  const record = source as Record<PropertyKey, unknown>;
  const keys: PropertyKey[] = [
    ...Object.keys(record),
    ...Object.getOwnPropertySymbols(record).filter((sym) =>
      Object.prototype.propertyIsEnumerable.call(record, sym),
    ),
  ];

  for (const key of keys) {
    const existing = Object.getOwnPropertyDescriptor(target, key);
    if (skipExistingIndexes && existing && typeof key === 'string' && INDEX_KEY.test(key)) {
      continue;
    }
    const copy = cloneDeep(record[key], seen);
    if (existing && !existing.configurable) {
      if (existing.writable) {
        (target as Record<PropertyKey, unknown>)[key] = copy;
      }
      continue;
    }
    Object.defineProperty(target, key, {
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
  if (Object.getPrototypeOf(cloned) !== prototype) {
    Object.setPrototypeOf(cloned, prototype);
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

function viewLength(view: ArrayBufferView, tag: string): number {
  return tag === '[object DataView]'
    ? view.byteLength
    : (view as unknown as { length: number }).length;
}

function hasSameLayout(candidate: unknown, view: ArrayBufferView, tag: string): boolean {
  return (
    ArrayBuffer.isView(candidate) &&
    objectToString.call(candidate) === tag &&
    candidate.byteOffset === view.byteOffset &&
    candidate.byteLength === view.byteLength &&
    candidate.buffer.byteLength === view.buffer.byteLength
  );
}

/**
 * Clones a TypedArray or DataView with a copy of its whole backing buffer, so the clone keeps
 * the byte offset, the view length, and the bytes outside the view. Buffers copy only their
 * visible bytes.
 */
function cloneArrayBufferView(view: ArrayBufferView, tag: string): ArrayBufferView {
  if (Buffer.isBuffer(view)) {
    return Buffer.from(view);
  }
  const clonedBuffer = view.buffer.slice(0);
  const length = viewLength(view, tag);
  const candidateCtor = view.constructor as TypedArrayConstructor | undefined;
  if (typeof candidateCtor === 'function') {
    try {
      const candidate = new candidateCtor(clonedBuffer, view.byteOffset, length);
      if (hasSameLayout(candidate, view, tag)) {
        const sourceBytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        const candidateBytes = new Uint8Array(
          candidate.buffer,
          candidate.byteOffset,
          candidate.byteLength,
        );
        if (Buffer.compare(sourceBytes, candidateBytes) === 0) {
          return candidate;
        }
      }
    } catch {
      // Fall back to the built-in constructor when a custom subclass constructor
      // does not accept (buffer, byteOffset, length) arguments.
    }
  }
  if (tag === '[object DataView]') {
    return new DataView(clonedBuffer, view.byteOffset, length);
  }
  const BuiltInTypedArrayCtor = TYPED_ARRAY_CONSTRUCTORS[tag];
  if (BuiltInTypedArrayCtor) {
    return new BuiltInTypedArrayCtor(clonedBuffer, view.byteOffset, length);
  }
  return view;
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
    return finalizeClone(value, new Date(Date.prototype.getTime.call(value)), prototype, seen);
  }

  if (tag === '[object RegExp]') {
    const sourceRegExp = value as unknown as RegExp;
    const cloned = new RegExp(sourceRegExp.source, sourceRegExp.flags);
    cloned.lastIndex = sourceRegExp.lastIndex;
    return finalizeClone(value, cloned, prototype, seen);
  }

  if (tag === '[object Number]') {
    return finalizeClone(value, new Number(Number.prototype.valueOf.call(value)), prototype, seen);
  }

  if (tag === '[object Boolean]') {
    return finalizeClone(
      value,
      new Boolean(Boolean.prototype.valueOf.call(value)),
      prototype,
      seen,
    );
  }

  if (tag === '[object String]') {
    return finalizeClone(
      value,
      new String(String.prototype.valueOf.call(value)),
      prototype,
      seen,
      true,
    );
  }

  if (ArrayBuffer.isView(value)) {
    return finalizeClone(value, cloneArrayBufferView(value, tag), prototype, seen, true);
  }

  if (tag === '[object ArrayBuffer]') {
    return finalizeClone(value, ArrayBuffer.prototype.slice.call(value, 0), prototype, seen);
  }

  if (Array.isArray(value)) {
    const cloned = prepareClone(value, [] as unknown[], prototype, seen);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    copyOwnEnumerableProperties(value, cloned, seen, true);
    return cloned as T;
  }

  if (tag === '[object Map]') {
    const cloned = prepareClone(value, new Map<unknown, unknown>(), prototype, seen);
    for (const [key, entry] of Map.prototype.entries.call(value)) {
      cloned.set(cloneDeep(key, seen), cloneDeep(entry, seen));
    }
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object Set]') {
    const cloned = prepareClone(value, new Set<unknown>(), prototype, seen);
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
