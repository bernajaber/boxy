import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import type {CoreEvent} from '@n8n-werk/protocol';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {openStorage} from '../src/data/pg/open-storage.ts';
import type {Storage} from '../src/data/storage.ts';
import {
  BindingBackend,
  type Host,
  hostId,
  type HostOptions,
} from '../src/index.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import type {ThreadLog} from '../src/stores/workspace/thread-log.ts';
import {fakeModel, openHost, type Reply} from './interrupted-turn-host.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const REQUEST = 'deploy the site';
const next = {text: 'next', attachments: []};

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${check}`);
    await wait(10);
  }
}

const folders: string[] = [];

// Once every test has stopped its hosts: they still write there until then.
after(() => {
  for (const dir of folders)
    rmSync(dir, {recursive: true, force: true, maxRetries: 10});
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'loop-interrupted-'));
  folders.push(dir);

  return dir;
}

/** Each turn as its request and how it ended. */
function turns(events: readonly CoreEvent[]) {
  return events.flatMap(e =>
    e.type === 'turn.started'
      ? [e.text]
      : e.type === 'turn.finished'
        ? [e.status]
        : [],
  );
}

async function finished(host: Host, id: string) {
  await until(() => !host.context.threads.running(id));
  await host.context.threads.flush(id);
}

/** A thread whose host was killed, for real, after the first step of a turn: it read a file and waits for the model. */
async function killedMidTurn(t: TestContext) {
  const dir = folder();
  writeFileSync(join(dir, 'notes.txt'), 'the server is blue\n');
  const child = fork(
    join(import.meta.dirname, 'interrupted-turn-host.ts'),
    [dir],
    {execArgv: ['--import', 'tsx', '--import', './raw-loader.mjs']},
  );

  const [id] = (await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(([code]) => {
      throw new Error(`The host to be killed stopped by itself: ${code}`);
    }),
  ])) as [string];

  child.kill('SIGKILL');
  await once(child, 'exit');

  const {storage} = await openStorage(dir, true);
  const hosts: Awaited<ReturnType<typeof openHost>>[] = [];
  t.after(async () => {
    for (const host of hosts) await host.dispose();
    await storage.close();
  });

  return {
    id,
    log: storage.threadLog,
    async reopen(replies: Reply[] = [], options: Partial<HostOptions> = {}) {
      const model = fakeModel(replies);
      const host = await openHost(dir, model, {
        storage: {...storage, close: async () => {}},
        ownsDataDir: true,
        ...options,
      });

      hosts.push(host);

      return {host, model};
    },
  };
}

test('a host opened right after a kill shows the turn that was cut off, and the next one goes on from it', async t => {
  const {id, log, reopen} = await killedMidTurn(t);
  assert.notEqual(await log.leaseOwner!(id), null);
  const {host, model} = await reopen([{text: 'It is live'}]);
  const {store, threads} = host.context;
  assert.equal(store.thread(id)?.interrupted, true);
  assert.deepEqual(turns(await threads.events(id)), [REQUEST, 'interrupted']);

  await host.context.startTurn(id, next);
  await finished(host, id);
  const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt);
  assert.match(prompt, /deploy the site/);
  assert.match(prompt, /the server is blue/);
  const saved = await log.read(id);
  assert.deepEqual(turns(saved.events), [
    REQUEST,
    'interrupted',
    'next',
    'completed',
  ]);

  assert.match(JSON.stringify(saved.history), /the server is blue.*It is live/);
});

test('a turn started in an interrupted thread nobody opened keeps the old one', async t => {
  const {id, log, reopen} = await killedMidTurn(t);
  const {host, model} = await reopen();
  await host.context.startTurn(id, next);
  await finished(host, id);
  assert.match(
    JSON.stringify(model.doStreamCalls[0]!.prompt),
    /the server is blue/,
  );

  assert.deepEqual(turns((await log.read(id)).events), [
    REQUEST,
    'interrupted',
    'next',
    'completed',
  ]);
});

test('a host that may share its id recovers the turn once the next one starts, and tells the open window', async t => {
  const {id, log, reopen} = await killedMidTurn(t);
  const {host} = await reopen(['hang'], {ownsDataDir: false});
  const {context} = host;
  const shown: string[][] = [];
  host.events.subscribe((name, info) => {
    if (name === 'sessionChanged')
      shown.push(turns((info as {events: CoreEvent[]}).events));
  });

  context.activate(context.store.thread(id)!.projectId, id);
  await until(() => shown.length > 0);
  assert.deepEqual(shown, [[]], 'its old lease may be of a running host');

  await context.startTurn(id, next);
  await until(() => shown.at(-1)!.length > 0);
  assert.deepEqual(shown.at(-1)!.slice(0, 2), [REQUEST, 'interrupted']);
  void context.threads.liveSession(id)!.handle({type: 'session.cancel'});
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events).slice(0, 2), [
    REQUEST,
    'interrupted',
  ]);
});

test('a notice leaves a turn alone that may still be running', async t => {
  const {id, log, reopen} = await killedMidTurn(t);
  const {host} = await reopen([], {ownsDataDir: false});
  const before = await log.journal(id);
  assert.equal(
    await host.context.threads.appendMcpUpdate(id, 'key', 'news', () => true),
    false,
  );

  assert.deepEqual(await log.journal(id), before);
  // The host that ran it is gone, so opening the thread again recovers the turn.
  await log.releaseLease!(id, host.context.store.hostId);
  assert.deepEqual(
    turns((await host.context.threads.eventTail(id, 250)).events),
    [REQUEST, 'interrupted'],
  );
});

test('a job that was lost is ended also when only a stale journal is left', async t => {
  const {host, id, log} = await hostWith(t, [], () => ({}));
  const saved = [
    runningJob(id),
    started(id, 1, REQUEST),
    {type: 'turn.finished', sessionId: id, seq: 2, status: 'completed'},
  ] as CoreEvent[];

  await log.write(id, {history: [], events: saved});
  await log.appendJournal(id, {events: [saved[1]!]});
  const events = await host.context.threads.events(id);
  assert.equal(events.findLast(e => e.type === 'job.updated')?.state, 'ended');
});

test('the first turn of a new thread does not ask storage for a journal', async t => {
  const {host, id, log} = await hostWith(t, [], () => ({
    journal: () => Promise.reject(new Error('Asked for a journal.')),
  }));

  host.context.threads.seedEmpty(id);
  await host.context.startTurn(id, next);
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), ['next', 'completed']);
});

/** The log with some of its methods replaced for the host; what the log calls itself stays as it is. */
function patched(log: ThreadLog, methods: Partial<ThreadLog>): ThreadLog {
  return new Proxy(log, {
    get(_, name: keyof ThreadLog) {
      return methods[name] ?? log[name]?.bind(log);
    },
  });
}

/** Lets a test hold calls at one point: they wait there from `close` until `open`. */
function gate() {
  let opened = Promise.resolve();
  let reached = Promise.resolve();

  let arrive = () => {};

  let open = () => {};

  return {
    close() {
      opened = new Promise(resolve => (open = resolve));
      reached = new Promise(resolve => (arrive = resolve));
    },
    open: () => open(),
    reached: () => reached,
    async pass() {
      arrive();
      await opened;
    },
  };
}

const started = (id: string, seq: number, text: string) =>
  ({type: 'turn.started', sessionId: id, seq, at: seq, text}) as CoreEvent;

const runningJob = (id: string) =>
  ({
    type: 'job.updated',
    sessionId: id,
    seq: 0,
    jobId: 'job',
    command: 'npm run dev',
    logFile: '/dev.log',
    state: 'running',
  }) as CoreEvent;

/** A host whose log a test can interfere with, on a real database unless another storage is given, and a thread in it. */
async function hostWith(
  t: TestContext,
  replies: Reply[],
  interfere: (log: ThreadLog) => Partial<ThreadLog>,
  given?: Storage,
) {
  const dir = folder();
  const storage = given ?? (await openStorage(dir, true)).storage;
  const model = fakeModel(replies);
  const host = await openHost(dir, model, {
    storage: {
      ...storage,
      threadLog: patched(storage.threadLog, interfere(storage.threadLog)),
    },
    ownsDataDir: true,
  });

  t.after(() => host.dispose());
  // It reads threads too, before the host's first turn, which would be held at a test's gate.
  await host.context.usage.ensureImported();
  const {store} = host.context;
  const project = store.createProject({
    name: 'Site',
    sources: [{kind: 'folder', path: dir}],
  });

  const {id} = store.createThread(project.id, 'Deploy');
  await store.flush();

  return {host, model, id, log: storage.threadLog};
}

/** What a turn that was cut off leaves. */
async function journalTurn(log: ThreadLog, id: string, seq: number) {
  await log.appendJournal(id, {
    checkpoint: {
      at: 0,
      messages: [{role: 'user', content: REQUEST}],
      pending: [],
    },
    events: [started(id, seq, REQUEST)],
  });
}

/** The same, after an earlier turn that left a dev server running. */
async function cutOff(log: ThreadLog, id: string) {
  await log.write(id, {history: [], events: [runningJob(id)]});
  await journalTurn(log, id, 1);
}

const RECOVERED = [REQUEST, 'interrupted', 'next', 'completed'];

for (const open of ['events', 'eventTail'] as const)
  test(`opening a thread (${open}) while a turn starts in it does not lose the one that was cut off`, async t => {
    const starting = gate();
    const reading = gate();

    // Without a transaction, the thread can be read before a recovery and its journal after.
    const {host, id, log} = await hostWith(t, [], log => ({
      async journal(id) {
        await starting.pass();

        return log.journal(id);
      },
      async readEventsWithMeta(id) {
        const thread = await log.readEventsWithMeta!(id);
        await reading.pass();

        return {...thread, journal: await log.journal(id)};
      },
      async readEventTail(id, limit) {
        const thread = await log.readEventTail!(id, limit);
        await reading.pass();

        return {...thread, hasJournal: (await log.journal(id)).length > 0};
      },
    }));

    const {context} = host;
    const recovered = gate();
    context.ensureCatalogForModel = () => recovered.pass();
    await cutOff(log, id);
    starting.close();
    reading.close();
    recovered.close();
    const turn = context.startTurn(id, next);
    await starting.reached();
    const opened = context.threads[open](id, 250);
    await new Promise(setImmediate);
    starting.open();
    await recovered.reached();
    reading.open();
    await opened;
    await context.threads.flush(id);
    recovered.open();
    await turn;
    await finished(host, id);
    assert.deepEqual(turns((await log.read(id)).events), RECOVERED);
  });

test('a thread that another host took for a moment while it was opened keeps the turn that was cut off', async t => {
  const recovering = gate();
  const {host, id, log} = await hostWith(t, [], log => ({
    async recover(id, options) {
      await recovering.pass();
      const refused = await log.recover!(id, options);
      await log.releaseLease!(id, 'other');

      return refused;
    },
  }));

  await cutOff(log, id);
  recovering.close();
  const opened = host.context.threads.events(id);
  await recovering.reached();
  await log.acquireLease!(id, 'other', 60_000);
  recovering.open();
  await opened;
  await host.context.threads.flush(id);
  await host.context.startTurn(id, next);
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), RECOVERED);
});

test('a turn waits for a load that began before it, which does not have the one that was cut off', async t => {
  const loading = gate();
  const order: string[] = [];
  const {host, id, log, model} = await hostWith(t, [], log => ({
    async readEventsWithMeta(id) {
      const read = await log.readEventsWithMeta!(id);
      await loading.pass();
      order.push('loaded');

      return read;
    },
    async acquireLease(...args) {
      const acquired = await log.acquireLease!(...args);
      // Late enough for a start that doesn't wait to go on first.
      setImmediate(loading.open);

      return acquired;
    },
    journal(id) {
      order.push('recovering');

      return log.journal(id);
    },
  }));

  await cutOff(log, id);
  await log.acquireLease!(id, host.context.store.hostId, 60_000);
  loading.close();
  const opened = host.context.threads.events(id);
  await loading.reached();
  await host.context.startTurn(id, next);
  await opened;
  assert.deepEqual(order.slice(0, 2), ['loaded', 'recovering']);
  await finished(host, id);
  assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /deploy/);
  assert.deepEqual(turns((await log.read(id)).events), RECOVERED);
});

test('a window that opened a thread during a turn on another host shows the turn once it is done', async t => {
  const {host, id, log} = await hostWith(t, [], () => ({}));
  const open = async () =>
    turns((await host.context.threads.eventTail(id, 250)).events);

  await cutOff(log, id);
  await log.acquireLease!(id, 'other', 60_000);
  assert.deepEqual(await open(), []);
  await log.write(id, {
    history: [],
    events: [
      started(id, 0, REQUEST),
      {type: 'turn.finished', sessionId: id, seq: 1, status: 'completed'},
    ] as CoreEvent[],
  });

  await log.releaseLease!(id, 'other');
  assert.deepEqual(await open(), [REQUEST, 'completed']);
});

test('opening a thread during a turn on another host does not make the window load it again and again', async t => {
  let changed = 0;
  const {host, id, log} = await hostWith(t, [], log => ({
    // An estimate of the context is made from the history, and then the window loads the thread again.
    readHistory(id) {
      changed++;

      return log.readHistory!(id);
    },
  }));

  await log.write(id, {
    history: [],
    events: [
      {type: 'context.updated', sessionId: id, seq: 0, contextTokens: 10},
    ] as CoreEvent[],
  });

  await journalTurn(log, id, 1);
  await log.acquireLease!(id, 'other', 60_000);
  await host.context.threads.eventTail(id, 250);
  assert.equal(changed, 0);
  await log.releaseLease!(id, 'other');
  await host.context.threads.eventTail(id, 250);
  assert.equal(changed, 1);
});

test('a notice does not hold on to a copy from before a turn that another host finishes', async t => {
  const checking = gate();
  const {host, id, log} = await hostWith(t, [], log => ({
    async leaseOwner(id) {
      await checking.pass();

      return log.leaseOwner!(id);
    },
  }));

  const {context} = host;
  await journalTurn(log, id, 0);
  await log.acquireLease!(id, 'other', 60_000);
  checking.close();
  const notice = context.threads.appendMcpUpdate(id, 'key', 'news', () => true);
  await Promise.race([notice, checking.reached()]);
  await log.write(id, {
    history: [],
    events: [
      started(id, 0, REQUEST),
      {type: 'turn.finished', sessionId: id, seq: 1, status: 'completed'},
    ] as CoreEvent[],
  });

  await log.releaseLease!(id, 'other');
  // Once the start has its copy of the thread.
  context.ensureCatalogForModel = async () => void setImmediate(checking.open);
  await context.startTurn(id, next);
  assert.equal(await notice, false);
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), [
    REQUEST,
    'completed',
    'next',
    'completed',
  ]);
});

test('a notice that checks its copy during a recovery does not put it back', async t => {
  const checking = gate();
  const recovered = gate();
  const {host, id, log} = await hostWith(t, [], log => ({
    async version(id) {
      const version = await log.version(id);
      await checking.pass();

      return version;
    },
  }));

  const {context} = host;
  context.ensureCatalogForModel = () => recovered.pass();
  await context.threads.events(id);
  await journalTurn(log, id, 0);
  checking.close();
  const notice = context.threads.appendMcpUpdate(id, 'key', 'news', () => true);
  await checking.reached();
  recovered.close();
  const turn = context.startTurn(id, next);
  await recovered.reached();
  checking.open();
  await notice;
  recovered.open();
  await turn;
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), RECOVERED);
});

test('a load that checked its copy before a recovery waits for it', async t => {
  const checking = gate();
  const starting = gate();
  const order: string[] = [];
  const {host, id, log} = await hostWith(t, [], log => ({
    async version(id) {
      const version = await log.version(id);
      await checking.pass();

      return version;
    },
    async journal(id) {
      order.push('recovering');
      await starting.pass();

      return log.journal(id);
    },
    async write(id, data) {
      await log.write(id, data);
      order.push('recovered');
    },
    readEventsWithMeta(id) {
      order.push('loading');

      return log.readEventsWithMeta!(id);
    },
  }));

  const {context} = host;
  await context.threads.events(id);
  await cutOff(log, id);
  order.length = 0;
  checking.close();
  starting.close();
  const opened = context.threads.events(id);
  await checking.reached();
  const turn = context.startTurn(id, next);
  await starting.reached();
  checking.open();
  await new Promise(setImmediate);
  starting.open();
  await Promise.all([opened, turn]);
  await finished(host, id);
  assert.deepEqual(order.slice(0, 3), ['recovering', 'recovered', 'loading']);
  assert.deepEqual(turns((await log.read(id)).events), RECOVERED);
});

test('a finished turn that could not be saved is not replaced by its journal', async t => {
  let full = false;
  const {host, id, log} = await hostWith(
    t,
    [{text: 'First'}, {text: 'Second'}],
    log => ({
      async write(id, data) {
        if (full) throw new Error('disk full');
        await log.write(id, data);
      },
    }),
  );

  full = true;
  await host.context.startTurn(id, {text: REQUEST, attachments: []});
  await finished(host, id);
  assert.notEqual((await log.journal(id)).length, 0);
  full = false;
  await host.context.startTurn(id, next);
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), [
    REQUEST,
    'completed',
    'next',
    'completed',
  ]);
});

test("another host's turn that was cut off is kept, also after this host failed to save its own", async t => {
  let full = false;
  const {host, id, log} = await hostWith(t, [], log => ({
    async write(id, data) {
      if (full) throw new Error('disk full');
      await log.write(id, data);
    },
  }));

  full = true;
  await host.context.startTurn(id, {text: REQUEST, attachments: []});
  await finished(host, id);
  full = false;
  // The other host opens the thread, which recovers that turn, and is killed in its own.
  const {events, history} = await log.recover!(id);
  await log.appendJournal(id, {
    checkpoint: {
      at: history!.length,
      messages: [{role: 'user', content: 'from the laptop'}],
      pending: [],
    },
    events: [started(id, events.at(-1)!.seq + 1, 'from the laptop')],
  });

  await host.context.startTurn(id, next);
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), [
    REQUEST,
    'interrupted',
    'from the laptop',
    'interrupted',
    'next',
    'completed',
  ]);
});

test('a message taken back is not taken for a turn that was cut off while its journal is still being removed', async t => {
  const clearing = gate();
  // Unlike the database, this saves a thread and removes its journal in two steps, as files do.
  const {host, id, log} = await hostWith(
    t,
    [{text: 'First'}, 'hang', {text: 'Third'}],
    log => ({
      async clearJournal(id) {
        await clearing.pass();
        await log.clearJournal(id);
      },
    }),
    memoryStorage(),
  );

  const {context} = host;
  await context.startTurn(id, {text: REQUEST, attachments: []});
  await finished(host, id);
  await context.startTurn(id, {text: 'oops', attachments: []});
  await until(async () => (await log.journal(id)).length > 0);
  clearing.close();
  await context.threads.liveSession(id)!.handle({type: 'session.cancel'});
  await clearing.reached();
  await context.startTurn(id, next);
  clearing.open();
  await finished(host, id);
  assert.deepEqual(turns((await log.read(id)).events), [
    REQUEST,
    'completed',
    'next',
    'completed',
  ]);
});

test('a lease that cannot be released does not keep the host from opening', async t => {
  const {host, id, log} = await hostWith(t, [], () => ({}));
  await cutOff(log, id);
  const offline = patched(log, {
    releaseLease: () => Promise.reject(new Error('offline')),
  });

  const store = await WorkspaceStore.open(null, host.context.store.dataDir, {
    records: host.context.store.file,
    threadLog: offline,
    ownsDataDir: true,
  });

  assert.equal(store.thread(id)?.interrupted, true);
});

test("another host's running turn is left alone, and recovered once that host is gone", async t => {
  const shared = memoryStorage();

  const open = async () => {
    const dir = folder();
    const host = await openHost(dir, fakeModel([]), {
      storage: {
        ...shared,
        workspace: new BindingBackend(shared.workspace, hostId(dir)),
        close: async () => {},
      },
    });

    t.after(() => host.dispose());

    return host.context;
  };

  const running = await open();
  const other = await open();
  const project = running.store.createProject({name: 'Site', sources: []});
  const {id} = running.store.createThread(project.id, 'Deploy');
  await running.store.flush();
  await cutOff(shared.threadLog, id);
  await running.store.acquireThreadLease(id, 60_000);
  await other.syncFromDisk();
  assert.deepEqual(await other.threads.events(id), [runningJob(id)]);
  await assert.rejects(other.startTurn(id, next), /running on another device/);

  assert.equal((await shared.threadLog.journal(id)).length, 1);

  // It's killed and its lease expires. The app claims a thread before it sends to it.
  await running.store.releaseThreadLease(id);
  other.store.claimThreadOwnership(id);
  await other.startTurn(id, next);
  await until(() => !other.threads.running(id));
  await other.threads.flush(id);
  assert.deepEqual(turns((await shared.threadLog.read(id)).events), RECOVERED);
});
