import assert from 'node:assert/strict';
import {appendFileSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, test} from 'node:test';

import type {UsageRecord} from '@n8n-werk/protocol';

import {botOwner} from '../src/composition/usage.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {pgStorage} from '../src/data/pg/pg-storage.ts';
import type {Sql} from '../src/data/pg/sql.ts';
import {
  createRemoteStorage,
  dispatchStorageRpc,
  serializeStorageRpcError,
} from '../src/data/remote-storage.ts';
import type {DocumentStorage, Storage} from '../src/data/storage.ts';
import {type BotOf, UsageLedger} from '../src/usage-ledger.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const NOV = 'usage/2026-11.jsonl';
const NOV_CACHE = 'usage-cache/2026-11.json';
const noon = (month: number, day: number) =>
  new Date(2026, month - 1, day, 12).getTime();

let made = 0;

/** A call unlike any other, so one counted twice or missed always changes the totals. */
function call(more: Partial<UsageRecord> = {}): UsageRecord {
  const n = ++made;

  return {
    v: 1,
    at: noon(11, 20) + n * 1000,
    feature: 'agent',
    threadId: `t${n % 3}`,
    projectId: `p${n % 2}`,
    modelId: `m${n % 2}`,
    modelName: 'Model',
    providerId: 'anthropic',
    apiModel: 'model',
    status: 'ok',
    usage: {
      input: 1000 + n,
      noCache: 1000 + n,
      cacheRead: n,
      cacheWrite: 1,
      output: 7 * n,
    },
    price: null,
    cost: {
      input: 0.1 * n,
      cacheRead: 0.01,
      cacheWrite: 0.003,
      output: 0.7 * n,
      total: 0.8 * n + 0.013,
      estimated: false,
    },
    ...more,
  };
}

const calls = (n: number, more?: Partial<UsageRecord>) =>
  Array.from({length: n}, () => call(more));

async function openPg(): Promise<Sql> {
  const sql = await openLocalPostgres();
  cleanups.push(() => sql.close());
  await migrate(sql);

  return sql;
}

/** `createRemoteStorage` against `backing`, as a signed-in desktop talks to the cloud server. */
function remoteTo(backing: Storage, unknownOps: string[] = []): Storage {
  return createRemoteStorage({
    serverUrl: 'https://cloud.example.com',
    token: 't',
    fetch: (async (_url: string, init: RequestInit) => {
      const {op, args} = JSON.parse(String(init.body)) as {
        op: string;
        args: unknown[];
      };

      try {
        if (unknownOps.includes(op))
          throw new Error(`Unknown storage RPC operation: ${op}`);
        const value = await dispatchStorageRpc(backing, op, args);

        return Response.json({ok: true, value: value ?? null});
      } catch (err) {
        return Response.json(serializeStorageRpcError(err));
      }
    }) as typeof fetch,
    compress: false,
  });
}

/** Each backend, and a way to open the same data as another host or a fresh start would. */
const backends: Record<string, () => Promise<() => Storage>> = {
  files: async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-ledger-cache-'));

    return () => fileStorage(dir);
  },
  memory: async () => {
    const storage = memoryStorage();

    return () => storage;
  },
  postgres: async () => {
    const sql = await openPg();

    return () => pgStorage(sql);
  },
  'remote postgres': async () => {
    const sql = await openPg();

    return () => remoteTo(pgStorage(sql, {sharedWriter: true}));
  },
};

interface Totals {
  daily: unknown[];
  hourly: unknown[];
  spends: unknown[];
}

const THREADS = ['t0', 't1', 't2', 'late', 'other'];

async function totals(ledger: UsageLedger): Promise<Totals> {
  return {
    daily: await ledger.report(),
    hourly: await ledger.reportHourly(),
    spends: await Promise.all(THREADS.map(t => ledger.spend(t))),
  };
}

const clockAt = (at: number) => () => at;
const CLOCK = clockAt(noon(11, 21));

/** What a ledger that reads every call gives: the same storage, with no monthly cache to be found or kept. */
function uncached(
  {documents, logs}: DocumentStorage,
  bots?: () => BotOf,
  now = CLOCK,
): Promise<Totals> {
  const isCache = (name: string) => name.startsWith('usage-cache/');

  return totals(
    new UsageLedger(
      '/unused',
      undefined,
      bots,
      {
        logs,
        documents: {
          read: async n => (isCache(n) ? undefined : documents.read(n)),
          write: async (n, t) =>
            isCache(n) ? undefined : documents.write(n, t),
          version: n => documents.version(n),
          setAside: (n, r) => documents.setAside(n, r),
        },
      },
      now,
    ),
  );
}

/** A fresh start: its totals, and how many calls it had to read for them. */
async function launch(
  storage: DocumentStorage,
  bots?: () => BotOf,
  now = CLOCK,
): Promise<Totals & {read: number}> {
  const {documents, logs} = storage;
  let read = 0;
  const counted: typeof logs = {
    append: (s, e) => logs.append(s, e),
    replace: (s, e) => logs.replace(s, e),
    read: s => logs.read(s),
    streams: p => logs.streams(p),
    readSince: async <T>(s: string, c?: string) => {
      const tail = await logs.readSince<T>(s, c);
      read += tail.entries.length;

      return tail;
    },
  };

  const ledger = new UsageLedger(
    '/unused',
    undefined,
    bots,
    {documents, logs: counted},
    now,
  );

  return {...(await totals(ledger)), read};
}

/** Launches, and checks every total is what reading every call gives, and what adding the calls up by hand gives. */
async function launchesRight(
  storage: DocumentStorage,
  expectRead: number,
  bots?: () => BotOf,
  now = CLOCK,
): Promise<Totals> {
  const {read, ...got} = await launch(storage, bots, now);
  assert.deepEqual(got, await uncached(storage, bots, now));

  let count = 0;
  let cost = 0;

  for (const stream of await storage.logs.streams('usage/')) {
    for (const r of await storage.logs.read<UsageRecord>(stream)) {
      count++;
      cost += r.cost!.total;
    }
  }

  const daily = got.daily as {calls: number; cost: {total: number}}[];
  assert.equal(
    daily.reduce((n, e) => n + e.calls, 0),
    count,
  );

  assert.ok(
    Math.abs(daily.reduce((n, e) => n + e.cost.total, 0) - cost) < 1e-6,
  );

  assert.equal(read, expectRead, 'calls read at launch');

  return got;
}

for (const [name, open] of Object.entries(backends))
  describe(`usage ledger's monthly cache: ${name}`, () => {
    test('a launch reads only the calls made since the last one', async () => {
      const reopen = await open();
      await launchesRight(reopen(), 0);
      await reopen().logs.append(NOV, calls(20));
      await launchesRight(reopen(), 20);
      await launchesRight(reopen(), 0);

      // Calls the app records, and the start of a new month.
      const app = new UsageLedger('/unused', undefined, undefined, reopen());
      for (const r of calls(5)) app.record(r);
      for (const r of calls(4, {at: noon(12, 1)})) app.record(r);
      await app.flush();
      await launchesRight(reopen(), 9);
      await launchesRight(reopen(), 0);
      assert.deepEqual(await reopen().logs.streams('usage/'), [
        NOV,
        'usage/2026-12.jsonl',
      ]);
    });

    test('a crash before the cache is written loses and repeats nothing', async () => {
      const reopen = await open();
      await reopen().logs.append(NOV, calls(8));
      await launchesRight(reopen(), 8);
      await reopen().logs.append(NOV, calls(3));

      const crashing = reopen();
      const {documents} = crashing;
      await launch({
        logs: crashing.logs,
        documents: {
          read: n => documents.read(n),
          version: n => documents.version(n),
          setAside: (n, r) => documents.setAside(n, r),
          write: async () => {
            throw new Error('crashed');
          },
        },
      });

      await launchesRight(reopen(), 3);
      await launchesRight(reopen(), 0);
    });

    test('two hosts recording into the same month are both counted, once', async () => {
      const reopen = await open();
      await reopen().logs.append(NOV, calls(6));
      const hosts = [1, 2].map(
        () => new UsageLedger('/unused', undefined, undefined, reopen(), CLOCK),
      );

      await Promise.all(hosts.map(h => h.load()));

      for (let i = 0; i < 5; i++) {
        for (const host of hosts) host.record(call());
        await launch(reopen());
      }

      await Promise.all(hosts.map(h => h.flush()));
      const {read: _, ...got} = await launch(reopen());
      assert.deepEqual(got, await uncached(reopen()));
      await launchesRight(reopen(), 0);
    });

    test('a stream replaced, by an import or a removal, is read again whole', async () => {
      const reopen = await open();
      const old = calls(10);
      await reopen().logs.append(NOV, old);
      await launchesRight(reopen(), 10);

      // Late calls put among the old ones.
      const imported = [...old.slice(0, 4), call({threadId: 'late'})];
      await reopen().logs.replace(NOV, [...imported, ...old.slice(4)]);
      await launchesRight(reopen(), 11);
      // Rewritten in place: as many calls, one at another price.
      const rewritten = [...imported, ...old.slice(4)];
      rewritten[2] = {...rewritten[2]!, cost: call().cost};
      await reopen().logs.replace(NOV, rewritten);
      await launchesRight(reopen(), 11);
      // Fewer calls, then new ones up to as many as before.
      await reopen().logs.replace(NOV, old.slice(0, 3));
      await launchesRight(reopen(), 3);
      await reopen().logs.replace(NOV, old.slice(5, 7));
      await reopen().logs.append(NOV, calls(1));
      await launchesRight(reopen(), 3);
      // None at all, then some.
      await reopen().logs.replace(NOV, []);
      await launchesRight(reopen(), 0);
      await reopen().logs.append(NOV, calls(2));
      await launchesRight(reopen(), 2);
    });

    test("a cache that's damaged, older or another stream's is not used", async () => {
      const reopen = await open();
      await reopen().logs.append(NOV, calls(5));
      await launchesRight(reopen(), 5);
      const good = (await reopen().documents.read(NOV_CACHE))!;
      const cache = JSON.parse(good);

      const bad: string[] = [
        '',
        'null',
        '{}',
        good.slice(0, -40),
        // Still valid JSON, with money in it that isn't right.
        good.replace(/"total":\d/, '"total":9'),
        good.replace(/"calls":\d/, '"calls":9'),
        JSON.stringify({...cache, entries: [null]}),
        JSON.stringify({...cache, v: 4, streamVersion: 7}),
        JSON.stringify({...cache, cursor: '99999999999999999999:1:x'}),
      ];

      for (const text of bad) {
        assert.notEqual(text, good);
        await reopen().documents.write(NOV_CACHE, text);
        await launchesRight(reopen(), 5);
      }

      // Synced from another account whose stream was as long, over this one's.
      const other = await (await open())();
      await other.logs.append(NOV, calls(5, {threadId: 'other'}));
      await launchesRight(other, 5);
      await reopen().documents.write(
        NOV_CACHE,
        (await other.documents.read(NOV_CACHE))!,
      );

      await launchesRight(reopen(), 5);
      await launchesRight(reopen(), 0);
    });

    test('days and hours follow the time zone and the clock', async () => {
      const zone = process.env.TZ;
      cleanups.push(() => {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
      });

      const reopen = await open();
      const days = (t: Totals) => (t.daily as {day: string}[]).map(e => e.day);
      const at = Date.UTC(2026, 10, 20, 23, 30);
      await reopen().logs.append(NOV, calls(2, {at}));

      process.env.TZ = 'UTC';
      await launchesRight(reopen(), 2);
      await launchesRight(reopen(), 0);
      process.env.TZ = 'Asia/Tokyo';
      assert.deepEqual(
        [...new Set(days(await launchesRight(reopen(), 2)))],
        ['2026-11-21'],
      );

      await launchesRight(reopen(), 0);

      // A clock set far ahead drops the recent hours; set right again, they're back.
      const ahead = clockAt(noon(12, 25));
      await reopen().logs.append(NOV, calls(1, {at}));
      await launchesRight(reopen(), 1, undefined, ahead);
      assert.ok((await launchesRight(reopen(), 3)).hourly.length > 0);
    });

    test("a bot's unstamped calls are matched as things stand at each launch", async () => {
      const reopen = await open();
      await reopen().logs.append(NOV, calls(4, {threadId: 't1'}));
      const owner = (threadId: string) => () =>
        botOwner([{id: 'b1', projectId: 'bp', threadId}], () => undefined);

      await launchesRight(reopen(), 4, owner('t1'));
      const gone = await launchesRight(reopen(), 0, owner('elsewhere'));
      assert.ok(gone.daily.every(e => !(e as {botId?: string}).botId));
    });

    test('a load that fails partway can be tried again', async () => {
      const reopen = await open();
      await reopen().logs.append('usage/2026-10.jsonl', calls(3));
      await reopen().logs.append(NOV, calls(3));
      const storage = reopen();
      let fail = true;

      const ledger = new UsageLedger(
        '/unused',
        undefined,
        undefined,
        {
          documents: storage.documents,
          logs: {
            append: (s, e) => storage.logs.append(s, e),
            replace: (s, e) => storage.logs.replace(s, e),
            read: s => storage.logs.read(s),
            streams: p => storage.logs.streams(p),
            readSince: async (s, c) => {
              if (s === NOV && fail) throw new Error('connection lost');

              return storage.logs.readSince(s, c);
            },
          },
        },
        CLOCK,
      );

      await assert.rejects(ledger.load(), /connection lost/);
      fail = false;
      assert.deepEqual(await totals(ledger), await uncached(reopen()));
    });
  });

test("postgres: another host's call that commits after a newer one is still counted", async () => {
  const sql = await openPg();
  const storage = () => pgStorage(sql, {sharedWriter: true});
  await storage().logs.append(NOV, calls(3));

  let commit!: () => void;
  const held = new Promise<void>(r => (commit = r));
  let inserted!: () => void;
  const ready = new Promise<void>(r => (inserted = r));

  // Takes the next `seq` now, and commits only once a newer call has been read into the cache.
  const slow = sql.transaction(async tx => {
    await tx.query(
      `insert into log_entries (account_id, stream, entry) values ('local', $1, $2)`,
      [NOV, JSON.stringify(call({threadId: 'late'}))],
    );

    inserted();
    await held;
  });

  await ready;
  await storage().logs.append(NOV, calls(1));
  await launchesRight(storage(), 4);
  commit();
  await slow;
  await launchesRight(storage(), 5);
  await launchesRight(storage(), 0);
});

test('postgres: rows deleted under the cache are no longer counted', async () => {
  const sql = await openPg();
  await pgStorage(sql).logs.append(NOV, calls(6));
  await launchesRight(pgStorage(sql), 6);

  for (const which of ['min', 'max']) {
    await sql.query(
      `delete from log_entries where seq = (select ${which}(seq) from log_entries where stream = $1)`,
      [NOV],
    );

    // Another call takes its place, so there are as many as before.
    await pgStorage(sql).logs.append(NOV, calls(1));
    await launchesRight(pgStorage(sql), 6);
  }
});

test('files: a line cut short by a crash is never cached past', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-ledger-cache-'));
  await fileStorage(dir).logs.append(NOV, calls(3));
  await launchesRight(fileStorage(dir), 3);
  appendFileSync(join(dir, NOV), '{"v":1,"at":17');
  await launchesRight(fileStorage(dir), 0);
  await fileStorage(dir).logs.append(NOV, calls(2));
  await launchesRight(fileStorage(dir), 0);
});

test("an older cloud server that can't resume a log still gives every call", async () => {
  const sql = await openPg();
  const storage = () => remoteTo(pgStorage(sql), ['logs.readSince']);
  await storage().logs.append(NOV, calls(4));
  await launchesRight(storage(), 4);
  await launchesRight(storage(), 4);
});
