import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {type TestContext, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {harnessTools} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {SettingsStore} from '../src/stores/settings-store.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {KEEP_LOADED, ThreadRegistry} from '../src/threads/thread-registry.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

const reply = (raw: 'tool-calls' | 'stop', ...chunks: object[]) => ({
  stream: simulateReadableStream({
    chunks: [
      ...chunks,
      {type: 'finish', usage, finishReason: {unified: raw, raw}},
    ] as never[],
  }),
});

const stop = () =>
  reply(
    'stop',
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: 'done'},
    {type: 'text-end', id: 't'},
  );

const script = (callId: string, input: object) =>
  reply('tool-calls', {
    type: 'tool-call',
    toolCallId: callId,
    toolName: 'run_script',
    input: JSON.stringify({title: callId, ...input}),
  });

/** A thread whose agent left a script process behind, holding `state` and a background script. */
async function threadWithScripts(t: TestContext, background = true) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-scripts-'));
  const store = await WorkspaceStore.open(null, dir);
  const project = store.createProject({
    name: 'p',
    sources: [{kind: 'folder', path: dir}],
  });

  const {id} = store.createThread(project.id, 'scripts');
  const model = new MockLanguageModelV4({
    doStream: [
      script('background', {
        code: background
          ? `while (!(await fs.list()).includes('end')) await new Promise(r => setTimeout(r, 20));`
          : '',
        background: true,
      }),
      script('pid', {
        code: `state.kept = true; return setTimeout.constructor('return process.pid')();`,
      }),
      stop(),
      script('late', {
        code: `while (!(await fs.list()).includes('go')) await new Promise(r => setTimeout(r, 20));
return state.kept;`,
      }),
      stop(),
    ],
  });

  const sent: CoreEvent[] = [];
  let watchers = 0;
  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(testEnv(dir)),
    store,
    runtime: () =>
      ({
        model,
        sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => ({
      ...(await harnessTools({
        skills: {projectDirs: [], home: null},
        scriptMode: true,
      })),
      onChange: () => {
        watchers++;

        return () => void watchers--;
      },
    }),
    onEvent: e => sent.push(e),
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  t.after(() => registry.shutdown());
  await (await registry.session(id)).run('go');
  // The save at a turn's end leaves the thread marked as being written; a later one, as here, clears that.
  await registry.appendMcpUpdate(id, 'key', 'Source: update', () => true);
  await registry.flush();
  const done = (await registry.events(id)).find(
    e => e.type === 'tool.finished' && e.callId === 'pid',
  );

  assert.ok(done?.type === 'tool.finished' && done.output);
  const pid: number = JSON.parse(done.output).result;
  assert.ok(process.kill(pid, 0));

  return {
    registry,
    store,
    id,
    pid,
    dir,
    sent,
    model,
    watching: () => watchers,
  };
}

async function assertGone(pid: number): Promise<void> {
  for (const end = Date.now() + 10_000; Date.now() < end; await delay(20)) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
  }

  assert.fail(`Process ${pid} is still running.`);
}

test('a discarded thread takes its script process with it', async t => {
  const {registry, id, pid} = await threadWithScripts(t);
  registry.discard(id);
  await assertGone(pid);
});

test('a turn that outlives its discarded thread starts no script process', async t => {
  const {registry, id, model} = await threadWithScripts(t);
  const session = registry.liveSession(id)!;
  registry.discard(id);
  const steps = [script('more', {code: 'return 1;'}), stop()];
  model.doStream = async () => steps.shift()!;
  await session.run('again');
  assert.match(JSON.stringify(session.history), /Scripts have ended here/);
});

test('a host that shuts down ends the script processes of idle threads', async t => {
  const {registry, pid} = await threadWithScripts(t);
  await registry.shutdown();
  await assertGone(pid);
});

for (const reload of ['events', 'eventTail'] as const)
  test(`a background script keeps running when another host saved the thread since, seen on ${reload}`, async t => {
    const thread = await threadWithScripts(t);
    const {registry, store, id, pid} = thread;
    const version = await store.threadVersion(id);
    store.threadVersion = async () => version + 1;
    await registry[reload](id, 10);
    store.threadVersion = async () => version;
    assert.deepEqual(await found(thread), [true, 'running']);
    assert.ok(running(pid));
  });

test('a thread that leaves memory takes a script process with nothing running along', async t => {
  const {registry, store, id, pid} = await threadWithScripts(t, false);
  const version = await store.threadVersion(id);
  store.threadVersion = async () => version + 1;
  await registry.eventTail(id, 10);
  await assertGone(pid);
});

test('a script process that is left alone ends once its background script has', async t => {
  const {registry, store, id, pid, dir} = await threadWithScripts(t);
  const version = await store.threadVersion(id);
  store.threadVersion = async thread => (thread === id ? version + 1 : 0);
  await registry.eventTail(id, 10);
  while (registry.liveSession(id)) await delay(5);
  assert.ok(running(pid));
  writeFileSync(path.join(dir, 'end'), '');

  // Seen to when another thread is opened.
  const {projectId} = store.thread(id)!;

  for (const end = Date.now() + 10_000; Date.now() < end; await delay(50)) {
    await registry.session(store.createThread(projectId, 'other').id);

    try {
      running(pid);
    } catch {
      return;
    }
  }

  assert.fail(`Process ${pid} is still running.`);
});

for (const [how, end] of [
  ['discarded', (r: ThreadRegistry, id: string) => r.discard(id)],
  ['open when the host shuts down', (r: ThreadRegistry) => r.shutdown()],
] as const)
  test(`a thread that is ${how} stops listening to its tools`, async t => {
    const {registry, id, watching} = await threadWithScripts(t);
    assert.equal(watching(), 1);
    await end(registry, id);
    assert.equal(watching(), 0);
  });

test('a thread whose turn was recovered loses a script process with nothing running', async t => {
  const {registry, store, id, pid} = await threadWithScripts(t, false);
  store.recoverTurn = async () => true;
  await registry.recoverTurn(id);
  await assertGone(pid);
});

/** Has the thread loaded again, as another host saved it, and holds that load once it has read the old copy. */
async function holdReload(
  registry: ThreadRegistry,
  store: WorkspaceStore,
  id: string,
) {
  let version = await store.threadVersion(id);
  store.threadVersion = async () => ++version;

  const load = store.loadThreadEvents.bind(store);
  let read!: () => void;
  let release!: () => void;
  const isRead = new Promise<void>(resolve => (read = resolve));
  const isReleased = new Promise<void>(resolve => (release = resolve));

  store.loadThreadEvents = async thread => {
    const data = await load(thread);
    read();
    await isReleased;

    return data;
  };

  const loaded = registry.events(id);
  await isRead;
  const session = registry.liveSession(id);
  assert.ok(session);

  return {loaded, release, session};
}

const lateResult = (events: readonly CoreEvent[]) => {
  const late = events.find(
    e => e.type === 'tool.finished' && e.callId === 'late',
  );

  assert.ok(late?.type === 'tool.finished' && late.output);

  return JSON.parse(late.output).result;
};

/** What a script of the thread finds in a new turn: its `state`, and how the background script is doing. */
async function found({
  registry,
  model,
  id,
}: Awaited<ReturnType<typeof threadWithScripts>>) {
  const steps = [
    script('list', {
      code: 'return [state.kept, ...(await bg.list()).map(s => s.status)];',
    }),
    stop(),
  ];

  model.doStream = async () => steps.shift()!;
  await (await registry.session(id)).run('list');
  const list = (await registry.events(id)).findLast(
    e => e.type === 'tool.finished' && e.callId === 'list',
  );

  assert.ok(list?.type === 'tool.finished' && list.output);

  return JSON.parse(list.output).result;
}

const running = (pid: number) => process.kill(pid, 0);

test('a background script keeps running when the tools are loaded again', async t => {
  const thread = await threadWithScripts(t);
  // As when an MCP server connects between two turns.
  thread.registry.liveSession(thread.id)!.reloadTools();
  assert.deepEqual(await found(thread), [true, 'running']);
  assert.ok(running(thread.pid));
});

test('a background script keeps running when the session is made again', async t => {
  const thread = await threadWithScripts(t);
  const before = thread.registry.liveSession(thread.id);
  // As when the user changes a setting.
  thread.registry.invalidate(thread.id);
  assert.deepEqual(await found(thread), [true, 'running']);
  assert.notEqual(thread.registry.liveSession(thread.id), before);
  assert.ok(running(thread.pid));
});

async function openOthers(registry: ThreadRegistry, store: WorkspaceStore) {
  const {projectId} = store.threads[0]!;

  for (let i = 0; i <= KEEP_LOADED; i++)
    await registry.session(store.createThread(projectId, `other ${i}`).id);
}

test('a thread with a background script stays loaded while others are opened', async t => {
  const {registry, store, id, pid} = await threadWithScripts(t);
  await openOthers(registry, store);
  assert.ok(registry.liveSession(id));
  assert.ok(running(pid));
});

test('a thread that stays loaded keeps its `state` while another is opened', async t => {
  const thread = await threadWithScripts(t, false);
  const {registry, store, id, pid} = thread;
  const {projectId} = store.thread(id)!;
  await registry.session(store.createThread(projectId, 'other').id);
  assert.deepEqual(await found(thread), [true]);
  assert.ok(running(pid));
});

test('a thread with none is dropped, and its script process with it', async t => {
  const {registry, store, id, pid} = await threadWithScripts(t, false);
  await openOthers(registry, store);
  assert.equal(registry.liveSession(id), null);
  await assertGone(pid);
});

test("stopping a thread's background work, as archiving does, ends its scripts", async t => {
  const thread = await threadWithScripts(t);
  const {registry, id, pid} = thread;
  registry.stopJobs(id);
  await assertGone(pid);
  // Taken out of the archive, it can run scripts again.
  assert.deepEqual(await found(thread), [null, 'failed']);
});

test('a turn that starts while the thread is loaded again keeps its script', async t => {
  const {registry, store, id, dir, sent} = await threadWithScripts(t);
  const {loaded, release, session} = await holdReload(registry, store, id);
  const turn = session.run('again');

  // In the middle of the turn, with its progress so far saved.
  while (
    !sent.some(
      e => e.type === 'tool.started' && e.callId === 'late' && 'input' in e,
    )
  )
    await delay(5);
  await registry.flush(id);
  release();
  const events = await loaded;
  writeFileSync(path.join(dir, 'go'), '');
  await turn;
  assert.equal(lateResult(events), true);
});

test('a turn that starts and ends while the thread is loaded again is kept, with its session', async t => {
  const {registry, store, id, dir} = await threadWithScripts(t);
  const {loaded, release, session} = await holdReload(registry, store, id);
  writeFileSync(path.join(dir, 'go'), '');
  await session.run('again');
  await registry.appendMcpUpdate(id, 'later', 'Source: update', () => true);
  await registry.flush();
  release();
  assert.equal(lateResult(await loaded), true);
  assert.equal(registry.liveSession(id), session);
});

test('a turn that ended while the thread is loaded again is kept while its save is under way', async t => {
  const {registry, store, id, dir} = await threadWithScripts(t);
  const {loaded, release, session} = await holdReload(registry, store, id);
  const save = store.saveThread.bind(store);
  let allow!: () => void;
  const allowed = new Promise<void>(resolve => (allow = resolve));

  store.saveThread = async (...args) => {
    await allowed;

    return save(...args);
  };

  writeFileSync(path.join(dir, 'go'), '');
  await session.run('again');
  release();
  const events = await loaded;
  const kept = registry.liveSession(id);
  allow();
  assert.equal(lateResult(events), true);
  assert.equal(kept, session);
});
