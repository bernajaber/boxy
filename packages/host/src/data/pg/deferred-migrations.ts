import {
  migrate,
  recordMigration,
  REMAINING_NUL_TARGETS,
  scrubNulRows,
  THREAD_EVENTS_TARGET,
} from './migrations';
import type {SessionSql, Sql} from './sql';

type Query = Sql['query'];

/** An index a deferred migration makes, exactly as `migrations.ts` defines it. */
interface HeavyIndex {
  name: string;
  on: string;
}

const TURN_FINISHED: HeavyIndex = {
  name: 'thread_events_turn_finished_idx',
  on: `thread_events (account_id, thread_id, idx) where ((body->>'type') = 'turn.finished')`,
};

const TURN_STARTED: HeavyIndex = {
  name: 'thread_events_turn_started_idx',
  on: `thread_events (account_id, thread_id, idx) where ((body->>'type') = 'turn.started')`,
};

const MANIFEST: HeavyIndex = {
  name: 'thread_logs_manifest_idx',
  on: 'thread_logs (account_id, thread_id) include (version, event_count, event_count_version) where version > 0',
};

const accountSearch = (extSchema: string): HeavyIndex => ({
  name: 'thread_messages_account_search_tsv_idx',
  on: `thread_messages using gin (account_id "${extSchema}".text_ops, search_tsv)`,
});

/**
 * An index is built under this suffix and renamed once complete. A build that's cut off leaves an invalid index, and
 * under its final name the `create index if not exists` of an older version would take that for the real one.
 */
const BUILDING = '_building';
const LEFTOVERS = [
  TURN_FINISHED,
  TURN_STARTED,
  MANIFEST,
  accountSearch('public'),
].map(i => i.name + BUILDING);

/**
 * Migrations that take seconds on a large account and that nothing needs before the app is usable, with the part that
 * code and later migrations do need at once. Later migrations are recorded before these are, so one that needs what a
 * deferred step makes (an index for `on conflict`, scrubbed rows) must be deferred too, after it in `finish`.
 */
const DEFERRED: ReadonlyMap<number, string> = new Map([
  [
    11,
    `alter table thread_logs
       add column if not exists event_count integer,
       add column if not exists event_count_version bigint`,
  ],
  [15, ''],
  [16, ''],
  [17, ''],
]);

/** Postgres's code for reading a field out of `json` that holds `\u0000`. */
const NUL_IN_JSON = '22P05';

export interface Upgraded {
  /** What to use the database through from now on. */
  sql: Sql;
  /** Does what was left for later; absent when nothing was. Never rejects. */
  finish?: () => Promise<void>;
}

/**
 * `migrate()` for a database that's about to serve a window: everything but the slow steps, which `finish` does while
 * the app is in use. Each is recorded only once it's complete and can be repeated, so being killed at any point, or an
 * older version finishing the job with `migrate()`, ends in the same schema.
 */
export async function migrateDeferring(sql: SessionSql): Promise<Upgraded> {
  if (!(await canDefer(sql))) {
    await migrate(sql);

    return {sql};
  }

  try {
    await migrate(sql, DEFERRED);
  } catch {
    // Perhaps it needed a deferred step after all: do every step, in order.
    await migrate(sql);

    return {sql};
  }

  const [state] = await sql.query<{pending: number[]; leftovers: boolean}>(
    `select
       array(select id from unnest($1::int[]) id where id not in (select id from schema_migrations)) as pending,
       exists (select 1 from unnest($2::text[]) name where to_regclass(name) is not null) as leftovers`,
    [`{${[...DEFERRED.keys()].join(',')}}`, `{${LEFTOVERS.join(',')}}`],
  );

  if (state!.pending.length === 0 && !state!.leftovers) return {sql};

  return deferred(sql, new Set(state!.pending));
}

/** Not on a new database, where every step is instant, nor for a role that row-level security hides accounts from. */
async function canDefer(sql: Sql): Promise<boolean> {
  const [row] = await sql.query<{ok: boolean}>(
    `select to_regclass('schema_migrations') is not null and (rolsuper or rolbypassrls) as ok
     from pg_roles where rolname = current_user`,
  );

  return row?.ok ?? false;
}

function deferred(sql: SessionSql, pending: ReadonlySet<number>): Upgraded {
  const stop = new AbortController();

  let markScrubbed = () => {};

  const scrubbed = new Promise<void>(resolve => {
    markScrubbed = resolve;
  });

  let running: Promise<void> | undefined;

  const run = async () => {
    const started = performance.now();

    try {
      await sql.session(stop.signal, query =>
        finish(query, pending, markScrubbed),
      );

      console.error(
        `Finished the database update in ${Math.round(performance.now() - started)} ms`,
      );
    } catch (err) {
      if (stop.signal.aborted) return;
      console.error(
        'Could not finish the database update; trying again next launch:',
        err,
      );

      // A half-built index would keep its disk space until then.
      await sql.session(stop.signal, dropLeftovers).catch(() => {});
    } finally {
      markScrubbed();
    }
  };

  const start = () => (running ??= run());

  // Until the scrub is done, a row an old version saved with `\u0000` fails the query that reads a field of it. That
  // query changed nothing, so it waits for the scrub, as the whole app used to, and runs again.
  const afterScrub = async <T>(attempt: () => Promise<T>): Promise<T> => {
    try {
      return await attempt();
    } catch (err) {
      if ((err as {code?: unknown}).code !== NUL_IN_JSON) throw err;
      void start();
      await scrubbed;

      return attempt();
    }
  };

  return {
    sql: {
      query: (text, params) => afterScrub(() => sql.query(text, params)),
      exec: text => afterScrub(() => sql.exec(text)),
      transaction: fn => afterScrub(() => sql.transaction(fn)),
      async close() {
        stop.abort();
        await running;
        await sql.close();
      },
    },
    finish: start,
  };
}

async function finish(
  query: Query,
  pending: ReadonlySet<number>,
  markScrubbed: () => void,
): Promise<void> {
  // Two hosts can share a development database: one of them does this. Not waiting for the lock, because
  // `create index concurrently` waits for every statement that began before it, including one waiting for this lock.
  const [lock] = await query<{ok: boolean}>(
    `select pg_try_advisory_lock(hashtext('finish_upgrade:' || current_schema())) as ok`,
  );

  if (!lock?.ok) return;
  await dropLeftovers(query);

  // First what queries can fail on, then what they're slower without. `->>` can't read a body holding `\u0000`, so the
  // turn indexes also need the scrub before them.
  if (pending.has(15)) await scrubNulRows(query, [THREAD_EVENTS_TARGET]);

  if (pending.has(17)) {
    await scrubNulRows(query, REMAINING_NUL_TARGETS);
    await recordMigration(query, 17);
  }

  markScrubbed();

  if (pending.has(15)) {
    await buildIndex(query, TURN_FINISHED);
    await recordMigration(query, 15);
  }

  if (pending.has(16)) {
    await buildIndex(query, TURN_STARTED);
    await recordMigration(query, 16);
  }

  if (pending.has(11)) {
    await backfillEventCounts(query);
    await buildIndex(query, MANIFEST);
    const extSchema = await btreeGinSchema(query);
    if (extSchema) await buildIndex(query, accountSearch(extSchema));
    await recordMigration(query, 11);
  }
}

async function dropLeftovers(query: Query): Promise<void> {
  for (const name of LEFTOVERS)
    await query(`drop index concurrently if exists ${name}`);
}

/** Builds an index without blocking writes, unless it's there. */
async function buildIndex(query: Query, {name, on}: HeavyIndex): Promise<void> {
  const [row] = await query<{built: boolean}>(
    'select to_regclass($1) is not null as built',
    [name],
  );

  if (row!.built) return;
  await query(`create index concurrently ${name}${BUILDING} on ${on}`);
  await query(`alter index ${name}${BUILDING} rename to ${name}`);
}

/** Migration 11's backfill, a few threads at a time so none stays locked for long. */
async function backfillEventCounts(query: Query): Promise<void> {
  for (;;) {
    const [batch] = await query<{size: number}>(
      `with batch as (
         select account_id, thread_id
         from thread_logs
         where event_count is null or event_count_version is distinct from version
         limit 50
       ), counted as (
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
         from batch b
         where l.account_id = b.account_id and l.thread_id = b.thread_id
           -- Checked again on the row as it is once locked: a save in the meantime has counted it already.
           and (l.event_count is null or l.event_count_version is distinct from l.version)
       )
       select count(*)::int as size from batch`,
    );

    if (batch!.size === 0) return;
  }
}

/** Where `btree_gin` is, installing it if needed; undefined where it can't be, and the search index is skipped. */
async function btreeGinSchema(query: Query): Promise<string | undefined> {
  await query(
    `do $$
     begin
       perform pg_advisory_xact_lock(hashtext('n8n_loop_btree_gin'));
       create extension if not exists btree_gin schema public;
     exception
       when insufficient_privilege or feature_not_supported or undefined_file or undefined_object then
         null;
     end
     $$`,
  );

  const [row] = await query<{schema: string}>(
    `select n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'btree_gin'`,
  );

  return row?.schema;
}
