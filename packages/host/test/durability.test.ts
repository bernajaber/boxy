import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {Tool} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {z} from 'zod';

import {testEnv} from './host-env.ts';
import {runBy} from './run-helper.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'loop-durable-'));
const work = mkdtempSync(path.join(tmpdir(), 'loop-work-'));
writeFileSync(path.join(work, 'a.txt'), 'alpha\n');

const env = testEnv(dir);

/** The store as the app opens it once it knows that whoever ran the thread died. */
async function reopened(id: string) {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const owner = (await store.runs.run(id))?.owner;
  if (owner) await store.runs.disown(owner.slice(0, owner.lastIndexOf('/')));

  return store;
}

async function load() {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');

  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {ThreadRegistry} = await import('../src/threads/thread-registry.ts');

  return {WorkspaceStore, SettingsStore, ThreadRegistry};
}

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

/** A language model that streams the given replies in order. */
function fakeModel(replies: unknown[][]) {
  let next = 0;

  return {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const chunks = replies[next++] ?? [];

      return {
        stream: new ReadableStream({
          start(c) {
            for (const chunk of chunks) c.enqueue(chunk);
            c.close();
          },
        }),
      };
    },
  };
}

const call = (toolName: string, input: object, toolCallId: string) => ({
  type: 'tool-call',
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

const finish = (unified: string) => ({
  type: 'finish',
  usage,
  finishReason: {unified, raw: unified},
});

test('MCP notices persist before push, retry failures and leave model history alone', async () => {
  const {WorkspaceStore, SettingsStore, ThreadRegistry} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const project = store.createWorkspace({
    name: 'updates',
    sources: [{kind: 'folder', path: work}],
  });

  const {id} = store.createThread(project.id, 'updates');
  const pushed: CoreEvent[] = [];
  const attention: string[] = [];
  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(env),
    store,
    runtime: () =>
      ({
        model: fakeModel([
          [
            {type: 'text-start', id: 't'},
            {type: 'text-delta', id: 't', delta: 'hello'},
            {type: 'text-end', id: 't'},
            finish('stop'),
          ],
          [finish('stop')],
          [finish('stop')],
        ]),
        sandbox: new LocalSandbox({root: work, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => ({tools: {}}),
    onEvent: e => pushed.push(e),
    onAttention: tid => attention.push(tid),
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  const append = (key: string) =>
    registry.appendMcpUpdate(id, key, 'Source: update', () => true);

  const {appendIdle} = store.runs;

  store.runs.appendIdle = async () => {
    throw new Error('disk full');
  };

  await assert.rejects(append('1'), /disk full/);
  assert.equal(pushed.length, 0);
  assert.equal(attention.length, 0);
  store.runs.appendIdle = appendIdle;
  assert.deepEqual(await Promise.all([append('1'), append('1')]), [true, true]);
  assert.equal(registry.liveSession(id), null);
  registry.discard(id);
  assert.equal(await append('1'), true);
  const session = await registry.session(id);
  assert.equal(await append('2'), true);
  assert.deepEqual(attention, [id, id]);
  assert.deepEqual(
    pushed.map(e => e.seq),
    [0, 1],
  );

  assert.deepEqual(await store.loadThread(id), {history: [], events: pushed});
  assert.deepEqual(session.history, []);
  const turn = session.run('hello');
  assert.equal(await append('3'), false);
  await turn;
  assert.equal(pushed[2]?.seq, 2);
  assert.equal(pushed[2]?.type, 'turn.started');
  await registry.shutdown();
  assert.equal(await append('3'), false);
});

test('a turn that dies mid-step keeps its finished steps and is marked interrupted', async () => {
  const {WorkspaceStore, SettingsStore, ThreadRegistry} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const project = store.createWorkspace({
    name: 'p',
    sources: [{kind: 'folder', path: work}],
  });

  const thread = store.createThread(project.id, 'read and hang');

  // A tool that never returns stands in for the app dying while a call runs.
  let started!: () => void;
  const hanging = new Promise<void>(r => {
    started = r;
  });

  const hang: Tool = {
    spec: {
      description: 'never finishes',
      inputSchema: z.object({}),
      jsonSchema: {},
      parse: input => ({ok: true, input}),
    },
    policy: {},
    run: (_input, ctx) =>
      new Promise((_resolve, reject) => {
        started();
        ctx.signal.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      }),
  };

  const model = fakeModel([
    [
      call(
        'run_script',
        {title: 'Read a.txt', code: "return await fs.read('a.txt');"},
        'c1',
      ),
      call('hang', {}, 'c2'),
      finish('tool-calls'),
    ],
  ]);

  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(env),
    store,
    runtime: () =>
      ({
        model,
        sandbox: new LocalSandbox({root: work, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => ({tools: {hang}}),
    onEvent: () => {},
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  const turn = (await registry.session(thread.id)).handle({
    type: 'session.message',
    text: 'read a.txt, then hang',
  });

  await hanging;
  await store.file.flush();
  await new Promise(r => setTimeout(r, 50));

  // The app "crashes" here: nothing was saved at the end of the turn. A fresh start reads what's on disk.
  const restarted = await reopened(thread.id);
  assert.deepEqual(
    (await restarted.runs.open()).map(o => o.id),
    [thread.id],
    'the app finds the turn to go on with',
  );

  const after = await restarted.loadThread(thread.id);

  const roles = after.history.map(m => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool']);
  const results = JSON.stringify(after.history[2]);
  assert.match(
    results,
    /alpha/,
    "the read that finished is kept, so it needn't run again",
  );

  assert.match(
    results,
    /Interrupted: Boxy stopped while this call was running/,
  );

  const last = after.events.at(-1);
  assert.equal(last?.type === 'turn.finished' && last.status, 'interrupted');
  assert.deepEqual(last?.type === 'turn.finished' && last.usage, {
    inputTokens: 10,
    outputTokens: 5,
  });

  assert.ok(
    after.events.some(e => e.type === 'tool.finished' && e.callId === 'c1'),
  );

  // Reading it changes nothing: it's still there to go on with.

  assert.deepEqual(
    await (await WorkspaceStore.open(null, dir)).loadThread(thread.id),
    after,
  );

  registry.shutdown();
  await turn;
});

test('a thread stays waiting while its card is open, whatever else the turn emits', async () => {
  const {WorkspaceStore, SettingsStore, ThreadRegistry} = await load();
  const {askUserTools} = await import('@n8n-werk/core');
  const store = await WorkspaceStore.open(null, dir);
  const project =
    store.workspaces[0] ??
    store.createWorkspace({name: 'p', sources: [{kind: 'folder', path: work}]});

  const thread = store.createThread(project.id, 'ask');
  const question = {type: 'confirm', prompt: 'Go on?'};
  const model = fakeModel([
    [call('ask_user', {questions: [question]}, 'q1'), finish('tool-calls')],
    [
      {type: 'text-start', id: 't'},
      {type: 'text-end', id: 't'},
      finish('stop'),
    ],
    // Background calls after the turn (e.g. the title) get a plain reply.
    [finish('stop')],
    [finish('stop')],
  ]);

  let asked!: (requestId: string) => void;
  const request = new Promise<string>(r => {
    asked = r;
  });

  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(env),
    store,
    runtime: () =>
      ({
        model,
        sandbox: new LocalSandbox({root: work, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => ({tools: askUserTools().tools}),
    onEvent: e => {
      if (e.type === 'approval.request') asked(e.requestId);
    },
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  const session = await registry.session(thread.id);
  const turn = session.handle({type: 'session.message', text: 'ask me'});
  await request;
  assert.equal(registry.status(thread.id), 'waiting');
  await turn;
  assert.equal(registry.status(thread.id), 'waiting');

  // A background command's output arrives while the card is open, as from a dev server started earlier.
  (
    registry as unknown as {
      onSessionEvent(id: string, e: CoreEvent): void;
    }
  ).onSessionEvent(thread.id, {
    type: 'tool.output',
    callId: 'bg',
    chunk: 'listening\n',
    sessionId: thread.id,
    seq: 999,
  } as CoreEvent);

  assert.equal(registry.status(thread.id), 'waiting');
  registry.shutdown();
});

test('a call still waiting for approval is recorded as not run, and a torn last line is dropped', async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const project = store.workspaces[0]!;
  const thread = store.createThread(project.id, 'approval');
  const ev = (seq: number, e: object) =>
    ({sessionId: thread.id, seq, ...e}) as CoreEvent;

  const run = await runBy(store, thread.id);
  await run.journal({
    checkpoint: {
      at: 0,
      messages: [{role: 'user', content: 'write it'}],
      pending: [],
    },
    events: [ev(0, {type: 'turn.started', text: 'write it'})],
  });

  await run.journal({
    checkpoint: {
      at: 1,
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'w1',
              toolName: 'write_file',
              input: {path: 'x', content: ''},
            },
          ],
        },
      ],
      pending: [],
    },
    events: [
      ev(1, {
        type: 'tool.started',
        callId: 'w1',
        tool: 'write_file',
        input: {},
      }),
      ev(2, {
        type: 'approval.request',
        requestId: 'r1',
        callId: 'w1',
        action: {kind: 'write', path: 'x', preview: ''},
      }),
    ],
  });

  writeFileSync(
    path.join(dir, 'threads', `${thread.id}.journal.jsonl`),
    '{"events":[{"type":"assist',
    {flag: 'a'},
  );

  const data = await (await reopened(thread.id)).loadThread(thread.id);

  assert.equal(data.history.length, 3);
  assert.match(
    JSON.stringify(data.history[2]),
    /Not run: Boxy stopped before this call ran/,
  );

  assert.deepEqual(
    data.events.map(e => e.seq),
    [0, 1, 2, 3],
  );
});

test('a leftover journal of a turn that was saved whole changes nothing', async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const thread = store.createThread(store.workspaces[0]!.id, 'stale');
  const events = [
    {type: 'turn.started', sessionId: thread.id, seq: 0, text: 'hi'},
    {
      type: 'turn.finished',
      sessionId: thread.id,
      seq: 1,
      status: 'completed',
      usage: {inputTokens: 1, outputTokens: 1},
    },
  ] as CoreEvent[];

  const history = [
    {role: 'user' as const, content: 'hi'},
    {
      role: 'assistant' as const,
      content: [{type: 'text' as const, text: 'hello'}],
    },
  ];

  await store.saveThread(thread.id, {history, events});
  // As an app from before logs leaves it when it stops right there.
  const journal = path.join(dir, 'threads', `${thread.id}.journal.jsonl`);
  const entry = {
    checkpoint: {at: 0, messages: [history[0]!], pending: []},
    events: [events[0]!],
  };

  writeFileSync(journal, `${JSON.stringify(entry)}\n`);
  await store.flush();
  const reopened = await WorkspaceStore.open(null, dir);
  assert.equal(
    reopened.thread(thread.id)?.interrupted ?? false,
    false,
    'a stale journal does not flag the thread as interrupted on boot',
  );

  assert.equal(
    existsSync(path.join(dir, 'threads', `${thread.id}.journal.jsonl`)),
    false,
    'the stale journal is cleared during boot check',
  );

  assert.deepEqual(await reopened.loadThread(thread.id), {
    history,
    events,
  });
});

test('boot self-heals a stale interrupted flag on a finished turn while keeping genuine ones', async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const project = store.workspaces[0]!;
  const finished = store.createThread(project.id, 'finished');
  const genuine = store.createThread(project.id, 'genuine');

  await store.saveThread(finished.id, {
    history: [{role: 'user', content: 'hi'}],
    events: [
      {type: 'turn.started', sessionId: finished.id, seq: 0, text: 'hi'},
      {
        type: 'turn.finished',
        sessionId: finished.id,
        seq: 1,
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      },
    ] as CoreEvent[],
  });

  await store.saveThread(genuine.id, {
    history: [{role: 'user', content: 'cut off'}],
    events: [
      {type: 'turn.started', sessionId: genuine.id, seq: 0, text: 'cut off'},
      {
        type: 'turn.finished',
        sessionId: genuine.id,
        seq: 1,
        status: 'interrupted',
        usage: {inputTokens: 1, outputTokens: 0},
      },
    ] as CoreEvent[],
  });

  store.updateThread(finished.id, {interrupted: true});
  store.updateThread(genuine.id, {interrupted: true});
  await store.flush();

  const reopened = await WorkspaceStore.open(null, dir);
  assert.equal(
    reopened.thread(finished.id)?.interrupted,
    false,
    'a cleanly finished thread clears a stale interrupted flag on boot',
  );

  assert.equal(
    reopened.thread(genuine.id)?.interrupted,
    true,
    'a thread whose last turn was interrupted keeps its flag until opened',
  );
});

test('finishing a turn cleanly clears an interrupted flag set mid-turn', async () => {
  const {WorkspaceStore, SettingsStore, ThreadRegistry} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const project = store.workspaces[0]!;
  const thread = store.createThread(project.id, 'mid-turn-flag');

  const model = fakeModel([
    [
      {type: 'text-start', id: 't'},
      {type: 'text-delta', id: 't', delta: 'done'},
      {type: 'text-end', id: 't'},
      finish('stop'),
    ],
    [finish('stop')],
    [finish('stop')],
  ]);

  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(env),
    store,
    runtime: () =>
      ({
        model,
        sandbox: new LocalSandbox({root: work, isolation: 'none'}),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => ({tools: {}}),
    onEvent: e => {
      // Simulate another host falsely flagging interrupted while the turn is in progress.
      if (e.type === 'turn.started')
        store.updateThread(thread.id, {interrupted: true});
    },
    onTurnFinished: () => {},
    onStatusChanged: () => {},
    onThreadChanged: () => {},
    onTurnWithdrawn: () => {},
  });

  await (
    await registry.session(thread.id)
  ).handle({
    type: 'session.message',
    text: 'say done',
  });

  await registry.flush();

  assert.equal(
    store.thread(thread.id)?.interrupted ?? false,
    false,
    'turn.finished heals an interrupted flag set mid-turn',
  );

  await registry.shutdown();
});

test('a turn another running copy of the app is writing is left alone', async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const thread = store.createThread(store.workspaces[0]!.id, 'elsewhere');
  const file = path.join(dir, 'threads', `${thread.id}.journal.jsonl`);
  const entry = {
    events: [{type: 'turn.started', sessionId: thread.id, seq: 0, text: 'hi'}],
    pid: process.ppid,
  };

  writeFileSync(file, `${JSON.stringify(entry)}\n`);

  const data = await store.loadThread(thread.id);

  assert.equal(data.events[0]?.type, 'turn.started', 'its steps can be read');
  assert.ok(existsSync(file));
});

test("a thread file that can't be read is moved aside rather than overwritten", async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const thread = store.createThread(store.workspaces[0]!.id, 'corrupt');
  writeFileSync(
    path.join(dir, 'threads', `${thread.id}.json`),
    '{"history":[{"role":"us',
  );

  assert.deepEqual(await store.loadThread(thread.id), {
    history: [],
    events: [],
  });

  const aside = readdirSync(path.join(dir, 'threads')).filter(f =>
    f.startsWith(`${thread.id}.corrupt-`),
  );

  assert.equal(aside.length, 1);
  assert.equal(
    readFileSync(path.join(dir, 'threads', aside[0]!), 'utf8'),
    '{"history":[{"role":"us',
  );

  // Saving leaves no temporary files behind.
  assert.ok(
    !readdirSync(path.join(dir, 'threads')).some(f => f.endsWith('.tmp')),
  );
});

test('subagent records are kept per thread under safe names', async () => {
  const {WorkspaceStore} = await load();
  const store = await WorkspaceStore.open(null, dir);
  const thread = store.createThread(store.workspaces[0]!.id, 'agents');
  const agents = store.agentStore(thread.id);
  const record = {
    id: 'toolu_01',
    agent: 'explore',
    description: 'd',
    task: 't',
    status: 'running' as const,
    history: [],
    pending: [],
    events: [],
    usage: {inputTokens: 0, outputTokens: 0},
    startedAt: 0,
    updatedAt: 0,
  };

  agents.save(record);
  assert.deepEqual(agents.load('toolu_01'), record);
  assert.equal(agents.load('missing'), undefined);
  assert.throws(
    () => agents.save({...record, id: '../escape'}),
    /Invalid subagent id/,
  );

  store.deleteThread(thread.id);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(store.agentStore(thread.id).load('toolu_01'), undefined);
});

test('a file written twice within one tick of the clock has another version each time', async () => {
  const {writeFileAtomicAsync} = await import('../src/stores/durable-file.ts');
  const {fileVersion} = await import('../src/stores/file-version.ts');
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'loop-tick-')), 'a');
  await writeFileAtomicAsync(file, 'one');
  // As good as a clock that stands still.
  const ahead = Date.now() / 1000 + 60;
  utimesSync(file, ahead, ahead);
  let last = fileVersion(file);

  for (const text of ['two', 'three', 'four']) {
    await writeFileAtomicAsync(file, text);
    assert.ok(fileVersion(file) > last);
    last = fileVersion(file);
  }
});

test('writeFileAtomicAsync and appendLinesDurableAsync serialize concurrent writes per path', async () => {
  const {appendLinesDurableAsync, readLines, writeFileAtomicAsync} =
    await import('../src/stores/durable-file.ts');

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'loop-async-durable-'));
  const file = path.join(tmpDir, 'nested', 'doc.json');

  await Promise.all(
    Array.from({length: 20}, (_, i) =>
      writeFileAtomicAsync(file, JSON.stringify({seq: i})),
    ),
  );

  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {seq: 19});
  assert.ok(
    !readdirSync(path.join(tmpDir, 'nested')).some(f => f.endsWith('.tmp')),
  );

  const logFile = path.join(tmpDir, 'nested', 'events.jsonl');
  await Promise.all(
    Array.from({length: 20}, (_, i) =>
      appendLinesDurableAsync(logFile, [JSON.stringify({i})], {
        sync: i % 5 === 0,
      }),
    ),
  );

  assert.deepEqual(
    readLines<{i: number}>(logFile),
    Array.from({length: 20}, (_, i) => ({i})),
  );
});
