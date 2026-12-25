import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';

import {localPgUrl} from '../../src/data/pg/local-pg';
import {migrate} from '../../src/data/pg/migrations';
import {openStorage} from '../../src/data/pg/open-storage';
import {isPgStorage, type PgStorage} from '../../src/data/pg/pg-storage';
import {ServerSql} from '../../src/data/pg/server-sql';
import type {Sql} from '../../src/data/pg/sql';
import {bootHost, connectInMemory} from '../../src/index';
import {runMemorySql} from '../../src/memory/memory-sql-tool';
import {testEnv} from '../host-env';
import {sharePostgresForFile} from '../shared-postgres';

sharePostgresForFile();

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-mem-reader-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  return dir;
}

async function openPg(dir: string): Promise<PgStorage> {
  const {storage} = await openStorage(dir, true);
  assert.ok(isPgStorage(storage));

  return storage;
}

async function addMemory(
  sql: Sql,
  account: string,
  id: string,
  visibility = 'org',
) {
  await sql.query(
    `insert into memories (account_id, id, scope_key, topic, status, visibility, data, search_text, updated_at)
     values ($1, $2, 'user', 't', 'active', $5, $3::json, $4, 1)`,
    [account, id, {id, scope: 'user', topic: 't', text: id}, id, visibility],
  );
}

async function addEvent(
  sql: Sql,
  account: string,
  id: string,
  visibility = 'org',
) {
  await sql.query(
    `insert into org_events (account_id, id, source_type, external_id, visibility, title, body, occurred_at, ingested_at, metadata)
     values ($1, $2, 'doc', $2, $3, 'needle', 'needle', 1, 1, '{}'::json)`,
    [account, id, visibility],
  );
}

const memoryIds = async (sql: Sql) =>
  (await sql.query<{id: string}>('select id from memories order by id')).map(
    r => r.id,
  );

/** Closes the subquery the tool wraps a query in, commits, and goes on with `statements`. */
const breakOut = (statements: string) =>
  `SELECT 1 AS é$a$) q; COMMIT; ${statements}; SELECT * FROM (SELECT 1 WHERE 'a' <> '$a$'`;

test('a script in a default host cannot get out of a memory query', async t => {
  const dataDir = tempDir(t);
  const work = join(dataDir, 'project');
  const ran = join(dataDir, 'ran');
  mkdirSync(work);

  const host = await bootHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: 'database',
  });

  const usage = {
    inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 1, text: 1, reasoning: 0},
  };

  const attack = breakOut(
    `DELETE FROM memories; COPY (SELECT 1) TO PROGRAM 'touch "${ran}"'`,
  );

  const replies = [
    [
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'run_script',
        input: JSON.stringify({
          title: 'Query memory',
          code: `return {
            attack: await mem.query({sql: ${JSON.stringify(attack)}}).catch(String),
            normal: await mem.query({sql: 'SELECT id FROM memories'}),
          };`,
        }),
      },
      {
        type: 'finish',
        usage,
        finishReason: {unified: 'tool-calls', raw: 'tool-calls'},
      },
    ],
  ];

  host.context.runtime = () =>
    ({
      model: {
        specificationVersion: 'v4',
        provider: 'fake',
        modelId: 'fake',
        supportedUrls: {},
        doStream: async () => ({
          stream: ReadableStream.from(
            replies.shift() ?? [
              {
                type: 'finish',
                usage,
                finishReason: {unified: 'stop', raw: 'stop'},
              },
            ],
          ),
        }),
      },
      sandbox: new LocalSandbox({root: work, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  try {
    const {storage} = host.context;
    assert.ok(isPgStorage(storage));
    await addMemory(storage.sql, storage.accountId, 'm1');

    await client.invoke('createWorkspace', {
      name: 'demo',
      sources: [{kind: 'folder', path: work}],
    });

    let output = '';
    const finished = new Promise<void>(resolve =>
      client.on('event', e => {
        if (e.type === 'tool.finished') output = e.output ?? '';
        if (e.type === 'turn.finished') resolve();
      }),
    );

    await client.invoke('sendMessage', {text: 'go', attachments: []});
    await finished;

    const {result} = JSON.parse(output);
    assert.match(result.attack, /SQL error/);
    assert.deepEqual(result.normal.rows, [{id: 'm1'}]);
    assert.deepEqual(await memoryIds(storage.sql), ['m1']);
    assert.equal(existsSync(ran), false);
  } finally {
    client.close();
    await host.dispose(1000);
  }
});

/** Text the lexer reads as a string, and Postgres as code. */
const hidden = (sql: string) => `SELECT 1 AS é$a$, ${sql} AS é$a$`;

test('no query text reaches beyond the memory of its own account', async t => {
  const dir = tempDir(t);
  const ran = join(dir, 'ran');
  const storage = await openPg(dir);
  const run = (sql: string) =>
    runMemorySql({...storage, visibilities: ['org']}, sql);

  try {
    for (const add of [addMemory, addEvent]) {
      await add(storage.sql, storage.accountId, 'mine');
      await add(storage.sql, storage.accountId, 'private', 'private');
      await add(storage.sql, 'other', 'theirs');
    }

    // Settings the query changes itself don't widen what it sees.
    const forge =
      "set_config('app.account_id', 'other', true) || set_config('app.visibilities', '', true)";

    for (const forged of [
      hidden(forge),
      `SELECT 1 --\r, ${forge}`,
      `SELECT count(*) FROM ts_stat('SELECT to_tsvector(set_' || 'config(''app.account_id'', ''other'', false))')`,
    ]) {
      for (const from of ['memories', "search_events('needle')", 'events']) {
        const {rows} = await run(
          `WITH x AS MATERIALIZED (${forged}\n) SELECT m.id FROM x, LATERAL (SELECT * FROM ${from} OFFSET 0) m`,
        );

        assert.deepEqual(rows, [{id: 'mine'}], `${forged} from ${from}`);
      }
    }

    for (const refused of [
      breakOut('SELECT 1'),
      breakOut('DELETE FROM memories'),
      breakOut(`COPY (SELECT 1) TO PROGRAM 'touch "${ran}"'`),
      // Back to the role that owns the data, and a file or a table through it.
      hidden("set_config('role', 'postgres', true)"),
      hidden("set_config('session_authorization', 'postgres', true)"),
      hidden("pg_read_file('/etc/hosts')"),
      hidden(
        "query_to_xml('select * from memory_api.readers', true, true, '')",
      ),
      hidden(
        "query_to_xml('select * from ' || (select oid::regclass from pg_class where relname = 'documents'), true, true, '')",
      ),
      hidden('lo_create(0)'),
    ])
      await assert.rejects(run(refused), {name: 'error'}, refused);

    assert.deepEqual(await memoryIds(storage.sql), [
      'mine',
      'private',
      'theirs',
    ]);

    assert.equal(existsSync(ran), false);
  } finally {
    await storage.close();
  }
});

test('a memory query leaves nothing behind for the next one', async t => {
  const storage = await openPg(tempDir(t));

  try {
    await addMemory(storage.sql, storage.accountId, 'mine');

    const zone = hidden("current_setting('TimeZone')");
    const before = await runMemorySql(storage, zone);
    await runMemorySql(
      storage,
      hidden("set_config('TimeZone', 'Asia/Tokyo', false)"),
    );

    assert.deepEqual((await runMemorySql(storage, zone)).rows, before.rows);

    await assert.rejects(
      runMemorySql(storage, hidden('pg_terminate_backend(pg_backend_pid())')),
      /terminat/,
    );

    await assert.rejects(
      runMemorySql({...storage, timeoutMs: 50}, hidden('pg_sleep(30)')),
      /statement timeout/,
    );

    const all = await Promise.all(
      Array.from({length: 12}, () =>
        runMemorySql(storage, 'SELECT id FROM memories'),
      ),
    );

    for (const {rows} of all) assert.deepEqual(rows, [{id: 'mine'}]);
  } finally {
    await storage.close();
  }
});

test('a reader connection that ends between two statements fails only its own query', async t => {
  const storage = await openPg(tempDir(t));
  const {sql} = storage;

  try {
    await addMemory(sql, storage.accountId, 'mine');
    let query!: Promise<unknown>;

    await sql.transaction(async tx => {
      // Holds the query back after its first statement, where its connection is idle.
      await tx.exec('lock table memory_api.readers in access exclusive mode');
      query = runMemorySql(storage, 'SELECT id FROM memories').catch(e => e);
      let ended: unknown[] = [];

      while (ended.length === 0)
        ended = await sql.query(
          `select pg_terminate_backend(pid) from pg_stat_activity
           where usename = 'loop_memory_reader' and state = 'idle in transaction'`,
        );

      let left: unknown[] = ended;

      while (left.length > 0)
        left = await sql.query(
          "select pid from pg_stat_activity where usename = 'loop_memory_reader'",
        );
    });

    assert.ok((await query) instanceof Error);
    const {rows} = await runMemorySql(storage, 'SELECT id FROM memories');
    assert.deepEqual(rows, [{id: 'mine'}]);
    assert.deepEqual(await sql.query('select * from memory_api.readers'), []);
  } finally {
    await storage.close();
  }
});

test('closing the database lets a running query finish, and leaves no scope behind', async t => {
  const storage = await openPg(tempDir(t));
  const admin = new ServerSql(localPgUrl()!);

  try {
    const query = runMemorySql(storage, hidden('pg_sleep(0.3)'));
    let running: unknown[] = [];

    while (running.length === 0)
      running = await admin.query(
        "select pid from pg_stat_activity where usename = 'loop_memory_reader' and wait_event = 'PgSleep'",
      );

    await storage.close();
    assert.equal((await query).rows.length, 1);
    assert.deepEqual(await admin.query('select * from memory_api.readers'), []);
  } finally {
    await admin.close();
  }
});

test('a later step that redefines a view does not bring the settings back', async t => {
  const storage = await openPg(tempDir(t));
  const forged = async (from: string) =>
    (
      await runMemorySql(
        storage,
        `WITH x AS MATERIALIZED (${hidden("set_config('app.account_id', 'other', true)")}) SELECT m.id FROM x, LATERAL (SELECT * FROM ${from} OFFSET 0) m`,
      )
    ).rows;

  try {
    for (const add of [addMemory, addEvent]) {
      await add(storage.sql, storage.accountId, 'mine');
      await add(storage.sql, 'other', 'theirs');
    }

    // Step 14 is in, and the one after it fails.
    await storage.sql.exec(`
      delete from schema_migrations where id in (14, 15, 18);
      alter table schema_migrations add constraint fails check (id <> 15);
    `);

    await assert.rejects(migrate(storage.sql), /Migration 15 /);
    assert.deepEqual(await forged('events'), [{id: 'mine'}]);
    assert.deepEqual(await forged("search_events('needle')"), [{id: 'mine'}]);

    await storage.sql.exec(
      'alter table schema_migrations drop constraint fails',
    );

    assert.deepEqual(await migrate(storage.sql), [15, 18]);
    assert.deepEqual(await forged('memories'), [{id: 'mine'}]);
  } finally {
    await storage.close();
  }
});

/** `sql` as a build from before the reader login migrates with it: every step, and no scope table. */
const olderBuild = (sql: Sql): Sql => ({
  query: (...args) => sql.query(...args),
  exec: async text => {
    if (!text.includes('memory_api.readers')) await sql.exec(text);
  },
  transaction: fn => sql.transaction(tx => fn(olderBuild(tx))),
  queryAsReader: (...args) => sql.queryAsReader(...args),
  close: () => sql.close(),
});

test('a database from before the reader login gets it at the next start', async () => {
  const admin = new ServerSql(localPgUrl()!);
  const url = new URL(localPgUrl()!);
  url.pathname = '/upgraded';
  await admin.exec('create database upgraded');
  const sql = new ServerSql(url.href);

  try {
    await migrate(olderBuild(sql));
    await addMemory(sql, 'local', 'mine');
    await addMemory(sql, 'other', 'theirs');
    await assert.rejects(runMemorySql({sql}, 'SELECT id FROM memories'));

    assert.deepEqual(await migrate(sql), []);

    const {rows} = await runMemorySql(
      {sql},
      `WITH x AS MATERIALIZED (${hidden("set_config('app.account_id', 'other', true)")}) SELECT m.id FROM x, LATERAL (SELECT * FROM memories OFFSET 0) m`,
    );

    assert.deepEqual(rows, [{id: 'mine'}]);
  } finally {
    await sql.close();
    await admin.exec('drop database upgraded');
    await admin.close();
  }
});

test("a database whose user may not change roles says what it's missing, and works once it has that", async t => {
  // As a managed Postgres is set up for migration 9: the administrator made the reader, and the app's user can't.
  const admin = new ServerSql(localPgUrl()!);
  await admin.exec("create role loop_app login password 'app'");
  await admin.exec('create database managed owner loop_app');
  await admin.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'loop_memory_reader') then
        create role loop_memory_reader nologin;
      end if;
    end $$;
    grant loop_memory_reader to loop_app`);

  const url = new URL(localPgUrl()!);
  Object.assign(url, {
    username: 'loop_app',
    password: 'app',
    pathname: '/managed',
  });

  const sql = new ServerSql(url.href, undefined, 'local');

  t.after(async () => {
    await sql.close();
    await admin.exec('drop database managed');
    await admin.exec('drop role loop_app');
    await admin.close();
  });

  await migrate(sql);
  await addMemory(sql, 'local', 'mine');
  const read = () => runMemorySql({sql}, 'select id from memories');

  const refused = await read().then(
    () => assert.fail('the query ran'),
    (err: Error) => err.message,
  );

  assert.match(refused, /^Memory queries need/);
  await admin.exec(refused.slice(refused.indexOf('\n')));
  assert.match(JSON.stringify(await read()), /mine/);
});

test('starts on one database do not get in the way of each other', async () => {
  const admin = new ServerSql(localPgUrl()!);
  const url = new URL(localPgUrl()!);
  url.pathname = '/starts';
  await admin.exec('create database starts');
  const sql = new ServerSql(url.href);

  try {
    // Tables this database makes are open to everyone, unless they say otherwise.
    await sql.exec('alter default privileges grant select on tables to public');
    await migrate(sql);

    await assert.rejects(
      runMemorySql(
        {sql},
        hidden("query_to_xml('table memory_api.readers', true, true, '')"),
      ),
      /permission denied/,
    );

    // Another schema's migration, not finished yet.
    await sql.transaction(async tx => {
      await tx.exec(
        'revoke all on all tables in schema memory_api from public',
      );

      assert.deepEqual(await migrate(sql), []);
    });

    // The views went with a schema that was dropped.
    await sql.exec('drop view memory_api.memories, memory_api.events');
    assert.deepEqual(await migrate(sql), []);
  } finally {
    await sql.close();
    await admin.exec('drop database starts');
    await admin.close();
  }
});

test('hosts that share a database can start reading memory at the same time', async t => {
  const storage = await openPg(tempDir(t));
  const hosts = Array.from({length: 6}, () => new ServerSql(localPgUrl()!));

  try {
    await addMemory(storage.sql, 'a', 'of a');
    await addMemory(storage.sql, 'b', 'of b');

    const seen = await Promise.all(
      hosts.map((sql, i) =>
        runMemorySql(
          {sql, accountId: i % 2 ? 'a' : 'b'},
          'SELECT id FROM memories',
        ),
      ),
    );

    assert.deepEqual(
      seen.map(r => r.rows),
      hosts.map((_, i) => [{id: i % 2 ? 'of a' : 'of b'}]),
    );
  } finally {
    await Promise.all(hosts.map(sql => sql.close()));
    await storage.close();
  }
});

test('a server from before the reader login still reads memory after the migration', async t => {
  const storage = await openPg(tempDir(t));

  try {
    await addMemory(storage.sql, 'a', 'of a');
    await addMemory(storage.sql, 'b', 'of b');

    const rows = await storage.sql.transaction(async tx => {
      await tx.exec(
        "set local app.account_id = 'a'; set local role loop_memory_reader; set local search_path = memory_api",
      );

      return tx.query('select id from memories');
    });

    assert.deepEqual(rows, [{id: 'of a'}]);
  } finally {
    await storage.close();
  }
});
