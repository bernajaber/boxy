import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  getCommitDraft,
  setCommitDraft,
  suggestCommitDraft,
} from '../src/renderer/src/features/changes/commit-drafts';

test('a commit message stays with the checkout it was typed in', () => {
  setCommitDraft('p:a', {text: 'feat: a'});
  assert.equal(getCommitDraft('p:b').text, '');
  setCommitDraft('p:b', {text: 'fix: b'});
  assert.equal(getCommitDraft('p:a').text, 'feat: a');
});

test('a suggestion lands in the checkout it was asked for, and only that one waits for it', async () => {
  let answer!: (text: string) => void;
  const asked = suggestCommitDraft(
    'p:c',
    () => new Promise(resolve => (answer = resolve)),
  );

  assert.equal(getCommitDraft('p:c').writing, true);
  assert.equal(getCommitDraft('p:d').writing, false);

  setCommitDraft('p:d', {text: 'typed meanwhile'});
  answer('feat: c');
  await asked;

  assert.deepEqual(getCommitDraft('p:c'), {
    text: 'feat: c',
    generated: true,
    writing: false,
  });

  assert.equal(getCommitDraft('p:d').text, 'typed meanwhile');
});

test('a suggestion that fails keeps what was typed and stops waiting', async () => {
  setCommitDraft('p:e', {text: 'typed'});
  await assert.rejects(
    suggestCommitDraft('p:e', () => Promise.reject(new Error('offline'))),
    /offline/,
  );

  assert.deepEqual(getCommitDraft('p:e'), {
    text: 'typed',
    generated: false,
    writing: false,
  });
});
