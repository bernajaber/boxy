import assert from 'node:assert/strict';
import {test} from 'node:test';

import {draftAgainst} from '../src/renderer/src/features/artifacts/file-drafts.ts';

const draft = {base: 'v0', text: 'mine'};

test("the agent's version to pick is always the one the file holds", () => {
  const first = draftAgainst(draft, 'agent 1')!;
  assert.equal(first.theirs, 'agent 1');
  assert.equal(draftAgainst(first, 'agent 2')!.theirs, 'agent 2');
});

test('nothing is left to pick once the file is back as it was, or says what the draft does', () => {
  const conflict = {...draft, theirs: 'agent 1'};
  assert.deepEqual(draftAgainst(conflict, 'v0'), {...draft, theirs: undefined});
  assert.equal(draftAgainst(conflict, 'mine'), null);
});

test('a new file that is there already is one to pick from, even an empty one', () => {
  const created = {base: '', text: 'mine', created: true};
  assert.equal(draftAgainst(created, '')!.theirs, '');
});
