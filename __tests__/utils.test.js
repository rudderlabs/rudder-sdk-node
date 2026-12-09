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
  const client = new Analytics('test-key', {
    dataPlaneUrl: 'https://dataplane.test',
    enable: false,
  });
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
    dataPlaneUrl: 'https://dataplane.test',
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

test('cloneDeep constructs built-in subclasses through their own constructors so private fields stay initialized', (t) => {
  class TaggedMap extends Map {
    #tag = 'billing';
    label = 'default-map';

    toJSON() {
      return { tag: this.#tag, label: this.label, entries: Object.fromEntries(this) };
    }
  }
  const map = new TaggedMap([['plan', { tier: 'pro' }]]);
  map.label = 'custom-map';

  class TaggedSet extends Set {
    #tag = 'roles';
    label = 'default-set';

    toJSON() {
      return { tag: this.#tag, label: this.label, values: Array.from(this) };
    }
  }
  const set = new TaggedSet(['admin', 'editor']);
  set.label = 'custom-set';

  class ZonedDate extends Date {
    #zone = 'UTC';
    label = 'default-date';

    toJSON() {
      return `${this.toISOString()}[${this.#zone}:${this.label}]`;
    }
  }
  const date = new ZonedDate('2026-12-01T10:20:30.000Z');
  date.label = 'custom-date';

  class NamedRegExp extends RegExp {
    #name = 'id-pattern';

    toJSON() {
      return {
        name: this.#name,
        source: this.source,
        flags: this.flags,
        lastIndex: this.lastIndex,
      };
    }
  }
  const regex = new NamedRegExp('user-\\d+', 'gi');
  regex.lastIndex = 4;

  class MetricList extends Array {
    #unit = 'ms';
    label = 'default-list';

    toJSON() {
      return { unit: this.#unit, label: this.label, values: [...this] };
    }
  }
  const list = new MetricList(10, 20);
  list.label = 'latency';

  class TaggedNumber extends Number {
    #unit = 'USD';

    toJSON() {
      return { value: this.valueOf(), unit: this.#unit };
    }
  }
  const amount = new TaggedNumber(42);

  class TaggedBoolean extends Boolean {
    #scope = 'feature';

    toJSON() {
      return { value: this.valueOf(), scope: this.#scope };
    }
  }
  const flag = new TaggedBoolean(true);

  class TaggedString extends String {
    #kind = 'token';

    toJSON() {
      return { value: this.valueOf(), kind: this.#kind };
    }
  }
  const text = new TaggedString('abc');

  class TaggedArrayBuffer extends ArrayBuffer {
    #label = 'frame';

    toJSON() {
      return { label: this.#label, bytes: Array.from(new Uint8Array(this)) };
    }
  }
  const ab = new TaggedArrayBuffer(2);
  new Uint8Array(ab).set([9, 10]);

  const cloned = cloneDeep({ map, set, date, regex, list, amount, flag, text, ab });

  t.not(cloned.map, map);
  t.true(cloned.map instanceof TaggedMap);
  t.not(cloned.map.get('plan'), map.get('plan'));
  t.not(cloned.set, set);
  t.true(cloned.set instanceof TaggedSet);
  t.not(cloned.date, date);
  t.true(cloned.date instanceof ZonedDate);
  t.is(cloned.date.getTime(), date.getTime());
  t.not(cloned.regex, regex);
  t.true(cloned.regex instanceof NamedRegExp);
  t.is(cloned.regex.lastIndex, 4);
  t.not(cloned.list, list);
  t.true(cloned.list instanceof MetricList);
  t.not(cloned.amount, amount);
  t.true(cloned.amount instanceof TaggedNumber);
  t.not(cloned.flag, flag);
  t.true(cloned.flag instanceof TaggedBoolean);
  t.not(cloned.text, text);
  t.true(cloned.text instanceof TaggedString);
  t.not(cloned.ab, ab);
  t.true(cloned.ab instanceof TaggedArrayBuffer);

  t.deepEqual(JSON.parse(JSON.stringify(cloned)), {
    map: { tag: 'billing', label: 'custom-map', entries: { plan: { tier: 'pro' } } },
    set: { tag: 'roles', label: 'custom-set', values: ['admin', 'editor'] },
    date: '2026-12-01T10:20:30.000Z[UTC:custom-date]',
    regex: { name: 'id-pattern', source: 'user-\\d+', flags: 'gi', lastIndex: 4 },
    list: { unit: 'ms', label: 'latency', values: [10, 20] },
    amount: { value: 42, unit: 'USD' },
    flag: { value: true, scope: 'feature' },
    text: { value: 'abc', kind: 'token' },
    ab: { label: 'frame', bytes: [9, 10] },
  });
});

test('cloneDeep handles zero-arg, pre-populated, strict, and spoofed built-in constructors', (t) => {
  class ZeroArgDate extends Date {
    #zone = 'UTC';

    constructor() {
      super(0);
    }

    toJSON() {
      return `${this.toISOString()}[${this.#zone}]`;
    }
  }
  const zeroArgDate = new ZeroArgDate();
  zeroArgDate.setTime(Date.parse('2026-12-02T00:00:00.000Z'));

  class PrePopulatedMap extends Map {
    #tag = 'defaults';

    constructor() {
      super([['default', 1]]);
    }

    toJSON() {
      return { tag: this.#tag, entries: Object.fromEntries(this) };
    }
  }
  const preMap = new PrePopulatedMap();
  preMap.delete('default');
  preMap.set('actual', 2);

  class PrePopulatedSet extends Set {
    #tag = 'defaults';

    constructor() {
      super(['default']);
    }

    toJSON() {
      return { tag: this.#tag, values: Array.from(this) };
    }
  }
  const preSet = new PrePopulatedSet();
  preSet.delete('default');
  preSet.add('actual');

  class PushArray extends Array {
    #tag = 'pushed';

    constructor(...items) {
      super();
      for (const item of items) {
        this.push(item);
      }
    }

    toJSON() {
      return { tag: this.#tag, values: [...this] };
    }
  }
  const emptyPushArray = new PushArray();

  class StrictDate extends Date {
    constructor(iso) {
      if (typeof iso !== 'string') {
        throw new TypeError('iso string required');
      }
      super(iso);
    }
  }
  const strictDate = new StrictDate('2026-12-03T00:00:00.000Z');

  class StrictMap extends Map {
    constructor(name) {
      if (typeof name !== 'string') {
        throw new TypeError('name required');
      }
      super();
    }
  }
  const strictMap = new StrictMap('orders');
  strictMap.set('id', 9);

  class StrictSet extends Set {
    constructor(name) {
      if (typeof name !== 'string') {
        throw new TypeError('name required');
      }
      super();
    }
  }
  const strictSet = new StrictSet('scopes');
  strictSet.add('write');

  class StrictRegExp extends RegExp {
    constructor(config) {
      if (typeof config !== 'object' || config === null) {
        throw new TypeError('config required');
      }
      super(config.pattern, config.flags);
    }
  }
  const strictRegExp = new StrictRegExp({ pattern: 'ok', flags: 'i' });

  class StrictArray extends Array {
    constructor(items) {
      if (!Array.isArray(items)) {
        throw new TypeError('array required');
      }
      super(...items);
    }
  }
  const strictArray = new StrictArray(['x', 'y']);

  class StrictArrayBuffer extends ArrayBuffer {
    constructor(spec) {
      if (typeof spec !== 'object' || spec === null) {
        throw new TypeError('spec required');
      }
      super(spec.size);
    }
  }
  const strictAb = new StrictArrayBuffer({ size: 2 });
  new Uint8Array(strictAb).set([3, 4]);

  const spoofedDate = new Date('2026-12-03T01:00:00.000Z');
  const fakeDateProto = Object.create(Date.prototype);
  fakeDateProto.constructor = function FakeDate() {
    return {};
  };
  Object.setPrototypeOf(spoofedDate, fakeDateProto);

  const spoofedMap = new Map([['k', 'v']]);
  const fakeMapProto = Object.create(Map.prototype);
  fakeMapProto.constructor = function FakeMap() {
    return {};
  };
  Object.setPrototypeOf(spoofedMap, fakeMapProto);

  const spoofedSet = new Set(['v']);
  const fakeSetProto = Object.create(Set.prototype);
  fakeSetProto.constructor = function FakeSet() {
    return {};
  };
  Object.setPrototypeOf(spoofedSet, fakeSetProto);

  const cloned = cloneDeep({
    zeroArgDate,
    preMap,
    preSet,
    emptyPushArray,
    strictDate,
    strictMap,
    strictSet,
    strictRegExp,
    strictArray,
    strictAb,
    spoofedDate,
    spoofedMap,
    spoofedSet,
  });

  t.is(JSON.stringify(cloned.zeroArgDate), '"2026-12-02T00:00:00.000Z[UTC]"');
  t.deepEqual(JSON.parse(JSON.stringify(cloned.preMap)), {
    tag: 'defaults',
    entries: { actual: 2 },
  });
  t.deepEqual(JSON.parse(JSON.stringify(cloned.preSet)), {
    tag: 'defaults',
    values: ['actual'],
  });
  t.deepEqual(JSON.parse(JSON.stringify(cloned.emptyPushArray)), {
    tag: 'pushed',
    values: [],
  });
  t.true(cloned.strictDate instanceof StrictDate);
  t.is(cloned.strictDate.toISOString(), '2026-12-03T00:00:00.000Z');
  t.true(cloned.strictMap instanceof StrictMap);
  t.is(cloned.strictMap.get('id'), 9);
  t.true(cloned.strictSet instanceof StrictSet);
  t.deepEqual(Array.from(cloned.strictSet), ['write']);
  t.true(cloned.strictRegExp instanceof StrictRegExp);
  t.is(cloned.strictRegExp.source, 'ok');
  t.is(cloned.strictRegExp.flags, 'i');
  t.true(cloned.strictArray instanceof StrictArray);
  t.deepEqual([...cloned.strictArray], ['x', 'y']);
  t.true(cloned.strictAb instanceof StrictArrayBuffer);
  t.deepEqual(Array.from(new Uint8Array(cloned.strictAb)), [3, 4]);
  t.is(cloned.spoofedDate.toISOString(), '2026-12-03T01:00:00.000Z');
  t.is(cloned.spoofedMap.get('k'), 'v');
  t.deepEqual(Array.from(cloned.spoofedSet), ['v']);
});

test('cloneDeep handles cached, counting, read-only, frozen, copy-ctor, species, deleted-field, and throwing-ctor subclasses', (t) => {
  let cachedMapInstance;
  class CachedMap extends Map {
    constructor(entries) {
      super(entries);
      if (cachedMapInstance) {
        return cachedMapInstance;
      }
      cachedMapInstance = this;
    }
  }
  const cachedMap = new CachedMap([['region', 'eu']]);

  let cachedArrayInstance;
  class CachedArray extends Array {
    constructor(...items) {
      super(...items);
      if (cachedArrayInstance) {
        return cachedArrayInstance;
      }
      cachedArrayInstance = this;
    }
  }
  const cachedArray = new CachedArray('a', 'b');

  class CountingMap extends Map {
    #count = 0;

    constructor(entries = [['seed', 0]]) {
      super();
      for (const [key, value] of entries) {
        this.set(key, value);
      }
    }

    set(key, value) {
      if (!this.has(key)) {
        this.#count += 1;
      }
      return super.set(key, value);
    }

    clear() {
      this.#count = 0;
      super.clear();
    }

    toJSON() {
      return { size: this.size, count: this.#count };
    }
  }
  const countingMap = new CountingMap([['plan', 'pro']]);

  class ReadOnlyMap extends Map {
    #locked = false;
    #tag = 'ro-map';

    constructor(entries) {
      super();
      if (entries) {
        for (const [key, value] of entries) {
          super.set(key, value);
        }
      }
      this.#locked = true;
    }

    set(key, value) {
      if (this.#locked) {
        throw new Error('read-only map');
      }
      return super.set(key, value);
    }

    toJSON() {
      return { tag: this.#tag, entries: Object.fromEntries(this) };
    }
  }
  const readOnlyMap = new ReadOnlyMap([['k', 'v']]);

  class ReadOnlySet extends Set {
    #locked = false;
    #tag = 'ro-set';

    constructor(values) {
      super();
      if (values) {
        for (const value of values) {
          super.add(value);
        }
      }
      this.#locked = true;
    }

    add(value) {
      if (this.#locked) {
        throw new Error('read-only set');
      }
      return super.add(value);
    }

    toJSON() {
      return { tag: this.#tag, values: Array.from(this) };
    }
  }
  const readOnlySet = new ReadOnlySet(['x', 'y']);

  class Money extends Number {
    #currency;

    constructor(amount, currency = 'USD') {
      super(amount);
      this.#currency = amount instanceof Money ? amount.#currency : currency;
    }

    toJSON() {
      return `${this.#currency} ${this.valueOf()}`;
    }
  }
  const eurMoney = new Money(12, 'EUR');

  class StrictNumber extends Number {
    #unit = 'px';

    constructor(value) {
      if (typeof value !== 'number') {
        throw new TypeError('primitive number required');
      }
      super(value);
    }

    toJSON() {
      return `${this.valueOf()}${this.#unit}`;
    }
  }
  const strictNum = new StrictNumber(16);

  class LabeledString extends String {
    #lang;

    constructor(text, lang = 'en') {
      super(text);
      this.#lang = text instanceof LabeledString ? text.#lang : lang;
    }

    toJSON() {
      return `${this.#lang}:${this.valueOf()}`;
    }
  }
  const frLabel = new LabeledString('bonjour', 'fr');

  class FrozenRegExp extends RegExp {
    #label = 'frozen-rx';

    constructor(pattern, flags) {
      super(pattern, flags);
      Object.freeze(this);
    }

    toJSON() {
      return { label: this.#label, source: this.source, flags: this.flags };
    }
  }
  const frozenRx = new FrozenRegExp('abc', 'i');

  class FrozenArray extends Array {
    constructor(...items) {
      super(...items);
      Object.freeze(this);
    }
  }
  const frozenArr = new FrozenArray(1, 2);

  class RouteMatcher extends RegExp {
    #kind = 'route';
    #raw;

    constructor(raw, flags) {
      super(`^${raw}$`, flags);
      this.#raw = raw;
    }

    get source() {
      return this.#raw;
    }

    toJSON() {
      return { kind: this.#kind, raw: this.#raw, full: super.source };
    }
  }
  const routeMatcher = new RouteMatcher('users', 'i');

  class SpeciesArrayBuffer extends ArrayBuffer {
    #label = 'frame';

    static get [Symbol.species]() {
      return ArrayBuffer;
    }

    toJSON() {
      return [this.#label, ...new Uint8Array(this)];
    }
  }
  const speciesBuf = new SpeciesArrayBuffer(2);
  new Uint8Array(speciesBuf).set([8, 9]);

  class SlicedBuffer extends ArrayBuffer {
    #label = 'frame';

    slice(begin, end) {
      const sliced = super.slice(begin, end);
      const copy = new SlicedBuffer(sliced.byteLength);
      new Uint8Array(copy).set(new Uint8Array(sliced));
      return copy;
    }

    getLabel() {
      return this.#label;
    }
  }
  const backingBuf = new SlicedBuffer(2);
  new Uint8Array(backingBuf).set([8, 9]);
  const viewOverSubclassBuf = new DataView(backingBuf, 0, 1);
  viewOverSubclassBuf.toJSON = function () {
    return [this.buffer.getLabel(), this.getUint8(0)];
  };

  class RegionMap extends Map {
    region = 'us';

    toJSON() {
      return { ...this, ...Object.fromEntries(this) };
    }
  }
  const regionMap = new RegionMap([['plan', 'pro']]);
  delete regionMap.region;

  const throwingCtorDate = new Date('2026-12-03T06:00:00.000Z');
  const throwingProto = Object.create(Date.prototype);
  Object.defineProperty(throwingProto, 'constructor', {
    get() {
      throw new Error('constructor getter failed');
    },
  });
  Object.setPrototypeOf(throwingCtorDate, throwingProto);

  const cloned = cloneDeep({
    cachedMap,
    cachedArray,
    countingMap,
    readOnlyMap,
    readOnlySet,
    eurMoney,
    strictNum,
    frLabel,
    frozenRx,
    frozenArr,
    routeMatcher,
    speciesBuf,
    viewOverSubclassBuf,
    regionMap,
    throwingCtorDate,
  });

  t.not(cloned.cachedMap, cachedMap);
  t.deepEqual(Object.fromEntries(cachedMap), { region: 'eu' });
  t.deepEqual(Object.fromEntries(cloned.cachedMap), { region: 'eu' });

  t.not(cloned.cachedArray, cachedArray);
  t.deepEqual([...cachedArray], ['a', 'b']);
  t.deepEqual([...cloned.cachedArray], ['a', 'b']);

  t.deepEqual(JSON.parse(JSON.stringify(cloned.countingMap)), { size: 1, count: 1 });
  t.deepEqual(JSON.parse(JSON.stringify(cloned.readOnlyMap)), {
    tag: 'ro-map',
    entries: { k: 'v' },
  });
  t.deepEqual(JSON.parse(JSON.stringify(cloned.readOnlySet)), {
    tag: 'ro-set',
    values: ['x', 'y'],
  });
  t.is(JSON.parse(JSON.stringify(cloned.eurMoney)), 'EUR 12');
  t.is(JSON.parse(JSON.stringify(cloned.strictNum)), '16px');
  t.is(JSON.parse(JSON.stringify(cloned.frLabel)), 'fr:bonjour');
  t.deepEqual(JSON.parse(JSON.stringify(cloned.frozenRx)), {
    label: 'frozen-rx',
    source: 'abc',
    flags: 'i',
  });
  t.deepEqual([...cloned.frozenArr], [1, 2]);
  t.deepEqual(JSON.parse(JSON.stringify(cloned.routeMatcher)), {
    kind: 'route',
    raw: 'users',
    full: '^users$',
  });
  t.deepEqual(JSON.parse(JSON.stringify(cloned.speciesBuf)), ['frame', 8, 9]);
  t.deepEqual(JSON.parse(JSON.stringify(cloned.viewOverSubclassBuf)), ['frame', 8]);
  t.deepEqual(JSON.parse(JSON.stringify(cloned.regionMap)), { plan: 'pro' });
  t.is(cloned.throwingCtorDate.toISOString(), '2026-12-03T06:00:00.000Z');
});

test('cloneDeep uses intrinsic ArrayBuffer byteLength and preserves circular identity in read-only collections', (t) => {
  class MaskedLengthBuffer extends ArrayBuffer {
    #tag = 'masked';

    get byteLength() {
      return 1;
    }

    getTag() {
      return this.#tag;
    }
  }
  const maskedBuf = new MaskedLengthBuffer(4);
  new Uint8Array(maskedBuf).set([11, 22, 33, 44]);

  class ReadOnlyCircularMap extends Map {
    #locked = false;
    #tag = 'ro-cycle-map';

    constructor(entries) {
      super();
      if (entries) {
        for (const [k, v] of entries) {
          super.set(k, v);
        }
      }
      this.#locked = true;
    }

    set(key, value) {
      if (this.#locked) {
        throw new Error('read-only map');
      }
      return super.set(key, value);
    }

    getTag() {
      return this.#tag;
    }
  }
  const mapChild = { name: 'child' };
  const roCircularMap = new ReadOnlyCircularMap([['child', mapChild]]);
  mapChild.owner = roCircularMap;

  class ReadOnlyCircularSet extends Set {
    #locked = false;
    #tag = 'ro-cycle-set';

    constructor(values) {
      super();
      if (values) {
        for (const v of values) {
          super.add(v);
        }
      }
      this.#locked = true;
    }

    add(value) {
      if (this.#locked) {
        throw new Error('read-only set');
      }
      return super.add(value);
    }

    getTag() {
      return this.#tag;
    }
  }
  const setChild = { name: 'set-child' };
  const roCircularSet = new ReadOnlyCircularSet([setChild]);
  setChild.owner = roCircularSet;

  const cloned = cloneDeep({ maskedBuf, roCircularMap, roCircularSet });

  t.not(cloned.maskedBuf, maskedBuf);
  t.true(cloned.maskedBuf instanceof MaskedLengthBuffer);
  t.is(cloned.maskedBuf.getTag(), 'masked');
  t.deepEqual(Array.from(new Uint8Array(cloned.maskedBuf)), [11, 22, 33, 44]);

  t.not(cloned.roCircularMap, roCircularMap);
  t.true(cloned.roCircularMap instanceof ReadOnlyCircularMap);
  t.is(cloned.roCircularMap.getTag(), 'ro-cycle-map');
  t.is(cloned.roCircularMap.size, 1);
  const clonedMapChild = cloned.roCircularMap.get('child');
  t.not(clonedMapChild, mapChild);
  t.is(clonedMapChild.owner, cloned.roCircularMap);
  t.throws(() => cloned.roCircularMap.set('extra', 1), { message: 'read-only map' });

  t.not(cloned.roCircularSet, roCircularSet);
  t.true(cloned.roCircularSet instanceof ReadOnlyCircularSet);
  t.is(cloned.roCircularSet.getTag(), 'ro-cycle-set');
  t.is(cloned.roCircularSet.size, 1);
  const [clonedSetChild] = Array.from(cloned.roCircularSet);
  t.not(clonedSetChild, setChild);
  t.is(clonedSetChild.owner, cloned.roCircularSet);
  t.throws(() => cloned.roCircularSet.add('extra'), { message: 'read-only set' });
});
