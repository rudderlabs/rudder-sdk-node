/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
const { default: test } = require('ava');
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

test('string utilities preserve exact legacy behavior', (t) => {
  t.true(isString('hello'));
  t.true(isString(new String('hello')));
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

  // RFC 1321 MD5 test vectors
  t.is(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  t.is(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
});
