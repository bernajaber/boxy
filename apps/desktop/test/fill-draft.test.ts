import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  appendText,
  applyRestoredDraft,
  segmentsToText,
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

test('applyRestoredDraft claims a payload once for both files and text and preserves existing edits', () => {
  const applied = new WeakSet<object>();
  const payload = {
    text: 'Retry after cancelled setup [Image 1]',
    files: ['shot.png'],
  };

  let fileAdds = 0;

  const addImages = (files: readonly string[]) => {
    fileAdds += files.length;

    return files.map((_, i) => ({
      key: `img-${fileAdds - files.length + i + 1}`,
    }));
  };

  const first = applyRestoredDraft(payload, applied, addImages, () => []);
  assert.ok(first);
  assert.equal(fileAdds, 1);
  assert.deepEqual(first.segments, [
    'Retry after cancelled setup ',
    {image: 'img-1'},
  ]);

  const second = applyRestoredDraft(
    payload,
    applied,
    addImages,
    () => first.segments,
  );

  assert.equal(second, null);
  assert.equal(fileAdds, 1);
  assert.equal(
    segmentsToText(first.segments, [{key: 'img-1'}]),
    'Retry after cancelled setup [Image 1]',
  );

  const nextPayload = {text: 'Retry after cancelled setup', files: []};
  const withEdit = applyRestoredDraft(nextPayload, applied, addImages, () => [
    'extra note',
  ]);

  assert.ok(withEdit);
  assert.deepEqual(withEdit.segments, [
    'Retry after cancelled setup',
    '\n',
    'extra note',
  ]);
});
