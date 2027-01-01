import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  emptyHeaderRow,
  initialHeaderRows,
  parseHeaderRows,
} from '../src/renderer/src/features/settings/custom-headers-state.ts';

describe('custom-headers-state', () => {
  it('ignores blank rows and trims names/values', () => {
    const parsed = parseHeaderRows([
      emptyHeaderRow(),
      {id: 1, key: ' CF-Access-Client-Id ', value: ' abc '},
    ]);

    assert.deepEqual(parsed, {
      ok: true,
      headers: {'CF-Access-Client-Id': 'abc'},
    });
  });

  it('rejects values without a header name, duplicates, and forbidden headers', () => {
    const missingName = parseHeaderRows([{id: 1, key: '  ', value: 'secret'}]);
    assert.equal(missingName.ok, false);

    const dup = parseHeaderRows([
      {id: 1, key: 'X-Token', value: 'a'},
      {id: 2, key: 'x-token', value: 'b'},
    ]);

    assert.equal(dup.ok, false);

    const forbidden = parseHeaderRows([{id: 1, key: 'Host', value: 'evil'}]);
    assert.equal(forbidden.ok, false);
  });

  it('rejects header values with characters above U+00FF', () => {
    const emDash = parseHeaderRows([
      {id: 1, key: 'X-Note', value: 'hello — world'},
    ]);

    assert.equal(emDash.ok, false);

    const emoji = parseHeaderRows([{id: 1, key: 'X-Emoji', value: '🚀'}]);
    assert.equal(emoji.ok, false);
  });

  it('hydrates initialHeaderRows from saved headers or one blank row', () => {
    assert.equal(initialHeaderRows(undefined).length, 1);
    const hydrated = initialHeaderRows({'X-A': '1', 'X-B': '2'});
    assert.equal(hydrated.length, 2);
    assert.equal(hydrated[0]?.key, 'X-A');
    assert.equal(hydrated[1]?.value, '2');
  });
});
