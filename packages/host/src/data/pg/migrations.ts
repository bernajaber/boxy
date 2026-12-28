import {createHash} from 'node:crypto';

import {sanitizePgJson} from './pg-helpers';
import type {Sql} from './sql';

interface Migration {
  id: number;
  name: string;
  sql?: string;
  before?: (tx: Sql) => Promise<void>;
}

interface JsonScrubTarget {
  name: string;
  jsonCol: 'body' | 'data' | 'entry' | 'metadata';
  pkCols: readonly string[];
  hasHash: boolean;
}

const THREAD_EVENTS_TARGET: JsonScrubTarget = {
  name: 'thread_events',
  jsonCol: 'body',
  pkCols: ['account_id', 'thread_id', 'idx'],
  hasHash: true,
};

/**
 * Tables scrubbed in migration 17. `thread_events` is already scrubbed by migration 15 before its partial indexes
 * are built (which reject new `\u0000` inserts thereafter), so it does not need a second scan here.
 */
const REMAINING_NUL_TARGETS: readonly JsonScrubTarget[] = [
  {
    name: 'thread_messages',
    jsonCol: 'body',
    pkCols: ['account_id', 'thread_id', 'idx'],
    hasHash: true,
  },
  {
    name: 'thread_journal',
    jsonCol: 'body',
    pkCols: ['account_id', 'thread_id', 'idx'],
    hasHash: false,
  },
  {
    name: 'records',
    jsonCol: 'data',
    pkCols: ['account_id', 'kind', 'id'],
    hasHash: false,
  },
  {
    name: 'memories',
    jsonCol: 'data',
    pkCols: ['account_id', 'id'],
    hasHash: false,
  },
];

const SURROGATE_SCRUB_TARGETS: readonly JsonScrubTarget[] = [
  ...REMAINING_NUL_TARGETS,
  {
    name: 'memory_proposals',
    jsonCol: 'data',
    pkCols: ['account_id', 'id'],
    hasHash: false,
  },
  {
    name: 'log_entries',
    jsonCol: 'entry',
    pkCols: ['account_id', 'stream', 'seq'],
    hasHash: false,
  },
  {
    name: 'org_events',
    jsonCol: 'metadata',
    pkCols: ['account_id', 'id'],
    hasHash: false,
  },
  {
    name: 'scratchpad_entries',
    jsonCol: 'data',
    pkCols: ['account_id', 'id'],
    hasHash: false,
  },
];

const SCRUB_BATCH = 500;

/**
 * Scrubs legacy `\u0000` and/or unpaired UTF-16 surrogate escapes from JSON columns in bounded batches before
 * Postgres evaluates `->>`, `#>`, or `::jsonb` (e.g. partial index builds, thread recovery, or `memory_api` views).
 * Runs inside the caller's migration transaction so temporarily relaxing FORCE RLS is invisible to other sessions
 * and rolls back automatically on error.
 */
async function scrubJsonBodies(
  tx: Sql,
  targets: readonly JsonScrubTarget[],
  mode: 'nul' | 'unsafe' = 'nul',
): Promise<void> {
  for (const {name} of targets) {
    await tx.exec(`alter table ${name} no force row level security`);
  }

  for (const {name, jsonCol, pkCols, hasHash} of targets) {
    const pkList = pkCols.join(', ');
    let cursor: (string | number)[] | null = null;

    for (;;) {
      const params: (string | number)[] =
        mode === 'unsafe' ? ['\\u0000', '\\ud', '\\uD'] : ['\\u0000'];

      const matchClause =
        mode === 'unsafe'
          ? `(strpos(${jsonCol}::text, $1) > 0 or strpos(${jsonCol}::text, $2) > 0 or strpos(${jsonCol}::text, $3) > 0)`
          : `strpos(${jsonCol}::text, $1) > 0`;

      let cursorClause = '';

      if (cursor) {
        const placeholders = cursor.map(v => {
          params.push(v);

          return `$${params.length}`;
        });

        cursorClause = `and (${pkList}) > (${placeholders.join(', ')})`;
      }

      const rows = await tx.query<Record<string, string | number>>(
        `select ${pkList}, ${jsonCol}::text as raw_json
         from ${name}
         where ${matchClause}
           ${cursorClause}
         order by ${pkList}
         limit ${SCRUB_BATCH}`,
        params,
      );

      if (rows.length === 0) break;

      for (const row of rows) {
        const raw = String(row.raw_json);
        const cleaned = sanitizePgJson(raw);
        if (cleaned === raw) continue;

        const pkValues = pkCols.map(c => row[c]!);

        if (hasHash) {
          const hash = createHash('sha1').update(cleaned).digest('base64');
          const where = pkCols.map((c, i) => `${c} = $${i + 3}`).join(' and ');
          await tx.query(
            `update ${name} set ${jsonCol} = $1::json, hash = $2 where ${where}`,
            [cleaned, hash, ...pkValues],
          );
        } else {
          const where = pkCols.map((c, i) => `${c} = $${i + 2}`).join(' and ');
          await tx.query(
            `update ${name} set ${jsonCol} = $1::json where ${where}`,
            [cleaned, ...pkValues],
          );
        }
      }

      if (rows.length < SCRUB_BATCH) break;
      const last = rows[rows.length - 1]!;
      cursor = pkCols.map(c => last[c]!);
    }
  }

  for (const {name} of targets) {
    await tx.exec(`alter table ${name} force row level security`);
  }
}

/**
 * The schema, as numbered plain-SQL steps run once each, in order, each in its own transaction. They're written for
 * both local Postgres and Cloud SQL, so they use nothing either lacks. Add, never edit: a new column comes in a new step before
 * anything stops writing the old one, and a column is only dropped a release after nothing reads it, so an older server
 * still runs against a newer schema and a deploy can be rolled back.
 *
 * JSON is kept as `json`, not `jsonb`, so what's read back is exactly what was written, key order included.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: 'storage',
    sql: `
      create sequence versions;

      -- Records (projects, threads, what's open, host bindings): one row per record, in its collection's order.
      create table records (
        kind text not null,
        id text not null,
        account_id text,
        rev bigint,
        pos bigint not null,
        data json not null,
        updated_at timestamptz not null default now(),
        primary key (kind, id)
      );
      create index records_order on records (kind, pos);

      -- Whole documents by name, such as settings.json.
      create table documents (
        name text primary key,
        body text not null,
        version bigint not null,
        updated_at timestamptz not null default now()
      );

      -- Append-only logs by stream, such as usage/2026-11.jsonl.
      create table log_entries (
        stream text not null,
        seq bigserial,
        entry json not null,
        primary key (stream, seq)
      );

      -- Threads' conversations. A thread's history messages and events are rows by position, so the end of a turn
      -- rewrites only what changed: usually the last few rows.
      create table thread_logs (
        thread_id text primary key,
        version bigint not null,
        journal_version bigint not null default 0,
        size bigint not null default 0
      );
      create table thread_messages (
        thread_id text not null,
        idx integer not null,
        hash text not null,
        body json not null,
        primary key (thread_id, idx)
      );
      create table thread_events (
        thread_id text not null,
        idx integer not null,
        seq bigint,
        hash text not null,
        body json not null,
        primary key (thread_id, idx)
      );
      create table thread_journal (
        thread_id text not null,
        idx bigserial,
        body json not null,
        primary key (thread_id, idx)
      );

      -- Facts about this database itself, e.g. whether it holds the newest copy of the data.
      create table meta (
        key text primary key,
        value json not null
      );
    `,
  },
  {
    id: 2,
    name: 'leases_and_versions',
    sql: `
      -- Expiring thread leases: only the host holding an unexpired lease runs turns for a thread.
      create table thread_leases (
        thread_id text primary key,
        owner text not null,
        expires_at bigint not null
      );

      -- Monotonic epoch for change-feed cursors across restarts / replicas.
      create sequence change_epochs;

      -- Per-collection version counter bumped on every record write so another host can detect changes cheaply.
      create table collection_versions (
        kind text primary key,
        version bigint not null
      );
    `,
  },
  {
    id: 3,
    name: 'shared_tenant_tables',
    sql: `
      -- Scope all storage tables by account_id (default 'local' for single-user local Postgres) so cloud accounts share one
      -- schema and one Postgres connection pool with Row-Level Security enforcing tenant isolation.

      update records set account_id = 'local' where account_id is null or account_id = '';
      alter table records alter column account_id set default 'local';
      alter table records alter column account_id set not null;
      alter table records drop constraint records_pkey;
      alter table records add primary key (account_id, kind, id);
      drop index if exists records_order;
      create index records_order on records (account_id, kind, pos);

      alter table documents add column account_id text not null default 'local';
      alter table documents drop constraint documents_pkey;
      alter table documents add primary key (account_id, name);

      alter table log_entries add column account_id text not null default 'local';
      alter table log_entries drop constraint log_entries_pkey;
      alter table log_entries add primary key (account_id, stream, seq);

      alter table thread_logs add column account_id text not null default 'local';
      alter table thread_logs drop constraint thread_logs_pkey;
      alter table thread_logs add primary key (account_id, thread_id);

      alter table thread_messages add column account_id text not null default 'local';
      alter table thread_messages drop constraint thread_messages_pkey;
      alter table thread_messages add primary key (account_id, thread_id, idx);

      alter table thread_events add column account_id text not null default 'local';
      alter table thread_events drop constraint thread_events_pkey;
      alter table thread_events add primary key (account_id, thread_id, idx);

      alter table thread_journal add column account_id text not null default 'local';
      alter table thread_journal drop constraint thread_journal_pkey;
      alter table thread_journal add primary key (account_id, thread_id, idx);

      alter table meta add column account_id text not null default 'local';
      alter table meta drop constraint meta_pkey;
      alter table meta add primary key (account_id, key);

      alter table thread_leases add column account_id text not null default 'local';
      alter table thread_leases drop constraint thread_leases_pkey;
      alter table thread_leases add primary key (account_id, thread_id);

      alter table collection_versions add column account_id text not null default 'local';
      alter table collection_versions drop constraint collection_versions_pkey;
      alter table collection_versions add primary key (account_id, kind);

      -- Deleted record tombstones so incremental sync does not resurrect threads or projects deleted on another device.
      create table sync_tombstones (
        account_id text not null default 'local',
        kind text not null,
        id text not null,
        deleted_at bigint not null,
        primary key (account_id, kind, id)
      );

      -- Row-Level Security: fail-closed unless the transaction sets app.account_id via set_config(..., true).
      alter table records enable row level security;
      alter table records force row level security;
      create policy tenant_isolation on records
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table documents enable row level security;
      alter table documents force row level security;
      create policy tenant_isolation on documents
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table log_entries enable row level security;
      alter table log_entries force row level security;
      create policy tenant_isolation on log_entries
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_logs enable row level security;
      alter table thread_logs force row level security;
      create policy tenant_isolation on thread_logs
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_messages enable row level security;
      alter table thread_messages force row level security;
      create policy tenant_isolation on thread_messages
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_events enable row level security;
      alter table thread_events force row level security;
      create policy tenant_isolation on thread_events
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_journal enable row level security;
      alter table thread_journal force row level security;
      create policy tenant_isolation on thread_journal
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table meta enable row level security;
      alter table meta force row level security;
      create policy tenant_isolation on meta
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_leases enable row level security;
      alter table thread_leases force row level security;
      create policy tenant_isolation on thread_leases
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table collection_versions enable row level security;
      alter table collection_versions force row level security;
      create policy tenant_isolation on collection_versions
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table sync_tombstones enable row level security;
      alter table sync_tombstones force row level security;
      create policy tenant_isolation on sync_tombstones
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));
    `,
  },
  {
    id: 4,
    name: 'performance_indexes',
    sql: `
      -- Covering / lookup indexes for incremental sync, lease expiry sweeps, and event sequence lookups.
      create index if not exists thread_events_acct_thread_seq_idx
        on thread_events (account_id, thread_id, seq)
        where seq is not null;

      create index if not exists sync_tombstones_acct_deleted_idx
        on sync_tombstones (account_id, deleted_at);

      create index if not exists thread_leases_expires_idx
        on thread_leases (expires_at);
    `,
  },
  {
    id: 5,
    name: 'memories_and_thread_search',
    sql: `
      -- Dedicated table for explicit long-term memories (row-level writes + Postgres FTS), replacing whole-blob
      -- documents['memory/memory.json'] rewrites.
      create table if not exists memories (
        account_id text not null default 'local',
        id text not null,
        scope_key text not null,
        topic text not null,
        status text not null,
        pinned boolean not null default false,
        expires bigint,
        updated_at bigint not null,
        data json not null,
        search_text text not null default '',
        search_tsv tsvector generated always as (to_tsvector('english', coalesce(search_text, ''))) stored,
        primary key (account_id, id)
      );
      create index if not exists memories_scope_order_idx
        on memories (account_id, scope_key, pinned desc, updated_at desc);
      create index if not exists memories_search_tsv_idx
        on memories using gin (search_tsv);

      alter table memories enable row level security;
      alter table memories force row level security;
      create policy tenant_isolation on memories
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      -- Pending and recent memory proposals (row-level, RLS-isolated).
      create table if not exists memory_proposals (
        account_id text not null default 'local',
        id text not null,
        scope_key text not null,
        status text not null,
        created_at bigint not null,
        decided_at bigint,
        data json not null,
        primary key (account_id, id)
      );
      create index if not exists memory_proposals_status_idx
        on memory_proposals (account_id, status, created_at desc);

      alter table memory_proposals enable row level security;
      alter table memory_proposals force row level security;
      create policy tenant_isolation on memory_proposals
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      -- Full-text search index over raw thread messages (additive nullable columns so older servers still run).
      alter table thread_messages add column if not exists search_text text;
      alter table thread_messages add column if not exists search_tsv tsvector
        generated always as (to_tsvector('english', coalesce(search_text, ''))) stored;
      create index if not exists thread_messages_search_tsv_idx
        on thread_messages using gin (search_tsv);
    `,
  },
  {
    id: 6,
    name: 'org_memory_v2_and_turn_index',
    sql: `
      -- 1-based user turn number on thread_messages so FTS hits point directly to read_history(thread_id, turn)
      -- and giant-thread reads can fetch a single turn window without loading the entire thread into RAM.
      alter table thread_messages add column if not exists turn_num integer;
      create index if not exists thread_messages_turn_idx
        on thread_messages (account_id, thread_id, turn_num, idx);

      -- Multi-tenant org/team visibility & lightweight provenance on memories (additive, defaults to private).
      alter table memories add column if not exists visibility text not null default 'private';
      alter table memories add column if not exists author_id text;
      alter table memories add column if not exists source_url text;
      alter table memories add column if not exists occurred_at bigint;
      alter table memories add column if not exists superseded_by text;
      create index if not exists memories_visibility_idx
        on memories (account_id, visibility, updated_at desc);

      -- Append-only L2 org event log (Linear, Notion, Slack, GitHub, etc.) with lossless metadata + FTS.
      create table if not exists org_events (
        account_id text not null default 'local',
        id text not null,
        source_type text not null,
        external_id text not null,
        team text,
        visibility text not null default 'org',
        author_id text,
        title text not null default '',
        body text not null default '',
        source_url text,
        occurred_at bigint not null,
        ingested_at bigint not null,
        metadata json not null default '{}',
        search_tsv tsvector generated always as (
          setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
          setweight(to_tsvector('english', coalesce(body, '')), 'B')
        ) stored,
        primary key (account_id, id)
      );
      create unique index if not exists org_events_source_ext_idx
        on org_events (account_id, source_type, external_id);
      create index if not exists org_events_search_tsv_idx
        on org_events using gin (search_tsv);
      create index if not exists org_events_occurred_idx
        on org_events (account_id, occurred_at desc);
      create index if not exists org_events_team_idx
        on org_events (account_id, team, occurred_at desc);

      alter table org_events enable row level security;
      alter table org_events force row level security;
      create policy tenant_isolation on org_events
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));
    `,
  },
  {
    id: 7,
    name: 'memory_sql_views_and_visibility_rls',
    sql: `
      -- Visibility-aware RLS helper: when app.visibilities is unset/empty (single-user desktop or admin writes),
      -- all rows for the tenant remain visible; when set to a comma-separated list (e.g. 'org,team:agent'),
      -- reads are restricted at the database layer.
      drop policy if exists tenant_isolation on memories;
      create policy tenant_isolation on memories
        using (
          account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
        )
        with check (account_id = current_setting('app.account_id', true));

      drop policy if exists tenant_isolation on org_events;
      create policy tenant_isolation on org_events
        using (
          account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
        )
        with check (account_id = current_setting('app.account_id', true));

      -- Permanent read-only SQL views for the agent's query_memory tool (security_invoker so RLS applies,
      -- plus explicit account_id / app.visibilities predicates for defense-in-depth on superuser local PG).
      create or replace view memory_entries_view
      with (security_invoker = true) as
      select
        id,
        scope_key,
        topic,
        coalesce(data->>'text', search_text) as text,
        visibility,
        author_id,
        source_url,
        coalesce(occurred_at, updated_at) as occurred_at,
        to_char(
          to_timestamp(coalesce(occurred_at, updated_at) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        superseded_by,
        updated_at,
        search_tsv
      from memories
      where status = 'active'
        and account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );

      create or replace view memory_events_view
      with (security_invoker = true) as
      select
        (m.thread_id || ':' || m.idx::text) as id,
        'thread'::text as source_type,
        m.thread_id as container_id,
        m.turn_num,
        m.idx as seq,
        coalesce(m.body->>'role', '') as role,
        coalesce(r.data->>'title', '') as title,
        coalesce(m.search_text, '') as body,
        null::text as author_id,
        coalesce(r.data->>'projectId', '') as project_id,
        null::text as team,
        coalesce(r.data->>'visibility', 'private') as visibility,
        null::text as source_url,
        coalesce((r.data->>'updatedAt')::bigint, 0) as occurred_at,
        to_char(
          to_timestamp(coalesce((r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        m.search_tsv
      from thread_messages m
      join records r
        on r.account_id = m.account_id
       and r.kind = 'threads'
       and r.id = m.thread_id
      where m.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
        )
      union all
      select
        e.id,
        e.source_type,
        coalesce(e.external_id, e.id) as container_id,
        null::integer as turn_num,
        0::integer as seq,
        null::text as role,
        e.title,
        e.body,
        e.author_id,
        null::text as project_id,
        e.team,
        e.visibility,
        e.source_url,
        e.occurred_at,
        to_char(
          to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        e.search_tsv
      from org_events e
      where e.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );
    `,
  },
  {
    id: 8,
    name: 'fix_memory_events_view_threads_kind',
    sql: `
      create or replace view memory_events_view
      with (security_invoker = true) as
      select
        (m.thread_id || ':' || m.idx::text) as id,
        'thread'::text as source_type,
        m.thread_id as container_id,
        m.turn_num,
        m.idx as seq,
        coalesce(m.body->>'role', '') as role,
        coalesce(r.data->>'title', '') as title,
        coalesce(m.search_text, '') as body,
        null::text as author_id,
        coalesce(r.data->>'projectId', '') as project_id,
        null::text as team,
        coalesce(r.data->>'visibility', 'private') as visibility,
        null::text as source_url,
        coalesce((r.data->>'updatedAt')::bigint, 0) as occurred_at,
        to_char(
          to_timestamp(coalesce((r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        m.search_tsv
      from thread_messages m
      join records r
        on r.account_id = m.account_id
       and r.kind = 'threads'
       and r.id = m.thread_id
      where m.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
        )
      union all
      select
        e.id,
        e.source_type,
        coalesce(e.external_id, e.id) as container_id,
        null::integer as turn_num,
        0::integer as seq,
        null::text as role,
        e.title,
        e.body,
        e.author_id,
        null::text as project_id,
        e.team,
        e.visibility,
        e.source_url,
        e.occurred_at,
        to_char(
          to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        e.search_tsv
      from org_events e
      where e.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );
    `,
  },
  {
    id: 9,
    name: 'memory_sql_reader_role_and_schema',
    sql: `
      -- Dedicated read-only schema exposing only the two agent-facing views (memories, events)
      -- with security_barrier = true and definer semantics (security_invoker = false) so a
      -- restricted role can SELECT from them without holding privileges on any underlying base
      -- tables (documents, records, etc.), and untrusted leaky predicates cannot be pushed ahead
      -- of the tenant (app.account_id) and ACL (app.visibilities) WHERE clauses.
      create schema if not exists memory_api;

      create or replace view memory_api.memories
      with (security_barrier = true) as
      select
        id,
        scope_key,
        topic,
        coalesce(data->>'text', search_text) as text,
        visibility,
        author_id,
        source_url,
        coalesce(occurred_at, updated_at) as occurred_at,
        to_char(
          to_timestamp(coalesce(occurred_at, updated_at) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        superseded_by,
        updated_at,
        search_tsv
      from memories
      where status = 'active'
        and account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );

      create or replace view memory_api.events
      with (security_barrier = true) as
      select * from (
        select
          (m.thread_id || ':' || m.idx::text) as id,
          'thread'::text as source_type,
          m.thread_id as container_id,
          m.turn_num,
          m.idx as seq,
          coalesce(m.body->>'role', '') as role,
          coalesce(r.data->>'title', '') as title,
          coalesce(m.search_text, '') as body,
          null::text as author_id,
          coalesce(r.data->>'projectId', '') as project_id,
          null::text as team,
          coalesce(r.data->>'visibility', 'private') as visibility,
          null::text as source_url,
          coalesce((r.data->>'updatedAt')::bigint, 0) as occurred_at,
          to_char(
            to_timestamp(coalesce((r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          m.search_tsv
        from thread_messages m
        join records r
          on r.account_id = m.account_id
         and r.kind = 'threads'
         and r.id = m.thread_id
        where m.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
        union all
        select
          e.id,
          e.source_type,
          coalesce(e.external_id, e.id) as container_id,
          null::integer as turn_num,
          0::integer as seq,
          null::text as role,
          e.title,
          e.body,
          e.author_id,
          null::text as project_id,
          e.team,
          e.visibility,
          e.source_url,
          e.occurred_at,
          to_char(
            to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          e.search_tsv
        from org_events e
        where e.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
      ) as _events;

      -- Provision the restricted read-only role and lock down privileges.
      -- If loop_memory_reader is already pre-provisioned and granted to current_user (e.g. on a
      -- managed Postgres instance where the app user lacks CREATEROLE), role creation/grant is
      -- skipped; otherwise any privilege failure fails the migration loudly instead of leaving
      -- query_memory broken at runtime.
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'loop_memory_reader') then
          create role loop_memory_reader nologin nobypassrls nosuperuser nocreatedb nocreaterole;
        end if;
        if not pg_has_role(current_user, 'loop_memory_reader', 'MEMBER') then
          execute format('grant loop_memory_reader to %I', current_user);
        end if;
        execute format('revoke all on all tables in schema %I from public, loop_memory_reader', current_schema());
        execute format('revoke all on all sequences in schema %I from public, loop_memory_reader', current_schema());
      end
      $$;

      revoke all on schema memory_api from public;
      revoke all on all tables in schema memory_api from public;
      grant usage on schema memory_api to loop_memory_reader;
      grant select on memory_api.memories, memory_api.events to loop_memory_reader;
    `,
  },
  {
    id: 10,
    name: 'scratchpads',
    sql: `
      -- Shared scratchpad / ledger containers (e.g. status-ledger, trace-audit, or ad-hoc pads)
      -- with configurable retention TTL (up to 7 days max), scoped by account_id + RLS.
      create table if not exists scratchpad_pads (
        account_id text not null default 'local',
        id text not null,
        title text not null,
        description text not null default '',
        kind text not null default 'general',
        ttl_ms bigint not null default 604800000,
        created_at bigint not null,
        updated_at bigint not null,
        primary key (account_id, id)
      );

      -- Versioned entries inside a pad, uniquely keyed by (account_id, pad_id, entry_key) for atomic upserts.
      create table if not exists scratchpad_entries (
        account_id text not null default 'local',
        id text not null,
        pad_id text not null,
        entry_key text not null,
        content text not null default '',
        data json,
        version integer not null default 1,
        created_by text not null,
        updated_by text not null,
        created_at bigint not null,
        updated_at bigint not null,
        expires_at bigint not null,
        primary key (account_id, id),
        unique (account_id, pad_id, entry_key),
        foreign key (account_id, pad_id) references scratchpad_pads (account_id, id) on delete cascade
      );
      create index if not exists scratchpad_entries_pad_updated
        on scratchpad_entries (account_id, pad_id, updated_at desc);
      create index if not exists scratchpad_entries_expires_at
        on scratchpad_entries (account_id, expires_at);

      alter table scratchpad_pads enable row level security;
      alter table scratchpad_pads force row level security;
      create policy tenant_isolation on scratchpad_pads
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table scratchpad_entries enable row level security;
      alter table scratchpad_entries force row level security;
      create policy tenant_isolation on scratchpad_entries
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      revoke all on scratchpad_pads, scratchpad_entries from public, loop_memory_reader;
    `,
  },
  {
    id: 11,
    name: 'search_and_manifest_indexes',
    sql: `
      -- Denormalize event_count + event_count_version on thread_logs so manifestSummary() avoids a per-thread
      -- LATERAL lookup into thread_events while staying rollback-safe (older servers bump version without
      -- updating event_count_version, causing manifestSummary() to fall back to thread_events).
      alter table thread_logs
        add column if not exists event_count integer,
        add column if not exists event_count_version bigint;

      -- Temporarily relax FORCE RLS within this migration transaction so non-superuser table owners
      -- (e.g. Cloud SQL's app role running migrate() without app.account_id) backfill all existing tenants.
      -- DDL is transactional in PostgreSQL, so no other session ever observes NO FORCE ROW LEVEL SECURITY.
      alter table thread_logs no force row level security;
      alter table thread_events no force row level security;

      update thread_logs l
      set
        event_count = coalesce((
          select e.idx + 1
          from thread_events e
          where e.account_id = l.account_id and e.thread_id = l.thread_id
          order by e.idx desc
          limit 1
        ), 0),
        event_count_version = l.version
      where l.event_count is null or l.event_count_version is distinct from l.version;

      alter table thread_logs force row level security;
      alter table thread_events force row level security;

      -- Covering partial index so manifestSummary() runs as an Index-Only Scan on thread_logs.
      create index if not exists thread_logs_manifest_idx
        on thread_logs (account_id, thread_id) include (version, event_count, event_count_version)
        where version > 0;

      -- Tenant-scoped composite GIN index on thread_messages(account_id, search_tsv) when btree_gin is available
      -- (both embedded Postgres and Cloud SQL ship btree_gin as a trusted extension).
      -- Serialize extension creation with a transaction-scoped advisory lock so concurrent multi-schema startups
      -- don't race on pg_extension_name_index, and schema-qualify text_ops for custom search_path schemas.
      do $$
      declare
        ext_schema text;
      begin
        perform pg_advisory_xact_lock(hashtext('n8n_loop_btree_gin'));
        create extension if not exists btree_gin schema public;
        select n.nspname into ext_schema
        from pg_extension e
        join pg_namespace n on n.oid = e.extnamespace
        where e.extname = 'btree_gin';
        if ext_schema is not null then
          execute format(
            'create index if not exists thread_messages_account_search_tsv_idx on thread_messages using gin (account_id %I.text_ops, search_tsv)',
            ext_schema
          );
        end if;
      exception
        when insufficient_privilege or feature_not_supported or undefined_file or undefined_object then
          null;
      end
      $$;
    `,
  },
  {
    id: 12,
    name: 'query_memory_and_index_perf',
    sql: `
      -- Allow ts_match_vq / ts_match_qv (tsvector @@ tsquery) to push down past security_barrier views
      -- into GIN indexes where permitted (local embedded Postgres). Cloud roles without superuser skip safely.
      do $$
      begin
        alter function pg_catalog.ts_match_vq(tsvector, tsquery) leakproof;
        alter function pg_catalog.ts_match_qv(tsquery, tsvector) leakproof;
      exception
        when insufficient_privilege then
          null;
      end
      $$;

      -- Fast chronological scans for session summaries / org_events by source_type.
      create index if not exists org_events_account_source_occurred_idx
        on org_events (account_id, source_type, occurred_at desc);

      -- Covering active-memory index for PgMemoryStore.find(scopes).
      create index if not exists memories_account_scope_active_idx
        on memories (account_id, scope_key, pinned desc, updated_at desc)
        where status = 'active';
    `,
  },
  {
    id: 13,
    name: 'memory_events_indexes_and_search_fn',
    sql: `
      -- Recency index on thread records so broad search_events() queries can walk recently updated
      -- threads in updatedAt DESC order without denormalizing updatedAt onto thread_messages.
      create index if not exists records_threads_account_updated_idx
        on records (account_id, (coalesce((data->>'updatedAt')::bigint, 0)) desc, id)
        where kind = 'threads';

      -- Covering partial index for PgMemoryStore.scopes() Index-Only Scan.
      create index if not exists memories_account_scope_expires_active_idx
        on memories (account_id, scope_key, expires)
        where status = 'active';

      -- SECURITY DEFINER FTS helper memory_api.search_events(...) that enforces tenant + visibility
      -- isolation internally and uses GIN / updatedAt indexes directly when the owner bypasses RLS
      -- (local superuser Postgres, or managed Postgres with a separate non-owner runtime role).
      -- Note: on Cloud SQL where the table owner is also the non-superuser runtime role under FORCE RLS,
      -- PostgreSQL still treats RLS as a security barrier for non-leakproof @@ until roles are separated.
      -- Uses a two-phase adaptive strategy for thread_messages:
      --   Phase 1: bounded GIN probe (LIMIT 500). If selective (< 500 matches), returns exact top-N
      --            via GIN + PK lookup into records.
      --   Phase 2: if broad (500+ matches), walks up to 250 recently updated thread records via
      --            records_threads_account_updated_idx and laterally fetches matching thread_messages,
      --            falling back to the GIN path if none of the 250 most recent threads match.
      do $$
      declare
        base_schema text := current_schema();
      begin
        execute format($fn$
          create or replace function memory_api._search_thread_events_recent(
            p_acct text,
            p_vis_raw text,
            p_q tsquery,
            p_since_ms bigint,
            p_until_ms bigint,
            p_lim integer
          )
          returns table (
            id text,
            source_type text,
            container_id text,
            turn_num integer,
            seq integer,
            role text,
            title text,
            body text,
            author_id text,
            project_id text,
            team text,
            visibility text,
            source_url text,
            occurred_at bigint,
            occurred_iso text
          )
          language sql
          stable
          security definer
          set search_path = pg_catalog, %I
          set enable_bitmapscan = off
          set enable_hashjoin = off
          set enable_mergejoin = off
          as $body$
            select
              (m.thread_id || ':' || m.idx::text) as id,
              'thread'::text as source_type,
              m.thread_id as container_id,
              m.turn_num,
              m.idx as seq,
              coalesce(m.body->>'role', '') as role,
              coalesce(r.data->>'title', '') as title,
              coalesce(m.search_text, '') as body,
              null::text as author_id,
              coalesce(r.data->>'projectId', '') as project_id,
              null::text as team,
              coalesce(r.data->>'visibility', 'private') as visibility,
              null::text as source_url,
              coalesce((r.data->>'updatedAt')::bigint, 0) as occurred_at,
              to_char(
                to_timestamp(coalesce((r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                'YYYY-MM-DD'
              ) as occurred_iso
            from (
              select r.account_id, r.id, r.data
              from records r
              where r.account_id = p_acct
                and r.kind = 'threads'
                and (p_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(p_vis_raw, ',')))
                and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                and (p_until_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
              order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, r.id
              limit 250
            ) r
            join lateral (
              select m.thread_id, m.idx, m.turn_num, m.body, m.search_text
              from thread_messages m
              where m.account_id = r.account_id
                and m.thread_id = r.id
                and m.search_tsv @@ p_q
              order by m.idx desc
              limit p_lim
            ) m on true
            order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, r.id, m.idx desc
            limit p_lim;
          $body$;
        $fn$, base_schema);

        execute format($fn$
          create or replace function memory_api.search_events(
            p_query text,
            p_source_type text default null,
            p_since_ms bigint default null,
            p_until_ms bigint default null,
            p_limit integer default 20
          )
          returns table (
            id text,
            source_type text,
            container_id text,
            turn_num integer,
            seq integer,
            role text,
            title text,
            body text,
            author_id text,
            project_id text,
            team text,
            visibility text,
            source_url text,
            occurred_at bigint,
            occurred_iso text
          )
          language plpgsql
          stable
          security definer
          set search_path = pg_catalog, %I
          as $body$
          declare
            v_acct text := current_setting('app.account_id', true);
            v_vis_raw text := coalesce(current_setting('app.visibilities', true), '');
            v_q tsquery := websearch_to_tsquery('english', coalesce(p_query, ''));
            v_lim integer := least(greatest(coalesce(p_limit, 20), 1), 100);
            v_probe_cap integer := 500;
            v_probe_count integer := 0;
          begin
            if p_source_type is null or p_source_type = 'thread' then
              select count(*) into v_probe_count
              from (
                select 1
                from thread_messages m
                join records r
                  on r.account_id = m.account_id
                 and r.kind = 'threads'
                 and r.id = m.thread_id
                where m.account_id = v_acct
                  and m.search_tsv @@ v_q
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                limit v_probe_cap
              ) probe;
            end if;

            if v_probe_count >= v_probe_cap and exists (
              select 1 from memory_api._search_thread_events_recent(
                v_acct, v_vis_raw, v_q, p_since_ms, p_until_ms, 1
              )
            ) then
              -- Broad query with recent hits: walk up to 250 recently updated threads and short-circuit at LIMIT.
              return query
              select * from (
                select * from memory_api._search_thread_events_recent(
                  v_acct, v_vis_raw, v_q, p_since_ms, p_until_ms, v_lim
                )
                union all
                select * from (
                  select
                    e.id,
                    e.source_type,
                    coalesce(e.external_id, e.id) as container_id,
                    null::integer as turn_num,
                    0::integer as seq,
                    null::text as role,
                    e.title,
                    e.body,
                    e.author_id,
                    null::text as project_id,
                    e.team,
                    e.visibility,
                    e.source_url,
                    e.occurred_at,
                    to_char(
                      to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso
                  from org_events e
                  where (p_source_type is null or e.source_type = p_source_type)
                    and e.account_id = v_acct
                    and e.search_tsv @@ v_q
                    and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                    and (p_since_ms is null or e.occurred_at >= p_since_ms)
                    and (p_until_ms is null or e.occurred_at <= p_until_ms)
                  order by e.occurred_at desc
                  limit v_lim
                ) oe
              ) combined
              order by combined.occurred_at desc, combined.seq desc
              limit v_lim;
            else
              -- Selective query (< 500 matches), or fallback when none of the 250 most recent threads matched.
              return query
              select * from (
                select * from (
                  select
                    (m.thread_id || ':' || m.idx::text) as id,
                    'thread'::text as source_type,
                    m.thread_id as container_id,
                    m.turn_num,
                    m.idx as seq,
                    coalesce(m.body->>'role', '') as role,
                    coalesce(r.data->>'title', '') as title,
                    coalesce(m.search_text, '') as body,
                    null::text as author_id,
                    coalesce(r.data->>'projectId', '') as project_id,
                    null::text as team,
                    coalesce(r.data->>'visibility', 'private') as visibility,
                    null::text as source_url,
                    coalesce((r.data->>'updatedAt')::bigint, 0) as occurred_at,
                    to_char(
                      to_timestamp(coalesce((r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso
                  from thread_messages m
                  join records r
                    on r.account_id = m.account_id
                   and r.kind = 'threads'
                   and r.id = m.thread_id
                  where (p_source_type is null or p_source_type = 'thread')
                    and m.account_id = v_acct
                    and m.search_tsv @@ v_q
                    and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                    and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                    and (p_until_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                  order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, m.idx desc
                  limit v_lim
                ) th
                union all
                select * from (
                  select
                    e.id,
                    e.source_type,
                    coalesce(e.external_id, e.id) as container_id,
                    null::integer as turn_num,
                    0::integer as seq,
                    null::text as role,
                    e.title,
                    e.body,
                    e.author_id,
                    null::text as project_id,
                    e.team,
                    e.visibility,
                    e.source_url,
                    e.occurred_at,
                    to_char(
                      to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso
                  from org_events e
                  where (p_source_type is null or e.source_type = p_source_type)
                    and e.account_id = v_acct
                    and e.search_tsv @@ v_q
                    and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                    and (p_since_ms is null or e.occurred_at >= p_since_ms)
                    and (p_until_ms is null or e.occurred_at <= p_until_ms)
                  order by e.occurred_at desc
                  limit v_lim
                ) oe
              ) combined
              order by combined.occurred_at desc, combined.seq desc
              limit v_lim;
            end if;
          end;
          $body$;
        $fn$, base_schema);
      end
      $$;

      revoke all on function memory_api._search_thread_events_recent(text, text, tsquery, bigint, bigint, integer) from public, loop_memory_reader;
      revoke all on function memory_api.search_events(text, text, bigint, bigint, integer) from public;
      grant execute on function memory_api.search_events(text, text, bigint, bigint, integer) to loop_memory_reader;
    `,
  },
  {
    id: 14,
    name: 'memory_events_per_message_time_and_ranked_search',
    sql: `
      -- Per-message timestamp on thread_messages (additive nullable column) so multi-day threads
      -- preserve message-level chronology in memory_api.events and search_events() instead of
      -- collapsing every message onto records.data->>'updatedAt'.
      alter table thread_messages add column if not exists occurred_at bigint;
      create index if not exists thread_messages_account_occurred_idx
        on thread_messages (account_id, occurred_at desc, thread_id, idx desc)
        where occurred_at is not null;

      -- Update permanent views to prefer per-message occurred_at when present, falling back to thread updatedAt.
      create or replace view memory_events_view
      with (security_invoker = true) as
      select
        (m.thread_id || ':' || m.idx::text) as id,
        'thread'::text as source_type,
        m.thread_id as container_id,
        m.turn_num,
        m.idx as seq,
        coalesce(m.body->>'role', '') as role,
        coalesce(r.data->>'title', '') as title,
        coalesce(m.search_text, '') as body,
        null::text as author_id,
        coalesce(r.data->>'projectId', '') as project_id,
        null::text as team,
        coalesce(r.data->>'visibility', 'private') as visibility,
        null::text as source_url,
        coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
        to_char(
          to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        m.search_tsv
      from thread_messages m
      join records r
        on r.account_id = m.account_id
       and r.kind = 'threads'
       and r.id = m.thread_id
      where m.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
        )
      union all
      select
        e.id,
        e.source_type,
        coalesce(e.external_id, e.id) as container_id,
        null::integer as turn_num,
        0::integer as seq,
        null::text as role,
        e.title,
        e.body,
        e.author_id,
        null::text as project_id,
        e.team,
        e.visibility,
        e.source_url,
        e.occurred_at,
        to_char(
          to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        e.search_tsv
      from org_events e
      where e.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );

      create or replace view memory_api.events
      with (security_barrier = true) as
      select * from (
        select
          (m.thread_id || ':' || m.idx::text) as id,
          'thread'::text as source_type,
          m.thread_id as container_id,
          m.turn_num,
          m.idx as seq,
          coalesce(m.body->>'role', '') as role,
          coalesce(r.data->>'title', '') as title,
          coalesce(m.search_text, '') as body,
          null::text as author_id,
          coalesce(r.data->>'projectId', '') as project_id,
          null::text as team,
          coalesce(r.data->>'visibility', 'private') as visibility,
          null::text as source_url,
          coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
          to_char(
            to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          m.search_tsv
        from thread_messages m
        join records r
          on r.account_id = m.account_id
         and r.kind = 'threads'
         and r.id = m.thread_id
        where m.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
        union all
        select
          e.id,
          e.source_type,
          coalesce(e.external_id, e.id) as container_id,
          null::integer as turn_num,
          0::integer as seq,
          null::text as role,
          e.title,
          e.body,
          e.author_id,
          null::text as project_id,
          e.team,
          e.visibility,
          e.source_url,
          e.occurred_at,
          to_char(
            to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          e.search_tsv
        from org_events e
        where e.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
      ) as _events;

      -- Upgrade memory_api.search_events(...) to:
      -- 1. Use per-message occurred_at when available.
      -- 2. Rank selective matches by relevance (ts_rank_cd) + recency tie-break instead of pure updatedAt DESC,
      --    and fall back to ranked OR matching (>= 2 query terms) when strict websearch_to_tsquery returns 0 rows.
      -- 3. Keep the broad-query recency fast path with a larger 1000-thread window (instead of 250).
      do $$
      declare
        base_schema text := current_schema();
      begin
        execute format($fn$
          create or replace function memory_api._search_thread_events_recent(
            p_acct text,
            p_vis_raw text,
            p_q tsquery,
            p_since_ms bigint,
            p_until_ms bigint,
            p_lim integer
          )
          returns table (
            id text,
            source_type text,
            container_id text,
            turn_num integer,
            seq integer,
            role text,
            title text,
            body text,
            author_id text,
            project_id text,
            team text,
            visibility text,
            source_url text,
            occurred_at bigint,
            occurred_iso text
          )
          language sql
          stable
          security definer
          set search_path = pg_catalog, %I
          set enable_bitmapscan = off
          set enable_hashjoin = off
          set enable_mergejoin = off
          as $body$
            select
              (m.thread_id || ':' || m.idx::text) as id,
              'thread'::text as source_type,
              m.thread_id as container_id,
              m.turn_num,
              m.idx as seq,
              coalesce(m.body->>'role', '') as role,
              coalesce(r.data->>'title', '') as title,
              coalesce(m.search_text, '') as body,
              null::text as author_id,
              coalesce(r.data->>'projectId', '') as project_id,
              null::text as team,
              coalesce(r.data->>'visibility', 'private') as visibility,
              null::text as source_url,
              coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
              to_char(
                to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                'YYYY-MM-DD'
              ) as occurred_iso
            from (
              select r.account_id, r.id, r.data
              from records r
              where r.account_id = p_acct
                and r.kind = 'threads'
                and (p_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(p_vis_raw, ',')))
                and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                and (
                  p_until_ms is null
                  or exists (
                    select 1
                    from thread_messages m0
                    where m0.account_id = r.account_id
                      and m0.thread_id = r.id
                      and coalesce(m0.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms
                  )
                )
              order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, r.id
              limit 1000
            ) r
            join lateral (
              select m.thread_id, m.idx, m.turn_num, m.body, m.search_text, m.occurred_at
              from thread_messages m
              where m.account_id = r.account_id
                and m.thread_id = r.id
                and m.search_tsv @@ p_q
                and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
              order by coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) desc, m.idx desc
              limit p_lim
            ) m on true
            order by coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) desc, r.id, m.idx desc
            limit p_lim;
          $body$;
        $fn$, base_schema);

        execute format($fn$
          create or replace function memory_api.search_events(
            p_query text,
            p_source_type text default null,
            p_since_ms bigint default null,
            p_until_ms bigint default null,
            p_limit integer default 20
          )
          returns table (
            id text,
            source_type text,
            container_id text,
            turn_num integer,
            seq integer,
            role text,
            title text,
            body text,
            author_id text,
            project_id text,
            team text,
            visibility text,
            source_url text,
            occurred_at bigint,
            occurred_iso text
          )
          language plpgsql
          stable
          security definer
          set search_path = pg_catalog, %I
          as $body$
          declare
            v_acct text := current_setting('app.account_id', true);
            v_vis_raw text := coalesce(current_setting('app.visibilities', true), '');
            v_q tsquery := websearch_to_tsquery('english', coalesce(p_query, ''));
            v_lim integer := least(greatest(coalesce(p_limit, 20), 1), 100);
            v_probe_cap integer := 500;
            v_probe_count integer := 0;
            v_returned integer := 0;
            v_or_tsqs tsquery[];
            v_or_q tsquery;
          begin
            if p_source_type is null or p_source_type = 'thread' then
              select count(*) into v_probe_count
              from (
                select 1
                from thread_messages m
                join records r
                  on r.account_id = m.account_id
                 and r.kind = 'threads'
                 and r.id = m.thread_id
                where m.account_id = v_acct
                  and m.search_tsv @@ v_q
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                limit v_probe_cap
              ) probe;
            end if;

            if v_probe_count >= v_probe_cap and exists (
              select 1 from memory_api._search_thread_events_recent(
                v_acct, v_vis_raw, v_q, p_since_ms, p_until_ms, 1
              )
            ) then
              -- Broad query with recent hits: walk up to 1000 recently updated threads and short-circuit at LIMIT.
              return query
              select * from (
                select * from memory_api._search_thread_events_recent(
                  v_acct, v_vis_raw, v_q, p_since_ms, p_until_ms, v_lim
                )
                union all
                select * from (
                  select
                    e.id,
                    e.source_type,
                    coalesce(e.external_id, e.id) as container_id,
                    null::integer as turn_num,
                    0::integer as seq,
                    null::text as role,
                    e.title,
                    e.body,
                    e.author_id,
                    null::text as project_id,
                    e.team,
                    e.visibility,
                    e.source_url,
                    e.occurred_at,
                    to_char(
                      to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso
                  from org_events e
                  where (p_source_type is null or e.source_type = p_source_type)
                    and e.account_id = v_acct
                    and e.search_tsv @@ v_q
                    and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                    and (p_since_ms is null or e.occurred_at >= p_since_ms)
                    and (p_until_ms is null or e.occurred_at <= p_until_ms)
                  order by e.occurred_at desc
                  limit v_lim
                ) oe
              ) combined
              order by combined.occurred_at desc, combined.seq desc
              limit v_lim;
              return;
            end if;

            -- Selective query (< 500 matches): rank by relevance (ts_rank_cd) with recency tie-breaker.
            return query
            select
              c.id, c.source_type, c.container_id, c.turn_num, c.seq, c.role,
              c.title, c.body, c.author_id, c.project_id, c.team, c.visibility,
              c.source_url, c.occurred_at, c.occurred_iso
            from (
              select * from (
                select
                  (m.thread_id || ':' || m.idx::text) as id,
                  'thread'::text as source_type,
                  m.thread_id as container_id,
                  m.turn_num,
                  m.idx as seq,
                  coalesce(m.body->>'role', '') as role,
                  coalesce(r.data->>'title', '') as title,
                  coalesce(m.search_text, '') as body,
                  null::text as author_id,
                  coalesce(r.data->>'projectId', '') as project_id,
                  null::text as team,
                  coalesce(r.data->>'visibility', 'private') as visibility,
                  null::text as source_url,
                  coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
                  to_char(
                    to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                    'YYYY-MM-DD'
                  ) as occurred_iso,
                  ts_rank_cd(m.search_tsv, v_q, 32) as _rank
                from thread_messages m
                join records r
                  on r.account_id = m.account_id
                 and r.kind = 'threads'
                 and r.id = m.thread_id
                where (p_source_type is null or p_source_type = 'thread')
                  and m.account_id = v_acct
                  and m.search_tsv @@ v_q
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                order by _rank desc, occurred_at desc, m.idx desc
                limit v_lim
              ) th
              union all
              select * from (
                select
                  e.id,
                  e.source_type,
                  coalesce(e.external_id, e.id) as container_id,
                  null::integer as turn_num,
                  0::integer as seq,
                  null::text as role,
                  e.title,
                  e.body,
                  e.author_id,
                  null::text as project_id,
                  e.team,
                  e.visibility,
                  e.source_url,
                  e.occurred_at,
                  to_char(
                    to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                    'YYYY-MM-DD'
                  ) as occurred_iso,
                  ts_rank_cd(e.search_tsv, v_q, 32) as _rank
                from org_events e
                where (p_source_type is null or e.source_type = p_source_type)
                  and e.account_id = v_acct
                  and e.search_tsv @@ v_q
                  and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or e.occurred_at >= p_since_ms)
                  and (p_until_ms is null or e.occurred_at <= p_until_ms)
                order by _rank desc, e.occurred_at desc
                limit v_lim
              ) oe
            ) c
            order by c._rank desc, c.occurred_at desc, c.seq desc
            limit v_lim;

            get diagnostics v_returned = row_count;
            if v_returned > 0 then
              return;
            end if;

            -- Fallback: if strict AND query returned 0 rows and query has >= 2 tokens (and no exclusion operators), try ranked OR (>= 2 matching terms).
            if coalesce(p_query, '') ~ '(^|\\s)-[^\\s]' then
              return;
            end if;

            select
              array_agg(tsq_txt::tsquery),
              string_agg('(' || tsq_txt || ')', ' | ')::tsquery
            into v_or_tsqs, v_or_q
            from (
              select distinct tsq_txt
              from (
                select plainto_tsquery('english', lower(tok))::text as tsq_txt
                from unnest(
                  regexp_split_to_array(
                    regexp_replace(coalesce(p_query, ''), '(^|\\s)-\\S+', ' ', 'g'),
                    '[^A-Za-z0-9_]+'
                  )
                ) as tok
                where length(tok) >= 2
              ) raw_terms
              where tsq_txt <> ''
              limit 12
            ) deduped;

            if coalesce(array_length(v_or_tsqs, 1), 0) < 2 then
              return;
            end if;

            v_probe_count := 0;
            if p_source_type is null or p_source_type = 'thread' then
              select count(*) into v_probe_count
              from (
                select 1
                from thread_messages m
                join records r
                  on r.account_id = m.account_id
                 and r.kind = 'threads'
                 and r.id = m.thread_id
                where m.account_id = v_acct
                  and m.search_tsv @@ v_or_q
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                limit v_probe_cap
              ) probe;
            end if;

            if v_probe_count >= v_probe_cap and exists (
              with recent_threads as materialized (
                select r.account_id, r.id, r.data
                from records r
                where r.account_id = v_acct
                  and r.kind = 'threads'
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (
                    p_until_ms is null
                    or exists (
                      select 1
                      from thread_messages m0
                      where m0.account_id = r.account_id
                        and m0.thread_id = r.id
                        and coalesce(m0.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms
                    )
                  )
                order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, r.id
                limit 1000
              )
              select 1
              from recent_threads r
              join lateral (
                select 1
                from thread_messages m
                where m.account_id = r.account_id
                  and m.thread_id = r.id
                  and m.search_tsv @@ v_or_q
                  and (select count(*) from unnest(v_or_tsqs) as tsq where m.search_tsv @@ tsq) >= 2
                  and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                limit 1
              ) m on true
              limit 1
            ) then
              -- Broad OR fallback (>= 500 matches with bounded >=2-term hits): bound thread candidates to 1000 most recently updated matching threads
              -- and cap candidate rows before ranking so worst-case latency stays predictable.
              return query
              with recent_threads as materialized (
                select r.account_id, r.id, r.data
                from records r
                where r.account_id = v_acct
                  and r.kind = 'threads'
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce((r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (
                    p_until_ms is null
                    or exists (
                      select 1
                      from thread_messages m0
                      where m0.account_id = r.account_id
                        and m0.thread_id = r.id
                        and coalesce(m0.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms
                    )
                  )
                order by coalesce((r.data->>'updatedAt')::bigint, 0) desc, r.id
                limit 1000
              ),
              bounded_th as (
                select
                  m.thread_id, m.idx, m.turn_num, m.body, m.search_text, m.search_tsv, m.occurred_at,
                  r.data
                from recent_threads r
                join lateral (
                  select m.thread_id, m.idx, m.turn_num, m.body, m.search_text, m.search_tsv, m.occurred_at
                  from thread_messages m
                  where m.account_id = r.account_id
                    and m.thread_id = r.id
                    and m.search_tsv @@ v_or_q
                    and (select count(*) from unnest(v_or_tsqs) as tsq where m.search_tsv @@ tsq) >= 2
                    and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                    and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                  order by coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) desc, m.idx desc
                  limit v_lim
                ) m on true
                where (p_source_type is null or p_source_type = 'thread')
                limit v_probe_cap
              )
              select
                c.id, c.source_type, c.container_id, c.turn_num, c.seq, c.role,
                c.title, c.body, c.author_id, c.project_id, c.team, c.visibility,
                c.source_url, c.occurred_at, c.occurred_iso
              from (
                select * from (
                  select
                    (m.thread_id || ':' || m.idx::text) as id,
                    'thread'::text as source_type,
                    m.thread_id as container_id,
                    m.turn_num,
                    m.idx as seq,
                    coalesce(m.body->>'role', '') as role,
                    coalesce(m.data->>'title', '') as title,
                    coalesce(m.search_text, '') as body,
                    null::text as author_id,
                    coalesce(m.data->>'projectId', '') as project_id,
                    null::text as team,
                    coalesce(m.data->>'visibility', 'private') as visibility,
                    null::text as source_url,
                    coalesce(m.occurred_at, (m.data->>'updatedAt')::bigint, 0) as occurred_at,
                    to_char(
                      to_timestamp(coalesce(m.occurred_at, (m.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso,
                    ts_rank_cd(m.search_tsv, v_or_q, 32) as _rank
                  from bounded_th m
                  order by _rank desc, occurred_at desc, m.idx desc
                  limit v_lim
                ) th
                union all
                select * from (
                  select
                    e.id,
                    e.source_type,
                    coalesce(e.external_id, e.id) as container_id,
                    null::integer as turn_num,
                    0::integer as seq,
                    null::text as role,
                    e.title,
                    e.body,
                    e.author_id,
                    null::text as project_id,
                    e.team,
                    e.visibility,
                    e.source_url,
                    e.occurred_at,
                    to_char(
                      to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                      'YYYY-MM-DD'
                    ) as occurred_iso,
                    ts_rank_cd(e.search_tsv, v_or_q, 32) as _rank
                  from org_events e
                  where (p_source_type is null or e.source_type = p_source_type)
                    and e.account_id = v_acct
                    and e.search_tsv @@ v_or_q
                    and (select count(*) from unnest(v_or_tsqs) as tsq where e.search_tsv @@ tsq) >= 2
                    and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                    and (p_since_ms is null or e.occurred_at >= p_since_ms)
                    and (p_until_ms is null or e.occurred_at <= p_until_ms)
                  order by _rank desc, e.occurred_at desc
                  limit v_lim
                ) oe
              ) c
              order by c._rank desc, c.occurred_at desc, c.seq desc
              limit v_lim;
              return;
            end if;

            return query
            select
              c.id, c.source_type, c.container_id, c.turn_num, c.seq, c.role,
              c.title, c.body, c.author_id, c.project_id, c.team, c.visibility,
              c.source_url, c.occurred_at, c.occurred_iso
            from (
              select * from (
                select
                  (m.thread_id || ':' || m.idx::text) as id,
                  'thread'::text as source_type,
                  m.thread_id as container_id,
                  m.turn_num,
                  m.idx as seq,
                  coalesce(m.body->>'role', '') as role,
                  coalesce(r.data->>'title', '') as title,
                  coalesce(m.search_text, '') as body,
                  null::text as author_id,
                  coalesce(r.data->>'projectId', '') as project_id,
                  null::text as team,
                  coalesce(r.data->>'visibility', 'private') as visibility,
                  null::text as source_url,
                  coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
                  to_char(
                    to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
                    'YYYY-MM-DD'
                  ) as occurred_iso,
                  ts_rank_cd(m.search_tsv, v_or_q, 32) as _rank
                from thread_messages m
                join records r
                  on r.account_id = m.account_id
                 and r.kind = 'threads'
                 and r.id = m.thread_id
                where (p_source_type is null or p_source_type = 'thread')
                  and m.account_id = v_acct
                  and m.search_tsv @@ v_or_q
                  and (select count(*) from unnest(v_or_tsqs) as tsq where m.search_tsv @@ tsq) >= 2
                  and (v_vis_raw = '' or coalesce(r.data->>'visibility', 'private') = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) >= p_since_ms)
                  and (p_until_ms is null or coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) <= p_until_ms)
                order by _rank desc, occurred_at desc, m.idx desc
                limit v_lim
              ) th
              union all
              select * from (
                select
                  e.id,
                  e.source_type,
                  coalesce(e.external_id, e.id) as container_id,
                  null::integer as turn_num,
                  0::integer as seq,
                  null::text as role,
                  e.title,
                  e.body,
                  e.author_id,
                  null::text as project_id,
                  e.team,
                  e.visibility,
                  e.source_url,
                  e.occurred_at,
                  to_char(
                    to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
                    'YYYY-MM-DD'
                  ) as occurred_iso,
                  ts_rank_cd(e.search_tsv, v_or_q, 32) as _rank
                from org_events e
                where (p_source_type is null or e.source_type = p_source_type)
                  and e.account_id = v_acct
                  and e.search_tsv @@ v_or_q
                  and (select count(*) from unnest(v_or_tsqs) as tsq where e.search_tsv @@ tsq) >= 2
                  and (v_vis_raw = '' or e.visibility = any(string_to_array(v_vis_raw, ',')))
                  and (p_since_ms is null or e.occurred_at >= p_since_ms)
                  and (p_until_ms is null or e.occurred_at <= p_until_ms)
                order by _rank desc, e.occurred_at desc
                limit v_lim
              ) oe
            ) c
            order by c._rank desc, c.occurred_at desc, c.seq desc
            limit v_lim;
          end;
          $body$;
        $fn$, base_schema);
      end
      $$;

      revoke all on function memory_api._search_thread_events_recent(text, text, tsquery, bigint, bigint, integer) from public, loop_memory_reader;
      revoke all on function memory_api.search_events(text, text, bigint, bigint, integer) from public;
      grant execute on function memory_api.search_events(text, text, bigint, bigint, integer) to loop_memory_reader;
    `,
  },
  {
    id: 15,
    name: 'thread_events_turn_finished_idx',
    before: tx => scrubJsonBodies(tx, [THREAD_EVENTS_TARGET], 'unsafe'),
    sql: `
      -- Partial index over turn.finished events so tail-only thread opens and earlier-event paging can count
      -- omittedFinishedTurns in O(turns) via Index-Only Scan instead of scanning all 200k+ thread_events rows.
      create index if not exists thread_events_turn_finished_idx
        on thread_events (account_id, thread_id, idx)
        where ((body->>'type') = 'turn.finished');
    `,
  },
  {
    id: 16,
    name: 'thread_events_turn_started_idx',
    sql: `
      -- Partial index over turn.started events so tail-only opens and earlier-event paging align to the preceding
      -- turn boundary in O(1) via Index-Only Scan without touching heap/TOAST rows.
      create index if not exists thread_events_turn_started_idx
        on thread_events (account_id, thread_id, idx)
        where ((body->>'type') = 'turn.started');
    `,
  },
  {
    id: 17,
    name: 'scrub_nul_in_thread_bodies',
    before: tx => scrubJsonBodies(tx, REMAINING_NUL_TARGETS, 'nul'),
  },
  {
    id: 18,
    name: 'exclude_named_project_memory_from_sql_view',
    sql: `
      -- A named project's memory (scope_key 'group:<workspace>:<group>') is only for the threads in it, and a view
      -- can't tell which thread asks: the SQL memory tool never sees it. The memory tool reads it per thread.
      create or replace view memory_api.memories
      with (security_barrier = true) as
      select
        id,
        scope_key,
        topic,
        coalesce(data->>'text', search_text) as text,
        visibility,
        author_id,
        source_url,
        coalesce(occurred_at, updated_at) as occurred_at,
        to_char(
          to_timestamp(coalesce(occurred_at, updated_at) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        superseded_by,
        updated_at,
        search_tsv
      from memories
      where status = 'active'
        and scope_key not like 'group:%'
        and account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );
    `,
  },
  {
    id: 19,
    name: 'scrub_lone_surrogates_in_json_bodies',
    before: tx => scrubJsonBodies(tx, SURROGATE_SCRUB_TARGETS, 'unsafe'),
  },
  {
    id: 20,
    name: 'rename_projects_to_workspaces',
    sql: `
      -- Temporarily relax FORCE RLS within this migration transaction so non-superuser table owners
      -- (e.g. Cloud SQL's app role running migrate() without app.account_id) migrate all tenants.
      alter table records no force row level security;
      alter table sync_tombstones no force row level security;
      alter table collection_versions no force row level security;
      alter table memories no force row level security;
      alter table memory_proposals no force row level security;

      -- Move record kind 'projects' -> 'workspaces' without colliding with any already-migrated row.
      update records p
      set kind = 'workspaces'
      where p.kind = 'projects'
        and not exists (
          select 1 from records w
          where w.account_id = p.account_id
            and w.kind = 'workspaces'
            and w.id = p.id
        );
      delete from records where kind = 'projects';

      -- Keep the newest tombstone timestamp on collision before removing legacy 'projects' rows.
      update sync_tombstones w
      set deleted_at = greatest(w.deleted_at, p.deleted_at)
      from sync_tombstones p
      where w.kind = 'workspaces'
        and p.kind = 'projects'
        and w.account_id = p.account_id
        and w.id = p.id;
      update sync_tombstones p
      set kind = 'workspaces'
      where p.kind = 'projects'
        and not exists (
          select 1 from sync_tombstones w
          where w.account_id = p.account_id
            and w.kind = 'workspaces'
            and w.id = p.id
        );
      delete from sync_tombstones where kind = 'projects';

      -- Keep the highest collection version on collision before removing legacy 'projects' rows.
      update collection_versions w
      set version = greatest(w.version, p.version)
      from collection_versions p
      where w.kind = 'workspaces'
        and p.kind = 'projects'
        and w.account_id = p.account_id;
      update collection_versions p
      set kind = 'workspaces'
      where p.kind = 'projects'
        and not exists (
          select 1 from collection_versions w
          where w.account_id = p.account_id
            and w.kind = 'workspaces'
        );
      delete from collection_versions where kind = 'projects';

      -- Migrate thread records' projectId -> workspaceId (preserve real projectId if workspaceId is null/empty).
      update records
      set data = (case
        when nullif(data->>'workspaceId', '') is not null then data::jsonb - 'projectId'
        else jsonb_set(data::jsonb - 'projectId', '{workspaceId}', data::jsonb->'projectId')
      end)::json
      where kind = 'threads' and data::jsonb ? 'projectId';

      -- Migrate selection records' activeProjectId -> activeWorkspaceId.
      update records
      set data = (case
        when nullif(data->>'activeWorkspaceId', '') is not null then data::jsonb - 'activeProjectId'
        else jsonb_set(data::jsonb - 'activeProjectId', '{activeWorkspaceId}', data::jsonb->'activeProjectId')
      end)::json
      where kind = 'selection' and data::jsonb ? 'activeProjectId';

      -- Migrate hostBindings projectId -> workspaceId.
      update records
      set data = (case
        when nullif(data->>'workspaceId', '') is not null then data::jsonb - 'projectId'
        else jsonb_set(data::jsonb - 'projectId', '{workspaceId}', data::jsonb->'projectId')
      end)::json
      where kind = 'hostBindings' and data::jsonb ? 'projectId';

      -- Migrate memories and memory_proposals scope_key 'project:<id>' -> 'workspace:<id>' and JSON scope.
      update memories
      set scope_key = 'workspace:' || substring(scope_key from 9)
      where scope_key like 'project:%';

      update memory_proposals
      set scope_key = 'workspace:' || substring(scope_key from 9)
      where scope_key like 'project:%';

      update memories
      set data = jsonb_set(
        data::jsonb,
        '{scope}',
        jsonb_build_object('kind', 'workspace', 'workspaceId', data::jsonb->'scope'->'projectId')
      )::json
      where data::jsonb->'scope'->>'kind' = 'project' and (data::jsonb->'scope') ? 'projectId';

      update memories
      set data = jsonb_set(
        data::jsonb,
        '{scope}',
        ((data::jsonb->'scope') - 'projectId') || jsonb_build_object('workspaceId', data::jsonb->'scope'->'projectId')
      )::json
      where data::jsonb->'scope'->>'kind' = 'group' and (data::jsonb->'scope') ? 'projectId';

      update memory_proposals
      set data = jsonb_set(
        data::jsonb,
        '{scope}',
        jsonb_build_object('kind', 'workspace', 'workspaceId', data::jsonb->'scope'->'projectId')
      )::json
      where data::jsonb->'scope'->>'kind' = 'project' and (data::jsonb->'scope') ? 'projectId';

      update memory_proposals
      set data = jsonb_set(
        data::jsonb,
        '{scope}',
        ((data::jsonb->'scope') - 'projectId') || jsonb_build_object('workspaceId', data::jsonb->'scope'->'projectId')
      )::json
      where data::jsonb->'scope'->>'kind' = 'group' and (data::jsonb->'scope') ? 'projectId';

      alter table records force row level security;
      alter table sync_tombstones force row level security;
      alter table collection_versions force row level security;
      alter table memories force row level security;
      alter table memory_proposals force row level security;

      -- Update permanent views to read workspaceId (with legacy projectId fallback).
      create or replace view memory_events_view
      with (security_invoker = true) as
      select
        (m.thread_id || ':' || m.idx::text) as id,
        'thread'::text as source_type,
        m.thread_id as container_id,
        m.turn_num,
        m.idx as seq,
        coalesce(m.body->>'role', '') as role,
        coalesce(r.data->>'title', '') as title,
        coalesce(m.search_text, '') as body,
        null::text as author_id,
        coalesce(r.data->>'workspaceId', r.data->>'projectId', '') as project_id,
        null::text as team,
        coalesce(r.data->>'visibility', 'private') as visibility,
        null::text as source_url,
        coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
        to_char(
          to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        m.search_tsv
      from thread_messages m
      join records r
        on r.account_id = m.account_id
       and r.kind = 'threads'
       and r.id = m.thread_id
      where m.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
        )
      union all
      select
        e.id,
        e.source_type,
        coalesce(e.external_id, e.id) as container_id,
        null::integer as turn_num,
        0::integer as seq,
        null::text as role,
        e.title,
        e.body,
        e.author_id,
        null::text as project_id,
        e.team,
        e.visibility,
        e.source_url,
        e.occurred_at,
        to_char(
          to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
          'YYYY-MM-DD'
        ) as occurred_iso,
        e.search_tsv
      from org_events e
      where e.account_id = current_setting('app.account_id', true)
        and (
          coalesce(current_setting('app.visibilities', true), '') = ''
          or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
        );

      create or replace view memory_api.events
      with (security_barrier = true) as
      select * from (
        select
          (m.thread_id || ':' || m.idx::text) as id,
          'thread'::text as source_type,
          m.thread_id as container_id,
          m.turn_num,
          m.idx as seq,
          coalesce(m.body->>'role', '') as role,
          coalesce(r.data->>'title', '') as title,
          coalesce(m.search_text, '') as body,
          null::text as author_id,
          coalesce(r.data->>'workspaceId', r.data->>'projectId', '') as project_id,
          null::text as team,
          coalesce(r.data->>'visibility', 'private') as visibility,
          null::text as source_url,
          coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) as occurred_at,
          to_char(
            to_timestamp(coalesce(m.occurred_at, (r.data->>'updatedAt')::bigint, 0) / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          m.search_tsv
        from thread_messages m
        join records r
          on r.account_id = m.account_id
         and r.kind = 'threads'
         and r.id = m.thread_id
        where m.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or coalesce(r.data->>'visibility', 'private') = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
        union all
        select
          e.id,
          e.source_type,
          coalesce(e.external_id, e.id) as container_id,
          null::integer as turn_num,
          0::integer as seq,
          null::text as role,
          e.title,
          e.body,
          e.author_id,
          null::text as project_id,
          e.team,
          e.visibility,
          e.source_url,
          e.occurred_at,
          to_char(
            to_timestamp(e.occurred_at / 1000.0) at time zone 'UTC',
            'YYYY-MM-DD'
          ) as occurred_iso,
          e.search_tsv
        from org_events e
        where e.account_id = current_setting('app.account_id', true)
          and (
            coalesce(current_setting('app.visibilities', true), '') = ''
            or e.visibility = any(string_to_array(current_setting('app.visibilities', true), ','))
          )
      ) events;

      -- Update memory_api search functions to read workspaceId (with legacy projectId fallback).
      do $$
      declare
        v_def text;
        v_fn regprocedure;
      begin
        for v_fn in
          select oid::regprocedure
          from pg_proc
          where pronamespace = 'memory_api'::regnamespace
            and proname in ('_search_thread_events_recent', 'search_events')
        loop
          v_def := pg_get_functiondef(v_fn);
          v_def := replace(
            v_def,
            'coalesce(r.data->>''projectId'', '''') as project_id',
            'coalesce(r.data->>''workspaceId'', r.data->>''projectId'', '''') as project_id'
          );
          v_def := replace(
            v_def,
            'coalesce(m.data->>''projectId'', '''') as project_id',
            'coalesce(m.data->>''workspaceId'', m.data->>''projectId'', '''') as project_id'
          );
          execute v_def;
        end loop;
      end $$;
    `,
  },
  {
    id: 21,
    name: 'durable_threads',
    sql: `
      create table if not exists thread_runs (
        account_id text not null default 'local',
        thread_id text not null,
        owner text,
        owner_until bigint not null default 0,
        state text not null default 'idle' check (state in ('idle', 'running', 'waiting')),
        tries int not null default 0,
        place text not null,
        next_seq bigint not null default 0,
        folded_seq bigint not null default 0,
        last_at bigint not null default 0,
        primary key (account_id, thread_id)
      );

      create index if not exists thread_runs_cut_off_idx on thread_runs (place, account_id) where state = 'running';

      create table if not exists thread_log_entries (
        account_id text not null default 'local',
        thread_id text not null,
        seq bigint not null,
        owner text not null,
        message_id text,
        entry json not null,
        created_at bigint not null,
        primary key (account_id, thread_id, seq)
      );

      create unique index if not exists thread_log_entries_msg_idx on thread_log_entries (account_id, thread_id, message_id) where message_id is not null;

      create table if not exists thread_inbox (
        account_id text not null default 'local',
        thread_id text not null,
        pos bigserial not null,
        message_id text not null,
        message json not null,
        held boolean not null default false,
        stops boolean not null default false,
        created_at bigint not null,
        primary key (account_id, thread_id, message_id)
      );

      create index if not exists thread_inbox_waiting_idx on thread_inbox (account_id, thread_id, pos);

      alter table thread_runs enable row level security;
      alter table thread_runs force row level security;
      drop policy if exists tenant_isolation on thread_runs;
      create policy tenant_isolation on thread_runs
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_log_entries enable row level security;
      alter table thread_log_entries force row level security;
      drop policy if exists tenant_isolation on thread_log_entries;
      create policy tenant_isolation on thread_log_entries
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      alter table thread_inbox enable row level security;
      alter table thread_inbox force row level security;
      drop policy if exists tenant_isolation on thread_inbox;
      create policy tenant_isolation on thread_inbox
        using (account_id = current_setting('app.account_id', true))
        with check (account_id = current_setting('app.account_id', true));

      -- The server looks across accounts for runs that were cut off; it sets this only for that one query.
      drop policy if exists find_work on thread_runs;
      create policy find_work on thread_runs for select using (current_setting('app.find_work', true) = 'on');
      drop policy if exists find_work on thread_inbox;
      create policy find_work on thread_inbox for select using (current_setting('app.find_work', true) = 'on');

      -- An app or server from before logs saves the conversation without asking who runs the thread. While somebody does,
      -- it is refused; otherwise what it saved is the conversation from then on, and a turn left open in the log is over.
      -- On a computer one app at a time has the database, so there an owner still on record is one that died.
      create or replace function thread_saved_without_log() returns trigger language plpgsql as $fn$
      begin
        if current_setting('app.thread_writer', true) = 'log' then return null; end if;
        if new.account_id <> 'local' and exists (
          select 1 from thread_runs
          where account_id = new.account_id and thread_id = new.thread_id
            and owner_until > floor(extract(epoch from clock_timestamp()) * 1000)::bigint
        ) then
          raise exception 'This thread was continued somewhere else.';
        end if;
        update thread_runs set state = 'idle', owner = null, owner_until = 0, folded_seq = next_seq
          where account_id = new.account_id and thread_id = new.thread_id and state <> 'idle';
        return null;
      end $fn$;

      drop trigger if exists saved_without_log on thread_logs;
      create trigger saved_without_log after update of version on thread_logs
        for each row when (new.version is distinct from old.version) execute function thread_saved_without_log();
      drop trigger if exists first_saved_without_log on thread_logs;
      create trigger first_saved_without_log after insert on thread_logs
        for each row when (new.version > 0) execute function thread_saved_without_log();
      drop trigger if exists saved_without_log on thread_journal;
      create trigger saved_without_log after insert on thread_journal
        for each row execute function thread_saved_without_log();
    `,
  },
];

/** Held while memory_api changes: there's one per database, so another schema's start may be changing it too. */
const LOCK_MEMORY_API =
  "select pg_advisory_xact_lock(hashtext('loop_memory_reader'))";

/**
 * Queries over memory_api log in as loop_memory_reader and can call set_config, so app.account_id and app.visibilities
 * say nothing about what they may see. For that login the scope comes from memory_api.readers instead, which only the
 * owner can use. An older server, logged in as the owner, still uses the settings.
 *
 * Not a numbered step: it changes what other steps define, so it runs with each step that does, and at every start.
 * With nothing to do it writes nothing another schema's start could wait for, and it skips what went with a schema that
 * was dropped.
 */
const READER_SCOPE = `
  ${LOCK_MEMORY_API};

  do $$
  declare
    def text;
  begin
    if to_regclass('memory_api.readers') is null then
      create unlogged table memory_api.readers (
        pid integer primary key,
        account_id text not null,
        visibilities text not null
      );

      revoke all on memory_api.readers from public, loop_memory_reader;
    end if;

    foreach def in array array[
      'create or replace view memory_api.memories with (security_barrier = true) as '
        || pg_get_viewdef(to_regclass('memory_api.memories')),
      'create or replace view memory_api.events with (security_barrier = true) as '
        || pg_get_viewdef(to_regclass('memory_api.events')),
      pg_get_functiondef(to_regprocedure('memory_api.search_events(text, text, bigint, bigint, integer)'))
    ] loop
      continue when def is null or def like '%memory_api.readers%';

      execute regexp_replace(
        def,
        'current_setting\\(''app\\.(account_id|visibilities)''(::text)?, true\\)',
        '(select case when session_user = ''loop_memory_reader'' then '
          '(select r.\\1 from memory_api.readers r where r.pid = pg_backend_pid()) else \\& end)',
        'g'
      );
    end loop;
  end
  $$;
`;

/** Brings the schema up to date; gives the ids it ran. */
export async function migrate(sql: Sql): Promise<number[]> {
  await sql.exec(
    'create table if not exists schema_migrations (id integer primary key, name text not null, applied_at timestamptz not null default now())',
  );

  const done = new Set(
    (await sql.query<{id: number}>('select id from schema_migrations')).map(
      r => r.id,
    ),
  );

  const ran: number[] = [];

  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;

    try {
      await sql.transaction(async tx => {
        if (m.before) await m.before(tx);
        const changesMemoryApi = m.sql?.includes('memory_api');
        if (changesMemoryApi) await tx.exec(LOCK_MEMORY_API);
        if (m.sql) await tx.exec(m.sql);
        if (changesMemoryApi) await tx.exec(READER_SCOPE);
        await tx.query(
          'insert into schema_migrations (id, name) values ($1, $2)',
          [m.id, m.name],
        );
      });
    } catch (err) {
      const detail =
        err instanceof Error && err.message ? err.message : String(err);

      throw new Error(
        `Migration ${m.id} (${m.name}) failed: ${detail}`,
        err instanceof Error ? {cause: err} : undefined,
      );
    }

    ran.push(m.id);
  }

  await sql.exec(READER_SCOPE);

  return ran;
}
