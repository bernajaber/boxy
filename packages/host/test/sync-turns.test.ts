import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  CloudSyncEngine,
  observeStorage,
} from '../src/data/cloud-sync-engine.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {pgStorage} from '../src/data/pg/pg-storage.ts';
import type {Storage} from '../src/data/storage.ts';
import {
  buildSyncManifest,
  exportSyncMeta,
  exportSyncThreads,
  importSyncMeta,
  importSyncThreadBatch,
  syncThreadMarks,
} from '../src/data/sync.ts';
import {WorkspaceRecords} from '../src/stores/workspace/workspace-records.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

/** A computer and the cloud each keep a thread and run turns on it; what syncs between them must not cost either one a turn. */

const closers: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

async function until(check: () => unknown, what: string) {
  const deadline = Date.now() + 15_000;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${what}`);
    await wait(20);
  }
}

let ids = 0;

/** A turn on `storage`, step by step. */
async function startTurn(storage: Storage, id: string, text: string) {
  const {runs} = storage.threadLog;
  const {events: before} = await storage.threadLog.read(id);
  const owner = `h/p/${++ids}`;
  const messageId = `m${ids}`;
  assert.ok(await runs.put(id, {messageId, body: null}, 'here'));
  const taken = await runs.take(id, owner, 'here');
  assert.ok(taken);
  const seq = (before.at(-1)?.seq ?? 0) + 1;
  const started: CoreEvent = {type: 'turn.started', seq, sessionId: id, text};
  assert.equal(
    await runs.append(id, owner, taken.seq, {
      entries: [{kind: 'message', messageId, events: [started]}],
    }),
    'saved',
  );

  const end = (release: 'finish' | 'wait') =>
    runs.append(id, owner, taken.seq + 1, {
      entries: [
        release === 'wait'
          ? {kind: 'question'}
          : {
              kind: 'end',
              events: [
                {
                  type: 'turn.finished',
                  seq: seq + 1,
                  sessionId: id,
                  status: 'completed',
                } as CoreEvent,
              ],
            },
      ],
      release,
    });

  return {
    finish: async () => assert.equal(await end('finish'), 'saved'),
    ask: async () => assert.equal(await end('wait'), 'saved'),
    cutOff: () => runs.quit(id, owner, 'goes-on'),
  };
}

const turn = async (storage: Storage, id: string, text: string) =>
  (await startTurn(storage, id, text)).finish();

/** Goes back to the thread's `n`th message, and says `text` instead. */
async function edit(storage: Storage, id: string, n: number, text: string) {
  const {history, events} = await storage.threadLog.read(id);
  await storage.threadLog.write(id, {history, events: events.slice(0, n * 2)});
  await turn(storage, id, text);
}

const copies = async (storage: Storage, id: string) =>
  (await storage.threadLog.ids!()).filter(i => i.startsWith(id)).length;

const said = async (storage: Storage, id: string) =>
  (await storage.threadLog.read(id)).events.flatMap(e =>
    e.type === 'turn.started' ? [e.text] : [],
  );

/** A thread of two turns that this engine has synced. */
async function syncedPair(open: () => Promise<Storage>) {
  const sides = await pair(open, ['one']);
  await turn(sides.local, sides.id, 'two');
  await until(
    async () => (await said(sides.remote, sides.id)).length === 2,
    'it arrived',
  );

  await until(async () => {
    const raw = await sides.local.documents.read('sync-synced-threads.json');

    return raw && JSON.parse(raw).threads[sides.id]?.events === 4;
  }, 'it is known to be synced');

  return sides;
}

/** Everything said in the thread and in the copies kept of it. */
const saidAnywhere = async (storage: Storage, id: string) => {
  const all = (await storage.threadLog.ids!()).filter(i => i.startsWith(id));

  return new Set((await Promise.all(all.map(i => said(storage, i)))).flat());
};

/** The cloud's side of sync, over HTTP as the server does it. */
async function cloudServer(remote: Storage, {marks = 200} = {}) {
  const feeds = new Set<ServerResponse>();
  let uploads = 0;
  /** Runs before the answer to a request goes out. */
  const before: Record<string, (() => Promise<unknown>) | undefined> = {};

  const tell = (threadId?: string) => {
    for (const res of feeds)
      res.write(
        `data: ${JSON.stringify(threadId ? {scope: 'thread', threadId} : {scope: 'all'})}\n\n`,
      );
  };

  const http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const text = (
        req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw
      ).toString('utf8');

      const body = text ? JSON.parse(text) : undefined;

      const send = (value: unknown) => {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify(value));
      };

      switch (`${req.method} ${req.url}`) {
        case 'GET /api/sync/manifest':
          await before.manifest?.();

          return send(await buildSyncManifest(remote, {}));
        case 'GET /api/sync/meta':
          return send(await exportSyncMeta(remote));
        case 'POST /api/sync/meta':
          return send(await importSyncMeta(remote, body, 'merge'));

        case 'POST /api/sync/threads': {
          uploads++;
          const result = await importSyncThreadBatch(remote, body);
          await before.uploaded?.();

          return send(result);
        }

        case 'POST /api/sync/threads/fetch': {
          await before.fetch?.();
          if (body.ids) return send(await exportSyncThreads(remote, body.ids));

          return marks !== 200
            ? res.writeHead(marks).end()
            : send(await syncThreadMarks(remote, body.markIds));
        }

        case 'GET /api/sync/events':
          res.writeHead(200, {'content-type': 'text/event-stream'});
          res.write(':\n\n');
          feeds.add(res);
          res.on('close', () => feeds.delete(res));

          return;
        default:
          res.writeHead(404).end();
      }
    })().catch(err => res.writeHead(500).end(String(err)));
  });

  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  closers.push(() => {
    http.closeAllConnections();
    http.close();
  });

  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    tell,
    before,
    uploads: () => uploads,
    connected: () => feeds.size > 0,
  };
}

async function pair(
  open: () => Promise<Storage>,
  seed?: string[],
  {marks, theirs}: {marks?: number; theirs?: string} = {},
) {
  const raw = await open();
  const remote = await open();
  const id = `t${++ids}`;
  for (const text of seed ?? []) await turn(raw, id, text);
  if (seed) await remote.threadLog.write(id, await raw.threadLog.read(id));

  if (theirs) {
    await turn(raw, id, 'mine');
    await turn(remote, id, theirs);
  }

  const server = await cloudServer(remote, {marks});
  let engine: CloudSyncEngine | undefined;
  const local = observeStorage(raw, () => c => engine?.notifyLocalWrite(c));
  const applied: string[] = [];

  const start = async () => {
    let state = '';
    engine = new CloudSyncEngine({
      storage: raw,
      dataDir: '',
      hostId: 'laptop',
      account: {serverUrl: server.url, token: 't'},
      onProgress: () => {},
      onState: s => {
        state = s;
      },
      onRemoteApplied: async scope => {
        if (typeof scope === 'object') applied.push(scope.threadId);
      },
      flushDebounceMs: 60,
      retryBaseMs: 700,
    });

    engine.start();
    await until(() => state === 'idle' && server.connected(), 'it synced');
  };

  const stop = () => {
    engine?.stop();
    engine = undefined;
  };

  closers.push(stop);
  await start();

  const retrySoon = () => {
    (engine as unknown as {retryDelayMs: number}).retryDelayMs = 50;
  };

  return {local, remote, server, id, start, stop, applied, retrySoon};
}

const stores: Record<string, () => Promise<Storage>> = {
  memory: async () => memoryStorage(),
  postgres: async () => {
    const sql = await openLocalPostgres();
    closers.push(() => sql.close());
    await migrate(sql);

    return pgStorage(sql);
  },
};

for (const [name, open] of Object.entries(stores)) {
  test(`${name}: a turn that ends on the computer reaches the cloud`, async () => {
    const {local, remote, id} = await pair(open);
    await turn(local, id, 'hello');
    await until(
      async () => (await said(remote, id)).length === 1,
      'it arrived',
    );

    await turn(local, id, 'again');
    await until(
      async () => (await said(remote, id)).length === 2,
      'it arrived',
    );
  });

  test(`${name}: a turn that ends in the cloud reaches the computer`, async () => {
    const {local, remote, server, id, applied} = await pair(open, ['one']);
    await turn(remote, id, 'two');
    server.tell(id);
    await until(async () => (await said(local, id)).length === 2, 'it arrived');
    await until(() => applied.includes(id), 'the app was told');
  });

  test(`${name}: the cloud's turn goes to the same thread when the computer sends it again without a change`, async () => {
    const {local, remote, server, id, applied} = await syncedPair(open);
    await turn(remote, id, 'theirs');
    const uploads = server.uploads();
    await local.threadLog.write(id, await local.threadLog.read(id));
    await until(() => server.uploads() > uploads, 'it was sent again');
    await until(async () => (await said(local, id)).length === 3, 'it arrived');
    await until(() => applied.includes(id), 'the app was told');

    for (const side of [local, remote]) {
      assert.deepEqual(await said(side, id), ['one', 'two', 'theirs']);
      assert.equal(await copies(side, id), 1);
    }
  });

  test(`${name}: a turn in the cloud arrives though fetching it failed at first`, async () => {
    const {local, remote, server, id, retrySoon} = await pair(open, ['one']);
    retrySoon();
    let failures = 0;

    server.before.fetch = async () => {
      if (failures++ < 5) throw new Error('The connection dropped');
    };

    await turn(remote, id, 'theirs');
    server.tell(id);
    await until(async () => (await said(local, id)).length === 2, 'it arrived');
    assert.ok(failures > 5);
  });

  for (const how of ['running', 'waiting', 'cut off'] as const)
    test(`${name}: a copy from the cloud never replaces a turn ${how} on the computer`, async () => {
      const {local, remote, server, id, applied} = await pair(open, ['one']);
      const mine = await startTurn(local, id, 'mine');
      if (how === 'waiting') await mine.ask();
      if (how === 'cut off') await mine.cutOff();
      const steps = await local.threadLog.runs.entries(id);
      await turn(remote, id, 'theirs');
      server.tell(id);
      await wait(700);
      assert.deepEqual(await local.threadLog.runs.entries(id), steps);
      assert.deepEqual(await said(local, id), ['one']);
      assert.ok(!applied.includes(id));
      if (how !== 'running') return;
      await mine.finish();
      for (const side of [local, remote])
        await until(
          async () => (await saidAnywhere(side, id)).size === 3,
          'both turns are kept on both sides',
        );
    });

  test(`${name}: an upload waits for the cloud's own turn, also across a restart, and both are kept`, async () => {
    const {local, remote, server, id, start, stop} = await pair(open, ['one']);
    const theirs = await startTurn(remote, id, 'theirs');
    const steps = await remote.threadLog.runs.entries(id);
    const before = server.uploads();
    await turn(local, id, 'mine');
    await until(() => server.uploads() > before, 'it tried');
    await wait(3_000);
    assert.equal(server.uploads(), before + 1, 'it does not keep trying');
    assert.deepEqual(await remote.threadLog.runs.entries(id), steps);
    stop();
    await start();
    assert.deepEqual(await said(local, id), ['one', 'mine']);
    await theirs.finish();
    server.tell(id);
    for (const side of [local, remote])
      await until(
        async () => (await saidAnywhere(side, id)).size === 3,
        'both turns are kept on both sides',
      );
  });

  for (const [here, there] of [
    [1, 2],
    [2, 1],
    [1, 1],
  ] as const)
    test(`${name}: ${here} turn(s) here and ${there} there while the app was closed are all kept`, async () => {
      const {local, remote, id, start, stop} = await pair(open, ['one']);
      // The first one tells what both sides have.
      await turn(local, id, 'two');
      await until(
        async () => (await said(remote, id)).length === 2,
        'it arrived',
      );

      stop();
      for (let i = 0; i < here; i++) await turn(local, id, `mine ${i}`);
      for (let i = 0; i < there; i++) await turn(remote, id, `theirs ${i}`);
      await start();
      for (const side of [local, remote])
        await until(
          async () => (await saidAnywhere(side, id)).size === 2 + here + there,
          'every turn is kept on both sides',
        );
    });

  test(`${name}: a change in the cloud while the app starts does not cost a turn that was never sent`, async () => {
    const {local, remote, server, id, start, stop} = await pair(open, ['one']);
    stop();
    await turn(local, id, 'mine');

    server.before.manifest = async () => {
      server.tell(id);
      await wait(700);
    };

    await start();
    await until(
      async () => (await said(remote, id)).length === 2,
      'it was sent',
    );

    assert.deepEqual(await said(local, id), ['one', 'mine']);
    assert.equal((await local.threadLog.ids!()).length, 1, 'no copy was made');
  });

  test(`${name}: a turn an older app left cut off is kept when the cloud's copy arrives`, async () => {
    const {local, remote, server, id} = await pair(open, ['one']);
    await local.threadLog.appendJournal(id, {
      events: [{type: 'turn.started', seq: 3, sessionId: id, text: 'cut off'}],
    });

    await turn(remote, id, 'theirs');
    await turn(remote, id, 'theirs too');
    server.tell(id);
    for (const side of [local, remote])
      await until(
        async () => (await saidAnywhere(side, id)).size === 4,
        'every turn is kept on both sides',
      );
  });

  test(`${name}: an upload is tried again when the cloud's turn ended before the refusal arrived`, async () => {
    const {local, remote, server, id} = await pair(open, ['one']);
    const theirs = await startTurn(remote, id, 'theirs');

    server.before.uploaded = async () => {
      server.before.uploaded = undefined;
      await theirs.finish();
      server.tell(id);
      await wait(700);
    };

    await turn(local, id, 'mine');
    for (const side of [local, remote])
      await until(
        async () => (await saidAnywhere(side, id)).size === 3,
        'both turns are kept on both sides',
      );
  });

  for (const n of [1, 2])
    for (const where of ['here', 'in the cloud'] as const)
      test(`${name}: message ${n + 1} of 3 edited ${where}, in a thread both had before sync kept count`, async () => {
        const {local, remote, server, id} = await pair(open, [
          'one',
          'two',
          'three',
        ]);

        const to = [...['one', 'two'].slice(0, n), 'edited'];
        await edit(where === 'here' ? local : remote, id, n, 'edited');
        if (where !== 'here') server.tell(id);
        for (const side of [local, remote])
          await until(
            async () => String(await said(side, id)) === String(to),
            'the edit is on both sides',
          );

        await wait(300);
        for (const side of [local, remote])
          assert.equal(await copies(side, id), 1, 'no copy was made');
      });

  for (const n of [1, 2])
    for (const how of ['reconnected', 'started again'] as const)
      test(`${name}: message ${n + 1} of 3 edited in the cloud is fetched once the computer has ${how}`, async () => {
        const {local, remote, server, id, start, stop} = await pair(open, [
          'one',
          'two',
          'three',
        ]);

        if (how === 'started again') stop();
        await edit(remote, id, n, 'edited');
        if (how === 'started again') await start();
        else server.tell();
        await until(
          async () => (await said(local, id)).at(-1) === 'edited',
          'the edit arrived',
        );

        assert.equal((await said(local, id)).length, n + 1);
        assert.equal(await copies(local, id), 1, 'no copy was made');
      });

  test(`${name}: an edit of the last message in the cloud that was missed is kept when the thread goes on here`, async () => {
    const {local, remote, id} = await syncedPair(open);
    await edit(remote, id, 1, 'edited');
    await turn(local, id, 'three');
    for (const side of [local, remote])
      await until(
        async () => (await saidAnywhere(side, id)).size === 4,
        'the edit and the new turn are on both sides',
      );
  });

  for (const goesOn of [false, true])
    test(`${name}: an edit of the last message while the app was closed is not lost${goesOn ? ' when the cloud went on' : ''}`, async () => {
      const {local, remote, id, start, stop} = await syncedPair(open);
      stop();
      await edit(local, id, 1, 'edited');
      if (goesOn) await turn(remote, id, 'three');
      await start();
      for (const side of [local, remote])
        await until(
          async () =>
            (await saidAnywhere(side, id)).has('edited') &&
            (await saidAnywhere(side, id)).has(goesOn ? 'three' : 'edited'),
          'it is on both sides',
        );
    });

  for (const [marks, how] of [
    [200, ''],
    [400, ', with an older server'],
    [500, ', when the cloud cannot compare them'],
  ] as const)
    test(`${name}: other turns on each side from before sync kept count are all kept${how}`, async () => {
      const {local, remote, server, id} = await pair(open, ['one'], {
        theirs: 'theirs',
        marks,
      });

      await turn(remote, id, 'theirs too');
      server.tell(id);
      for (const side of [local, remote])
        await until(
          async () => (await saidAnywhere(side, id)).size === 4,
          'every turn is on both sides',
        );
    });

  test(`${name}: a turn an older app left cut off in a copy of the cloud's is kept when the cloud goes on`, async () => {
    const {local, remote, server, id} = await pair(open, ['one']);
    await local.workspace.write({
      threads: {put: [{id, title: 'Plan'}], delete: [], order: [id]},
    });

    const conflict = async (n: number) => {
      const theirs = await startTurn(remote, id, `theirs ${n}`);
      const before = server.uploads();
      await turn(local, id, `mine ${n}`);
      await until(() => server.uploads() > before, 'it tried');
      await theirs.finish();
      server.tell(id);
    };

    await conflict(1);
    const copy = async () =>
      (await local.threadLog.ids!()).find(i => i.startsWith(`${id}-cloud-`))!;

    await until(
      async () =>
        (await copy()) && (await said(remote, await copy())).length === 2,
      'the copy is on both sides',
    );

    await until(async () => {
      const raw = await local.documents.read('sync-synced-threads.json');

      return raw && JSON.parse(raw).threads[await copy()]?.events === 4;
    }, 'it is known to be synced');

    const kept = await copy();
    await local.threadLog.appendJournal(kept, {
      events: [
        {type: 'turn.started', seq: 5, sessionId: kept, text: 'cut off'},
      ],
    });

    await remote.threadLog.write(id, await remote.threadLog.read(kept));
    await conflict(2);
    await until(
      async () => (await saidAnywhere(local, id)).has('theirs 2'),
      'the new turn is here',
    );

    await wait(500);
    const {events: all} = await local.threadLog.read(kept);
    const journal = await local.threadLog.journal(kept);
    assert.ok(
      JSON.stringify([all, journal]).includes('cut off'),
      'the turn is still there',
    );
  });

  test(`${name}: a cloud that keeps going on while an upload waits leaves one copy`, async () => {
    const {local, remote, server, id, applied} = await pair(open, ['one']);
    await local.workspace.write({
      threads: {put: [{id, title: 'Plan'}], delete: [], order: [id]},
    });

    const theirs = await startTurn(remote, id, 'theirs 1');
    const before = server.uploads();
    await turn(local, id, 'mine');
    await until(() => server.uploads() > before, 'it tried');
    await theirs.finish();

    for (const n of [2, 3]) {
      const next = await startTurn(remote, id, `theirs ${n}`);
      server.tell(id);
      await wait(1_500);
      await next.finish();
    }

    server.tell(id);
    for (const side of [local, remote])
      await until(
        async () => (await saidAnywhere(side, id)).size === 5,
        'every turn is on both sides',
      );

    await wait(1_500);
    for (const side of [local, remote])
      assert.equal(await copies(side, id), 2, 'the thread and one copy');
    assert.ok(
      applied.some(i => i.startsWith(`${id}-cloud-`)),
      'the app was told that the copy went on',
    );
  });

  test(`${name}: a thread that waits in the cloud is not uploaded again and again`, async () => {
    const {local, remote, server, id} = await pair(open, ['one']);
    const theirs = await startTurn(remote, id, 'theirs');
    await theirs.ask();
    await turn(local, id, 'mine');
    await until(() => server.uploads() > 0, 'it was sent');
    server.tell(id);
    await wait(3_500);
    server.tell(id);
    await wait(3_500);
    const after = server.uploads();
    await wait(6_000);
    assert.equal(server.uploads(), after);
  });
}

test('what was synced with one account says nothing about another', async () => {
  const {local, id, stop} = await pair(stores.memory!, ['one']);
  await turn(local, id, 'two');
  await until(async () => {
    const raw = await local.documents.read('sync-synced-threads.json');

    return raw && JSON.parse(raw).threads[id]?.events === 4;
  }, 'it was sent');

  stop();
  const other = memoryStorage();
  await turn(other, id, 'one');
  const copy = await other.threadLog.read(id);
  const server = await cloudServer(other);
  const engine = new CloudSyncEngine({
    storage: local,
    dataDir: '',
    hostId: 'laptop',
    account: {serverUrl: server.url, token: 'other'},
    onProgress: () => {},
    onState: () => {},
    onRemoteApplied: async () => {},
    flushDebounceMs: 60,
    retryBaseMs: 700,
  });

  closers.push(() => engine.stop());
  engine.start();
  await until(() => server.uploads() > 0, 'it synced');
  await wait(300);
  assert.deepEqual(await said(local, id), ['one', 'two']);
  assert.ok(copy.events.length === 2);
});

test('a longer copy does not replace a turn it never saw', async () => {
  const target = memoryStorage();
  const source = memoryStorage();
  await turn(source, 't', 'one');
  await target.threadLog.write('t', await source.threadLog.read('t'));
  await turn(target, 't', 'theirs');
  await turn(source, 't', 'mine');
  await turn(source, 't', 'mine too');
  const upload = async () =>
    importSyncThreadBatch(target, {
      version: 1,
      mode: 'merge',
      preferIncoming: true,
      baseEventCounts: {t: 2},
      threads: {t: await source.threadLog.read('t')},
    });

  assert.deepEqual((await upload()).conflictedIds, ['t']);
  assert.deepEqual(await said(target, 't'), ['one', 'theirs']);
  // The same upload again, because its answer got lost, is no conflict.
  await target.threadLog.write('t', await source.threadLog.read('t'));
  assert.deepEqual((await upload()).writtenIds, ['t']);
});

test('what sync saves shows in the app without a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-sync-'));
  closers.push(() => rmSync(dir, {recursive: true, force: true}));
  const raw = fileStorage(dir);
  const app = await WorkspaceRecords.open(
    observeStorage(raw, () => undefined).workspace,
    'laptop',
  );

  await raw.workspace.write({
    threads: {put: [{id: 'from-cloud', title: 't'}], delete: []},
  });

  await app.refreshAsync();
  assert.deepEqual(
    app.data.threads.map(t => t.id),
    ['from-cloud'],
  );
});

test('a turn an older app left cut off in files is kept when its thread syncs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-fold-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const target = fileStorage(dir);
  const {threadLog} = target;
  await turn(target, 't', 'one');
  const incoming = await threadLog.read('t');
  await threadLog.appendJournal('t', {
    events: [{type: 'turn.started', seq: 3, sessionId: 't', text: 'cut off'}],
  });

  const {conflictedIds} = await importSyncThreadBatch(target, {
    version: 1,
    mode: 'merge',
    preferIncoming: true,
    baseEventCounts: {t: 2},
    threads: {
      t: {
        ...incoming,
        events: [
          ...incoming.events,
          {type: 'turn.started', seq: 3, sessionId: 't', text: 'from here'},
        ],
      },
    },
  });

  assert.deepEqual(conflictedIds, ['t']);
  assert.deepEqual(await said(target, 't'), ['one', 'cut off']);
});

test('a turn an older app left cut off is kept, and waited for while that app may be running it', async () => {
  const target = memoryStorage();
  const log = target.threadLog;
  await turn(target, 't', 'one');
  const incoming = await log.read('t');
  const started: CoreEvent = {
    type: 'turn.started',
    seq: 3,
    sessionId: 't',
    text: 'cut off',
  };

  await log.appendJournal('t', {events: [started]});
  await log.acquireLease!('t', 'older', 45_000);
  const upload = (text: string) =>
    importSyncThreadBatch(target, {
      version: 1,
      mode: 'merge',
      preferIncoming: true,
      baseEventCounts: {t: 2},
      threads: {
        t: {...incoming, events: [...incoming.events, {...started, text}]},
      },
    });

  assert.deepEqual((await upload('from here')).busyIds, ['t']);
  await log.releaseLease!('t', 'older');
  assert.deepEqual((await upload('from here')).conflictedIds, ['t']);
  assert.deepEqual(await said(target, 't'), ['one', 'cut off']);
});
