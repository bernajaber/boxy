import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {openStorage} from '../src/data/pg/open-storage.ts';
import {BindingBackend, createHost, hostId} from '../src/index.ts';
import {testEnv} from './host-env.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const REQUEST = 'deploy the site';

/** A data folder as a killed host leaves it: a thread with a running turn's journal and this host's own lease. */
async function killedMidTurn(leaseMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-interrupted-'));
  const {storage} = await openStorage(dir, true);
  // The next host opens on the same connection: a kill never closes storage in order.
  const shared = {...storage, close: async () => {}};
  const options = {env: testEnv(dir), storage: shared, loadCatalog: false};
  const before = await createHost(options);
  const {store} = before.context;
  const project = store.createProject({name: 'Site', sources: []});
  const thread = store.createThread(project.id, 'Deploy');
  await store.flush();

  assert.equal(await store.acquireThreadLease(thread.id, leaseMs), true);
  await store.appendJournal(thread.id, {
    checkpoint: {
      at: 0,
      messages: [{role: 'user', content: REQUEST}],
      pending: [],
    },
    events: [
      {
        type: 'turn.started',
        sessionId: thread.id,
        seq: 0,
        text: REQUEST,
      } as CoreEvent,
    ],
  });

  return {
    threadId: thread.id,
    reopen: (ownsDataDir = true) => createHost({...options, ownsDataDir}),
    async cleanUp() {
      await before.dispose();
      await storage.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('a host that reopens right after a kill recovers the turn its own lease still covers', async () => {
  const killed = await killedMidTurn(60_000);
  const host = await killed.reopen();

  try {
    const {store, threads} = host.context;
    assert.equal(store.thread(killed.threadId)?.interrupted, true);
    assert.match(
      JSON.stringify(await threads.events(killed.threadId)),
      /deploy/,
    );

    assert.match(
      JSON.stringify(await store.peekHistory(killed.threadId)),
      /deploy/,
    );
  } finally {
    await host.dispose();
    await killed.cleanUp();
  }
});

test('a turn that starts in an interrupted thread nobody opened recovers the old one first', async () => {
  const killed = await killedMidTurn(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  const host = await killed.reopen();

  try {
    const {context} = host;

    // No model is set up, so it gets as far as making the session.
    await assert.rejects(
      context.startTurn(killed.threadId, {text: 'next', attachments: []}),
    );

    assert.match(
      JSON.stringify(await context.threads.events(killed.threadId)),
      /deploy/,
    );

    assert.match(
      JSON.stringify(await context.store.peekHistory(killed.threadId)),
      /deploy/,
    );
  } finally {
    await host.dispose();
    await killed.cleanUp();
  }
});

test('a host that may share its data folder recovers the turn when the next one starts', async () => {
  const killed = await killedMidTurn(60_000);
  const host = await killed.reopen(false);

  try {
    const {context} = host;
    await context.threads.events(killed.threadId);
    await assert.rejects(
      context.startTurn(killed.threadId, {text: 'next', attachments: []}),
    );

    assert.match(
      JSON.stringify(await context.store.peekHistory(killed.threadId)),
      /deploy/,
    );

    assert.equal(await context.store.threadLeaseOwner(killed.threadId), null);
  } finally {
    await host.dispose();
    await killed.cleanUp();
  }
});

test("another host's running turn keeps its journal, and is recovered here once that host is gone", async () => {
  const shared = memoryStorage();
  const dirs = ['a', 'b'].map(n =>
    mkdtempSync(join(tmpdir(), `loop-two-hosts-${n}-`)),
  );

  const open = (dir: string) =>
    createHost({
      env: testEnv(dir),
      loadCatalog: false,
      storage: {
        ...shared,
        workspace: new BindingBackend(shared.workspace, hostId(dir)),
        close: async () => {},
      },
    });

  const running = await open(dirs[0]!);
  const other = await open(dirs[1]!);

  try {
    const {store} = running.context;
    const project = store.createProject({name: 'Site', sources: []});
    const {id} = store.createThread(project.id, 'Deploy');
    await store.flush();
    // An earlier turn left a job running, which a host that opens the thread would mark as lost and save.
    await shared.threadLog.write(id, {
      history: [],
      events: [
        {
          type: 'job.updated',
          sessionId: id,
          seq: 0,
          jobId: 'job',
          command: 'npm run dev',
          logFile: '/dev.log',
          state: 'running',
        } as CoreEvent,
      ],
    });

    await store.acquireThreadLease(id, 60_000);
    // Opened before the turn's first step is in its journal: the job isn't lost, so nothing is saved.
    await other.context.syncFromDisk();
    await other.context.threads.events(id);
    await other.context.threads.flush(id);
    assert.equal((await shared.threadLog.read(id)).events.length, 1);

    await store.appendJournal(id, {
      checkpoint: {
        at: 0,
        messages: [{role: 'user', content: REQUEST}],
        pending: [],
      },
      events: [
        {
          type: 'turn.started',
          sessionId: id,
          seq: 1,
          text: REQUEST,
        } as CoreEvent,
      ],
    });

    // Trying to send leaves the journal alone.
    await assert.rejects(
      other.context.startTurn(id, {text: 'next', attachments: []}),
      /running on another device/,
    );

    await other.context.threads.flush(id);
    assert.equal((await shared.threadLog.journal(id)).length, 1);

    // The running host is killed and its lease expires, with the copy loaded above still in memory here.
    await store.releaseThreadLease(id);
    // As the app does when the user sends from this device.
    other.context.store.claimThreadOwnership(id);
    await assert.rejects(
      other.context.startTurn(id, {text: 'next', attachments: []}),
    );

    assert.match(
      JSON.stringify(await other.context.store.peekHistory(id)),
      /deploy/,
    );
  } finally {
    await running.dispose();
    await other.dispose();
    for (const dir of dirs) rmSync(dir, {recursive: true, force: true});
  }
});

test('a turn this host still has in memory is not replaced by its journal', async () => {
  const killed = await killedMidTurn(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  const host = await killed.reopen();

  try {
    const {store, threads} = host.context;
    const id = killed.threadId;
    assert.equal(await threads.missesTurn(id), true, 'cut off, not loaded');
    await threads.events(id);
    assert.equal(await threads.missesTurn(id), false, 'recovered');

    // Its save is still under way, or failed: the journal is there, and older than what's in memory.
    const started = (await threads.events(id)).find(
      e => e.type === 'turn.started',
    )!;

    await store.appendJournal(id, {events: [started]});
    assert.equal(await threads.missesTurn(id), false);

    // The same place in the thread, but another host's turn.
    await store.clearJournal(id);
    await store.appendJournal(id, {
      events: [{...started, at: 1, text: 'from elsewhere'} as CoreEvent],
    });

    assert.equal(await threads.missesTurn(id), true);
  } finally {
    await host.dispose();
    await killed.cleanUp();
  }
});

test('a turn withdrawn before its first step is not taken for one that was cut off', async () => {
  const shared = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), 'loop-withdrawn-'));
  const host = await createHost({
    env: testEnv(dir),
    loadCatalog: false,
    storage: {...shared, close: async () => {}},
  });

  try {
    const {store, threads} = host.context;
    const project = store.createProject({name: 'Site', sources: []});
    const {id} = store.createThread(project.id, 'Deploy');
    await threads.events(id);

    // What a session reports: it starts, and the user takes the message back before the model answers.
    const report = (event: object) =>
      (
        threads as unknown as {
          onSessionEvent(id: string, event: CoreEvent): void;
        }
      ).onSessionEvent(id, {sessionId: id, ...event} as CoreEvent);

    const started = {type: 'turn.started', seq: 0, at: 1, text: REQUEST};
    report(started);
    report({
      type: 'turn.finished',
      seq: 1,
      status: 'cancelled',
      withdrawn: true,
    });

    await threads.flush(id);
    assert.deepEqual(await threads.events(id), []);

    // Its journal is still there: clearing it is under way, or failed.
    const journal = {events: [{sessionId: id, ...started} as CoreEvent]};
    await store.appendJournal(id, journal);
    assert.equal(await threads.missesTurn(id), false);
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});
