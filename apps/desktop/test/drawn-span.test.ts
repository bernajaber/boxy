import assert from 'node:assert/strict';
import {test} from 'node:test';

import {drawnSpan} from '../src/renderer/src/features/changes/drawn-span.ts';

const VIEW = 800;

test('a diff that fits near the window is covered whole, wherever the page is scrolled', () => {
  for (const viewTop of [-5000, 0, 1000, 5000])
    assert.deepEqual(drawnSpan(4400, viewTop, VIEW), {top: 0, height: 4400});
});

test('a tall diff is covered two windows past what shows, and no further than its ends', () => {
  const full = 160_000;

  for (let viewTop = -3000; viewTop < full + 3000; viewTop += 37) {
    const {top, height} = drawnSpan(full, viewTop, VIEW);
    assert.equal(height, 4400);
    assert.ok(top >= 0 && top + height <= full, `inside at ${viewTop}`);
    const from = Math.max(0, Math.min(viewTop - 2 * VIEW, full));
    const to = Math.max(0, Math.min(viewTop + 3 * VIEW, full));
    assert.ok(
      from === to || (top <= from && top + height >= to),
      `covers ${from}-${to} at ${viewTop}`,
    );
  }
});

test('small scrolls leave the editor where it is', () => {
  const at = (viewTop: number) => drawnSpan(160_000, viewTop, VIEW).top;
  const tops = new Set(Array.from({length: 400}, (_, i) => at(8000 + i)));

  assert.equal(tops.size, 1);
});

test('what holds the focus or a selection stays covered after the page scrolls away from it', () => {
  const card = {top: 1000.5, bottom: 1120.5};
  const below = drawnSpan(160_000, 40_000, VIEW, [card]);
  assert.ok(below.top <= 1000 && below.top + below.height >= 41_600);

  const above = drawnSpan(160_000, 0, VIEW, [{top: 90_000, bottom: 90_100}]);
  assert.deepEqual(above, {top: 0, height: 90_100});
});
