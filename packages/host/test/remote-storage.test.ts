import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';
import {gunzipSync} from 'node:zlib';

import type {CoreEvent} from '@n8n-werk/protocol';
import {decodeWire, encodeWire} from '@n8n-werk/protocol/host-api/wire';

import {MemoryBlobStore} from '../src/data/blob-store.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {pgStorage} from '../src/data/pg/pg-storage.ts';
import type {Sql} from '../src/data/pg/sql.ts';
import {RevConflict} from '../src/data/record.ts';
import {
  createRemoteStorage,
  dispatchStorageRpc,
  serializeStorageRpcError,
  STORAGE_RPC_PATH,
} from '../src/data/remote-storage.ts';
import {ScratchpadConflictError} from '../src/data/scratchpad-storage.ts';
import type {Storage} from '../src/data/storage.ts';
import {sessionView} from '../src/views/workspace.ts';

const openDbs: Sql[] = [];

afterEach(async () => {
  while (openDbs.length > 0) {
    await openDbs.pop()!.close();
  }
});

interface RecordedRpc {
  op: string;
  args: unknown[];
  gzipped: boolean;
  wireBytes: number;
}

function mockFetchFor(
  backing: Storage,
  recorded?: RecordedRpc[],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    assert.ok(url.endsWith(STORAGE_RPC_PATH));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.authorization;

    if (auth !== 'Bearer good-token') {
      return new Response('Unauthorized', {status: 401});
    }

    const gzipped = headers['content-encoding'] === 'gzip';
    const rawBody = init?.body;
    const wireBytes =
      typeof rawBody === 'string'
        ? Buffer.byteLength(rawBody, 'utf8')
        : rawBody instanceof Uint8Array
          ? rawBody.byteLength
          : 0;

    const jsonText = gzipped
      ? gunzipSync(Buffer.from(rawBody as Uint8Array)).toString('utf8')
      : String(rawBody);

    const body = JSON.parse(jsonText) as {
      op: string;
      args: unknown[];
    };

    const decodedArgs = decodeWire(body.args) as unknown[];
    recorded?.push({op: body.op, args: decodedArgs, gzipped, wireBytes});

    try {
      const value = await dispatchStorageRpc(backing, body.op, decodedArgs);

      return new Response(
        JSON.stringify({ok: true, value: encodeWire(value ?? null)}),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    } catch (err) {
      return new Response(JSON.stringify(serializeStorageRpcError(err)), {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    }
  }) as typeof fetch;
}

describe('remote-storage (Cloud SQL single source of truth RPC)', () => {
  it('round-trips workspace, threadLog, documents, logs, and blobs', async () => {
    const backing: Storage = {
      ...memoryStorage(),
      blobs: new MemoryBlobStore(),
    };

    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing),
    });

    // Workspace write & load
    await remote.workspace.write({
      projects: {
        put: [{id: 'p1', name: 'Demo', rev: 1, updatedAt: 100}],
        delete: [],
      },
    });

    const projects = (await remote.workspace.load('projects')) as {
      id: string;
      name: string;
    }[];

    assert.equal(projects.length, 1);
    assert.equal(projects[0]?.name, 'Demo');

    // Documents
    assert.equal(await remote.documents.read('missing.json'), undefined);
    await remote.documents.write('settings.json', '{"theme":"dark"}');
    assert.equal(
      await remote.documents.read('settings.json'),
      '{"theme":"dark"}',
    );

    assert.ok((await remote.documents.version('settings.json')) > 0);

    // Logs
    await remote.logs.append('usage/2026-11.jsonl', [{tokens: 42}]);
    assert.deepEqual(await remote.logs.read('usage/2026-11.jsonl'), [
      {tokens: 42},
    ]);

    assert.deepEqual(await remote.logs.streams('usage/'), [
      'usage/2026-11.jsonl',
    ]);

    // ThreadLog
    await remote.threadLog.write('t1', {
      history: [{role: 'user', content: 'hello'}],
      events: [{type: 'user', text: 'hello'} as never],
    });

    const readBack = await remote.threadLog.read('t1');
    assert.equal(readBack.history.length, 1);
    assert.equal(readBack.events.length, 1);

    // Blobs
    const bytes = new Uint8Array([1, 2, 3, 4, 255]);
    await remote.blobs!.put('threads/t1/a.bin', bytes);
    const got = await remote.blobs!.get('threads/t1/a.bin');
    assert.deepEqual(got, Buffer.from(bytes));
    assert.deepEqual(await remote.blobs!.list('threads/t1/'), [
      'threads/t1/a.bin',
    ]);

    await remote.blobs!.delete('threads/t1/a.bin');
    assert.equal(await remote.blobs!.get('threads/t1/a.bin'), undefined);
  });

  it('preserves RevConflict errors across HTTP', async () => {
    const backing = memoryStorage();
    const origWrite = backing.workspace.write.bind(backing.workspace);

    backing.workspace.write = async batch => {
      if (batch.projects?.expectedRev?.p1 === 1) {
        throw new RevConflict('projects', 'p1', 1, 2);
      }

      return origWrite(batch);
    };

    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing),
    });

    await assert.rejects(
      () =>
        remote.workspace.write({
          projects: {
            put: [{id: 'p1', name: 'Stale', rev: 2, updatedAt: 200}],
            delete: [],
            expectedRev: {p1: 1},
          },
        }),
      (err: unknown) =>
        err instanceof RevConflict &&
        err.kind === 'projects' &&
        err.id === 'p1' &&
        err.expected === 1 &&
        err.actual === 2,
    );
  });

  it('invokes onUnauthorized on 401', async () => {
    let unauthorized = false;
    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'bad-token',
      fetch: mockFetchFor(memoryStorage()),
      onUnauthorized: () => {
        unauthorized = true;
      },
    });

    await assert.rejects(
      () => remote.workspace.load('projects'),
      /session expired/i,
    );

    assert.equal(unauthorized, true);
  });

  it('gzip-compresses large outbound RPC payloads over 16 KiB', async () => {
    const backing = memoryStorage();
    const recorded: RecordedRpc[] = [];
    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing, recorded),
    });

    const bigText = 'hello world '.repeat(4000); // ~48 KiB
    await remote.documents.write('big.txt', bigText);

    const writeCall = recorded.find(r => r.op === 'documents.write');
    assert.ok(writeCall);
    assert.equal(writeCall.gzipped, true);
    assert.ok(
      writeCall.wireBytes < 1024,
      `expected <1 KiB, got ${writeCall.wireBytes}`,
    );

    assert.equal(await remote.documents.read('big.txt'), bigText);
  });

  it('times out stalled RPC requests with a clear error', async () => {
    const stalledFetch = ((
      _input: string | URL | Request,
      init?: RequestInit,
    ) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(
            init.signal?.reason ?? new DOMException('Aborted', 'TimeoutError'),
          );
        });
      })) as typeof fetch;

    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: stalledFetch,
      timeoutMs: 30,
      readRetries: 0,
    });

    await assert.rejects(
      () => remote.workspace.load('projects'),
      /timed out after 30ms/i,
    );
  });

  it('overrides local scratchpads with the signed-in account’s Postgres store', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);
    const backing = pgStorage(sql, {accountId: 'alice', sharedWriter: true});
    const other = pgStorage(sql, {accountId: 'bob', sharedWriter: true});
    const local = memoryStorage();
    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing),
    });

    // Mirror createHost's merge of the default local backend and account storage.
    const {scratchpad} = {...local, ...remote};
    const padId = 'shared';
    const key = 'status';
    const pad = await scratchpad.upsertPad({id: padId});
    assert.ok(pad.createdAt > 0);
    assert.deepEqual(await backing.scratchpad.listPads(), [pad]);
    assert.deepEqual(await scratchpad.getPad(padId), pad);
    const entry = await scratchpad.upsertEntry({padId, key, data: {n: 1}});
    assert.deepEqual(await backing.scratchpad.readEntries({padId}), [entry]);
    assert.deepEqual(await scratchpad.readEntries({padId}), [entry]);
    const updated = await backing.scratchpad.upsertEntry({padId, key});
    assert.deepEqual(await scratchpad.readEntries({padId}), [updated]);
    await assert.rejects(
      scratchpad.upsertEntry({padId, key, expectedVersion: entry.version}),
      new ScratchpadConflictError(padId, key, entry.version, updated.version),
    );

    assert.deepEqual(await local.scratchpad?.listPads(), []);
    assert.deepEqual(await other.scratchpad.listPads(), []);
    assert.equal(await scratchpad.deleteEntry(padId, entry.id), true);
    assert.equal(await scratchpad.deletePad(padId), true);
    assert.deepEqual(await backing.scratchpad.listPads(), []);
  });

  it('uses the server clock for scratchpad retention and disallows remote restore', async () => {
    const backing = memoryStorage();
    const {scratchpad} = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing),
    });

    const padId = 'audit';
    const before = Date.now();
    const entry = await scratchpad.appendEntry({padId}, 100);
    assert.ok(entry.createdAt >= before);
    const snapshot = await scratchpad.snapshot();
    assert.deepEqual(snapshot.entries, [entry]);
    assert.equal(await scratchpad.pruneExpired(entry.expiresAt), 0);
    await assert.rejects(scratchpad.restore(snapshot), /local migrations/);
  });

  it('uses incremental threadLog.writePatch and handles version drift on Postgres', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);
    const backing = pgStorage(sql);
    const recorded: RecordedRpc[] = [];

    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing, recorded),
    });

    const turn1History = [
      {role: 'user' as const, content: 'turn 1'},
      {role: 'assistant' as const, content: 'reply 1'},
    ];

    const turn1Events: CoreEvent[] = [
      {type: 'turn.started', seq: 0, text: 'turn 1'} as unknown as CoreEvent,
      {
        type: 'turn.finished',
        seq: 1,
        status: 'completed',
      } as unknown as CoreEvent,
    ];

    // First write: full patch from 0
    await remote.threadLog.write('t1', {
      history: turn1History,
      events: turn1Events,
    });

    const firstPatch = recorded.find(r => r.op === 'threadLog.writePatch');
    assert.ok(firstPatch);
    assert.equal((firstPatch.args[1] as {msgFrom: number}).msgFrom, 0);
    assert.equal((firstPatch.args[1] as {evtFrom: number}).evtFrom, 0);

    // Real turns call appendJournal before finishing with write; writtenState must survive journal writes.
    await remote.threadLog.appendJournal('t1', {
      events: [
        {type: 'turn.started', seq: 2, text: 'turn 2'} as unknown as CoreEvent,
      ],
    });

    // Second write appending turn 2: incremental delta only!
    const turn2History = [
      ...turn1History,
      {role: 'user' as const, content: 'turn 2'},
      {role: 'assistant' as const, content: 'reply 2'},
    ];

    const turn2Events: CoreEvent[] = [
      ...turn1Events,
      {type: 'turn.started', seq: 2, text: 'turn 2'} as unknown as CoreEvent,
      {
        type: 'turn.finished',
        seq: 3,
        status: 'completed',
      } as unknown as CoreEvent,
    ];

    recorded.length = 0;
    await remote.threadLog.write('t1', {
      history: turn2History,
      events: turn2Events,
    });

    await remote.threadLog.clearJournal('t1');

    const patchCalls = recorded.filter(r => r.op === 'threadLog.writePatch');
    assert.equal(patchCalls.length, 1);
    const deltaPatch = patchCalls[0]!.args[1] as {
      baseVersion?: number;
      msgFrom: number;
      messages: unknown[];
      evtFrom: number;
      events: unknown[];
    };

    assert.ok(deltaPatch.baseVersion && deltaPatch.baseVersion > 0);
    assert.equal(deltaPatch.msgFrom, 2);
    assert.equal(deltaPatch.messages.length, 2);
    assert.equal(deltaPatch.evtFrom, 2);
    assert.equal(deltaPatch.events.length, 2);

    // Invalid partial patch without baseVersion or negative offset must be rejected by Postgres.
    await assert.rejects(
      () =>
        backing.threadLog.writePatch!('t1', {
          msgFrom: 2,
          messages: [],
          evtFrom: 0,
          events: [],
        }),
      /requires a valid baseVersion/i,
    );

    await assert.rejects(
      () =>
        backing.threadLog.writePatch!('t1', {
          baseVersion: 1,
          msgFrom: -1,
          messages: [],
          evtFrom: 0,
          events: [],
        }),
      /invalid threadLog\.writePatch/i,
    );

    // Simulate another device writing directly to backing (version drift)
    await backing.threadLog.write('t1', {
      history: turn1History,
      events: turn1Events,
    });

    // Next remote write should detect baseVersion mismatch and fall back to full patch from 0
    recorded.length = 0;
    await remote.threadLog.write('t1', {
      history: turn2History,
      events: turn2Events,
    });

    assert.equal(recorded.length, 2);
    assert.equal((recorded[0]!.args[1] as {msgFrom: number}).msgFrom, 4);
    assert.equal((recorded[1]!.args[1] as {msgFrom: number}).msgFrom, 0);

    const readBack = await backing.threadLog.read('t1');
    assert.equal(readBack.history.length, 4);
    assert.equal(readBack.events.length, 4);
  });

  it('recovers leftover journals server-side via threadLog.recover without uploading the thread', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);
    const backing = pgStorage(sql);
    const recorded: RecordedRpc[] = [];

    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing, recorded),
    });

    await backing.threadLog.write('t-rec', {
      history: [{role: 'user', content: 'turn 1'}],
      events: [
        {type: 'turn.started', seq: 0, text: 'turn 1'} as unknown as CoreEvent,
        {
          type: 'turn.finished',
          seq: 1,
          status: 'completed',
        } as unknown as CoreEvent,
      ],
    });

    await backing.threadLog.appendJournal('t-rec', {
      events: [
        {type: 'turn.started', seq: 2, text: 'turn 2'} as unknown as CoreEvent,
      ],
    });

    recorded.length = 0;
    const res = await remote.threadLog.recover!('t-rec', {eventsOnly: true});

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.op, 'threadLog.recover');
    assert.equal(res.recovered, true);
    assert.equal(res.history, null);
    assert.ok(
      res.events.some(
        e => e.type === 'turn.finished' && e.status === 'interrupted',
      ),
    );

    assert.equal((await backing.threadLog.journal('t-rec')).length, 0);
  });

  it('takes a lease by the clock of the storage, so other hosts see it until it expires', async () => {
    const sql = await openLocalPostgres();
    openDbs.push(sql);
    await migrate(sql);
    const {threadLog} = pgStorage(sql);
    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(pgStorage(sql), []),
    }).threadLog;

    assert.equal(await remote.acquireLease!('t', 'laptop', 60_000), true);
    assert.equal(await threadLog.leaseOwner!('t'), 'laptop');
    assert.equal(await remote.leaseOwner!('t'), 'laptop');
    assert.equal(await remote.acquireLease!('t', 'phone', 60_000), false);

    // The laptop is killed, and its lease expires.
    await remote.acquireLease!('t', 'laptop', 0);
    assert.equal(await remote.leaseOwner!('t'), null);
    assert.equal(await remote.acquireLease!('t', 'phone', 60_000), true);
  });

  it('reads a thread again once it holds the lease, as the last holder may have saved it', async () => {
    const backing = memoryStorage();
    const remote = createRemoteStorage({
      serverUrl: 'https://cloud.example.com',
      token: 'good-token',
      fetch: mockFetchFor(backing, []),
    });

    const saved = {history: [{role: 'user' as const, content: 'turn 1'}]};
    await backing.threadLog.write('t', {...saved, events: []});
    const version = await remote.threadLog.version('t');
    assert.deepEqual((await remote.threadLog.read('t')).history, saved.history);

    // Another host saves a turn.
    saved.history.push({role: 'user', content: 'turn 2'});
    await backing.threadLog.write('t', {...saved, events: []});
    assert.equal(await remote.threadLog.acquireLease!('t', 'me', 1000), true);
    assert.deepEqual((await remote.threadLog.read('t')).history, saved.history);
    assert.notEqual(await remote.threadLog.version('t'), version);

    // Another one, while this host is still reading the thread for something else.
    const {read} = backing.threadLog;

    let answer = () => {};

    const early = {...(await backing.threadLog.read('t'))};
    backing.threadLog.read = () =>
      new Promise(resolve => (answer = () => resolve(early)));

    await remote.threadLog.acquireLease!('t', 'me', 1000);
    const slow = remote.threadLog.read('t');
    await new Promise(setImmediate);
    backing.threadLog.read = read;
    saved.history.push({role: 'user', content: 'turn 3'});
    await backing.threadLog.write('t', {...saved, events: []});
    await remote.threadLog.acquireLease!('t', 'me', 1000);
    const fresh = remote.threadLog.read('t');
    answer();
    await slow;
    assert.deepEqual((await fresh).history, saved.history);
  });

  it('isolates thread load errors in sessionView instead of rejecting', async () => {
    const info = await sessionView(
      {
        settings: {
          modelFor: () => null,
          model: () => null,
        } as never,
        store: {
          activeProjectId: 'p1',
          activeThreadId: 't-broken',
          thread: () => undefined,
        } as never,
        threads: {
          events: async () => {
            throw new Error('Cloud storage RPC threadLog.write failed (413)');
          },
        } as never,
        queue: {
          list: () => [],
          botQueueState: () => undefined,
        } as never,
        runtime: () => {
          throw new Error('should not run when loadError is set');
        },
        catalog: {} as never,
        usage: {
          isLoaded: true,
          peekSpend: () => null,
        } as never,
      },
      true,
    );

    assert.equal(info.threadId, 't-broken');
    assert.deepEqual(info.events, []);
    assert.match(info.error ?? '', /413/);
  });
});
