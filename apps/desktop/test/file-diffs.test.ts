/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {afterEach, before, beforeEach, mock, test} from 'node:test';

import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';
import {act, createElement} from 'react';
import type {Root} from 'react-dom/client';

import type {FileChange} from '../src/renderer/src/features/changes/file-changes.ts';
import type {LoadedDiff} from '../src/renderer/src/features/changes/use-file-diffs.ts';

/** One request the hook made, answered by the test whenever it likes. */
interface Request {
  at: Checkout;
  paths: string[];
  scope?: DiffScope;
  answer: (text: string) => Promise<void>;
  fail: (message: string) => Promise<void>;
}

const requests: Request[] = [];

const api = {
  getFileDiffs: (at: Checkout, paths: string[], scope?: DiffScope) =>
    new Promise<FileDiff[]>((resolve, reject) => {
      requests.push({
        at,
        paths,
        scope,
        answer: text =>
          act(async () =>
            resolve(
              paths.map(() => ({
                original: 'old',
                modified: text,
                additions: 1,
                deletions: 1,
              })),
            ),
          ),
        fail: message => act(async () => reject(new Error(message))),
      });
    }),
};

// The hook draws nothing, so React only needs a root that listens to events.
const nothing = () => {};

const doc = {nodeType: 9, addEventListener: nothing};
const container = {
  nodeType: 1,
  tagName: 'DIV',
  textContent: '',
  ownerDocument: doc,
  addEventListener: nothing,
};

Object.assign(globalThis, {
  window: Object.assign(globalThis, {n8nWerk: api}),
  HTMLIFrameElement: class {},
  IS_REACT_ACT_ENVIRONMENT: true,
});

let createRoot: typeof import('react-dom/client').createRoot;
let useFileDiffs: typeof import('../src/renderer/src/features/changes/use-file-diffs.ts').useFileDiffs;

before(async () => {
  ({createRoot} = await import('react-dom/client'));
  ({useFileDiffs} =
    await import('../src/renderer/src/features/changes/use-file-diffs.ts'));
});

/** The pause edits wait for, and then some. */
const PAUSE = 401;

interface View {
  at: Checkout | null;
  /** Each listed file and how often it was edited. */
  files: Record<string, number>;
  version?: number;
  open?: boolean;
  scope?: DiffScope;
  listing?: boolean;
}

let root: Root;
let thread = 0;
let diffs: Map<string, LoadedDiff>;

function Page(v: View) {
  const changes = Object.entries(v.files).map(([path, edits]): FileChange => ({
    path,
    written: false,
    hunks: Array.from({length: edits}, () => ({removed: [], added: []})),
    additions: edits,
    deletions: 0,
  }));

  diffs = useFileDiffs(v.at, changes, v.version, v.open, v.scope, v.listing);

  return null;
}

/** Shows the page like this, then lets `ms` go by. */
async function show(view: View, ms = 0): Promise<void> {
  await act(async () => root.render(createElement(Page, view)));
  await act(async () => mock.timers.tick(ms));
}

/** Each request made since the last look, as the files it named. */
const asked = () => requests.splice(0).map(r => r.paths.join());

const shownText = () =>
  Object.fromEntries(
    [...diffs].map(([path, d]) => [path, 'error' in d ? d.error : d.modified]),
  );

/** A thread no other test used, so nothing is cached for it. */
const newThread = () => `thread-${thread++}`;

beforeEach(() => {
  requests.length = 0;
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1e12});
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mock.timers.reset();
});

test('a thread whose list came after it opened loads as soon as the page opens', async () => {
  const at = newThread();
  await show({at, files: {}, open: false, listing: true});
  await show({at, files: {a: 1, b: 1}, open: false}, PAUSE);
  assert.deepEqual(asked(), []);

  await show({at, files: {a: 1, b: 1}});
  assert.deepEqual(asked(), ['a,b']);
});

test('with the page open, a thread loads once: when its list and git have answered', async () => {
  const at = newThread();
  await show({at, files: {}, listing: true}, PAUSE);
  await show({at, files: {a: 1, committed: 1}, listing: true}, 50);
  assert.deepEqual(asked(), []);

  await show({at, files: {a: 1}});
  assert.deepEqual(asked(), ['a']);
});

test('a git that takes long to answer holds the diffs back no longer than the pause', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}, listing: true}, PAUSE);
  assert.equal(requests.length, 1);

  // Its answer drops b, which was asked for already: only a shows.
  await show({at, files: {a: 1}}, PAUSE);
  await requests[0]?.answer('text');
  assert.deepEqual(shownText(), {a: 'text'});
  assert.deepEqual(asked(), ['a,b']);

  // Edited back onto the list, b loads.
  await show({at, files: {a: 1, b: 1}}, PAUSE);
  assert.deepEqual(asked(), ['b']);
});

test('clicking past threads not opened before loads only the last', async () => {
  await show({at: newThread(), files: {}}, PAUSE);

  for (let i = 0; i < 10; i++) {
    const at = newThread();
    await show({at, files: {}, listing: true}, 20);
    await show({at, files: {[`f${i}`]: 1}}, 100);
  }

  // The first is loaded as soon as it's clicked, like any other thread.
  assert.deepEqual(asked(), ['f0']);
  await act(async () => mock.timers.tick(PAUSE));
  assert.deepEqual(asked(), ['f9']);
});

test('the first edits in a clean checkout load once, after a pause', async () => {
  const at = newThread();
  await show({at, files: {}});
  await show({at, files: {a: 1}}, 100);
  await show({at, files: {a: 1, b: 1}}, 100);
  assert.deepEqual(asked(), []);

  await show({at, files: {a: 2, b: 1}}, PAUSE);
  assert.deepEqual(asked(), ['a,b']);
});

test('a run of edits on an open page loads once, and only the edited files', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}});
  await requests[0]?.answer('first');
  asked();

  for (let i = 2; i <= 50; i++) await show({at, files: {a: i, b: 1}}, 100);
  assert.deepEqual(asked(), []);
  await show({at, files: {a: 50, b: 1}}, PAUSE);
  assert.equal(requests.length, 1);
  await requests[0]?.answer('last');
  assert.deepEqual(asked(), ['a']);
  assert.deepEqual(shownText(), {a: 'last', b: 'first'});
});

test('opening and closing the page while it loads asks once', async () => {
  const at = newThread();
  const files = {a: 1, b: 1};
  await show({at, files});

  for (let i = 0; i < 10; i++) {
    await show({at, files, open: false}, 50);
    await show({at, files}, 50);
  }

  await show({at, files, open: false});
  await requests[0]?.answer('text');
  await show({at, files}, PAUSE);
  assert.deepEqual(asked(), ['a,b']);
  assert.deepEqual(shownText(), {a: 'text', b: 'text'});
});

test('files edited while the page was closed load at once when it opens again', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}});
  await requests[0]?.answer('text');
  asked();

  await show({at, files: {a: 2, b: 1}, open: false}, PAUSE);
  assert.deepEqual(asked(), []);
  await show({at, files: {a: 2, b: 1}});
  assert.deepEqual(asked(), ['a']);
});

test('switching between uncommitted and branch changes loads each at once', async () => {
  const at = newThread();
  const scope = {stage: 'branch', base: 'main', head: 'abc'} as const;
  await show({at, files: {a: 1}});
  await show({at, files: {b: 0}, scope});
  await show({at, files: {a: 1}});
  assert.deepEqual(
    requests.map(r => [r.paths.join(), r.scope?.base]),
    [
      ['a', undefined],
      ['b', 'main'],
      ['a', undefined],
    ],
  );
});

test('a commit loads every listed file again, after a pause', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}, version: 0});
  await requests[0]?.answer('text');
  asked();

  await show({at, files: {a: 1, b: 1}, version: 1}, 100);
  assert.deepEqual(asked(), []);
  await show({at, files: {a: 1, b: 1}, version: 1}, PAUSE);
  assert.deepEqual(asked(), ['a,b']);
});

test('an edit made while the diffs load keeps the answer for the other files', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}});
  await show({at, files: {a: 2, b: 1}}, PAUSE);
  assert.equal(requests.length, 2);

  // The newer request, for a alone, is answered first: the older answer must not put a back.
  await requests[1]?.answer('new');
  await requests[0]?.answer('old');
  assert.deepEqual(shownText(), {a: 'new', b: 'old'});
  assert.deepEqual(asked(), ['a,b', 'a']);
});

test('a slow answer from before a thread switch or a commit never replaces a newer one', async () => {
  const [one, two] = [newThread(), newThread()];
  await show({at: one, files: {a: 1}, version: 0});
  await show({at: two, files: {a: 1}, version: 0});
  await requests[0]?.answer('one, before');
  assert.deepEqual(shownText(), {});
  await requests[1]?.answer('two');
  assert.deepEqual(shownText(), {a: 'two'});

  await show({at: one, files: {a: 1}, version: 0});
  await show({at: one, files: {a: 1}, version: 1}, PAUSE);
  assert.equal(requests.length, 4);
  await requests[3]?.answer('one, committed');
  await requests[2]?.answer('one, before the commit');
  assert.deepEqual(shownText(), {a: 'one, committed'});
});

test('a failed load says so on each file, and an edit tries again', async () => {
  const at = newThread();
  await show({at, files: {a: 1, b: 1}});
  await requests[0]?.fail('no git here');
  assert.deepEqual(shownText(), {a: 'no git here', b: 'no git here'});
  asked();

  await show({at, files: {a: 1, b: 2}}, PAUSE);
  assert.deepEqual(asked(), ['b']);
});
