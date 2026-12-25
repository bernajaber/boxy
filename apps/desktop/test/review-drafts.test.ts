import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

const store = new Map<string, unknown>();

mock.module('@/lib/view-state', {
  exports: {
    viewState: {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => {
        if (value === undefined) store.delete(key);
        else store.set(key, value);
      },
      subscribe: () => () => {},
    },
  },
});

const load = () =>
  import('../src/renderer/src/features/changes/review-drafts.ts');

const sampleDraft = (line: number) => ({
  side: 'new' as const,
  startLine: line,
  endLine: line,
  anchor: line,
  code: `const x = ${line};`,
});

test('in-progress line drafts persist across reads and thread switches', async () => {
  const {
    draftKey,
    getReviewDrafts,
    removeReviewDraft,
    startReviewDraft,
    updateReviewDraftText,
  } = await load();

  const first = sampleDraft(10);
  const firstKey = draftKey('src/a.ts', first);
  startReviewDraft('thread-1', 'src/a.ts', first);
  updateReviewDraftText('thread-1', firstKey, 'Check null handling here');

  // Another thread has its own drafts; thread-1 stays intact.
  assert.deepEqual(getReviewDrafts('thread-2'), []);
  const kept = getReviewDrafts('thread-1');
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.text, 'Check null handling here');

  // Re-clicking "+" on the same line preserves typed text.
  const reopened = startReviewDraft('thread-1', 'src/a.ts', first);
  assert.equal(reopened.length, 1);
  assert.equal(reopened[0]?.text, 'Check null handling here');

  // Non-empty draft is persisted to viewState.
  const persisted = store.get('reviewDrafts') as Record<string, unknown[]>;
  assert.equal(persisted['thread-1']?.length, 1);

  removeReviewDraft('thread-1', firstKey);
  assert.deepEqual(getReviewDrafts('thread-1'), []);
  assert.equal(store.get('reviewDrafts'), undefined);
});

test('opening another draft keeps non-empty drafts and drops empty ones', async () => {
  const {draftKey, removeReviewDraft, startReviewDraft, updateReviewDraftText} =
    await load();

  const a = sampleDraft(5);
  const b = sampleDraft(12);
  const c = sampleDraft(20);
  const keyA = draftKey('src/a.ts', a);
  const keyB = draftKey('src/b.ts', b);
  const keyC = draftKey('src/c.ts', c);

  // Empty draft on A is replaced when opening B.
  startReviewDraft('thread-3', 'src/a.ts', a);
  const afterB = startReviewDraft('thread-3', 'src/b.ts', b);
  assert.deepEqual(
    afterB.map(d => d.key),
    [keyB],
  );

  // Once B has text, opening C keeps B open too.
  updateReviewDraftText('thread-3', keyB, 'Important note');
  const afterC = startReviewDraft('thread-3', 'src/c.ts', c);
  assert.deepEqual(
    afterC.map(d => d.key),
    [keyB, keyC],
  );

  assert.equal(afterC.find(d => d.key === keyB)?.text, 'Important note');

  // Removing C leaves B intact.
  const afterRemoveC = removeReviewDraft('thread-3', keyC);
  assert.deepEqual(
    afterRemoveC.map(d => d.key),
    [keyB],
  );

  removeReviewDraft('thread-3', keyA);
  removeReviewDraft('thread-3', keyB);
});

test('review summaries and ask drafts persist per key and clear when emptied', async () => {
  const {getAskDraft, getReviewSummary, setAskDraft, setReviewSummary} =
    await load();

  setReviewSummary('thread-1', 'Overall looks good, two nits');
  assert.equal(getReviewSummary('thread-1'), 'Overall looks good, two nits');
  assert.equal(getReviewSummary('thread-2'), '');
  setReviewSummary('thread-1', '');
  assert.equal(getReviewSummary('thread-1'), '');

  setAskDraft('step:thread-1:core', 'Why was this moved?');
  assert.equal(getAskDraft('step:thread-1:core'), 'Why was this moved?');
  setAskDraft('step:thread-1:core', '');
  assert.equal(getAskDraft('step:thread-1:core'), '');
});

test('comments on the same lines of different Git comparisons keep separate drafts', async () => {
  const {startReviewDraft, updateReviewDraftText, getReviewDrafts} =
    await load();

  for (const base of ['main', 'release']) {
    const list = startReviewDraft('branch-review', 'a.ts', {
      ...sampleDraft(3),
      stage: 'branch',
      base,
    });

    const last = list.at(-1);

    assert.ok(last);
    updateReviewDraftText('branch-review', last.key, base);
  }

  assert.deepEqual(
    getReviewDrafts('branch-review').map(d => [d.base, d.text]),
    [
      ['main', 'main'],
      ['release', 'release'],
    ],
  );
});

test('inline edits survive reopening without changing the pending comment', async () => {
  const {createCommentEdits} = await load();
  let refreshes = 0;
  const store = createCommentEdits(() => refreshes++);
  const edits = store.forThread('thread-1');
  const original = {id: 'a', text: 'original'};
  edits.start(original);
  edits.change('a', 'revised');
  edits.start(original);
  assert.equal(edits.get('a'), 'revised');
  assert.equal(original.text, 'original');
  assert.equal(refreshes, 1);

  edits.start({id: 'b', text: 'another'});
  edits.change('b', '');
  edits.retain([{id: 'b'}]);
  assert.equal(edits.get('a'), undefined);
  assert.equal(edits.get('b'), '');
  edits.cancel('b');
  edits.change('b', 'late input');
  assert.equal(edits.get('b'), undefined);
});

test('mounted diff views share revisions without refreshing the whole review', async () => {
  const {createCommentEdits} = await load();
  let refreshes = 0;
  const edits = createCommentEdits(() => refreshes++).forThread('thread-1');
  edits.start({id: 'a', text: 'original'});
  const staged: (string | undefined)[] = [];
  const unstaged: (string | undefined)[] = [];
  const close = edits.subscribe(() => staged.push(edits.get('a')));
  edits.subscribe(() => unstaged.push(edits.get('a')));
  edits.change('a', 'revision');
  close();
  edits.change('a', '');
  assert.deepEqual(staged, ['revision']);
  assert.deepEqual(unstaged, ['revision', '']);
  assert.equal(refreshes, 1);
});

test('inline edits are scoped per thread so switching threads preserves unsaved text', async () => {
  const {createCommentEdits} = await load();
  const store = createCommentEdits(() => {});
  const threadA = store.forThread('thread-a');
  const threadB = store.forThread('thread-b');

  threadA.start({id: 'c1', text: 'original'});
  threadA.change('c1', 'unsaved revision');

  // Switching to thread B and retaining thread B's comments leaves thread A's edits intact.
  assert.equal(threadB.get('c1'), undefined);
  threadB.retain([{id: 'c2'}]);
  assert.equal(threadA.get('c1'), 'unsaved revision');

  // Returning to thread A and retaining its loaded comments keeps the edit.
  const threadAAgain = store.forThread('thread-a');
  threadAAgain.retain([{id: 'c1'}]);
  assert.equal(threadAAgain.get('c1'), 'unsaved revision');
});

test('opening, closing or removing an edit changes what a file card compares', async () => {
  const {createCommentEdits, openEdits} = await load();
  const edits = createCommentEdits(() => {}).forThread('thread-1');
  const comments = [{id: 'a'}, {id: 'b'}];
  assert.equal(openEdits(edits, comments), '');

  edits.start({id: 'a', text: 'one'});
  const first = openEdits(edits, comments);
  // An edit cleared of its text is still open.
  edits.change('a', '');
  assert.equal(openEdits(edits, comments), first);
  assert.notEqual(first, '');

  // A second edit in the same file, and closing the first while the second stays.
  edits.start({id: 'b', text: 'two'});
  const both = openEdits(edits, comments);
  assert.notEqual(both, first);
  edits.cancel('a');
  assert.notEqual(openEdits(edits, comments), both);
  assert.notEqual(openEdits(edits, comments), first);

  // Another file's edit is none of this card's.
  assert.equal(openEdits(edits, [{id: 'a'}]), '');
});
