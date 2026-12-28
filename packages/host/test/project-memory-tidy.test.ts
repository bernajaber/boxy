import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  type MemoryScope,
  memoryScopeKey,
  PROJECT_MEMORY_TOPIC,
} from '@n8n-werk/protocol';
import {MockLanguageModelV4} from 'ai/test';

import type {AppContext} from '../src/app-context.ts';
import {memoryHandlers} from '../src/handlers/memory-handlers.ts';
import {Dreamer} from '../src/memory/dreaming.ts';
import {
  memorySourceThread,
  readMemorySource,
} from '../src/memory/memory-source.ts';
import {JsonMemoryStore} from '../src/stores/memory-store.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {testEnv} from './host-env.ts';

const add = (text: string, pinned = false) =>
  ({
    kind: 'add',
    fields: {text, confidence: 'observed', ...(pinned && {pinned})},
  }) as const;

/**
 * A workspace with the named projects A and B, the real dreamer over a file-backed memory, and a model that answers
 * each pass with `answer(prompt)`: the lines a tidy-up would write, given what it was shown.
 */
async function fixture(answer: (prompt: string) => string[] = () => ['NONE']) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-project-tidy-'));
  const store = await WorkspaceStore.open(dir, join(dir, 'data'));
  const id = store.workspaces[0]!.id;
  const env = testEnv(join(dir, 'data'));
  const memory = new JsonMemoryStore(env, () => []);
  let projectsOn = true;

  for (const groupId of ['a', 'b'])
    store.saveWorkspaceGroup(id, {
      id: groupId,
      name: groupId.toUpperCase(),
      description: '',
      notes: '',
      issueIds: [],
      linearProjectIds: [],
      worktreeIds: [],
    });

  const scope = (groupId: string): MemoryScope => ({
    kind: 'group',
    workspaceId: id,
    groupId,
  });

  /** What the model was shown, one per pass: starts with the "scope: <kind>" line. */
  const asked: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async ({prompt}) => {
      const shown = JSON.stringify(prompt.at(-1));
      asked.push(shown);

      return {
        content: [{type: 'text', text: answer(shown).join('\n')}],
        finishReason: {unified: 'stop', raw: 'stop'},
        usage: {
          inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 5, text: 5, reasoning: 0},
        },
        warnings: [],
      };
    },
  });

  /** Threads whose transcript a pass was given. */
  const read: string[] = [];
  const dreamer = new Dreamer({
    env,
    memory,
    scopes: () => [],
    model: () => ({model}),
    readSource: async (s, from) => readMemorySource(store, s, from),
    // As the app wires it (composition/memory.ts): only the threads the scope may read.
    transcript: async (threadId, s) => {
      const from = memorySourceThread(
        store,
        s,
        `thread:${threadId}`,
        projectsOn,
      );

      if (!from) return undefined;
      read.push(from);

      return `[turn 1] what was said in ${from}`;
    },
  });

  const ctx = {
    store,
    memory,
    dreamer,
    settings: {
      featureFlag: (flag: string) => flag === 'projects' && projectsOn,
    },
    memoryWatch: {
      feedback() {},
      cleanup: async () => ({checked: 0, proposed: 0, skipped: 0}),
    },
    telemetry: {track() {}},
    threads: {},
  } as unknown as AppContext;

  const texts = async (s: MemoryScope) =>
    (await memory.find({scopes: [s], all: true})).map(e => e.text).sort();

  return {
    dir,
    store,
    id,
    memory,
    scope,
    asked,
    read,
    handlers: memoryHandlers(ctx),
    texts,
    projects: (on: boolean) => {
      projectsOn = on;
    },
  };
}

/** The ids of the entries a prompt lists whose text has `word`, in the order listed. */
const idsWith = (prompt: string, word: string) =>
  [...prompt.matchAll(/(m_[0-9a-f-]{36}) \| [^|]+ \| ([^\\"[]*)/g)]
    .filter(m => m[2]!.includes(word))
    .map(m => m[1]!);

/** Which scope each pass was over. */
const kinds = (asked: string[]) => asked.map(a => /scope: (\w+)/.exec(a)?.[1]);

test("the workspace's tidy-up goes over its named projects that have entries, and only with Projects and memory on", async () => {
  const f = await fixture();
  const workspace: MemoryScope = {kind: 'workspace', workspaceId: f.id};

  for (const text of ['Tests run with pnpm test', 'Releases go out from main'])
    await f.memory.apply(workspace, add(text), 'user');
  for (const text of ['A ships in March', 'A is behind a flag'])
    await f.memory.apply(f.scope('a'), add(text), 'user');

  // B has nothing: not worth a pass.
  await f.handlers.memoryCleanup(f.id);
  assert.deepEqual(kinds(f.asked), ['workspace', 'group']);
  assert.match(f.asked[1]!, /A ships in March/);

  // Projects off: named projects have no memory to tidy.
  f.asked.length = 0;
  f.projects(false);
  await f.handlers.memoryCleanup(f.id);
  assert.deepEqual(kinds(f.asked), ['workspace']);
  await assert.rejects(
    async () => f.handlers.memoryCleanup(f.id, 'a'),
    /can't be tidied/,
  );

  // Nor with the workspace's memory off, nor for "No project" or a project that isn't there.
  f.projects(true);
  await assert.rejects(
    async () => f.handlers.memoryCleanup(f.id, 'default'),
    /tidied/,
  );

  await assert.rejects(
    async () => f.handlers.memoryCleanup(f.id, 'gone'),
    /tidied/,
  );

  f.store.workspace(f.id)!.memoryOff = true;
  await assert.rejects(
    async () => f.handlers.memoryCleanup(f.id, 'a'),
    /tidied/,
  );
});

test('tidying again before the first suggestions are answered, then accepting all, loses no fact', async () => {
  const f = await fixture(prompt => {
    // Oldest first, so the entry that is kept is the one merged before.
    const ids = idsWith(prompt, 'host tests').reverse();
    const text = prompt.includes('raw loader')
      ? 'Run host tests with node --test and the raw loader'
      : 'Run host tests with node --test';

    return ids.length > 1
      ? [`MERGE ${ids.join(', ')} | testing | ${text}`]
      : [];
  });

  const workspace: MemoryScope = {kind: 'workspace', workspaceId: f.id};
  for (const text of ['Run host tests with node', 'All host tests use --test'])
    await f.memory.apply(workspace, add(text), 'user');
  await f.handlers.memoryCleanup(f.id);
  assert.equal((await f.memory.proposals()).length, 2);

  // Saved since, by another thread: the only entry with this fact.
  const fact = 'The host tests need the raw loader';
  await f.memory.apply(workspace, add(fact), 'user');
  await f.handlers.memoryCleanup(f.id);
  for (const p of await f.memory.proposals())
    await f.handlers.memoryApprove(p.id);

  assert.deepEqual(await f.texts(workspace), [
    'Run host tests with node --test',
    fact,
  ]);
});

test("a named project's own tidy-up proposes merging its duplicates and touches nothing else", async () => {
  const f = await fixture(prompt => {
    const [keep, drop] = idsWith(prompt, 'March');

    return keep && drop
      ? [
          `MERGE ${keep}, ${drop} | releases | A ships on 3 March`,
          `RETOPIC ${keep} | releases`,
          'PROFILE Likes short answers.',
        ]
      : ['NONE'];
  });

  const workspace: MemoryScope = {kind: 'workspace', workspaceId: f.id};
  const a = ['A ships on the 3rd of March', 'A ships 3 March', 'A is flagged'];
  const b = ['B ships on the 3rd of March', 'B ships 3 March'];
  const w = ['The workspace ships in March', 'Also ships March, the workspace'];
  for (const text of a) await f.memory.apply(f.scope('a'), add(text), 'user');
  for (const text of b) await f.memory.apply(f.scope('b'), add(text), 'user');
  for (const text of w) await f.memory.apply(workspace, add(text), 'user');
  await f.memory.apply({kind: 'user'}, add('Likes March'), 'user');
  await f.memory.apply({kind: 'user'}, add('Really likes March'), 'user');

  const report = await f.handlers.memoryCleanup(f.id, 'a');

  // One pass, over A only: not the workspace's, the user's or B's.
  assert.deepEqual(kinds(f.asked), ['group']);
  assert.match(f.asked[0]!, /A is flagged/);
  assert.doesNotMatch(f.asked[0]!, /B ships|workspace|Likes March/);
  assert.deepEqual(report, {checked: 3, proposed: 2, skipped: 0, tidied: 0});

  // The merge waits in A's review list; until the user approves, every entry is as it was.
  const pending = await f.memory.proposals();
  assert.deepEqual(
    pending.map(p => [memoryScopeKey(p.scope), p.change.kind]),
    [
      [memoryScopeKey(f.scope('a')), 'update'],
      [memoryScopeKey(f.scope('a')), 'remove'],
    ],
  );

  assert.deepEqual(await f.texts(f.scope('a')), [...a].sort());
  assert.deepEqual(await f.texts(f.scope('b')), [...b].sort());
  assert.deepEqual(await f.texts(workspace), [...w].sort());

  // Approved, the two are one, still under the one topic; B's duplicates are still two.
  for (const p of pending) await f.handlers.memoryApprove(p.id);
  const after = await f.memory.find({scopes: [f.scope('a')], all: true});
  assert.deepEqual(after.map(e => e.text).sort(), [
    'A is flagged',
    'A ships on 3 March',
  ]);

  assert.ok(after.every(e => e.topic === PROJECT_MEMORY_TOPIC));
  assert.deepEqual(await f.texts(f.scope('b')), [...b].sort());

  // The merged entry keeps its history, so the merge can be undone from it.
  const merged = after.find(e => e.text === 'A ships on 3 March')!;
  assert.equal((await f.memory.history(merged.id)).length, 2);
});

test('a tidy-up never merges away, marks stale or rewords a pinned entry of a named project on its own', async () => {
  const f = await fixture(prompt => {
    const [pinned] = idsWith(prompt, 'pnpm test in packages/host');
    const [other] = idsWith(prompt, 'pnpm test in packages/core');
    const [old] = idsWith(prompt, 'Jenkins');

    return [
      `REWRITE ${pinned} | project | In packages/host, run host tests with pnpm test`,
      `REWRITE ${other} | project | In packages/core, run core tests with pnpm test`,
      `STALE ${old} | CI moved`,
    ];
  });

  const a = f.scope('a');
  const pinned = await f.memory.apply(
    a,
    add('Run host tests with pnpm test in packages/host', true),
    'user',
  );

  const other = await f.memory.apply(
    a,
    add('Run core tests with pnpm test in packages/core'),
    'user',
  );

  const old = await f.memory.apply(a, add('CI runs on Jenkins', true), 'user');
  const report = await f.handlers.memoryCleanup(f.id, 'a');

  // The unpinned rewording is made directly (undoable from its history); both pinned changes wait.
  assert.deepEqual(report, {checked: 3, proposed: 2, skipped: 0, tidied: 1});
  assert.equal(
    (await f.memory.get(pinned!.id))?.text,
    'Run host tests with pnpm test in packages/host',
  );

  assert.equal((await f.memory.get(old!.id))?.status, 'active');
  assert.equal(
    (await f.memory.get(other!.id))?.text,
    'In packages/core, run core tests with pnpm test',
  );

  assert.deepEqual(
    (await f.memory.proposals([a]))
      .map(p => 'entryId' in p.change && p.change.entryId)
      .sort(),
    [pinned!.id, old!.id].sort(),
  );
});

test("a named project's entries are checked only against that project's own threads", async () => {
  const f = await fixture(prompt =>
    idsWith(prompt, 'learned').map(id => `CONFIRM ${id} | it says so`),
  );

  const {store, id} = f;
  const a = f.scope('a');
  const inA = store.createThread(id, 'In A');
  store.moveThreadToGroup(id, 'a', inA.id);
  const inB = store.createThread(id, 'In B');
  store.moveThreadToGroup(id, 'b', inB.id);
  const loose = store.createThread(id, 'No project');
  const from = (threadId: string, on = true) =>
    memorySourceThread(store, a, `thread:${threadId}`, on);

  assert.equal(from(inA.id), inA.id);
  assert.equal(from(inB.id), undefined);
  assert.equal(from(loose.id), undefined);
  assert.equal(from('missing'), undefined);
  assert.equal(from(inA.id, false), undefined);
  assert.equal(memorySourceThread(store, a, 'file:README.md', true), undefined);
  // A scope in another workspace never reads this one's threads.
  assert.equal(
    memorySourceThread(
      store,
      {kind: 'group', workspaceId: 'other', groupId: 'a'},
      `thread:${inA.id}`,
      true,
    ),
    undefined,
  );

  // Other memories read any thread, as before.
  assert.equal(
    memorySourceThread(store, {kind: 'user'}, `thread:${inB.id}`, true),
    inB.id,
  );

  const learned = async (threadId: string) =>
    (await f.memory.apply(
      a,
      add(`learned in ${threadId}`),
      `thread:${threadId}`,
      undefined,
      undefined,
      'agent',
    ))!;

  const mine = await learned(inA.id);
  const foreign = await learned(inB.id);
  await f.handlers.memoryCleanup(id, 'a');

  // B's thread was never opened or shown, so its entry was not checked.
  assert.deepEqual([...f.read], [inA.id]);
  assert.match(f.asked[0]!, new RegExp(`## Source ${inA.id}`));
  assert.doesNotMatch(f.asked[0]!, new RegExp(`## Source ${inB.id}`));
  assert.ok((await f.memory.get(mine.id))?.checkedAt);
  assert.equal((await f.memory.get(foreign.id))?.checkedAt, undefined);

  // A file an entry was read from is looked up in the workspace's folders, for a project that exists.
  const folder = join(f.dir, 'repo');
  mkdirSync(folder);
  writeFileSync(join(folder, 'README.md'), 'hello');
  store.workspace(id)!.sources = [
    {id: 's', kind: 'folder', path: folder},
  ] as never;

  assert.equal(readMemorySource(store, a, 'file:README.md'), 'hello');
  assert.equal(readMemorySource(store, a, 'file:../outside.md'), undefined);
  assert.equal(
    readMemorySource(
      store,
      {kind: 'group', workspaceId: id, groupId: 'gone'},
      'file:README.md',
    ),
    undefined,
  );
});
