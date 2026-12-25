import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, describe, it} from 'node:test';

import {migrateDeferring} from '../../src/data/pg/deferred-migrations';
import {startEmbeddedPostgres} from '../../src/data/pg/local-pg';
import {
  migrate,
  scrubNulRows,
  THREAD_EVENTS_TARGET,
} from '../../src/data/pg/migrations';
import {openStorage} from '../../src/data/pg/open-storage';
import {pgStorage} from '../../src/data/pg/pg-storage';
import {ServerSql} from '../../src/data/pg/server-sql';
import type {SessionSql} from '../../src/data/pg/sql';

const dir = mkdtempSync(join(tmpdir(), 'loop-deferred-migrations-'));
const cluster = await startEmbeddedPostgres({
  databaseDir: dir,
  persistent: false,
});

const open: SessionSql[] = [];

after(async () => {
  for (const sql of open) await sql.close();
  await cluster.stop();
  rmSync(dir, {recursive: true, force: true});
});

const HEAVY = [11, 15, 16, 17];
const HEAVY_INDEXES = [
  'thread_events_turn_finished_idx',
  'thread_events_turn_started_idx',
  'thread_logs_manifest_idx',
  'thread_messages_account_search_tsv_idx',
];

function connect(schema: string): SessionSql {
  const sql = new ServerSql(cluster.url, schema);
  open.push(sql);

  return sql;
}

const sha1 = (text: string) => createHash('sha1').update(text).digest('base64');

/** A database as the release before migration 11 left it: 120 threads of two accounts, two rows of each holding NUL. */
async function outdated(): Promise<{schema: string; sql: SessionSql}> {
  const schema = `t_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const sql = connect(schema);
  await migrate(sql);

  await sql.exec(`
    drop index ${HEAVY_INDEXES.join(', ')};
    alter table thread_logs drop column event_count, drop column event_count_version;
    delete from schema_migrations where id >= 11;

    insert into thread_logs (account_id, thread_id, version, size)
      select case when t % 2 = 0 then 'local' else 'other' end, 't' || t, t + 1, 10 from generate_series(0, 119) t;
  `);

  const bodies = [
    '{"type":"turn.started","seq":1}',
    '{"type":"tool.finished","seq":2,"output":"plain"}',
    '{"type":"turn.finished","seq":3}',
    '{"type":"turn.started","seq":4}',
    '{"type":"turn.finished","seq":5}',
  ];

  for (const [i, body] of bodies.entries()) {
    await sql.query(
      `insert into thread_events (account_id, thread_id, idx, seq, hash, body)
       select account_id, thread_id, $1, $2, $3, $4::json from thread_logs`,
      [i, i + 1, sha1(body), body],
    );
  }

  const nul = '{"type":"tool.finished","seq":2,"output":"a\\u0000b"}';
  await sql.query(
    `update thread_events set body = $1::json, hash = $2 where idx = 1 and thread_id in ('t0', 't1')`,
    [nul, sha1(nul)],
  );

  await sql.exec(`
    insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num)
      select account_id, thread_id, 0, 'h', '{"role":"user","content":"hello"}', 'hello', 1 from thread_logs;
    update thread_messages set body = '{"role":"user","content":"a\\u0000b"}' where thread_id in ('t0', 't1');
    insert into memories (account_id, id, scope_key, topic, status, updated_at, data)
      values ('local', 'm', 'user', 'general', 'active', 1, '{"id":"m","text":"a\\u0000b"}');
  `);

  return {schema, sql};
}

/** Indexes, columns, migration records and every row: what an upgrade must leave the same however it ran. */
async function snapshot(sql: SessionSql, schema: string): Promise<unknown> {
  const plain = (text: string) => text.replaceAll(schema, 'S');
  const rows = async (query: string) =>
    (await sql.query<{line: string}>(query)).map(r => plain(r.line));

  return {
    indexes: await rows(
      `select pg_get_indexdef(i.indexrelid) || i.indisvalid || i.indisready as line
       from pg_index i join pg_class c on c.oid = i.indexrelid
       where c.relnamespace = current_schema()::regnamespace order by 1`,
    ),
    tables: await rows(
      `select c.relname || c.relrowsecurity || c.relforcerowsecurity || a.attname || format_type(a.atttypid, a.atttypmod) || a.attnotnull as line
       from pg_class c join pg_attribute a on a.attrelid = c.oid
       where c.relnamespace = current_schema()::regnamespace and c.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped
       order by 1`,
    ),
    migrations: await rows(
      'select id || name as line from schema_migrations order by id',
    ),
    events: await rows(
      'select e::text as line from thread_events e order by 1',
    ),
    messages: await rows(
      'select m::text as line from thread_messages m order by 1',
    ),
    logs: await rows('select l::text as line from thread_logs l order by 1'),
    memories: await rows('select m::text as line from memories m order by 1'),
  };
}

let wanted: unknown;

/** What `migrate()`, which every other path still uses, makes of the outdated database. */
async function expected(): Promise<unknown> {
  if (!wanted) {
    const {schema, sql} = await outdated();
    await migrate(sql);
    wanted = await snapshot(sql, schema);
  }

  return wanted;
}

const recorded = async (sql: SessionSql) =>
  (
    await sql.query<{id: number}>(
      'select id from schema_migrations order by id',
    )
  ).map(r => r.id);

/** `sql` whose background work fails from its `n`th statement on (from 0), cleaning up included, as when killed. */
function failing(
  sql: SessionSql,
  n: number,
): {sql: SessionSql; reached: () => boolean} {
  let count = 0;

  return {
    reached: () => count > n,
    sql: {
      query: (text, params) => sql.query(text, params),
      exec: text => sql.exec(text),
      transaction: fn => sql.transaction(fn),
      close: () => sql.close(),
      session: (signal, fn) =>
        sql.session(signal, query =>
          fn(async (text, params) => {
            if (count++ >= n) throw new Error('cut off');

            return query(text, params);
          }),
        ),
    },
  };
}

/** Runs `fn` without the log line a failed upgrade writes. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const {error} = console;

  console.error = () => {};

  try {
    return await fn();
  } finally {
    console.error = error;
  }
}

describe('deferred migrations', () => {
  it('leaves the slow steps for later, and ends exactly where migrate() does', async () => {
    const {schema, sql} = await outdated();
    const upgraded = await migrateDeferring(sql);

    assert.deepEqual(
      (await recorded(sql)).filter(id => HEAVY.includes(id)),
      [],
    );

    assert.ok((await recorded(sql)).includes(18), 'cheap steps ran at once');

    // Reads and writes work before any of it is done.
    const storage = pgStorage(upgraded.sql);
    const counts = await storage.threadLog.manifestSummary();
    assert.equal(counts.length, 60);
    assert.ok(counts.every(c => c.events === 5));

    await quietly(upgraded.finish!);
    assert.deepEqual(await snapshot(sql, schema), await expected());

    // Nothing is left for the next start.
    assert.equal((await migrateDeferring(sql)).finish, undefined);
  });

  it('holds a query that a NUL breaks until the scrub is done, without being told to start', async () => {
    const {sql} = await outdated();
    const upgraded = await quietly(() => migrateDeferring(sql));
    const {threadLog} = pgStorage(upgraded.sql);

    await assert.rejects(
      pgStorage(sql).threadLog.readEventTail!('t0', 1),
      /unsupported Unicode escape/,
    );

    const tail = await quietly(() => threadLog.readEventTail!('t0', 1));
    assert.equal(tail.omittedFinishedTurns, 1);
    assert.equal(tail.events.length, 2);
    await quietly(upgraded.finish!);
  });

  it('converges when cut off before any statement, whichever version opens it next', async () => {
    for (let n = 0; ; n++) {
      const {schema, sql} = await outdated();
      const cut = failing(sql, n);
      await quietly(async () => (await migrateDeferring(cut.sql)).finish!());
      if (!cut.reached()) break;

      // An older version finishes it with the full `migrate()`; this one picks up where it was.
      if (n % 2 === 0) await migrate(sql);
      await quietly(async () => (await migrateDeferring(sql)).finish?.());
      assert.deepEqual(
        await snapshot(sql, schema),
        await expected(),
        `cut off before statement ${n}`,
      );
    }
  });

  it('replaces the invalid index an interrupted build leaves, which an older version never sees', async () => {
    const {schema, sql} = await outdated();

    // A unique build over duplicates fails half way, as a kill does.
    const invalid = () =>
      assert.rejects(
        sql.query(
          'create unique index concurrently thread_events_turn_finished_idx_building on thread_events (account_id)',
        ),
      );

    await invalid();
    const upgraded = await migrateDeferring(sql);
    await quietly(upgraded.finish!);
    assert.deepEqual(await snapshot(sql, schema), await expected());

    // Left behind on a database an older version has since finished: still cleared away.
    await invalid();
    await quietly((await migrateDeferring(sql)).finish!);
    assert.deepEqual(await snapshot(sql, schema), await expected());
  });

  it('keeps the app usable when a step fails, and tries again next time', async () => {
    const {schema, sql} = await outdated();
    const broken = failing(sql, 12);
    const upgraded = await migrateDeferring(broken.sql);
    await quietly(upgraded.finish!);
    assert.ok(broken.reached());

    const {threadLog} = pgStorage(upgraded.sql);
    assert.equal((await threadLog.readEvents('t2')).length, 5);

    await quietly((await migrateDeferring(sql)).finish!);
    assert.deepEqual(await snapshot(sql, schema), await expected());
  });

  for (const next of ['this version', 'an older version'] as const) {
    it(`stops at once when closed during a build, for ${next} to finish`, async () => {
      const {schema, sql} = await outdated();
      const other = connect(schema);

      let release = () => {};

      const held = new Promise<void>(resolve => {
        release = resolve;
      });

      // `create index concurrently` waits for this transaction, so closing always lands in the middle of a build.
      let locked = () => {};

      const isLocked = new Promise<void>(resolve => {
        locked = resolve;
      });

      const holding = other.transaction(async tx => {
        await tx.exec('lock table thread_events in row exclusive mode');
        locked();
        await held;
      });

      await isLocked;
      const upgraded = await migrateDeferring(connect(schema));
      const finishing = quietly(upgraded.finish!);

      for (;;) {
        const [row] = await sql.query<{n: number}>(
          `select count(*)::int as n from pg_stat_activity
         where query like 'create index concurrently%' and wait_event_type = 'Lock'`,
        );

        if (row!.n > 0) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      const started = performance.now();
      await upgraded.sql.close();
      await finishing;
      assert.ok(performance.now() - started < 2_000);
      release();
      await holding;

      // The older one must not take the half-built index for the real one.
      if (next === 'an older version') await migrate(sql);
      await quietly((await migrateDeferring(sql)).finish!);
      assert.deepEqual(await snapshot(sql, schema), await expected());
    });
  }

  it('scrubs a NUL on a full page, where the scrubbed row has to move', async () => {
    const {sql} = await outdated();
    // Together in one transaction, as in `migrate()`, the index build still reads the row's old version and fails.
    const nul = `{"type":"tool.finished","seq":2,"output":"a\\u0000${'b'.repeat(1_500)}"}`;
    await sql.query(
      `update thread_events set body = $1::json where idx = 1 and thread_id in ('t0', 't1')`,
      [nul],
    );

    await quietly((await migrateDeferring(sql)).finish!);
    assert.deepEqual(
      (await recorded(sql)).filter(id => HEAVY.includes(id)),
      HEAVY,
    );

    assert.deepEqual(
      await sql.query(
        `select 1 from thread_events where strpos(body::text, '\\u0000') > 0`,
      ),
      [],
    );
  });

  it('never undoes a save made while it scrubs', async () => {
    const {sql} = await outdated();
    const saved = '{"type":"tool.finished","seq":2,"output":"saved since"}';
    let raced = false;

    await scrubNulRows(
      async (text, params) => {
        if (text.startsWith('update') && !raced) {
          raced = true;
          await sql.query(
            `update thread_events set body = $1::json, hash = 'new' where thread_id = 't0' and idx = 1`,
            [saved],
          );
        }

        return sql.query(text, params);
      },
      [THREAD_EVENTS_TARGET],
    );

    const rows = await sql.query<{body: string; hash: string}>(
      `select body::text as body, hash from thread_events where idx = 1 and thread_id in ('t0', 't1') order by thread_id`,
    );

    assert.deepEqual(rows[0], {body: saved, hash: 'new'});
    assert.match(rows[1]!.body, /a\uFFFDb/);
  });

  it('counts events right for threads saved while it runs, and takes two hosts at once', async () => {
    const {schema, sql} = await outdated();
    const a = await migrateDeferring(sql);
    const b = await migrateDeferring(connect(schema));
    const {threadLog} = pgStorage(a.sql);
    const work = quietly(() => Promise.all([a.finish!(), b.finish!()]));

    for (let i = 0; i < 40; i += 2) {
      await threadLog.write(`t${i}`, {
        history: [],
        events: Array.from({length: i + 1}, (_, n) => ({
          type: 'turn.started',
          seq: n + 1,
        })) as never[],
      });

      await threadLog.remove(`t${i + 40}`);
    }

    await work;
    await quietly(async () => (await migrateDeferring(sql)).finish?.());
    const wrong = await sql.query(
      `select l.thread_id from thread_logs l
       where l.event_count_version <> l.version
          or l.event_count <> (select count(*) from thread_events e where e.account_id = l.account_id and e.thread_id = l.thread_id)`,
    );

    assert.deepEqual(wrong, []);
    assert.deepEqual(await recorded(sql), await recorded(open[0]!));
    assert.deepEqual(
      (await threadLog.manifestSummary()).filter(t => t.id === 't38'),
      [{id: 't38', version: await threadLog.version('t38'), events: 39}],
    );
  });

  it('runs every step in order when a new one turns out to need a deferred one', async () => {
    const {schema, sql} = await outdated();

    // Stands for a later migration that reads fields of scrubbed rows.
    const needy: SessionSql = {
      query: (text, params) => sql.query(text, params),
      exec: text => sql.exec(text),
      session: (signal, fn) => sql.session(signal, fn),
      close: () => sql.close(),
      transaction: fn =>
        sql.transaction(tx =>
          fn({
            ...tx,
            query: async (text, params) => {
              if (params?.[0] === 18)
                await tx.query("select body->>'type' from thread_events");

              return tx.query(text, params);
            },
          }),
        ),
    };

    const upgraded = await migrateDeferring(needy);
    assert.equal(upgraded.finish, undefined);
    assert.deepEqual(await snapshot(sql, schema), await expected());
  });

  it('defers nothing on a new database, nor when files are about to be copied in', async () => {
    const schema = `t_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const sql = connect(schema);
    assert.equal((await migrateDeferring(sql)).finish, undefined);
    assert.equal((await recorded(sql)).length, 18);

    const data = mkdtempSync(join(tmpdir(), 'loop-deferred-open-'));

    try {
      const first = await openStorage(data, true, {defer: true});
      assert.equal(first.copied?.direction, 'files → database');
      assert.equal(first.storage.finishUpgrade, undefined);
      await first.storage.close();

      const again = await openStorage(data, true, {defer: true});
      assert.equal(again.storage.finishUpgrade, undefined);
      await again.storage.close();
    } finally {
      rmSync(data, {recursive: true, force: true});
    }
  });
});
