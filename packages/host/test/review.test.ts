import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {EMPTY_REVIEW, ReviewQuestion} from '@n8n-werk/protocol/host-api/review';

import type {AppContext} from '../src/app-context.ts';
import {
  compactDiff,
  numberedDiff,
  readReview,
  reviewHandlers,
  writeReview,
} from '../src/threads/review.ts';

test('a saved review reads back, and a missing or broken one reads as empty', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  assert.deepEqual(await readReview(dir), EMPTY_REVIEW);

  const state = {
    viewed: ['src/a.ts'],
    viewedDiffs: {'src/b.ts': 'h1'},
    comments: [
      {
        id: 'c1',
        path: 'src/a.ts',
        side: 'new' as const,
        startLine: 2,
        endLine: 3,
        anchor: 3,
        code: 'x\ny',
        text: 'Rename this',
        at: 5,
      },
    ],
    quotes: [
      {
        id: 'q1',
        kind: 'reply' as const,
        label: 'Agent’s reply',
        heading: 'On your reply',
        quote: 'It retries forever.',
        comment: 'Cap it.',
        anchor: {itemId: 'a1', start: 4, text: 'It retries forever.'},
        at: 6,
      },
      {
        id: 'q2',
        kind: 'file' as const,
        label: '`src/a.ts` · lines 2–3',
        heading: 'On `src/a.ts`, lines 2–3',
        quote: '',
        code: {text: 'x\ny', lang: 'ts', path: 'src/a.ts', startLine: 2},
        comment: '',
        at: 7,
      },
    ],
    guide: {
      fingerprint: '1-abc',
      steps: [
        {
          id: 's1',
          title: 'Core',
          why: 'Because.',
          supporting: false,
          files: [{path: 'src/a.ts', note: 'The change.'}],
        },
      ],
    },
    asks: [{id: 'q1', question: 'Why?', stepId: 's1', answer: 'So.'}],
    findings: {
      fingerprint: '1-abc',
      summary: 'One bug.',
      findings: [
        {
          id: 'f1',
          path: 'src/a.ts',
          startLine: 2,
          endLine: 3,
          severity: 'must' as const,
          title: 'Retries never stop',
          comment: 'Cap them.',
          decision: 'added' as const,
          commentId: 'c1',
        },
      ],
    },
    agentReview: {
      reviewThreadId: 't-review',
      fingerprint: '1-abc',
      paths: ['src/a.ts'],
      startedAt: 1,
      status: 'done' as const,
      activity: ['Read src/a.ts'],
    },
  };

  await writeReview(dir, state);
  assert.deepEqual(await readReview(dir), state);

  // Saved before reviews had findings, quotes, or marks for the diff that was seen.
  const {
    findings: _,
    agentReview: __,
    quotes: ___,
    viewedDiffs: ____,
    ...older
  } = state;

  await writeFile(join(dir, 'review.json'), JSON.stringify(older));
  assert.deepEqual(await readReview(dir), {
    ...older,
    viewedDiffs: {},
    quotes: [],
    findings: null,
    agentReview: null,
  });

  await writeFile(join(dir, 'review.json'), '{not json');
  assert.deepEqual(await readReview(dir), EMPTY_REVIEW);
});

test('compactDiff keeps the changed lines with a little context', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
  const after = ['a', 'b', 'c', 'D', 'e', 'f'].join('\n');
  const out = compactDiff(before, after);

  assert.match(out, /^@@ line 4 @@/);
  assert.match(out, /^- d$/m);
  assert.match(out, /^\+ D$/m);
  assert.match(out, /^ {2}c$/m);
  assert.match(out, /^ {2}e$/m);
});

test('numberedDiff numbers kept and added lines as they are now, and cuts long unchanged runs', () => {
  const lines = Array.from({length: 20}, (_, i) => `l${i + 1}`);
  const after = [...lines];
  after.splice(2, 1, 'L3'); // line 3 changed
  after.splice(15, 0, 'new'); // a line added as line 16
  const out = numberedDiff(lines.join('\n'), after.join('\n')).split('\n');

  assert.ok(out.includes('-    l3'));
  assert.ok(out.includes('+  3 L3'));
  assert.ok(out.includes('   6 l6'));
  assert.ok(out.includes('+ 16 new'));
  assert.ok(out.includes('  17 l16'));
  // The unchanged middle between the two changes is cut, not listed or marked as changed.
  assert.ok(!out.some(l => l.endsWith(' l10')));
  assert.ok(out.includes('…'));
});

const comment = {
  id: 'c1',
  path: 'src/f0.ts',
  side: 'new' as const,
  startLine: 1,
  endLine: 1,
  anchor: 1,
  code: 'x',
  text: 'Rename this',
};

/** A thread's review handlers, with the model's HTTP answer made here. */
async function reviewing(t: TestContext, steps: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), 'review-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'x',
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: JSON.stringify({steps})},
          finish_reason: 'stop',
        },
      ],
      usage: {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2},
    }),
  );

  const config = {
    id: 'm',
    source: 'custom',
    providerId: 'custom',
    providerName: 'x',
    modelId: 'x',
    name: 'x',
    adapter: 'openai-compatible',
    baseURL: 'http://model.invalid/v1',
    contextWindow: 100_000,
    maxOutput: 4000,
    reasoning: null,
    effort: null,
  };

  const ctx = {
    store: {
      thread: () => ({id: 't1', modelId: 'm', projectId: 'p'}),
      attachmentsDir: () => dir,
      loadThread: async () => ({events: []}),
    },
    telemetry: {track() {}},
    agentReviews: {settled: (r: unknown) => r},
    settings: {
      modelFor: () => ({id: 'm'}),
      subagentModelFor: () => undefined,
      connection: () => ({config, keys: {model: 'k'}, env: {}}),
    },
  } as unknown as AppContext;

  const handlers = reviewHandlers(ctx, (_, paths) =>
    paths.map(() => ({
      original: 'a',
      modified: 'b',
      additions: 1,
      deletions: 1,
    })),
  );

  return {dir, handlers};
}

const paths = (n: number) => Array.from({length: n}, (_, i) => `src/f${i}.ts`);

test('a guide of any size leaves the saved review readable, with every file in it once', async t => {
  const files = paths(1201);
  const long = 'w'.repeat(20_000);

  for (const steps of [
    [],
    [
      {
        title: long,
        why: long,
        supporting: false,
        files: files.map(path => ({path, note: long})),
      },
    ],
    files.map(path => ({
      title: path,
      why: '',
      supporting: false,
      files: [{path, note: ''}],
    })),
  ]) {
    const {handlers} = await reviewing(t, steps);
    await handlers.saveReview('t1', {...EMPTY_REVIEW, comments: [comment]});
    const guide = await handlers.generateReviewGuide('t1', files, 'fp');
    const review = await handlers.getReview('t1');

    assert.deepEqual(review.comments, [comment]);
    assert.deepEqual(review.guide, guide);
    assert.deepEqual(
      guide.steps.flatMap(s => s.files.map(f => f.path)).toSorted(),
      files.toSorted(),
    );

    assert.equal(new Set(guide.steps.map(s => s.id)).size, guide.steps.length);
  }
});

test('a guide saved too big by an older version costs the guide alone', async t => {
  const {dir, handlers} = await reviewing(t, []);
  const step = {id: 's1', title: 'All', why: '', supporting: false};
  await writeFile(
    join(dir, 'review.json'),
    JSON.stringify({
      ...EMPTY_REVIEW,
      comments: [comment],
      guide: {
        fingerprint: 'fp',
        steps: [{...step, files: paths(501).map(path => ({path, note: ''}))}],
      },
    }),
  );

  const review = await handlers.getReview('t1');
  assert.deepEqual([review.comments, review.guide], [[comment], null]);
});

test('a saved review that cannot be understood is set aside, not written over', async t => {
  const {dir, handlers} = await reviewing(t, []);
  t.mock.method(console, 'error', () => {});
  await writeFile(join(dir, 'review.json'), '{"comments": ["precious"');
  await handlers.saveReview('t1', {...EMPTY_REVIEW, comments: [comment]});

  assert.deepEqual((await handlers.getReview('t1')).comments, [comment]);
  const aside = (await readdir(dir)).filter(f => f.includes('.corrupt-'));
  assert.equal(aside.length, 1);
  assert.match(await readFile(join(dir, aside[0]!), 'utf8'), /precious/);
});

test('a saved review that cannot be read just now is neither shown as empty nor written over', async t => {
  const {dir, handlers} = await reviewing(t, []);
  // A folder there fails to read with something other than "missing", whoever runs the tests.
  await mkdir(join(dir, 'review.json'));
  await assert.rejects(handlers.getReview('t1'), /EISDIR/);
  await assert.rejects(handlers.saveReview('t1', EMPTY_REVIEW), /EISDIR/);
  assert.deepEqual(await readdir(dir), ['review.json']);
});

test('a state too big to read back is refused, and the saved one stays', async t => {
  const {handlers} = await reviewing(t, []);
  await handlers.saveReview('t1', {...EMPTY_REVIEW, comments: [comment]});
  await assert.rejects(
    handlers.saveReview('t1', {
      ...EMPTY_REVIEW,
      comments: Array.from({length: 1001}, () => comment),
    }),
  );

  assert.deepEqual((await handlers.getReview('t1')).comments, [comment]);
});

test('text too long for a review is cut, and never costs the rest of it', async t => {
  const {handlers} = await reviewing(t, []);
  const long = 'x'.repeat(200_000);
  await handlers.saveReview('t1', {
    ...EMPTY_REVIEW,
    comments: [comment, {...comment, id: 'c2', code: long, text: long}],
    asks: [{id: 'a1', question: long, code: long, answer: long}],
  });

  const {comments, asks} = await handlers.getReview('t1');
  assert.deepEqual(comments[0], comment);
  assert.deepEqual(
    [comments[1]!.code.length, comments[1]!.text.length],
    [50_000, 20_000],
  );

  assert.equal(asks[0]!.question.length, 10_000);

  // What a page still showing the whole texts sends with a follow-up.
  const {earlier} = ReviewQuestion.parse({
    question: 'And?',
    earlier: [{question: long, answer: `${'x'.repeat(99_999)}\u{1F600}`}],
  });

  assert.equal(earlier![0]!.question.length, 10_000);
  assert.equal(earlier![0]!.answer.length, 99_999, 'no half of an emoji');
});

test('a page saving with the guide it loaded does not undo one made since', async t => {
  const {handlers} = await reviewing(t, []);
  await handlers.generateReviewGuide('t1', ['a.ts'], 'before');
  const loaded = await handlers.getReview('t1');
  await handlers.generateReviewGuide('t1', ['a.ts'], 'after');
  await handlers.saveReview('t1', {...loaded, comments: [comment]});

  const {guide, comments} = await handlers.getReview('t1');
  assert.equal(guide?.fingerprint, 'after');
  assert.deepEqual(comments, [comment]);
});
