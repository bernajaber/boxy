import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {historyTool} from '@n8n-werk/core';
import {scriptModeProvider} from '@n8n-werk/core';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {startEmbeddedPostgres} from '../../src/data/pg/local-pg';
import {migrate} from '../../src/data/pg/migrations';
import {openStorage} from '../../src/data/pg/open-storage';
import type {PgMemoryStore} from '../../src/data/pg/pg-memory-store';
import {PgOrgEventStore} from '../../src/data/pg/pg-org-events';
import {SharedPgPool} from '../../src/data/pg/server-sql';
import {
  memoryScriptNamespace,
  runMemorySql,
  validateMemorySql,
} from '../../src/memory/memory-sql-tool';
import {searchThreads} from '../../src/memory/thread-search';
import type {WorkspaceStore} from '../../src/stores/workspace-store';

describe('org memory v2: giant threads, ACL visibility, recency, and org_events', () => {
  it('supports windowed giant-thread reads, turn pointers, ACL isolation, and org_events FTS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-org-mem-v2-'));
    const {storage} = await openStorage(dir, true);

    try {
      // 1. Giant-thread turn pointers + windowed readTurnWindow / listTurnSummaries + compact tool results
      const bigDump = 'x'.repeat(12_000);
      const history = [
        {role: 'user' as const, content: 'Turn 1: start soak test'},
        {role: 'assistant' as const, content: 'Starting soak test.'},
        {role: 'user' as const, content: 'Turn 2: inspect KNO-914 rollback'},
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: 'tc-huge',
              toolName: 'run_command',
              input: {command: 'kubectl logs'},
            },
            {
              type: 'tool-result' as const,
              toolCallId: 'tc-huge',
              toolName: 'run_command',
              output: {type: 'text' as const, value: bigDump},
            },
            {
              type: 'text' as const,
              text: 'Rolled back CHUNKER_MODE=fixed_v2 on KNO-914.',
            },
          ],
        },
        {role: 'user' as const, content: 'Turn 3: wrap up'},
        {role: 'assistant' as const, content: 'All green.'},
      ];

      await storage.threadLog.write('t-giant', {events: [], history});

      const hits = await storage.threadLog.search!({
        query: 'CHUNKER_MODE fixed_v2 KNO-914',
      });

      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.threadId, 't-giant');
      assert.equal(hits[0]!.turn, 2);

      // Windowed read without calling loadFull
      let fullLoaded = false;
      const hTool = historyTool(() => [], {
        readTurn: (id, turn) => storage.threadLog.readTurnWindow!(id, turn),
        listTurns: (id, offset, limit) =>
          storage.threadLog.listTurnSummaries!(id, offset, limit),
        loadFull: async () => {
          fullLoaded = true;

          return null;
        },
      });

      const listRes = await hTool.run(
        {thread_id: 't-giant', offset: 0, limit: 2},
        {} as never,
      );

      assert.equal(listRes.ok, true);
      assert.equal(fullLoaded, false);
      assert.match(listRes.output, /showing turns 1–2 of 3/);

      const compactTurn = await hTool.run(
        {thread_id: 't-giant', turn: 2},
        {} as never,
      );

      assert.equal(compactTurn.ok, true);
      assert.equal(fullLoaded, false);
      assert.ok(
        compactTurn.output.length < 1500,
        `expected compact turn output, got ${compactTurn.output.length} chars`,
      );

      assert.match(compactTurn.output, /chars omitted/);

      const expandedTurn = await hTool.run(
        {thread_id: 't-giant', turn: 2, include_tool_results: true},
        {} as never,
      );

      assert.equal(expandedTurn.ok, true);
      assert.ok(expandedTurn.output.length > 10_000);

      // 2. ACL visibility filtering on memories + thread search
      const pgMem = storage.memories!(() => []) as PgMemoryStore;
      await pgMem.apply(
        {kind: 'team', teamId: 'coreex-staff'},
        {
          kind: 'add',
          fields: {
            topic: 'reorg',
            text: 'Project Meridian moves KNO headcount under CONTEXT.',
            confidence: 'observed',
            visibility: 'team:coreex-staff',
            authorId: 'staff-lead',
          },
        },
        'user',
      );

      const orgVisible = await pgMem.find({
        scopes: [{kind: 'team', teamId: 'coreex-staff'}],
        text: 'Project Meridian',
        visibilities: ['org'],
      });

      assert.equal(orgVisible.length, 0);

      const staffVisible = await pgMem.find({
        scopes: [{kind: 'team', teamId: 'coreex-staff'}],
        text: 'Project Meridian',
        visibilities: ['org', 'team:coreex-staff'],
      });

      assert.equal(staffVisible.length, 1);
      assert.equal(staffVisible[0]!.visibility, 'team:coreex-staff');

      // 3. Thread search returns matching threads
      await storage.threadLog.write('t-old', {
        events: [],
        history: [
          {role: 'user', content: 'P-RLY-1556 Relay OAuth proxy kickoff'},
          {role: 'assistant', content: 'Planning P-RLY-1556.'},
        ],
      });

      await storage.threadLog.write('t-new', {
        events: [],
        history: [
          {role: 'user', content: 'P-RLY-1556 Relay OAuth proxy status'},
          {role: 'assistant', content: 'P-RLY-1556 is canceled.'},
        ],
      });

      const fakeStore = {
        workspaces: [{id: 'p1', name: 'n8n'}],
        threads: [
          {
            id: 't-old',
            workspaceId: 'p1',
            title: 'P-RLY-1556 kickoff',
            updatedAt: Date.now() - 60 * 86_400_000,
          },
          {
            id: 't-new',
            workspaceId: 'p1',
            title: 'P-RLY-1556 canceled',
            updatedAt: Date.now() - 2 * 86_400_000,
          },
        ],
      } as unknown as WorkspaceStore;

      const ranked = await searchThreads(storage, fakeStore, 't-cur', {
        query: 'P-RLY-1556 Relay OAuth proxy',
      });

      assert.equal(ranked.length, 2);
      assert.ok(ranked.some(r => r.threadId === 't-new'));

      // 4. org_events table (queried via `events` view)
      const pgStorage = storage as unknown as {
        sql: import('../../src/data/pg/sql').Sql;
        accountId: string;
      };

      const orgEvents = new PgOrgEventStore(pgStorage.sql, pgStorage.accountId);
      await orgEvents.upsertBatch([
        {
          sourceType: 'linear',
          externalId: 'P-RLY-1556',
          team: 'RLY',
          visibility: 'org',
          authorId: 'alice',
          title: 'P-RLY-1556 Relay OAuth credential proxy - Canceled',
          body: 'Canceled in favor of direct MCP OAuth refresh.',
          sourceUrl: 'https://linear.app/n8n/project/p-rly-1556',
          occurredAt: Date.now() - 5 * 86_400_000,
        },
        {
          sourceType: 'notion',
          externalId: 'page-meridian',
          team: 'COREEX',
          visibility: 'team:coreex-staff',
          authorId: 'staff-lead',
          title: 'Project Meridian Q3 headcount plan',
          body: 'Confidential staff-only reorg notes.',
          occurredAt: Date.now() - 3 * 86_400_000,
        },
      ]);

      // 5. Migration 7 permanent views (`memory_entries_view` / `memory_events_view`) + `app.visibilities` RLS via `query_memory`
      // Seed thread records so `memory_events_view` joins `records` natively.
      await pgStorage.sql.query(
        `insert into records (account_id, kind, id, rev, pos, data)
         values ($1, 'threads', 't-new', 1, 1, $2::json),
                ($1, 'threads', 't-secret', 1, 2, $3::json)`,
        [
          pgStorage.accountId,
          JSON.stringify({
            id: 't-new',
            title: 'P-RLY-1556 canceled',
            workspaceId: 'p1',
            updatedAt: Date.now() - 2 * 86_400_000,
            visibility: 'org',
          }),
          JSON.stringify({
            id: 't-secret',
            title: 'Staff-only Meridian thread',
            workspaceId: 'p1',
            updatedAt: Date.now() - 1 * 86_400_000,
            visibility: 'team:coreex-staff',
          }),
        ],
      );

      await storage.threadLog.write('t-secret', {
        events: [],
        history: [
          {role: 'user', content: 'Meridian headcount breakdown'},
          {role: 'assistant', content: 'Confidential staff headcount.'},
        ],
      });

      // Live Postgres isolation checks for the `loop_memory_reader` login:
      // Every bypass attempt (comma-joins, TABLE, parenthesized joins, schema qualification,
      // set_config, XML/pg_* system functions, CTE shadowing, DML) must be rejected either by
      // validateMemorySql or by PostgreSQL itself when executed.
      const baseSqlOpts = {
        sql: pgStorage.sql,
        accountId: pgStorage.accountId,
        visibilities: ['org'] as const,
      };

      const blockedQueries = [
        'SELECT * FROM records',
        'SELECT * FROM documents',
        'SELECT * FROM public.documents',
        'SELECT * FROM public.org_events',
        'SELECT * FROM public.memories',
        'SELECT * FROM public.thread_messages',
        'SELECT * FROM public.memory_entries_view',
        'SELECT * FROM public.memory_events_view',
        'DELETE FROM memories',
        "SELECT current_setting('app.account_id')",
        "SELECT o.visibility, o.body FROM events, org_events o WHERE o.visibility = 'private' LIMIT 5",
        'SELECT d.* FROM events, documents d LIMIT 5',
        'SELECT tablename FROM events, pg_tables LIMIT 5',
        'SELECT * FROM (SELECT 1) a, pg_roles LIMIT 1',
        "SELECT E'\\'', * FROM org_events -- '",
        "SELECT \"set_config\"('app.visibilities', 'org,private', true)",
        'WITH x AS (TABLE documents) SELECT * FROM x',
        "WITH x AS (TABLE org_events) SELECT visibility, body FROM x WHERE visibility = 'private'",
        'SELECT name, body FROM (TABLE documents) d',
        "SELECT query_to_xml('SELECT name, body FROM documents', true, true, '')",
        "SELECT query_to_xml_and_xmlschema('SELECT * FROM org_events', true, true, '')",
        "SELECT table_to_xml('documents', true, true, '')",
        "SELECT pg_read_binary_file('/etc/passwd')",
        'SELECT * FROM org_events WHERE EXISTS (WITH org_events AS (SELECT 1) SELECT 1 FROM org_events)',
        'SELECT d.name, d.body FROM (documents d JOIN documents d2 ON d.name = d2.name) LIMIT 5',
        "SELECT o.visibility, o.body FROM (org_events o JOIN org_events o2 ON o.id = o2.id) WHERE o.visibility = 'private'",
        'SELECT * FROM ((SELECT 1) UNION (SELECT 1 FROM documents)) t',
        'SELECT * FROM ((SELECT 1) UNION (SELECT 1 FROM public.documents)) t',
      ];

      for (const q of blockedQueries) {
        await assert.rejects(
          () => runMemorySql(baseSqlOpts, q),
          `Expected query to be rejected: ${q}`,
        );
      }

      // Security-barrier regression: seed another tenant's row and verify a leaky
      // division-by-zero predicate cannot observe either another tenant's row or a private/staff row.
      await pgStorage.sql.query(
        `insert into org_events (account_id, id, source_type, external_id, visibility, title, body, occurred_at, ingested_at, metadata)
         values ('other-tenant', 'oe-other-tenant', 'doc', 'other-1', 'org', 'Other tenant secret', 'TOP_SECRET_OTHER_TENANT', $1, $1, '{}'::json)`,
        [Date.now()],
      );

      await pgStorage.sql.query(
        `insert into memories (account_id, id, scope_key, topic, status, visibility, data, search_text, updated_at)
         values ('other-tenant', 'm-other-tenant', 'user', 'secret', 'active', 'org', '{"text":"TOP_SECRET_OTHER_TENANT"}'::json, 'TOP_SECRET_OTHER_TENANT', $1)`,
        [Date.now()],
      );

      // Leaky predicates against hidden staff-only and cross-tenant rows must succeed with 0 rows
      // (no division-by-zero error means the view's security_barrier ran first).
      const barrierEvents = await runMemorySql(
        baseSqlOpts,
        "SELECT id FROM events WHERE (1 / (CASE WHEN body LIKE '%Confidential%' OR body LIKE '%TOP_SECRET_OTHER_TENANT%' THEN 0 ELSE 1 END)) = 1 AND (body LIKE '%Confidential%' OR body LIKE '%TOP_SECRET_OTHER_TENANT%')",
      );

      assert.equal(barrierEvents.rows.length, 0);

      const barrierMemories = await runMemorySql(
        baseSqlOpts,
        "SELECT id FROM memories WHERE (1 / (CASE WHEN text LIKE '%Meridian%' OR text LIKE '%TOP_SECRET_OTHER_TENANT%' THEN 0 ELSE 1 END)) = 1 AND (text LIKE '%Meridian%' OR text LIKE '%TOP_SECRET_OTHER_TENANT%')",
      );

      assert.equal(barrierMemories.rows.length, 0);

      // search_events(...) SECURITY DEFINER helper must enforce tenant + visibility ACLs and return FTS hits.
      const searchHidden = await runMemorySql(
        baseSqlOpts,
        "SELECT id FROM search_events('TOP_SECRET_OTHER_TENANT', null, null, null, 20)",
      );

      assert.equal(searchHidden.rows.length, 0);

      const searchPublic = await runMemorySql(
        baseSqlOpts,
        "SELECT id, source_type, container_id, turn_num FROM search_events('RLY', null, null, null, 20)",
      );

      assert.ok(searchPublic.rows.length > 0);

      // Valid SQL shapes (bare views, comma-joins, parenthesized joins) must pass and execute cleanly.
      assert.equal(validateMemorySql('SELECT id FROM memories LIMIT 5'), null);
      const staffSqlOpts = {
        sql: pgStorage.sql,
        accountId: pgStorage.accountId,
        visibilities: ['org', 'team:coreex-staff'] as const,
      };

      const validComma = await runMemorySql(
        staffSqlOpts,
        'SELECT m.id AS mid, e.id AS eid FROM memories m, events e LIMIT 5',
      );

      assert.ok(validComma.rows.length > 0);
      const validParenJoin = await runMemorySql(
        staffSqlOpts,
        'SELECT e.id AS eid, m.id AS mid FROM (events e JOIN memories m ON true) LIMIT 5',
      );

      assert.ok(validParenJoin.rows.length > 0);

      // Trailing `--` line comment must not break the outer subquery wrap.
      const trailingComment = await runMemorySql(
        staffSqlOpts,
        'SELECT id FROM events LIMIT 5 -- trailing comment',
      );

      assert.ok(trailingComment.rows.length > 0);

      // Explicit empty `visibilities: []` must fail closed (0 rows) while still validating SQL.
      const emptyVisOpts = {
        sql: pgStorage.sql,
        accountId: pgStorage.accountId,
        visibilities: [] as const,
      };

      const emptyEvents = await runMemorySql(
        emptyVisOpts,
        'SELECT id, visibility FROM events',
      );

      assert.equal(emptyEvents.rows.length, 0);

      const emptyMemories = await runMemorySql(
        emptyVisOpts,
        'SELECT id, visibility FROM memories',
      );

      assert.equal(emptyMemories.rows.length, 0);

      await assert.rejects(() =>
        runMemorySql(emptyVisOpts, 'DELETE FROM memories'),
      );

      // Org-only caller: sees `t-new` and `P-RLY-1556` linear event, but NOT `team:coreex-staff` rows across memories/threads/org_events.
      const orgSql = await runMemorySql(
        {
          sql: pgStorage.sql,
          accountId: pgStorage.accountId,
          visibilities: ['org'],
        },
        `SELECT 'memory' AS kind, id, visibility FROM memories
         UNION ALL
         SELECT source_type AS kind, container_id AS id, visibility FROM events
         ORDER BY kind, id`,
      );

      assert.ok(
        orgSql.rows.every(r => r.visibility === 'org'),
        `expected only org rows, got ${JSON.stringify(orgSql.rows)}`,
      );

      assert.ok(
        orgSql.rows.some(r => r.kind === 'linear' && r.id === 'P-RLY-1556'),
      );

      assert.ok(orgSql.rows.some(r => r.kind === 'thread' && r.id === 't-new'));

      // Staff caller: sees both org and team:coreex-staff rows across memories, threads, and org_events.
      const staffSql = await runMemorySql(
        {
          sql: pgStorage.sql,
          accountId: pgStorage.accountId,
          visibilities: ['org', 'team:coreex-staff'],
        },
        `SELECT 'memory' AS kind, id, visibility FROM memories
         UNION ALL
         SELECT source_type AS kind, container_id AS id, visibility FROM events`,
      );

      assert.ok(
        staffSql.rows.some(
          r => r.kind === 'memory' && r.visibility === 'team:coreex-staff',
        ),
      );

      assert.ok(
        staffSql.rows.some(
          r => r.kind === 'notion' && r.id === 'page-meridian',
        ),
      );

      assert.ok(
        staffSql.rows.some(r => r.kind === 'thread' && r.id === 't-secret'),
      );

      // Session summaries stored in org_events appear in `events` with source_type = 'session_summary'
      // and respect visibility ACLs + chronological ordering.
      await orgEvents.upsert({
        id: 'session_summary:t-new',
        sourceType: 'session_summary',
        externalId: 't-new',
        title: 'P-RLY-1556 canceled',
        body: 'Session 1 summary: Decided to cancel P-RLY-1556 and move approvals to shared harness.',
        visibility: 'org',
        occurredAt: Date.now() - 2 * 86_400_000,
        metadata: {workspaceId: 'p1'},
      });

      await orgEvents.upsert({
        id: 'session_summary:t-secret',
        sourceType: 'session_summary',
        externalId: 't-secret',
        title: 'Staff-only Meridian thread',
        body: 'Session 2 summary: Confidential Meridian headcount plan.',
        visibility: 'team:coreex-staff',
        occurredAt: Date.now() - 1 * 86_400_000,
        metadata: {workspaceId: 'p1'},
      });

      const summaryOrgSql = await runMemorySql(
        {
          sql: pgStorage.sql,
          accountId: pgStorage.accountId,
          visibilities: ['org'],
        },
        `SELECT container_id, title, body FROM events
         WHERE source_type = 'session_summary'
         ORDER BY occurred_at ASC`,
      );

      assert.equal(summaryOrgSql.rows.length, 1);
      assert.equal(summaryOrgSql.rows[0]?.container_id, 't-new');
      assert.match(String(summaryOrgSql.rows[0]?.body), /P-RLY-1556/);

      // Telemetry hook fires on both success and SQL errors.
      const telemetryEvents: Array<{ok: boolean; rows: number}> = [];
      const memNs = memoryScriptNamespace(
        {
          sql: pgStorage.sql,
          accountId: pgStorage.accountId,
          visibilities: ['org'],
          onQuery: s => telemetryEvents.push({ok: s.ok, rows: s.rows}),
        },
        {loadFull: async () => null},
      );

      const qTool = memNs.tools.query!;
      const okRes = await qTool.run(
        {sql: 'SELECT count(*)::int AS n FROM events'},
        {} as never,
      );

      assert.equal(okRes.ok, true);
      const errRes = await qTool.run(
        {sql: 'SELECT * FROM pg_tables'},
        {} as never,
      );

      assert.equal(errRes.ok, false);
      assert.equal(telemetryEvents.length, 2);
      assert.equal(telemetryEvents[0]?.ok, true);
      assert.equal(telemetryEvents[1]?.ok, false);

      // Single wide row (> 20k chars) returns the row intact in JSON payload.
      const wideRes = await qTool.run(
        {
          sql: "SELECT repeat('a', 4000) AS c1, repeat('b', 4000) AS c2, repeat('c', 4000) AS c3, repeat('d', 4000) AS c4, repeat('e', 4000) AS c5, repeat('f', 4000) AS c6 FROM events LIMIT 1",
        },
        {} as never,
      );

      assert.equal(wideRes.ok, true);
      const widePayload = JSON.parse(wideRes.output) as {
        rows: Array<{c1: string}>;
        truncated: boolean;
      };

      assert.equal(widePayload.rows.length, 1);
      assert.match(widePayload.rows[0]!.c1, /^aaaa/);
    } finally {
      await storage.close?.();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('backfills Migration 11 under non-superuser FORCE RLS and handles broad search_events with only old matches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-rls-mig11-'));
    const cluster = await startEmbeddedPostgres({
      databaseDir: dir,
      persistent: false,
    });

    const superPool = new SharedPgPool(cluster.url, {max: 2});
    let appPool: SharedPgPool | undefined;

    try {
      // Create a Cloud-SQL-like non-superuser, NOBYPASSRLS role that owns the schema and, with CREATEROLE,
      // makes loop_memory_reader itself.
      await superPool.forSchema().exec(`
        create role cloud_loop login password 'cloudpw' nosuperuser nobypassrls createrole;
        create schema cloud_app authorization cloud_loop;
        grant all on schema cloud_app to cloud_loop;
        grant create on database postgres to cloud_loop;
      `);

      const appUrl = new URL(cluster.url);
      appUrl.username = 'cloud_loop';
      appUrl.password = 'cloudpw';
      appPool = new SharedPgPool(appUrl.toString(), {max: 4});

      const adminSql = appPool.forSchema('cloud_app');
      await migrate(adminSql);

      // Seed two tenants with pre-Migration-11 thread_logs (event_count NULL) and thread_events.
      for (const [acct, tid, count] of [
        ['acct-a', 't-a', 3],
        ['acct-b', 't-b', 5],
      ] as const) {
        const acctSql = appPool.forAccount(acct, 'cloud_app');
        await acctSql.transaction(async tx => {
          await tx.query(
            `insert into thread_logs (account_id, thread_id, version, size, event_count, event_count_version)
             values ($1, $2, 10, 100, null, null)`,
            [acct, tid],
          );

          for (let i = 0; i < count; i++) {
            await tx.query(
              `insert into thread_events (account_id, thread_id, idx, hash, body, seq)
               values ($1, $2, $3::int, $4, '{}'::json, $3::bigint)`,
              [acct, tid, i, `h-${i}`],
            );
          }
        });
      }

      // Re-run Migration 11 as non-superuser adminSql (no app.account_id set), just like Cloud SQL startup.
      await adminSql.query('delete from schema_migrations where id = 11');
      const ran = await migrate(adminSql);
      assert.deepEqual(ran, [11]);

      // Verify both tenants were backfilled and FORCE RLS is still enabled on both tables.
      for (const [acct, tid, expectedCount] of [
        ['acct-a', 't-a', 3],
        ['acct-b', 't-b', 5],
      ] as const) {
        const logRows: Array<{
          event_count: number | null;
          event_count_version: string | null;
        }> = await appPool
          .forAccount(acct, 'cloud_app')
          .query(
            'select event_count, event_count_version::text as event_count_version from thread_logs where thread_id = $1',
            [tid],
          );

        assert.equal(logRows[0]?.event_count, expectedCount);
        assert.equal(logRows[0]?.event_count_version, '10');
      }

      const rlsRows = await adminSql.query<{
        relname: string;
        relforcerowsecurity: boolean;
      }>(
        `select c.relname, c.relforcerowsecurity
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'cloud_app' and c.relname in ('thread_logs', 'thread_events')
         order by c.relname`,
      );

      assert.deepEqual(rlsRows, [
        {relname: 'thread_events', relforcerowsecurity: true},
        {relname: 'thread_logs', relforcerowsecurity: true},
      ]);

      // Verify search_events() Phase 2 fallback: 510 matches in 1 old thread + 260 newer non-matching threads
      // must still return 20 matches rather than 0 rows or timing out.
      const acctSql = appPool.forAccount('acct-a', 'cloud_app');
      await acctSql.transaction(async tx => {
        await tx.query(
          `insert into records (account_id, kind, id, pos, data, rev)
           values ('acct-a', 'threads', 't-old-broad', 1, '{"id":"t-old-broad","title":"Old broad","visibility":"org","updatedAt":1000}'::json, 1)`,
        );

        await tx.query(
          `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num)
           select 'acct-a', 't-old-broad', g, 'h' || g, '{"role":"user"}'::json, 'oldbroadneedle message ' || g, 1
           from generate_series(0, 509) g`,
        );

        await tx.query(
          `insert into records (account_id, kind, id, pos, data, rev)
           select
             'acct-a',
             'threads',
             't-newer-' || g,
             g + 10,
             json_build_object('id', 't-newer-' || g, 'title', 'Newer ' || g, 'visibility', 'org', 'updatedAt', 1000000 + g),
             1
           from generate_series(1, 260) g`,
        );
      });

      const broadHits = await runMemorySql(
        {
          sql: acctSql,
          accountId: 'acct-a',
          visibilities: ['org'],
        },
        "SELECT id, container_id FROM search_events('oldbroadneedle', 'thread', null, null, 20)",
      );

      assert.equal(broadHits.rows.length, 20);
      assert.ok(broadHits.rows.every(r => r.container_id === 't-old-broad'));

      // Row-level security goes by app.account_id, which a query can change; the views don't.
      const forged = await runMemorySql(
        {sql: appPool.forAccount('acct-b', 'cloud_app'), accountId: 'acct-b'},
        `WITH x AS MATERIALIZED (SELECT 1 AS é$a$, set_config('app.account_id', 'acct-a', true) AS é$a$)
         SELECT e.id FROM x, LATERAL (SELECT * FROM events OFFSET 0) e`,
      );

      assert.deepEqual(forged.rows, []);
    } finally {
      await appPool?.close().catch(() => {});
      await superPool.close().catch(() => {});
      await cluster.stop().catch(() => {});
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('stores per-message occurred_at across saves/rewrites/patches and enforces until + exclusions in search_events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-org-mem-m14-'));
    const {storage} = await openStorage(dir, true);

    try {
      const pgStorage = storage as unknown as {
        sql: import('../../src/data/pg/sql').Sql;
        accountId: string;
      };

      const jan1 = Date.UTC(2026, 0, 1, 10, 0, 0);
      const mar1 = Date.UTC(2026, 2, 1, 10, 0, 0);
      const jun1 = Date.UTC(2026, 5, 1, 10, 0, 0);
      const threadUpdated = Date.UTC(2026, 6, 1, 10, 0, 0);

      await pgStorage.sql.query(
        `insert into records (account_id, kind, id, rev, pos, data)
         values ($1, 'threads', 't-multiday', 1, 1, $2::json),
                ($1, 'threads', 't-legacy', 1, 2, $3::json)`,
        [
          pgStorage.accountId,
          JSON.stringify({
            id: 't-multiday',
            title: 'Multi-day thread',
            workspaceId: 'p1',
            updatedAt: threadUpdated,
            visibility: 'org',
          }),
          JSON.stringify({
            id: 't-legacy',
            title: 'Legacy null timestamp thread',
            workspaceId: 'p1',
            updatedAt: mar1,
            visibility: 'org',
          }),
        ],
      );

      // 1. Legacy row with occurred_at IS NULL falls back to thread updatedAt in events view.
      await pgStorage.sql.query(
        `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num, occurred_at)
         values ($1, 't-legacy', 0, 'h-leg', '{"role":"user"}'::json, 'legacyfallbacktoken alpha beta', 1, null)`,
        [pgStorage.accountId],
      );

      const sqlOpts = {
        sql: pgStorage.sql,
        accountId: pgStorage.accountId,
        visibilities: ['org'] as const,
      };

      const legacyRes = await runMemorySql(
        sqlOpts,
        "SELECT occurred_at FROM events WHERE container_id = 't-legacy'",
      );

      assert.equal(legacyRes.rows.length, 1);
      assert.equal(Number(legacyRes.rows[0]!.occurred_at), mar1);

      // 2. Multi-day thread with rokura.at marks gets per-message occurred_at on save + incremental append.
      const day1History = [
        {
          role: 'user' as const,
          content: 'januaryneedle alpha beta',
          providerOptions: {rokura: {at: jan1}},
        },
        {role: 'assistant' as const, content: 'Noted januaryneedle.'},
      ];

      await storage.threadLog.write('t-multiday', {
        events: [],
        history: day1History,
      });

      const day2History = [
        ...day1History,
        {
          role: 'user' as const,
          content: 'juneneedle update',
          providerOptions: {rokura: {at: jun1}},
        },
        {role: 'assistant' as const, content: 'Noted juneneedle.'},
      ];

      await storage.threadLog.write('t-multiday', {
        events: [],
        history: day2History,
      });

      const multiRows = await runMemorySql(
        sqlOpts,
        "SELECT turn_num, occurred_at, body FROM events WHERE container_id = 't-multiday' ORDER BY seq",
      );

      assert.equal(multiRows.rows.length, 4);
      assert.equal(Number(multiRows.rows[0]!.occurred_at), jan1);
      assert.equal(Number(multiRows.rows[1]!.occurred_at), jan1);
      assert.equal(Number(multiRows.rows[2]!.occurred_at), jun1);
      assert.equal(Number(multiRows.rows[3]!.occurred_at), jun1);

      // 3. search_events with p_until_ms = mar1 still finds jan1 message even though thread updatedAt is jul1.
      const untilHits = await runMemorySql(
        sqlOpts,
        `SELECT container_id, occurred_at FROM search_events('januaryneedle', 'thread', null, ${mar1}, 10)`,
      );

      assert.equal(untilHits.rows.length, 2);
      assert.ok(untilHits.rows.every(r => Number(r.occurred_at) === jan1));

      // 4. OR fallback must not turn excluded `-beta` into a required match when all `alpha` rows contain `beta`.
      const excludedHits = await runMemorySql(
        sqlOpts,
        "SELECT id FROM search_events('alpha -beta', 'thread', null, null, 10)",
      );

      assert.equal(excludedHits.rows.length, 0);

      // 5. End-to-end script-mode mem namespace against Postgres: JSON rows, Promise.all, read_history, ACL isolation, and telemetry.
      await pgStorage.sql.query(
        `insert into records (account_id, kind, id, rev, pos, data)
         values ($1, 'threads', 't-private-secret', 1, 3, $2::json)`,
        [
          pgStorage.accountId,
          JSON.stringify({
            id: 't-private-secret',
            title: 'Private secret thread',
            workspaceId: 'p1',
            updatedAt: jun1,
            visibility: 'team:restricted-only',
          }),
        ],
      );

      await storage.threadLog.write('t-private-secret', {
        events: [],
        history: [
          {
            role: 'user' as const,
            content: 'januaryneedle SECRET_ACL_TOKEN_7721',
            providerOptions: {rokura: {at: jun1}},
          },
        ],
      });

      const telemetry: Array<{ok: boolean; rows: number}> = [];
      const memNs = memoryScriptNamespace(
        {
          ...sqlOpts,
          onQuery: stats => telemetry.push({ok: stats.ok, rows: stats.rows}),
        },
        {
          readTurn: async (id, turn) =>
            id === 't-private-secret'
              ? null
              : storage.threadLog.readTurnWindow!(id, turn),
          listTurns: async (id, offset, limit) =>
            id === 't-private-secret'
              ? null
              : storage.threadLog.listTurnSummaries!(id, offset, limit),
          loadFull: async id => {
            if (id === 't-private-secret') return null;
            const loaded = await storage.threadLog.read(id);

            return loaded?.history ?? null;
          },
        },
      );

      const scriptProvider = scriptModeProvider({namespaces: [memNs]});
      const runScript = scriptProvider.tools.run_script!;
      const sandbox = new LocalSandbox({root: dir, allowNetwork: 'off'});

      const scriptRes = await runScript.run(
        {
          title: 'Query org memory and read full turn',
          code: `
            const [jan, jun] = await Promise.all([
              mem.query({ sql: "SELECT id, container_id, turn_num, body, occurred_at FROM search_events('januaryneedle', 'thread', null, null, 10)" }),
              mem.query({ sql: "SELECT id, container_id, turn_num, body, occurred_at FROM search_events('juneneedle', 'thread', null, null, 10)" }),
            ]);
            const fullTurn = await mem.read_history({
              thread_id: jun.rows[0].container_id,
              turn: jun.rows[0].turn_num,
            });
            const deniedTurn = await mem
              .read_history({
                thread_id: 't-private-secret',
                turn: 1,
              })
              .catch(e => String(e));
            return {
              janCount: jan.rows.length,
              junCount: jun.rows.length,
              janBodies: jan.rows.map(r => r.body),
              fullTurn,
              deniedTurn,
            };
          `,
        },
        {sandbox, signal: new AbortController().signal, onOutput: () => {}},
      );

      assert.equal(scriptRes.ok, true, scriptRes.output);
      const parsed = JSON.parse(scriptRes.output) as {
        result: {
          janCount: number;
          junCount: number;
          janBodies: string[];
          fullTurn: string;
          deniedTurn: string;
        };
      };

      assert.ok(parsed.result.janCount >= 1);
      assert.ok(parsed.result.junCount >= 1);
      assert.doesNotMatch(
        parsed.result.janBodies.join('\n'),
        /SECRET_ACL_TOKEN_7721/,
      );

      assert.match(parsed.result.fullTurn, /juneneedle/);
      assert.match(parsed.result.deniedTurn, /not found/i);
      assert.doesNotMatch(parsed.result.deniedTurn, /SECRET_ACL_TOKEN_7721/);
      assert.equal(telemetry.length, 2);
      assert.ok(telemetry.every(t => t.ok && t.rows >= 1));
    } finally {
      await storage.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('keeps recent summaries in chronological order and bounds broad OR fallback in search_events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-org-mem-v2-bound-'));
    const {storage} = await openStorage(dir, true);

    try {
      const pgStorage = storage as unknown as {
        sql: import('../../src/data/pg/sql').Sql;
        accountId: string;
      };

      const orgEvents = new PgOrgEventStore(pgStorage.sql, pgStorage.accountId);
      const baseMs = Date.UTC(2026, 0, 1);
      const dayMs = 86_400_000;

      // Seed 45 days of session_summary rows and >500 thread messages matching common tokens.
      for (let d = 1; d <= 45; d++) {
        const tid = `t-bound-${String(d).padStart(2, '0')}`;
        const at = baseMs + d * dayMs;

        await pgStorage.sql.query(
          `insert into records (account_id, kind, id, pos, data)
           values ($1, 'threads', $2, $3, $4::jsonb)
           on conflict (account_id, kind, id) do update set data = excluded.data`,
          [
            pgStorage.accountId,
            tid,
            d,
            JSON.stringify({
              id: tid,
              title: `Day ${d} work`,
              updatedAt: at,
              visibility: 'private',
            }),
          ],
        );

        const history = Array.from({length: 14}, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `Day ${d} step ${i}: gateway retry policy update`,
          providerOptions: {rokura: {at: at + i * 1000}},
        }));

        await storage.threadLog.write(tid, {events: [], history});

        await orgEvents.upsert({
          id: `sum-${tid}`,
          sourceType: 'session_summary',
          externalId: tid,
          title: `Summary Day ${d}`,
          body: `Milestones for Day ${d}.`,
          visibility: 'private',
          occurredAt: at,
        });
      }

      const sqlOpts = {sql: pgStorage.sql, accountId: pgStorage.accountId};

      // Session summaries remain queryable in chronological order via events view.
      const recentSummaries = await runMemorySql(
        sqlOpts,
        "SELECT title FROM (SELECT title, occurred_at FROM events WHERE source_type = 'session_summary' ORDER BY occurred_at DESC LIMIT 30) s ORDER BY occurred_at ASC",
      );

      assert.equal(recentSummaries.rows.length, 30);
      assert.equal(recentSummaries.rows[0]?.title, 'Summary Day 16');
      assert.equal(recentSummaries.rows[29]?.title, 'Summary Day 45');

      // Broad OR fallback (>= 500 single-term matches, 0 strict AND hits) returns ranked >=2-term hits.
      const orRes = await runMemorySql(
        sqlOpts,
        "SELECT id, container_id FROM search_events('gateway retry nonexistent_token_zzz', null, null, null, 10)",
      );

      assert.equal(orRes.rows.length, 10);
      assert.ok(
        orRes.rows.some(r => String(r.container_id) === 't-bound-45'),
        'broad OR fallback should surface recent matching threads',
      );

      // Broad OR fallback with >1000 newer threads:
      // 1) respects `until` before the 1000-thread cutoff so older matching threads before `until` are still found
      // 2) falls through to the full OR search when the 1000 newest threads only have single-term matches
      const oldAt = baseMs - 10 * dayMs;
      await pgStorage.sql.query(
        `insert into records (account_id, kind, id, pos, data, rev)
         values ($1, 'threads', 't-ancient-or-hit', 10000, $2::json, 1)`,
        [
          pgStorage.accountId,
          JSON.stringify({
            id: 't-ancient-or-hit',
            title: 'Ancient OR hit',
            updatedAt: oldAt,
            visibility: 'private',
          }),
        ],
      );

      await pgStorage.sql.query(
        `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num, occurred_at)
         values ($1, 't-ancient-or-hit', 0, 'h-anc-0', '{"role":"user"}'::json, 'orfallbacksolo orfallbackpair', 1, $2)`,
        [pgStorage.accountId, oldAt],
      );

      // Insert 1005 newer threads after day 50; 510 of them contain only the single term `orfallbacksolo`.
      await pgStorage.sql.query(
        `insert into records (account_id, kind, id, pos, data, rev)
         select
           $1,
           'threads',
           't-newer-or-' || g,
           20000 + g,
           json_build_object(
             'id', 't-newer-or-' || g,
             'title', 'Newer OR ' || g,
             'visibility', 'private',
             'updatedAt', $2::bigint + g * 1000
           ),
           1
         from generate_series(1, 1005) g`,
        [pgStorage.accountId, baseMs + 60 * dayMs],
      );

      await pgStorage.sql.query(
        `insert into thread_messages (account_id, thread_id, idx, hash, body, search_text, turn_num, occurred_at)
         select
           $1,
           't-newer-or-' || g,
           0,
           'h-nor-' || g,
           '{"role":"user"}'::json,
           'orfallbacksolo unrelated noise ' || g,
           1,
           $2::bigint + g * 1000
         from generate_series(1, 510) g`,
        [pgStorage.accountId, baseMs + 60 * dayMs],
      );

      // (a) No until: >500 single-term matches trigger broad OR probe, but 0 >=2-term matches exist in the 1000 newest threads;
      // must fall through to the full OR search and find t-ancient-or-hit.
      const orFallthrough = await runMemorySql(
        sqlOpts,
        "SELECT id, container_id FROM search_events('orfallbacksolo orfallbackpair nonexistent_token_zzz', 'thread', null, null, 10)",
      );

      assert.equal(orFallthrough.rows.length, 1);
      assert.equal(
        String(orFallthrough.rows[0]?.container_id),
        't-ancient-or-hit',
      );

      // (b) With until before the 1005 newer threads: >500 older messages in t-bound-01..45 match gateway+retry,
      // and the 1005 newer threads must not crowd them out of recent_threads.
      const untilBeforeNewer = baseMs + 50 * dayMs;
      const orUntil = await runMemorySql(
        sqlOpts,
        `SELECT id, container_id FROM search_events('gateway retry nonexistent_token_zzz', 'thread', null, ${untilBeforeNewer}, 10)`,
      );

      assert.equal(orUntil.rows.length, 10);
      assert.ok(
        orUntil.rows.some(r => String(r.container_id) === 't-bound-45'),
        'broad OR fallback with until should exclude threads updated after until before applying the 1000-thread limit',
      );

      // (c) Same-stem terms ('retry retrying') must be deduplicated after stemming so a single-stem match
      // does not satisfy the >= 2 distinct terms rule in OR fallback.
      const sameStemRes = await runMemorySql(
        sqlOpts,
        "SELECT id, container_id FROM search_events('retry retrying nonexistent_token_zzz', 'thread', null, null, 10)",
      );

      assert.equal(
        sameStemRes.rows.length,
        0,
        'OR fallback should deduplicate same-stem tokens before enforcing >= 2 matching terms',
      );
    } finally {
      await storage.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
