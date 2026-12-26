import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {type AddressInfo, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {type TestContext, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {
  harnessTools,
  ok,
  toolFromDef,
  type ToolNamespace,
} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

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

const service = (name: string): ToolNamespace => ({
  name,
  summary: name,
  tools: {
    read: toolFromDef({
      description: 'Reads',
      schema: z.object({}),
      readOnly: true,
      run: async () => ok(`from ${name}`, 'Read'),
    }),
    send: toolFromDef({
      description: 'Sends',
      schema: z.object({}),
      approval: async input => ({
        decision: 'ask',
        action: {kind: 'mcp', server: name, tool: 'send', input},
      }),
      run: async () => ok(`sent by ${name}`, 'Sent'),
    }),
  },
});

const waitFor = (file: string) =>
  `while (!(await fs.list()).includes('${file}')) await new Promise(r => setTimeout(r, 20));`;

/** A thread whose agent left a script process behind, holding `state` and a background script. */
async function threadWithScripts(
  t: TestContext,
  background: boolean | string = true,
  sandbox = (root: string) => new LocalSandbox({root, isolation: 'none'}),
) {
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
        code: background === true ? waitFor('end') : background || '',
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
  /** The MCP servers the thread may use. */
  const servers = ['notes'];
  /** Loads of the thread's tools: how many began, and what they wait for. */
  const loads = {begun: 0, until: Promise.resolve()};
  let watchers = 0;
  const registry = new ThreadRegistry({
    settings: await SettingsStore.open(testEnv(dir)),
    store,
    runtime: () =>
      ({
        model,
        sandbox: sandbox(dir),
        inputs: {image: true, pdf: false},
      }) as never,
    extraTools: async () => {
      loads.begun++;
      await loads.until;

      return {
        ...(await harnessTools({
          skills: {projectDirs: [], home: null},
          scriptMode: true,
          services: {
            provider: {tools: {}},
            namespaces: servers.map(service),
          },
        })),
        onChange: () => {
          watchers++;

          return () => void watchers--;
        },
      };
    },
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
    servers,
    loads,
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

type Thread = Awaited<ReturnType<typeof threadWithScripts>>;

/** What the background script came to, asked in a new turn. */
async function outcome({registry, model, id}: Thread, first = '') {
  const steps = [
    script('outcome', {
      code: `${first} const [s] = await bg.list(); const {status, result, error} = await bg.wait(s.id, 5000); return result ?? error ?? status;`,
    }),
    stop(),
  ];

  model.doStream = async () => steps.shift()!;
  await (await registry.session(id)).run('outcome');
  const done = (await registry.events(id)).findLast(
    e => e.type === 'tool.finished' && e.callId === 'outcome',
  );

  assert.ok(done?.type === 'tool.finished' && done.output);

  return JSON.parse(done.output).result;
}

const WRITES = `${waitFor('go')} return fs.write('late.txt', 'x').then(() => 'wrote', e => e.message);`;

/** The card the background script shows, once it's there. */
async function card({sent}: Thread) {
  for (const end = Date.now() + 5000; Date.now() < end; await delay(5)) {
    const asked = sent.find(e => e.type === 'approval.request');
    if (asked?.type === 'approval.request') return asked.requestId;
  }

  assert.fail('No card was shown.');
}

test('a background script goes by the policy its thread has now', async t => {
  const thread = await threadWithScripts(t, WRITES);
  const {registry, store, id, dir} = thread;
  // The model changes, and then the policy, with no session to tell.
  registry.invalidate(id);
  store.updateThread(id, {policy: 'read-only'});
  registry.applyPolicy(id);
  writeFileSync(path.join(dir, 'go'), '');
  assert.match(await outcome(thread), /read-only/);
  assert.ok(!existsSync(path.join(dir, 'late.txt')));
});

for (const policy of ['auto', 'ask'] as const)
  test(
    `a background script goes by the network its thread has now, ${policy === 'ask' ? 'changed while its card waits' : 'changed between two commands'}`,
    {skip: process.platform !== 'darwin' && 'Seatbelt limits the network'},
    async t => {
      const server = createServer(socket => socket.end());
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      t.after(() => server.close());
      const {port} = server.address() as AddressInfo;
      const reach = `(await sh('nc -z 127.0.0.1 ${port}')).exitCode === 0`;
      let allowNetwork: 'full' | 'off' = 'full';

      const thread = await threadWithScripts(
        t,
        `const before = ${reach}; ${waitFor('go')} return [before, ${reach}];`,
        root => new LocalSandbox({root, allowNetwork}),
      );

      const {registry, store, id, dir} = thread;
      store.updateThread(id, {policy});
      registry.applyPolicy(id);

      if (policy === 'ask') {
        writeFileSync(path.join(dir, 'go'), '');
        const requestId = await card(thread);
        allowNetwork = 'off';
        registry.invalidate(id);
        await (
          await registry.session(id)
        ).handle({type: 'approval.respond', requestId, decision: 'approve'});
      } else {
        allowNetwork = 'off';
        registry.invalidate(id);
        writeFileSync(path.join(dir, 'go'), '');
      }

      assert.deepEqual(await outcome(thread), [true, false]);
    },
  );

for (const [when, first] of [
  ['before', 'card'],
  ['after', 'invalidate'],
] as const)
  for (const answer of ['approve', 'stop'] as const)
    test(`the card of a background script, shown ${when} its session was replaced, takes ${answer} for an answer`, async t => {
      const thread = await threadWithScripts(t, WRITES);
      const {registry, store, id, dir} = thread;
      store.updateThread(id, {policy: 'ask'});
      registry.applyPolicy(id);
      if (first === 'invalidate') registry.invalidate(id);
      writeFileSync(path.join(dir, 'go'), '');
      const requestId = await card(thread);
      if (first === 'card') registry.invalidate(id);
      assert.equal(registry.status(id), 'waiting');

      if (answer === 'stop') registry.cancel(id);
      else
        await (
          await registry.session(id)
        ).handle({
          type: 'approval.respond',
          requestId,
          decision: 'approve',
        });

      assert.match(
        await outcome(thread),
        answer === 'stop' ? /rejected/ : /wrote/,
      );

      assert.equal(existsSync(path.join(dir, 'late.txt')), answer !== 'stop');
      assert.equal(registry.status(id), 'idle');
      const seqs = (await registry.events(id)).map(e => e.seq);
      assert.deepEqual(
        seqs,
        [...new Set(seqs)].sort((a, b) => a - b),
      );
    });

const servers = `await Promise.all(['mail', 'notes'].map(name => call(name, 'read', {}).then(String, e => e.message)))`;

test('a background script reaches the servers its thread has now, with no turn since', async t => {
  const thread = await threadWithScripts(
    t,
    `let files = [];
while (!files.includes('go')) [files] = await Promise.all([fs.list(), fs.list()]);
await fs.write('got.json', JSON.stringify(${servers}));
await fs.write('done', '');`,
  );

  thread.servers.splice(0, 1, 'mail');
  thread.registry.invalidate(thread.id);
  writeFileSync(path.join(thread.dir, 'go'), '');
  for (
    const end = Date.now() + 5000;
    !existsSync(path.join(thread.dir, 'done')) && Date.now() < end;
  )
    await delay(5);
  const [mail, notes] = JSON.parse(
    readFileSync(path.join(thread.dir, 'got.json'), 'utf8'),
  );

  assert.match(notes, /Unknown namespace "notes"/);
  assert.match(mail, /from mail/);
  // Loaded once, though two of its calls needed them at the same time.
  assert.equal(thread.watching(), 1);
});

test('a background script reaches the servers its thread has now, from its first call on', async t => {
  const thread = await threadWithScripts(
    t,
    `const before = ${servers};
while (!state.go) await new Promise(r => setTimeout(r, 20));
return [before, ${servers}];`,
  );

  thread.servers.splice(0, 1, 'mail');
  thread.registry.invalidate(thread.id);
  const [before, now] = await outcome(thread, 'state.go = true;');
  assert.match(before[0], /Unknown namespace "mail"/);
  assert.match(before[1], /from notes/);
  assert.match(now[0], /from mail/);
  assert.match(now[1], /Unknown namespace "notes"/);
});

for (const decision of ['approve', 'reject'] as const)
  test(`a folder is open to a script only if its card allowed it, whatever changed while it waited: ${decision}`, async t => {
    const outside = mkdtempSync(path.join(tmpdir(), 'loop-outside-'));
    const note = path.join(outside, 'note.txt');
    writeFileSync(note, 'mine');
    const sandboxes: LocalSandbox[] = [];

    const thread = await threadWithScripts(
      t,
      `${waitFor('go')} const read = fs.read(${JSON.stringify(note)}).catch(e => e.message); ${waitFor('end')} return read;`,
      root => {
        const sandbox = new LocalSandbox({root, isolation: 'none'});
        sandboxes.push(sandbox);

        return sandbox;
      },
    );

    const {registry, store, id, dir} = thread;
    store.updateThread(id, {policy: 'ask'});
    registry.applyPolicy(id);
    writeFileSync(path.join(dir, 'go'), '');
    const requestId = await card(thread);
    registry.invalidate(id);
    // The script goes on meanwhile, where its thread runs now.
    while (!registry.liveSession(id)) await delay(5);
    await delay(100);
    await (
      await registry.session(id)
    ).handle({type: 'approval.respond', requestId, decision});

    writeFileSync(path.join(dir, 'end'), '');
    const allowed = decision === 'approve';
    assert.match(await outcome(thread), allowed ? /^mine$/ : /didn't allow/);
    assert.equal(!sandboxes.at(-1)!.outsideFolder(note), allowed);
  });

test('a server that left while its card waited is not reached', async t => {
  const thread = await threadWithScripts(
    t,
    `${waitFor('go')} return call('notes', 'send', {}).then(String, e => e.message);`,
  );

  const {registry, id, dir, servers} = thread;
  writeFileSync(path.join(dir, 'go'), '');
  const requestId = await card(thread);
  servers.splice(0, 1, 'mail');
  registry.invalidate(id);
  await (
    await registry.session(id)
  ).handle({type: 'approval.respond', requestId, decision: 'approve'});

  assert.match(await outcome(thread), /Unknown namespace "notes"/);
});

test('a session replaced while a script loads its tools is neither used nor listening', async t => {
  const elsewhere = mkdtempSync(path.join(tmpdir(), 'loop-elsewhere-'));
  let moved = false;
  const thread = await threadWithScripts(
    t,
    `let files = []; while (!files.includes('go')) files = await fs.list(); return files.join();`,
    dir => new LocalSandbox({root: moved ? elsewhere : dir, isolation: 'none'}),
  );

  const {registry, id, dir, loads} = thread;
  const {begun} = loads;

  let goOn = () => {};

  loads.until = new Promise(done => (goOn = done));
  registry.invalidate(id);
  while (loads.begun === begun) await delay(5);
  moved = true;
  for (const at of [dir, elsewhere]) writeFileSync(path.join(at, 'go'), '');
  writeFileSync(path.join(elsewhere, 'elsewhere'), '');
  registry.invalidate(id);
  goOn();
  assert.match(await outcome(thread), /elsewhere/);
  assert.equal(thread.watching(), 1);
});

test('a folder its thread left is not opened again by a card for a file there', async t => {
  const elsewhere = mkdtempSync(path.join(tmpdir(), 'loop-elsewhere-'));
  let moved = false;
  const sandboxes: LocalSandbox[] = [];
  const thread = await threadWithScripts(
    t,
    `${waitFor('go')} return fs.write(await fs.read('go'), 'x').then(() => 'wrote', e => e.message);`,
    dir => {
      const sandbox = new LocalSandbox({
        root: moved ? elsewhere : dir,
        isolation: 'none',
      });

      sandboxes.push(sandbox);

      return sandbox;
    },
  );

  const {registry, store, id, dir} = thread;
  store.updateThread(id, {policy: 'ask'});
  registry.applyPolicy(id);
  const late = path.join(dir, 'late.txt');
  writeFileSync(path.join(dir, 'go'), late);
  const requestId = await card(thread);
  moved = true;
  registry.invalidate(id);
  await (
    await registry.session(id)
  ).handle({type: 'approval.respond', requestId, decision: 'approve'});

  assert.match(await outcome(thread), /outside the workspace/);
  assert.ok(sandboxes.at(-1)!.outsideFolder(late));
  assert.ok(!existsSync(late));
});

test("a thread's own saved output opens nobody else's to its script", async t => {
  const outputs = path.join(tmpdir(), 'n8n-werk-tool-output');
  mkdirSync(outputs, {recursive: true});

  const saved = (name: string) => {
    const file = path.join(outputs, `${path.basename(dir)}-${name}`);
    writeFileSync(file, name);

    return file;
  };

  const dir = mkdtempSync(path.join(tmpdir(), 'loop-saved-'));
  const own = saved('own.txt');
  const other = saved('other.txt');

  let changed = () => {};

  /** The user changes a setting just when the script's right to read its own file is looked up. */
  const files = new (class extends Set<string> {
    override has(file: string) {
      changed();

      return super.has(file);
    }
  })([own]);

  const read = (file: string) =>
    `await fs.read(${JSON.stringify(file)}).catch(e => e.message)`;

  const thread = await threadWithScripts(
    t,
    `${waitFor('go')} return [${read(own)}, ${read(other)}];`,
    // As Bubblewrap has it: a thread reads only what it saved.
    root =>
      Object.assign(new LocalSandbox({root, isolation: 'none'}), {
        toolOutputFiles: files,
      }),
  );

  changed = () => {
    changed = () => {};

    thread.registry.invalidate(thread.id);
  };

  writeFileSync(path.join(thread.dir, 'go'), '');
  const [mine, others] = await outcome(thread);
  assert.equal(mine, 'own.txt');
  assert.match(others, /Only this sandbox’s saved output files/);
});

test('a thread waits for as long as a card of its background script does', async t => {
  const thread = await threadWithScripts(t, WRITES);
  const {registry, store, id, dir, model} = thread;
  store.updateThread(id, {policy: 'ask'});
  registry.applyPolicy(id);
  writeFileSync(path.join(dir, 'go'), '');
  await card(thread);
  model.doStream = async () => stop();
  await (await registry.session(id)).run('something else');
  assert.equal(registry.status(id), 'waiting');
  registry.cancel(id);
  assert.equal(registry.status(id), 'idle');
});

for (const how of ['looked at', 'used'] as const)
  test(`a card is refused when its thread, changed elsewhere, is ${how}`, async t => {
    const thread = await threadWithScripts(t, WRITES);
    const {registry, store, id, dir, sent} = thread;
    store.updateThread(id, {policy: 'ask'});
    registry.applyPolicy(id);
    writeFileSync(path.join(dir, 'go'), '');
    const requestId = await card(thread);
    await registry.flush();
    const before = registry.liveSession(id);
    const version = await store.threadVersion(id);
    store.threadVersion = async () => version + 1;
    if (how === 'used') await registry.session(id);
    else await registry.eventTail(id, 10);
    while (registry.liveSession(id) === before) await delay(5);
    store.threadVersion = async () => version;
    assert.ok(
      sent.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === requestId &&
          !e.approved,
      ),
    );

    assert.match(await outcome(thread), /rejected/);
  });
