/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
const { default: test } = require('ava');
const vm = require('node:vm');
const Analytics = require('../dist/cjs/index');
const { cloneDeep } = require('../dist/cjs/utils/clone-deep');
const { valueType } = require('../dist/cjs/utils/value-type');
const {
  isString,
  joinList,
  md5Hex,
  removeTrailingSlash,
} = require('../dist/cjs/utils/string-utils');

test('cloneDeep clones nested objects, arrays, Dates, RegExps, Buffers, TypedArrays, Maps, and Sets independently', (t) => {
  const sym = Symbol('meta');
  const fn = () => 'ok';
  const original = {
    a: 1,
    nested: { items: [1, { label: 'x' }] },
    date: new Date('2026-11-30T00:00:00.000Z'),
    regex: /rudder/gi,
    buf: Buffer.from('hello'),
    bytes: new Uint8Array([1, 2, 3]),
    view: new DataView(new ArrayBuffer(4)),
    ab: new Uint8Array([9, 8]).buffer,
    map: new Map([['k', { v: 1 }]]),
    set: new Set([{ v: 2 }]),
    fn,
    [sym]: { secret: true },
  };
  original.regex.lastIndex = 3;
  original.view.setUint8(0, 42);

  const cloned = cloneDeep(original);
  t.not(cloned, original);
  t.not(cloned.nested, original.nested);
  t.not(cloned.nested.items, original.nested.items);
  t.not(cloned.date, original.date);
  t.is(cloned.date.getTime(), original.date.getTime());
  t.not(cloned.regex, original.regex);
  t.is(cloned.regex.source, 'rudder');
  t.is(cloned.regex.flags, 'gi');
  t.is(cloned.regex.lastIndex, 3);
  t.true(Buffer.isBuffer(cloned.buf));
  t.not(cloned.buf, original.buf);
  t.deepEqual(cloned.buf, original.buf);
  t.not(cloned.bytes, original.bytes);
  t.deepEqual(Array.from(cloned.bytes), [1, 2, 3]);
  t.not(cloned.view, original.view);
  t.is(cloned.view.getUint8(0), 42);
  t.not(cloned.ab, original.ab);
  t.deepEqual(Array.from(new Uint8Array(cloned.ab)), [9, 8]);
  t.not(cloned.map, original.map);
  t.not(cloned.map.get('k'), original.map.get('k'));
  t.deepEqual(cloned.map.get('k'), { v: 1 });
  t.not(cloned.set, original.set);
  t.deepEqual(Array.from(cloned.set), [{ v: 2 }]);
  t.is(cloned.fn, fn);
  t.not(cloned[sym], original[sym]);
  t.deepEqual(cloned[sym], { secret: true });

  // Mutating the clone must not mutate the original
  cloned.nested.items[1].label = 'changed';
  cloned.buf[0] = 0;
  t.is(original.nested.items[1].label, 'x');
  t.is(original.buf.toString(), 'hello');
});

test('cloneDeep preserves circular references and null-prototype objects without prototype pollution', (t) => {
  const circular = { name: 'root' };
  circular.self = circular;
  const clonedCircular = cloneDeep(circular);
  t.not(clonedCircular, circular);
  t.is(clonedCircular.self, clonedCircular);

  const nullProto = Object.create(null);
  nullProto.key = 'val';
  const clonedNullProto = cloneDeep(nullProto);
  t.is(Object.getPrototypeOf(clonedNullProto), null);
  t.is(clonedNullProto.key, 'val');

  const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
  const clonedProtoPayload = cloneDeep(protoPayload);
  t.is({}.polluted, undefined);
  t.is(Object.prototype.polluted, undefined);
  t.is(clonedProtoPayload.safe, 1);
  t.true(Object.prototype.hasOwnProperty.call(clonedProtoPayload, '__proto__'));
});

test('cloneDeep handles cross-realm Dates, Date subclasses, custom Date toJSON, and boxed primitives', (t) => {
  const crossRealmDate = vm.runInNewContext('new Date("2026-11-30T12:34:56.000Z")');
  const clonedCrossRealmDate = cloneDeep(crossRealmDate);
  t.not(clonedCrossRealmDate, crossRealmDate);
  t.is(Object.prototype.toString.call(clonedCrossRealmDate), '[object Date]');
  t.is(clonedCrossRealmDate.toISOString(), '2026-11-30T12:34:56.000Z');
  t.is(JSON.stringify(clonedCrossRealmDate), '"2026-11-30T12:34:56.000Z"');

  // Verify Analytics.track() accepts and enqueues a cross-realm Date cleanly
  const client = new Analytics('test-key', { enable: false });
  t.notThrows(() => {
    client.track({ userId: 'u1', event: 'Cross Realm Date', timestamp: crossRealmDate });
  });

  class CustomDate extends Date {
    toJSON() {
      return `custom:${this.getTime()}`;
    }
  }
  const subclassDate = new CustomDate('2026-11-30T00:00:00.000Z');
  const clonedSubclass = cloneDeep(subclassDate);
  t.true(clonedSubclass instanceof CustomDate);
  t.is(JSON.stringify(clonedSubclass), JSON.stringify(subclassDate));

  const ownToJsonDate = new Date('2026-11-30T00:00:00.000Z');
  ownToJsonDate.toJSON = () => 'own-json';
  const clonedOwnToJson = cloneDeep(ownToJsonDate);
  t.is(JSON.stringify(clonedOwnToJson), '"own-json"');

  const boxedNum = new Number(42);
  boxedNum.tag = 'num';
  const clonedNum = cloneDeep(boxedNum);
  t.not(clonedNum, boxedNum);
  t.is(clonedNum.valueOf(), 42);
  t.is(JSON.stringify(clonedNum), '42');
  t.is(clonedNum.tag, 'num');

  const boxedBool = new Boolean(true);
  const clonedBool = cloneDeep(boxedBool);
  t.not(clonedBool, boxedBool);
  t.is(clonedBool.valueOf(), true);
  t.is(JSON.stringify(clonedBool), 'true');

  const boxedStr = new String('rudder');
  boxedStr.extra = 1;
  const clonedStr = cloneDeep(boxedStr);
  t.not(clonedStr, boxedStr);
  t.is(clonedStr.valueOf(), 'rudder');
  t.is(JSON.stringify(clonedStr), '"rudder"');
  t.is(clonedStr.extra, 1);

  const crossRealmRegExp = vm.runInNewContext('/abc/gi');
  const clonedCrossRealmRegExp = cloneDeep(crossRealmRegExp);
  t.is(clonedCrossRealmRegExp.source, 'abc');
  t.is(clonedCrossRealmRegExp.flags, 'gi');

  const crossRealmMap = vm.runInNewContext('new Map([["k", { n: 7 }]])');
  const clonedCrossRealmMap = cloneDeep(crossRealmMap);
  t.deepEqual(clonedCrossRealmMap.get('k'), { n: 7 });

  const crossRealmSet = vm.runInNewContext('new Set([{ n: 8 }])');
  const clonedCrossRealmSet = cloneDeep(crossRealmSet);
  t.deepEqual(Array.from(clonedCrossRealmSet), [{ n: 8 }]);
});

test('cloneDeep preserves own enumerable properties, symbols, cycles, and custom serializers on Maps, Sets, Views, ArrayBuffers, and Arrays', (t) => {
  const sym = Symbol('serializer-meta');

  const map = new Map([['plan', 'pro']]);
  map.toJSON = function () {
    return Object.fromEntries(this);
  };
  map.meta = { tier: 1 };
  map[sym] = { tag: 'map-sym' };
  map.self = map;

  const set = new Set(['alpha', 'beta']);
  set.toJSON = function () {
    return Array.from(this);
  };
  set[sym] = { tag: 'set-sym' };

  const shared = new SharedArrayBuffer(4);
  const sharedBytes = new Uint8Array(shared, 1, 2);
  sharedBytes.set([10, 20]);
  sharedBytes.toJSON = function () {
    return Array.from(this);
  };
  sharedBytes.self = sharedBytes;

  class HexBytes extends Uint8Array {
    constructor(hex) {
      super(Buffer.from(hex, 'hex'));
    }
    toJSON() {
      return { hex: Buffer.from(this).toString('hex') };
    }
  }
  const subTyped = new HexBytes('cafe');
  subTyped.label = 'bytes';

  class MeasuredBytes extends Uint8Array {
    #unit = 'ms';

    toJSON() {
      return { values: Array.from(this), unit: this.#unit };
    }
  }
  const measuredTyped = new MeasuredBytes([12, 34]);
  measuredTyped.tag = 'latency';

  class StrictHexBytes extends Uint8Array {
    constructor(hex) {
      if (typeof hex !== 'string') {
        throw new TypeError('hex string required');
      }
      super(Buffer.from(hex, 'hex'));
    }
    toJSON() {
      return { strictHex: Buffer.from(this).toString('hex') };
    }
  }
  const strictSubTyped = new StrictHexBytes('beef');

  class CustomDataView extends DataView {
    #unit = 'bytes';

    toJSON() {
      return { bytes: [this.getUint8(0), this.getUint8(1)], unit: this.#unit };
    }
  }
  const view = new CustomDataView(new Uint8Array([3, 4]).buffer);
  view.extra = { ok: true };

  const buf = Buffer.from([7, 8]);
  buf.toJSON = function () {
    return { customBuf: Array.from(this) };
  };

  const ab = new Uint8Array([5, 6]).buffer;
  ab.toJSON = function () {
    return Array.from(new Uint8Array(this));
  };

  const arr = [1, 2];
  arr.toJSON = function () {
    return { items: [...this] };
  };
  arr.meta = { page: 1 };

  const crossRealmMap = vm.runInNewContext(
    'const m = new Map([["plan", "enterprise"]]); m.toJSON = function () { return Object.fromEntries(this); }; m;',
  );

  const cloned = cloneDeep({
    map,
    set,
    sharedBytes,
    subTyped,
    measuredTyped,
    strictSubTyped,
    view,
    buf,
    ab,
    arr,
    crossRealmMap,
  });

  t.not(cloned.map, map);
  t.is(cloned.map.self, cloned.map);
  t.not(cloned.map.meta, map.meta);
  t.deepEqual(cloned.map.meta, { tier: 1 });
  t.not(cloned.map[sym], map[sym]);
  t.deepEqual(cloned.map[sym], { tag: 'map-sym' });

  t.not(cloned.set, set);
  t.not(cloned.set[sym], set[sym]);
  t.deepEqual(cloned.set[sym], { tag: 'set-sym' });

  t.not(cloned.sharedBytes, sharedBytes);
  t.is(cloned.sharedBytes.self, cloned.sharedBytes);
  t.deepEqual(Array.from(cloned.sharedBytes), [10, 20]);

  t.true(cloned.subTyped instanceof HexBytes);
  t.is(cloned.subTyped.label, 'bytes');

  t.not(cloned.measuredTyped, measuredTyped);
  t.true(cloned.measuredTyped instanceof MeasuredBytes);
  t.is(cloned.measuredTyped.tag, 'latency');

  t.not(cloned.strictSubTyped, strictSubTyped);
  t.true(cloned.strictSubTyped instanceof StrictHexBytes);

  t.true(cloned.view instanceof CustomDataView);
  t.not(cloned.view.extra, view.extra);
  t.deepEqual(cloned.view.extra, { ok: true });

  t.not(cloned.arr, arr);
  t.not(cloned.arr.meta, arr.meta);
  t.deepEqual(cloned.arr.meta, { page: 1 });

  t.deepEqual(JSON.parse(JSON.stringify(cloned)), {
    map: { plan: 'pro' },
    set: ['alpha', 'beta'],
    sharedBytes: [10, 20],
    subTyped: { hex: 'cafe' },
    measuredTyped: { values: [12, 34], unit: 'ms' },
    strictSubTyped: { strictHex: 'beef' },
    view: { bytes: [3, 4], unit: 'bytes' },
    buf: { customBuf: [7, 8] },
    ab: [5, 6],
    arr: { items: [1, 2] },
    crossRealmMap: { plan: 'enterprise' },
  });
});

test('cloneDeep returns unhandled built-in tags as-is and preserves URL and Error payloads', async (t) => {
  class SerializableError extends Error {
    toJSON() {
      return { message: this.message };
    }
  }

  const url = new URL('https://example.com');
  const cause = new Error('root cause');
  const err = new SerializableError('boom', { cause });
  const weakMap = new WeakMap();
  const promise = Promise.resolve('ok');

  const cloned = cloneDeep({ url, err, weakMap, promise });
  t.is(cloned.url, url);
  t.is(cloned.err, err);
  t.is(cloned.err.message, 'boom');
  t.is(cloned.err.cause, cause);
  t.is(cloned.weakMap, weakMap);
  t.is(cloned.promise, promise);

  const sentBodies = [];
  const hookMessages = [];
  const client = new Analytics('test-key', {
    gzip: false,
    flushAt: 10,
    flushInterval: 60_000,
    logLevel: 'none',
    retryCount: 0,
    axiosInstance: {
      post: async (_url, data) => {
        sentBodies.push(JSON.parse(JSON.stringify(data)));
        return { status: 200 };
      },
    },
    beforeEnqueue(event) {
      if (event.properties && event.properties.err) {
        hookMessages.push(event.properties.err.message);
      }
      return event;
    },
  });
  client.flushed = true;

  t.notThrows(() => {
    client.track({
      userId: 'u',
      event: 'Unhandled Tags',
      properties: { link: url, err },
    });
  });

  await client.flush();

  t.deepEqual(hookMessages, ['boom']);
  t.is(sentBodies.length, 1);
  t.is(sentBodies[0].batch[0].properties.link, 'https://example.com/');
  t.deepEqual(sentBodies[0].batch[0].properties.err, { message: 'boom' });
});

test('valueType matches legacy component-type classifications', (t) => {
  t.is(valueType(undefined), 'undefined');
  t.is(valueType(null), 'null');
  t.is(valueType(Number.NaN), 'nan');
  t.is(valueType([1, 2]), 'array');
  t.is(valueType(new Date()), 'date');
  t.is(valueType(/abc/), 'regexp');
  t.is(valueType(new Error('boom')), 'error');
  t.is(valueType(Buffer.from('hi')), 'buffer');
  t.is(valueType('text'), 'string');
  t.is(valueType(new String('boxed')), 'string');
  t.is(valueType(42), 'number');
  t.is(valueType(new Number(42)), 'number');
  t.is(valueType(true), 'boolean');
  t.is(valueType({ a: 1 }), 'object');
  t.is(valueType(Object.create(null)), 'object');
  t.is(
    valueType({
      nodeType: 1,
      nodeName: 'DIV',
      innerHTML: '',
      ownerDocument: {},
      style: {},
      attributes: [],
      nodeValue: null,
    }),
    'element',
  );
  function checkArgs() {
    return valueType(arguments);
  }
  t.is(checkArgs(1, 2), 'arguments');
});

test('string utilities and pure-JS MD5 preserve exact legacy behavior', (t) => {
  t.true(isString('hello'));
  t.true(isString(new String('hello')));
  t.true(isString(vm.runInNewContext('new String("user-123")')));
  t.false(isString(['hello']));
  t.false(isString(new Number(123)));
  t.false(isString(123));
  t.false(isString(null));

  t.is(removeTrailingSlash('https://example.com///'), 'https://example.com');
  t.is(removeTrailingSlash('/v1/batch/'), '/v1/batch');
  t.is(removeTrailingSlash('/v1/batch'), '/v1/batch');

  t.is(joinList([]), '');
  t.is(joinList(['string']), 'string');
  t.is(joinList(['string', 'number'], 'or'), 'string or number');
  t.is(joinList(['a', 'b', 'c'], 'or'), 'a, b or c');
  t.is(joinList(['a', 'b'], ', and'), 'a and b');
  t.is(joinList(['a', 'b', 'c'], ', and'), 'a, b, and c');

  // RFC 1321 MD5 test vectors (including multi-block and UTF-8 inputs)
  t.is(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  t.is(md5Hex('a'), '0cc175b9c0f1b6a831c399e269772661');
  t.is(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  t.is(md5Hex('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
  t.is(md5Hex('abcdefghijklmnopqrstuvwxyz'), 'c3fcd3d76192e4007dfb496cca67e13b');
  t.is(
    md5Hex('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'),
    'd174ab98d277d9f5a5611c2c9f419d9f',
  );
  t.is(
    md5Hex('12345678901234567890123456789012345678901234567890123456789012345678901234567890'),
    '57edf4a22be3c955ac49da2e2107b67a',
  );
  t.is(md5Hex('rudderstack-🚀-utf8'), '958223779382e2653d5bda68df4b87ae');
});

test('cloneDeep keeps caller values for fields that a typed array subclass constructor sets', (t) => {
  class Duration extends Float64Array {
    unit = 'ms';

    toJSON() {
      return { value: this[0], unit: this.unit };
    }
  }
  const duration = new Duration([5]);
  duration.unit = 's';

  const cloned = cloneDeep({ duration });

  t.not(cloned.duration, duration);
  t.true(cloned.duration instanceof Duration);
  t.is(cloned.duration.unit, 's');
  t.deepEqual(JSON.parse(JSON.stringify(cloned)), { duration: { value: 5, unit: 's' } });
});

test('cloneDeep keeps the backing buffer, byte offset, and length of DataViews and TypedArrays', (t) => {
  const record = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
  const view = new DataView(record, 2, 1);
  const words = new Uint16Array(record, 2, 2);
  class Field extends DataView {}
  const field = new Field(record, 4, 3);

  const cloned = cloneDeep({ view, words, field });

  for (const [name, source] of Object.entries({ view, words, field })) {
    const copy = cloned[name];
    t.not(copy, source, name);
    t.not(copy.buffer, source.buffer, name);
    t.is(copy.byteOffset, source.byteOffset, name);
    t.is(copy.byteLength, source.byteLength, name);
    t.is(copy.buffer.byteLength, 8, name);
    t.deepEqual(Array.from(new Uint8Array(copy.buffer)), [1, 2, 3, 4, 5, 6, 7, 8], name);
  }
  t.is(cloned.view.getUint8(0), 3);
  t.is(cloned.words.length, 2);
  t.true(cloned.field instanceof Field);

  cloned.view.setUint8(0, 99);
  t.is(view.getUint8(0), 3, 'clone must not share the source buffer');
});
