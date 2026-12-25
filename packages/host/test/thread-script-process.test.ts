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
import {ThreadRegistry} from '../src/threads/thread-registry.ts';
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

/** A thread whose agent left a script process behind, holding `state` and a background script. */
async function threadWithScripts(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-scripts-'));
  const store = await WorkspaceStore.open(null, dir);
  const project = store.createProject({
    name: 'p',
    sources: [{kind: 'folder', path: dir}],
  });

  const {id} = store.createThread(project.id, 'scripts');
  const script = (callId: string, input: object) =>
    reply('tool-calls', {
      type: 'tool-call',
      toolCallId: callId,
      toolName: 'run_script',
      input: JSON.stringify({title: callId, ...input}),
    });

  const model = new MockLanguageModelV4({
    doStream: [
      script('background', {
        code: 'await new Promise(() => {});',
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
  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(testEnv(dir)),
    store,
    runtime: () =>
      ({
        model,
        sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: () =>
      harnessTools({skills: {projectDirs: [], home: null}, scriptMode: true}),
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

  return {registry, store, id, pid, dir, sent};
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

test('a host that shuts down ends the script processes of idle threads', async t => {
  const {registry, pid} = await threadWithScripts(t);
  await registry.shutdown();
  await assertGone(pid);
});

for (const reload of ['events', 'eventTail'] as const)
  test(`a thread another host saved since loses its old script process on ${reload}`, async t => {
    const {registry, store, id, pid} = await threadWithScripts(t);
    let version = await store.threadVersion(id);
    // Another host keeps saving it.
    store.threadVersion = async () => ++version;
    await registry[reload](id, 10);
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
