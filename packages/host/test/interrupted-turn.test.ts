import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {openStorage} from '../src/data/pg/open-storage.ts';
import {createHost} from '../src/index.ts';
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
    reopen: () => createHost({...options, ownsDataDir: true}),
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
