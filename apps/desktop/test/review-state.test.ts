/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, beforeEach, mock, test} from 'node:test';

import {createHost, type Host} from '@n8n-werk/host';
import {
  EMPTY_REVIEW,
  type ReviewState,
  type SavedQuote,
} from '@n8n-werk/protocol/host-api/review';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';
import {localSandboxes} from '@n8n-werk/sandbox';
import {act, createElement} from 'react';
import type {Root} from 'react-dom/client';

import type {FileChange} from '../src/renderer/src/features/changes/file-changes.ts';

// The Changes page's own hooks, wired as app.tsx wires them, over a real host and a real git checkout.

type Comment = ReviewState['comments'][number];

/** What the tests use of a loaded diff and of `useReview`: imported by path, as they're type-checked without "@/". */
type LoadedDiff = FileDiff | {error: string};

interface ReviewApi {
  comments: Comment[];
  viewed: Set<string>;
  diffsLoaded: boolean;
  findings: ReviewState['findings'];
  makeComment(comment: Comment): void;
  addQuote(quote: Omit<SavedQuote, 'id' | 'at'>): void;
  clearAll(): void;
  isViewed(path: string, diff: LoadedDiff): boolean;
  toggleViewed(path: string, diff?: LoadedDiff): void;
  decideFinding(id: string, decision: 'added' | 'dismissed' | null): void;
}

const RENDERER = join(import.meta.dirname, '../src/renderer/src');

// Reads Vite's environment while it loads.
mock.module('@/lib/telemetry', {exports: {telemetry: {track() {}}}});

const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-state-')));
const app = join(base, 'app');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: app,
    encoding: 'utf8',
  });

const write = (path: string, text: string) =>
  writeFileSync(join(app, path), text);

let host: Host;
let projectId: string;
let root: Root;

/** Run before the host answers the call of that name, to make it fail or wait. */
let holds: Partial<Record<string, () => Promise<void>>> = {};
const calls: string[] = [];
/** The files of each load of diffs. */
const reads: string[][] = [];
/** How many calls the host is answering. */
let answering = 0;

let checkoutChanged = () => {};

/** What the page shows. */
let notices: unknown[];
let review: ReviewApi;
let diffs: Map<string, LoadedDiff>;
let gitAnswered: boolean;

// The hooks draw nothing, so React only needs a root that listens to events.
const nothing = () => {};

const doc = Object.assign(new EventTarget(), {nodeType: 9, hidden: false});
const container = {
  nodeType: 1,
  tagName: 'DIV',
  textContent: '',
  ownerDocument: doc,
  addEventListener: nothing,
};

const events = new EventTarget();

interface View {
  threadId: string;
  /** Each file the agent edited and how often. */
  files: Record<string, number>;
  all?: boolean;
  /** Shows what the branch committed instead. */
  scope?: DiffScope;
}

let Page: (v: View) => null;

const changesOf = (files: View['files']) =>
  Object.entries(files).map(([path, edits]): FileChange => ({
    path,
    written: false,
    hunks: Array.from({length: edits}, () => ({removed: [], added: []})),
    additions: edits,
    deletions: 0,
  }));

before(async () => {
  mkdirSync(app);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');

  host = await createHost({
    env: {
      dataDir: join(base, 'data'),
      homeDir: join(base, 'data'),
      cipher: {encrypt: v => v, decrypt: v => v},
      images: {} as never,
      sandboxes: localSandboxes('none'),
    },
    loadCatalog: false,
  });

  projectId = host.context.store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  }).id;

  const dispatcher = host.dispatcher(() => ({}) as never);
  const api = new Proxy(
    {
      capabilities: {local: true},
      onCheckoutChanged: (listener: () => void) => {
        checkoutChanged = listener;

        return nothing;
      },
      onReviewChanged: () => nothing,
      watchCheckout: async () => {},
      unwatchCheckout: async () => {},
    } as Record<string, unknown>,
    {
      get: (own, name: string) =>
        own[name] ??
        (async (...args: unknown[]) => {
          calls.push(name);
          if (name === 'getFileDiffs') reads.push(args[1] as string[]);
          await holds[name]?.();

          // As over IPC: checked against the contract, and nothing shared with the host.
          answering++;

          try {
            return structuredClone(await dispatcher.call(name, args));
          } finally {
            answering--;
          }
        }),
    },
  );

  Object.assign(globalThis, {
    document: doc,
    window: Object.assign(globalThis, {
      n8nWerk: api,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    }),
    HTMLIFrameElement: class {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const {createRoot} = await import('react-dom/client');
  const load = async (path: string, name: string) =>
    ((await import(join(RENDERER, path))) as Record<string, unknown>)[name] as (
      ...args: unknown[]
    ) => any;

  const changes = 'features/changes';
  const useGitState = await load(`${changes}/use-git-state.ts`, 'useGitState');
  const useIndex = await load(`${changes}/use-index.ts`, 'useIndex');
  const useFileDiffs = await load(
    `${changes}/use-file-diffs.ts`,
    'useFileDiffs',
  );

  const useReview = await load(`${changes}/use-review.ts`, 'useReview');
  const diffStamps = await load(`${changes}/file-changes.ts`, 'diffStamps');
  const withOtherFiles = await load(
    `${changes}/file-changes.ts`,
    'withOtherFiles',
  );

  const useNotices = await load('lib/notify.tsx', 'useNotices');
  const {useMemo} = await import('react');

  Page = ({threadId, files, all, scope}) => {
    notices = useNotices();
    const key = JSON.stringify(files);
    const edited = useMemo(
      () => changesOf(JSON.parse(key) as View['files']),
      [key],
    );

    const state = useGitState(threadId, edited, false, false);
    gitAnswered = state.state !== null;
    const changes = useMemo(
      () =>
        state.state && !scope
          ? edited.filter(c => state.state!.uncommittedPaths.includes(c.path))
          : edited,
      [edited, state.state, scope],
    );

    const index = useIndex(all ? threadId : null, changes, state, false);
    const others = [...index.working, ...index.staged];
    const shown = all ? withOtherFiles(changes, others) : changes;
    const loaded = useFileDiffs(
      threadId,
      shown,
      state.version,
      true,
      scope,
      scope ? undefined : diffStamps(state.state, others),
    );

    diffs = loaded.diffs;
    review = useReview(
      threadId,
      diffs,
      changes.map(c => c.path),
      scope,
      loaded.ready,
    );

    return null;
  };

  root = createRoot(container as unknown as Element);
});

after(async () => {
  await act(async () => root.unmount());
  await host.dispose(0);
  rmSync(base, {recursive: true, force: true});
});

beforeEach(() => {
  holds = {};
  calls.length = 0;
});

const show = (view: View) =>
  act(async () => root.render(createElement(Page, view)));

/** Lets the page and the host work until `done`, which is asserted to come. */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (!done()) {
    assert.ok(Date.now() < deadline, `never came: ${what}`);
    await act(() => new Promise(r => setTimeout(r, 5)));
  }
}

/** The host's `git status` locks the index to save its cache, so a test commits only while the host has nothing to do. */
const quiet = () => until(() => answering === 0, 'a quiet host');

const shown = (path: string) => {
  const d = diffs.get(path);

  return d && !('error' in d) ? d : undefined;
};

const newThread = () => host.context.store.createThread(projectId, 't').id;

const reviewFile = (id: string) =>
  join(host.context.store.attachmentsDir(id), 'review.json');

const saved = (id: string) =>
  JSON.parse(readFileSync(reviewFile(id), 'utf8')) as ReviewState;

const savedComments = (id: string) => {
  try {
    return saved(id).comments.map(c => c.id);
  } catch {
    return [];
  }
};

const comment = (id: string) => ({
  id,
  path: 'a.ts',
  side: 'new' as const,
  startLine: 1,
  endLine: 1,
  anchor: 1,
  code: 'x',
  text: id,
  at: 1,
});

/** A committed a.ts and b.ts, then the agent's edit to a.ts, in a new thread the page shows. */
async function edited(): Promise<string> {
  await show({threadId: newThread(), files: {}});
  await quiet();
  write('a.ts', 'a = 0\n\n\n\n\n\n\n\nz = 0\n');
  write('b.ts', 'b = 0\n');
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  write('a.ts', 'a = 1\n\n\n\n\n\n\n\nz = 0\n');
  const threadId = newThread();
  await show({threadId, files: {'a.ts': 1}});
  await until(() => review.diffsLoaded, 'the diff');
  assert.match(shown('a.ts')!.modified, /^a = 1/);

  return threadId;
}

test('a line changed outside the agent shows in the diff', async () => {
  await edited();
  // Same length and line count: only the file itself says it changed.
  write('a.ts', 'a = 2\n\n\n\n\n\n\n\nz = 0\n');
  await act(async () => checkoutChanged());
  await until(() => shown('a.ts')!.modified.startsWith('a = 2'), 'the edit');
});

test('part of a file committed in a terminal leaves the diff', async () => {
  await edited();
  write('a.ts', 'a = 1\n\n\n\n\n\n\n\nz = 1\n');
  await act(async () => checkoutChanged());
  await until(() => shown('a.ts')!.modified.includes('z = 1'), 'the edit');

  // The file on disk stays as it is; only what it's compared with moves.
  await quiet();
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: app,
    input: 'a = 1\n\n\n\n\n\n\n\nz = 0\n',
    encoding: 'utf8',
  }).trim();

  git('update-index', '--cacheinfo', `100644,${blob},a.ts`);
  git('commit', '-qm', 'part');
  await act(async () => checkoutChanged());
  await until(() => shown('a.ts')!.original.startsWith('a = 1'), 'the commit');
});

test('"View all" shows a change to a file the agent never edited', async () => {
  const threadId = await edited();
  write('b.ts', 'b = 1\n');
  await show({threadId, files: {'a.ts': 1}, all: true});
  await until(() => shown('b.ts')?.modified === 'b = 1\n', 'the other file');

  write('b.ts', 'b = 2\n');
  await act(async () => checkoutChanged());
  await until(() => shown('b.ts')!.modified === 'b = 2\n', 'its edit');
});

test('a change to another file reads no diff again', async () => {
  const threadId = await edited();
  const count = (name: string) => calls.filter(c => c === name).length;
  await until(() => count('getGitState') > 0, 'the first answer');
  const [answers, loads] = [count('getGitState'), count('getFileDiffs')];
  write('b.ts', 'b = 1\n');
  await act(async () => checkoutChanged());
  await until(() => count('getGitState') > answers, 'another answer');

  // The agent's next edit is the next load: none came between.
  await show({threadId, files: {'a.ts': 2}});
  await until(() => count('getFileDiffs') > loads, 'the load');
  await until(() => review.diffsLoaded, 'the diff');
  assert.equal(count('getFileDiffs'), loads + 1);
});

test('git answering after the diffs loaded reads none of them again', async () => {
  await edited();

  let answer = () => {};

  const told = new Promise<void>(r => (answer = r));
  holds.getGitState = () => told;
  calls.length = 0;

  const threadId = newThread();
  await show({threadId, files: {'a.ts': 1}});
  await until(() => review.diffsLoaded, 'the diff');
  await act(async () => answer());
  await until(() => gitAnswered && review.diffsLoaded, 'the answer');

  // The agent's next edit is the second load: none came between.
  const loads = () => calls.filter(c => c === 'getFileDiffs').length;
  await show({threadId, files: {'a.ts': 2}});
  await until(() => loads() > 1 && review.diffsLoaded, 'the next load');
  assert.equal(loads(), 2);
});

test('a file git has not answered for yet is not read again with the next one', async () => {
  await edited();
  holds.getGitState = () => new Promise(() => {});
  const threadId = newThread();
  await show({threadId, files: {'a.ts': 1}});
  await until(() => review.diffsLoaded, 'the first diff');
  reads.length = 0;
  await show({threadId, files: {'a.ts': 1, 'b.ts': 1}});
  await until(() => review.diffsLoaded, 'the second diff');
  assert.deepEqual(reads, [['b.ts']]);
});

for (const [kind, file, one, two] of [
  ['binary', 'img.bin', [0, 1, 255], [0, 2, 255]],
  ['not UTF-8', 'latin1.txt', [0x61, 0xe9, 0x0a], [0x61, 0xe8, 0x0a]],
] as const)
  test(`a branch's file that is ${kind} is not viewed once committed again`, async () => {
    await edited();
    const threadId = newThread();
    const from = git('rev-parse', 'HEAD').trim();

    const commit = (bytes: readonly number[]) => {
      writeFileSync(join(app, file), Uint8Array.from(bytes));
      git('add', file);
      git('commit', '-qm', 'image');

      return {
        stage: 'branch' as const,
        base: from,
        head: git('rev-parse', 'HEAD').trim(),
      };
    };

    const files = {[file]: 0};
    await show({threadId, files, scope: commit(one)});
    await until(() => review.diffsLoaded, 'the image');
    await act(async () => review.toggleViewed(file));
    assert.deepEqual([...review.viewed], [file]);

    const was = diffs;
    await quiet();
    await show({threadId, files, scope: commit(two)});
    await until(() => diffs !== was && review.diffsLoaded, 'the next one');
    assert.deepEqual([...review.viewed], []);
  });

test('a file leaving the list before git answers costs the others no second read', async () => {
  await edited();

  let answer = () => {};

  const told = new Promise<void>(r => (answer = r));
  holds.getGitState = () => told;
  const threadId = newThread();
  await show({threadId, files: {'a.ts': 1, 'b.ts': 1}});
  await until(() => review.diffsLoaded, 'the diffs');
  await show({threadId, files: {'a.ts': 1}});
  await until(() => diffs.size === 1, 'the shorter list');
  reads.length = 0;
  await act(async () => answer());
  await until(() => gitAnswered && review.diffsLoaded, 'the answer');

  await show({threadId, files: {'a.ts': 2}});
  await until(() => reads.length > 0 && review.diffsLoaded, 'the next load');
  assert.equal(reads.length, 1);
});

test('a file changed after it was marked viewed is not viewed, until it is what was seen again', async () => {
  const threadId = await edited();
  await act(async () => review.toggleViewed('a.ts'));
  assert.deepEqual([...review.viewed], ['a.ts']);

  write('a.ts', 'a = 2\n\n\n\n\n\n\n\nz = 0\n');
  await show({threadId, files: {'a.ts': 2}});
  await until(() => shown('a.ts')!.modified.startsWith('a = 2'), 'the edit');
  assert.deepEqual([...review.viewed], []);

  write('a.ts', 'a = 1\n\n\n\n\n\n\n\nz = 0\n');
  await act(async () => checkoutChanged());
  await until(() => shown('a.ts')!.modified.startsWith('a = 1'), 'the undo');
  assert.deepEqual([...review.viewed], ['a.ts']);

  await act(async () => review.toggleViewed('a.ts'));
  assert.deepEqual([...review.viewed], []);
});

test('a mark saved without the diff it was for does not count, and the rest of that review stays', async () => {
  await edited();
  const threadId = newThread();
  const {viewedDiffs: _, ...older} = EMPTY_REVIEW;
  mkdirSync(host.context.store.attachmentsDir(threadId), {recursive: true});
  writeFileSync(
    reviewFile(threadId),
    JSON.stringify({...older, viewed: ['a.ts'], comments: [comment('c1')]}),
  );

  await show({threadId, files: {'a.ts': 1}});
  await until(
    () => review.diffsLoaded && review.comments.length === 1,
    'the review',
  );

  assert.deepEqual([...review.viewed], []);
});

test('a tab showing part of a change marks only that part viewed', async () => {
  await edited();
  const part = {...shown('a.ts')!, original: 'something staged\n'};
  await act(async () => review.toggleViewed('a.ts', part));
  assert.ok(review.isViewed('a.ts', part));
  assert.deepEqual([...review.viewed], []);
});

/** A thread with a saved comment, whose review the host answers only once told. */
async function slowReview() {
  await edited();
  const threadId = newThread();
  await host.handlers.saveReview(threadId, {
    ...EMPTY_REVIEW,
    comments: [comment('saved')],
  });

  let resolve = () => {};

  const answered = new Promise<void>(r => (resolve = r));
  holds.getReview = () => answered;

  return {threadId, answer: () => act(async () => resolve())};
}

test('a comment made before the review loaded joins the saved ones', async () => {
  const {threadId, answer} = await slowReview();
  await show({threadId, files: {'a.ts': 1}});
  await act(async () => review.makeComment(comment('early')));
  assert.deepEqual(
    review.comments.map(c => c.id),
    ['early'],
  );

  // Longer than edits settle for.
  await act(() => new Promise(r => setTimeout(r, 600)));
  assert.deepEqual(savedComments(threadId), ['saved']);

  await answer();
  await until(() => savedComments(threadId).length === 2, 'the save');
  assert.deepEqual(savedComments(threadId), ['saved', 'early']);
  await until(() => review.comments.length === 2, 'both on the page');
});

test('clearing what was sent before the review loaded leaves the comments that were not', async () => {
  const {threadId, answer} = await slowReview();
  await show({threadId, files: {'a.ts': 1}});
  await act(async () => review.makeComment(comment('early')));
  await act(async () => review.clearAll());
  await answer();
  await until(() => review.comments.length === 1, 'the review');
  await until(
    () =>
      calls.includes('saveReview') &&
      savedComments(threadId).join() === 'saved',
    'the save',
  );
});

test('a comment on a thread left before its review loaded is saved to that thread', async () => {
  const {threadId, answer} = await slowReview();
  await show({threadId, files: {'a.ts': 1}});
  await act(async () => review.makeComment(comment('early')));
  const other = newThread();
  await show({threadId: other, files: {'a.ts': 1}});
  await answer();
  await until(() => savedComments(threadId).length === 2, 'the save');
  assert.deepEqual(savedComments(other), []);
});

test('a review that failed to load once loads again, and an edit made meanwhile wipes nothing', async () => {
  const {threadId} = await slowReview();
  let failures = 2;

  holds.getReview = async () => {
    if (failures-- > 0) throw new Error('The host went away.');
  };

  await show({threadId, files: {'a.ts': 1}});
  await act(async () => review.makeComment(comment('early')));
  await until(() => savedComments(threadId).length === 2, 'the save');
  assert.deepEqual(savedComments(threadId), ['saved', 'early']);
});

test('a save that fails says so, keeps the change, and goes through once it can', async () => {
  const threadId = await edited();

  holds.saveReview = async () => {
    throw new Error('The disk is full.');
  };

  await act(async () => review.makeComment(comment('kept')));
  await until(() => notices.length === 1, 'a notice');

  // Leaving the thread and coming back still has it.
  await show({threadId: newThread(), files: {'a.ts': 1}});
  assert.deepEqual(review.comments, []);
  await show({threadId, files: {'a.ts': 1}});
  assert.equal(review.comments.length, 1);

  holds = {};
  await until(() => savedComments(threadId).length === 1, 'the save');
  await until(() => notices.length === 0, 'the notice to go');
});

test('a failed load is told of only on its own thread, and not tried again once left', async () => {
  await edited();
  const broken = newThread();

  holds.getReview = async () => {
    throw new Error('Not readable.');
  };

  await show({threadId: broken, files: {'a.ts': 1}});
  await until(() => notices.length === 1, 'a notice');
  assert.match(JSON.stringify(notices), /hasn't loaded yet/);

  holds.getReview = async () => {};

  calls.length = 0;
  await show({threadId: newThread(), files: {'a.ts': 1}});
  await until(() => notices.length === 0, 'the notice to go');
  // Longer than a failed load waits for its next try.
  await act(() => new Promise(r => setTimeout(r, 2200)));
  // The one of the thread that's open now.
  assert.equal(calls.filter(c => c === 'getReview').length, 1);
});

test('a change made while a load fails is what the notice is about', async () => {
  await edited();
  let fail: (() => void) | undefined;
  holds.getReview = () =>
    new Promise((_, reject) => (fail = () => reject(new Error('Gone.'))));

  const threadId = newThread();
  await show({threadId, files: {'a.ts': 1}});
  await until(() => fail !== undefined, 'the load');
  await act(async () => review.makeComment(comment('early')));
  await act(async () => fail!());
  await until(() => notices.length === 1, 'a notice');
  assert.match(JSON.stringify(notices), /aren't saved yet/);

  holds = {};
  await until(() => savedComments(threadId).length === 1, 'the save');
});

test('what was saved before shows even when a change to it cannot be saved', async () => {
  const {threadId, answer} = await slowReview();

  holds.saveReview = async () => {
    throw new Error('The disk is full.');
  };

  await show({threadId, files: {'a.ts': 1}});
  await act(async () => review.makeComment(comment('early')));
  await answer();
  await until(() => review.comments.length === 2, 'both comments');
  holds = {};
  await until(() => savedComments(threadId).length === 2, 'the save');
});

test('a finding added as a comment is one comment, on the page and on disk', async () => {
  await edited();
  const threadId = newThread();
  await host.handlers.saveReview(threadId, {
    ...EMPTY_REVIEW,
    findings: {
      fingerprint: 'f',
      summary: '',
      findings: [
        {
          id: 'f1',
          path: 'a.ts',
          startLine: 1,
          endLine: 1,
          severity: 'must',
          title: 'Wrong',
          comment: 'Fix it.',
        },
      ],
    },
  });

  await show({threadId, files: {'a.ts': 1}});
  await until(() => review.findings !== null && review.diffsLoaded, 'findings');
  await act(async () => review.decideFinding('f1', 'added'));
  await until(() => savedComments(threadId).length === 1, 'the save');
  assert.equal(review.comments.length, 1);
  assert.deepEqual(savedComments(threadId), [review.comments[0]!.id]);

  await act(async () => review.decideFinding('f1', null));
  await until(() => savedComments(threadId).length === 0, 'the undo');
  assert.equal(saved(threadId).findings!.findings[0]!.decision, undefined);
});

test('a quote longer than a review can keep is cut, so the review still saves', async () => {
  const threadId = await edited();
  await act(async () => {
    review.addQuote({
      kind: 'file',
      label: 'big.log',
      heading: 'On `big.log`, line 1',
      quote: '',
      code: {text: 'x'.repeat(60_000)},
      comment: 'Why?',
    });
  });

  await until(() => {
    try {
      return saved(threadId).quotes[0]!.code!.text.length === 50_000;
    } catch {
      return false;
    }
  }, 'the save');
});
