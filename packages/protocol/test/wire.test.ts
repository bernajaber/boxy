import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
  MIN_CLIENT_API_VERSION,
  refuseClientVersion,
} from '../src/host-api/wire.ts';

const overJson = (value: unknown) =>
  decodeWire(JSON.parse(JSON.stringify(encodeWire(value))));

test('bytes survive JSON wherever they sit, and nothing else changes', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const value = {
    text: 'hi',
    n: 3,
    none: null,
    list: [bytes, 'x', {inner: bytes}],
    nested: {data: bytes},
  };

  const back = overJson(value) as typeof value;
  assert.deepEqual(back, value);
  assert.ok(back.nested.data instanceof Uint8Array);
  assert.deepEqual([...back.nested.data], [...bytes]);
});

test('a Buffer, or a view into a larger buffer, sends only its own bytes', () => {
  const big = new Uint8Array([9, 9, 1, 2, 3, 9]);
  const view = big.subarray(2, 5);
  assert.deepEqual([...(overJson(view) as Uint8Array)], [1, 2, 3]);
  assert.deepEqual(
    [...(overJson(Buffer.from('abc')) as Uint8Array)],
    [97, 98, 99],
  );
});

test('an object that merely has a $bytes key among others is left alone', () => {
  const value = {$bytes: 'AAA=', other: 1};
  assert.deepEqual(overJson(value), value);
});

test('clients on a contract the host no longer serves are refused, and ones without a version too', () => {
  assert.equal(refuseClientVersion(String(HOST_API_VERSION)), null);
  assert.equal(refuseClientVersion(String(MIN_CLIENT_API_VERSION)), null);
  assert.match(refuseClientVersion(undefined) ?? '', /Update the app/);
  assert.match(
    refuseClientVersion(String(MIN_CLIENT_API_VERSION - 1)) ?? '',
    /too old/,
  );

  assert.match(refuseClientVersion('abc') ?? '', /too old/);
});

test('rejects unsafe object keys at any depth', () => {
  assert.throws(() =>
    decodeWire(JSON.parse('{"nested":{"__proto__":{"x":1}}}')),
  );
});
