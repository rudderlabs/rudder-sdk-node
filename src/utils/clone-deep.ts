const objectToString = Object.prototype.toString;
const getRegExpSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')!.get!;
const getRegExpFlags = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags')!.get!;

type AnyConstructor<R = unknown> = new (...args: unknown[]) => R;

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

const BOXED_PRIMITIVES: Readonly<
  Record<string, { Ctor: new (value: never) => object; skipIndexes?: boolean } | undefined>
> = {
  '[object Number]': { Ctor: Number },
  '[object Boolean]': { Ctor: Boolean },
  '[object String]': { Ctor: String, skipIndexes: true },
};

function constructWithOwnCtor<R extends object>(
  prototype: object | null,
  args: readonly unknown[],
  validate: (candidate: unknown) => candidate is R,
  fallback: () => R,
): R {
  const candidateCtor = (prototype as { constructor?: unknown } | null)?.constructor as
    AnyConstructor | undefined;
  if (typeof candidateCtor === 'function') {
    try {
      const candidate = new candidateCtor(...args);
      if (validate(candidate)) {
        return candidate;
      }
    } catch {
      // Fall back when a subclass constructor rejects standard args.
    }
  }
  return fallback();
}

function cloneDate(source: object, prototype: object | null): Date {
  const time = Date.prototype.getTime.call(source);
  return constructWithOwnCtor(
    prototype,
    [time],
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
  const cloned = constructWithOwnCtor(
    prototype,
    [pattern, flags],
    (candidate): candidate is RegExp =>
      objectToString.call(candidate) === '[object RegExp]' &&
      getRegExpSource.call(candidate) === pattern &&
      getRegExpFlags.call(candidate) === flags,
    () => new RegExp(pattern, flags),
  );
  cloned.lastIndex = source.lastIndex;
  return cloned;
}

function cloneArrayBuffer(source: ArrayBuffer): ArrayBuffer {
  try {
    return ArrayBuffer.prototype.slice.call(source, 0);
  } catch {
    const cloned = new ArrayBuffer(source.byteLength);
    new Uint8Array(cloned).set(new Uint8Array(source));
    return cloned;
  }
}

function cloneArrayShell(source: unknown[], prototype: object | null): unknown[] {
  if (prototype === Array.prototype) {
    return [];
  }
  const cloned = constructWithOwnCtor(
    prototype,
    [source.length],
    (candidate): candidate is unknown[] => Array.isArray(candidate),
    () => [],
  );
  cloned.length = 0;
  return cloned;
}

function cloneCollection<C extends Map<unknown, unknown> | Set<unknown>>(
  prototype: object | null,
  tag: string,
  BuiltInCtor: new () => C,
): C {
  return constructWithOwnCtor(
    prototype,
    [],
    (candidate): candidate is C => {
      if (objectToString.call(candidate) !== tag) {
        return false;
      }
      (BuiltInCtor.prototype as C).clear.call(candidate);
      return true;
    },
    () => new BuiltInCtor(),
  );
}

function cloneArrayBufferView(
  view: ArrayBufferView,
  tag: string,
  prototype: object | null,
): ArrayBufferView {
  if (Buffer.isBuffer(view)) {
    return Buffer.from(view);
  }
  const clonedBuffer =
    objectToString.call(view.buffer) === '[object ArrayBuffer]'
      ? cloneArrayBuffer(view.buffer as ArrayBuffer)
      : view.buffer.slice(0);
  const length =
    tag === '[object DataView]' ? view.byteLength : (view as unknown as { length: number }).length;
  return constructWithOwnCtor(
    prototype,
    [clonedBuffer, view.byteOffset, length],
    (candidate): candidate is ArrayBufferView => {
      if (
        !ArrayBuffer.isView(candidate) ||
        objectToString.call(candidate) !== tag ||
        candidate.byteOffset !== view.byteOffset ||
        candidate.byteLength !== view.byteLength ||
        candidate.buffer.byteLength !== view.buffer.byteLength
      ) {
        return false;
      }
      const sourceBytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const candidateBytes = new Uint8Array(
        candidate.buffer,
        candidate.byteOffset,
        candidate.byteLength,
      );
      return Buffer.compare(sourceBytes, candidateBytes) === 0;
    },
    () => {
      const BuiltInCtor = tag === '[object DataView]' ? DataView : TYPED_ARRAY_CONSTRUCTORS[tag];
      return BuiltInCtor ? new BuiltInCtor(clonedBuffer, view.byteOffset, length) : view;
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
  const prototype = Object.getPrototypeOf(value) as object | null;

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
      prototype,
      [primitive],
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
    return finalizeClone(value, cloneArrayBuffer(value as unknown as ArrayBuffer), prototype, seen);
  }

  if (Array.isArray(value)) {
    const cloned = prepareClone(value, cloneArrayShell(value, prototype), prototype, seen);
    for (const [index, entry] of value.entries()) {
      cloned[index] = cloneDeep(entry, seen);
    }
    copyOwnEnumerableProperties(value, cloned, seen, true);
    return cloned as T;
  }

  if (tag === '[object Map]') {
    const cloned = prepareClone(value, cloneCollection(prototype, tag, Map), prototype, seen);
    for (const [key, entry] of Map.prototype.entries.call(value)) {
      cloned.set(cloneDeep(key, seen), cloneDeep(entry, seen));
    }
    copyOwnEnumerableProperties(value, cloned, seen);
    return cloned as T;
  }

  if (tag === '[object Set]') {
    const cloned = prepareClone(value, cloneCollection(prototype, tag, Set), prototype, seen);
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
