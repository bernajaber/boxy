import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  appendText,
  segmentsToText,
  takeRestoredSegments,
} from '../src/renderer/src/features/composer/segments.ts';

test('filling a draft keeps what was typed and adds the text once', () => {
  assert.deepEqual(appendText([], 'Review PR 1'), ['Review PR 1']);
  assert.deepEqual(appendText(['  '], 'Review PR 1'), ['Review PR 1']);

  const filled = appendText(['my notes'], 'Review PR 2');
  assert.deepEqual(filled, ['my notes', '\n\n', 'Review PR 2']);
  assert.equal(appendText(filled, 'Review PR 2'), filled);
});

test('a prompt that only starts like the typed text is still added', () => {
  assert.deepEqual(appendText(['Review PR 10'], 'Review PR 1'), [
    'Review PR 10',
    '\n\n',
    'Review PR 1',
  ]);

  const two = ['my notes', '\n\n', 'Review PR 1', '\n\n', 'Review PR 2'];
  assert.equal(appendText(two, 'Review PR 1'), two);
});

test('filling a draft that holds only an image keeps its chip', () => {
  const filled = appendText([{image: 'a'}], 'Review PR 1');
  assert.deepEqual(filled, [{image: 'a'}, '\n\n', 'Review PR 1']);
  assert.equal(appendText(filled, 'Review PR 1'), filled);
});

test('restoring a cancelled send applies each payload once across remounts and preserves new edits', () => {
  const applied = new WeakSet<object>();
  const payload = {text: 'Retry after cancelled setup'};

  const first = takeRestoredSegments(payload, applied, [], []);
  assert.deepEqual(first, ['Retry after cancelled setup']);

  // Re-running with the same restored payload (StrictMode, remount, or draftKey switch before clear) must not duplicate.
  const second = takeRestoredSegments(payload, applied, first, []);
  assert.equal(
    second,
    null,
    'same restored payload must not be merged a second time',
  );

  assert.equal(segmentsToText(first), 'Retry after cancelled setup');

  // A new restore payload still prepends cleanly ahead of any new edits typed by the user.
  const nextPayload = {text: 'Retry after cancelled setup'};
  const withEdit = takeRestoredSegments(
    nextPayload,
    applied,
    ['extra note'],
    [],
  );

  assert.deepEqual(withEdit, [
    'Retry after cancelled setup',
    '\n',
    'extra note',
  ]);
});
