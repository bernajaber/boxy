import type {Batch, DataBackend} from '../backend';
import {RevConflict} from '../record';
import type {DocumentStore, EntryLog, LogTail} from '../storage';
import {
  bodyJson,
  insertRows,
  LOCAL_ACCOUNT_ID,
  nextVersion,
  pgTextArray,
} from './pg-helpers';
import type {Sql} from './sql';

/** Records as rows of one table, by account_id, kind and id, each kind in its own order. Writes are saved before they resolve. */
export class PgRecords implements DataBackend {
  constructor(
    private readonly sql: Sql,
    private readonly accountId: string = LOCAL_ACCOUNT_ID,
  ) {}

  async load(kind: string): Promise<unknown[]> {
    const rows = await this.sql.query<{data: unknown}>(
      'select data from records where account_id = $1 and kind = $2 order by pos, id',
      [this.accountId, kind],
    );

    return rows.map(r => r.data);
  }

  async collectionVersion(kind: string): Promise<number> {
    const rows = await this.sql.query<{version: string}>(
      'select version::text as version from collection_versions where account_id = $1 and kind = $2',
      [this.accountId, kind],
    );

    return rows[0] ? Number(rows[0].version) : 0;
  }

  async nextEpoch(): Promise<string> {
    const rows = await this.sql.query<{v: string}>(
      "select nextval('change_epochs')::text as v",
    );

    return rows[0]!.v;
  }

  async write(batch: Batch): Promise<void> {
    const acct = this.accountId;

    await this.sql.transaction(async tx => {
      for (const [kind, write] of Object.entries(batch)) {
        if (write.expectedRev) {
          const ids = Object.keys(write.expectedRev);

          if (ids.length > 0) {
            const current = await tx.query<{id: string; rev: string | null}>(
              'select id, rev::text as rev from records where account_id = $1 and kind = $2 and id = any($3::text[])',
              [acct, kind, pgTextArray(ids)],
            );

            const byId = new Map(
              current.map(r => [r.id, r.rev === null ? 0 : Number(r.rev)]),
            );

            for (const [id, expected] of Object.entries(write.expectedRev)) {
              const actual = byId.has(id) ? byId.get(id)! : null;
              if (actual !== expected)
                throw new RevConflict(kind, id, expected, actual);
            }
          }
        }

        if (write.delete.length > 0) {
          await tx.query(
            'delete from records where account_id = $1 and kind = $2 and id = any($3::text[])',
            [acct, kind, pgTextArray(write.delete)],
          );

          const now = Date.now();
          await insertRows(
            tx,
            'sync_tombstones',
            ['account_id', 'kind', 'id', 'deleted_at'],
            write.delete.map(id => [acct, kind, id, now]),
            'on conflict (account_id, kind, id) do update set deleted_at = excluded.deleted_at',
          );
        }

        if (write.put.length > 0) {
          const topRows = await tx.query<{top: string | null}>(
            'select max(pos)::text as top from records where account_id = $1 and kind = $2',
            [acct, kind],
          );

          const top = topRows[0]?.top;
          let pos = top === null || top === undefined ? 0 : Number(top) + 1;

          await insertRows(
            tx,
            'records',
            ['account_id', 'kind', 'id', 'rev', 'pos', 'data'],
            write.put.map(row => {
              const r = row as {id: string; rev?: number};

              return [acct, kind, r.id, r.rev ?? null, pos++, bodyJson(row)];
            }),
            `on conflict (account_id, kind, id) do update set data = excluded.data, rev = excluded.rev,
             updated_at = now()`,
          );

          await tx.query(
            'delete from sync_tombstones where account_id = $1 and kind = $2 and id = any($3::text[])',
            [
              acct,
              kind,
              pgTextArray(write.put.map(row => (row as {id: string}).id)),
            ],
          );
        }

        // Reorder rows named in `write.order` without deleting rows created concurrently by another writer.
        if (write.order) {
          await tx.query(
            `update records set pos = o.ord from json_array_elements_text($3::json) with ordinality as o(id, ord)
             where records.account_id = $1 and records.kind = $2 and records.id = o.id
               and records.pos is distinct from o.ord`,
            [acct, kind, write.order],
          );

          await tx.query(
            `with extra as (
               select id, row_number() over (order by pos, id) as rn
               from records
               where account_id = $1 and kind = $2
                 and id not in (select json_array_elements_text($3::json))
             )
             update records
             set pos = $4 + extra.rn
             from extra
             where records.account_id = $1 and records.kind = $2 and records.id = extra.id
               and records.pos is distinct from ($4 + extra.rn)`,
            [acct, kind, write.order, write.order.length],
          );
        }

        await tx.query(
          `insert into collection_versions (account_id, kind, version) values ($1, $2, nextval('versions'))
           on conflict (account_id, kind) do update set version = excluded.version`,
          [acct, kind],
        );
      }
    });
  }

  /** Tombstones for deleted records in this account, used by incremental sync. */
  async tombstones(
    kind?: string,
  ): Promise<{kind: string; id: string; deletedAt: number}[]> {
    const rows = kind
      ? await this.sql.query<{kind: string; id: string; deleted_at: string}>(
          'select kind, id, deleted_at::text as deleted_at from sync_tombstones where account_id = $1 and kind = $2 order by kind, id',
          [this.accountId, kind],
        )
      : await this.sql.query<{kind: string; id: string; deleted_at: string}>(
          'select kind, id, deleted_at::text as deleted_at from sync_tombstones where account_id = $1 order by kind, id',
          [this.accountId],
        );

    return rows.map(r => ({
      kind: r.kind,
      id: r.id,
      deletedAt: Number(r.deleted_at),
    }));
  }

  /** Removes sync tombstones older than `olderThanMs` (epoch ms). Returns the number pruned. */
  async pruneTombstones(olderThanMs: number): Promise<number> {
    const rows = await this.sql.query<{id: string}>(
      'delete from sync_tombstones where account_id = $1 and deleted_at < $2 returning id',
      [this.accountId, olderThanMs],
    );

    return rows.length;
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Documents as rows, kept in memory once read: this process is the database's only writer (the data folder's lock
 * makes sure), so what it last read or wrote is what's there.
 */
export class PgDocuments implements DocumentStore {
  private readonly cache = new Map<
    string,
    {text: string; version: number} | null
  >();

  constructor(
    private readonly sql: Sql,
    /**
     * Also written to these files, for whoever reads them before any host starts: main reads feature flags from
     * settings.json at launch.
     */
    private readonly mirror?: {names: readonly string[]; to: DocumentStore},
    private readonly accountId: string = LOCAL_ACCOUNT_ID,
    /** When true (e.g. multi-instance Cloud Run), bypasses the in-memory read cache so other instances' writes are visible. */
    private readonly sharedWriter = false,
  ) {}

  async read(name: string): Promise<string | undefined> {
    return (await this.get(name))?.text;
  }

  async write(name: string, text: string): Promise<void> {
    const acct = this.accountId;
    const version = await this.sql.transaction(async tx => {
      const v = await nextVersion(tx);
      await tx.query(
        `insert into documents (account_id, name, body, version) values ($1, $2, $3, $4)
         on conflict (account_id, name) do update set body = excluded.body, version = excluded.version, updated_at = now()`,
        [acct, name, text, v],
      );

      return v;
    });

    this.cache.set(name, {text, version});
    if (this.mirror?.names.includes(name))
      await this.mirror.to.write(name, text);
  }

  async version(name: string): Promise<number> {
    return (await this.get(name))?.version ?? 0;
  }

  async setAside(name: string, reason: string): Promise<void> {
    const aside = `${name}.corrupt-${Date.now()}`;
    console.error(
      `${name} couldn't be read (${reason}); set it aside as ${aside}.`,
    );

    await this.sql.query(
      'update documents set name = $3 where account_id = $1 and name = $2',
      [this.accountId, name, aside],
    );

    this.cache.delete(name);
  }

  /** Drops what it remembers, after the table was changed behind its back. */
  forget(): void {
    this.cache.clear();
  }

  /** Every document's name, for copying out. */
  async names(): Promise<string[]> {
    const rows = await this.sql.query<{name: string}>(
      'select name from documents where account_id = $1 order by name',
      [this.accountId],
    );

    return rows.map(r => r.name).filter(n => !n.includes('.corrupt-'));
  }

  private async get(
    name: string,
  ): Promise<{text: string; version: number} | null> {
    if (!this.sharedWriter) {
      const cached = this.cache.get(name);
      if (cached !== undefined) return cached;
    }

    const rows = await this.sql.query<{body: string; version: string}>(
      'select body, version::text as version from documents where account_id = $1 and name = $2',
      [this.accountId, name],
    );

    const row = rows[0];
    const doc = row ? {text: row.body, version: Number(row.version)} : null;
    if (!this.sharedWriter) this.cache.set(name, doc);

    return doc;
  }
}

/** A `PgEntryLog` cursor: the newest `seq` covered, how many rows are, and the newest one's checksum. */
const LOG_CURSOR = /^(\d{1,18}):(\d{1,18}):([0-9a-f]{32})$/;

/** Logs as rows by stream, in the order they were added. */
export class PgEntryLog implements EntryLog {
  constructor(
    private readonly sql: Sql,
    private readonly accountId: string = LOCAL_ACCOUNT_ID,
  ) {}

  async append(stream: string, entries: readonly unknown[]): Promise<void> {
    if (entries.length === 0) return;
    const acct = this.accountId;
    await this.sql.transaction(async tx =>
      insertRows(
        tx,
        'log_entries',
        ['account_id', 'stream', 'entry'],
        entries.map(e => [acct, stream, bodyJson(e)]),
      ),
    );
  }

  async replace(stream: string, entries: readonly unknown[]): Promise<void> {
    const acct = this.accountId;
    await this.sql.transaction(async tx => {
      await tx.query(
        'delete from log_entries where account_id = $1 and stream = $2',
        [acct, stream],
      );

      if (entries.length > 0) {
        await insertRows(
          tx,
          'log_entries',
          ['account_id', 'stream', 'entry'],
          entries.map(e => [acct, stream, bodyJson(e)]),
        );
      }
    });
  }

  async read<T>(stream: string): Promise<T[]> {
    const rows = await this.sql.query<{body: string}>(
      `select '[' || coalesce(string_agg(entry::text, ',' order by seq), '') || ']' as body
       from log_entries where account_id = $1 and stream = $2`,
      [this.accountId, stream],
    );

    return JSON.parse(rows[0]!.body) as T[];
  }

  async readSince<T>(stream: string, cursor?: string): Promise<LogTail<T>> {
    const [, seq, count, sum] = LOG_CURSOR.exec(cursor ?? '') ?? [];

    // `seq` alone can't be trusted: another host's row can commit after a newer one, and `replace` gives every row a
    // new one. Counting what the cursor covers finds both, and the checksum a cursor synced from another database.
    // One statement, so the rows and the cursor covering them are of the same moment.
    const rows = await this.sql.query<{
      body: string;
      resumed: boolean;
      cursor: string | null;
    }>(
      `with covered as (
         select count(*) as n,
           coalesce(count(*) = $4::bigint and $5 = (
             select md5(entry::text) from log_entries where account_id = $1 and stream = $2 and seq = $3::bigint
           ), false) as resumed
         from log_entries where account_id = $1 and stream = $2 and seq <= $3::bigint
       ), fresh as (
         select '[' || coalesce(string_agg(entry::text, ',' order by seq), '') || ']' as body,
           count(*) as n, max(seq) as last
         from log_entries where account_id = $1 and stream = $2
           and seq > (select case when resumed then $3::bigint else 0 end from covered)
       )
       select body, resumed,
         case when fresh.n = 0 then case when resumed then $6 end
         else last || ':' || (fresh.n + case when resumed then covered.n else 0 end) || ':' || (
           select md5(entry::text) from log_entries where account_id = $1 and stream = $2 and seq = last
         ) end as cursor
       from covered, fresh`,
      [
        this.accountId,
        stream,
        seq ?? '0',
        count ?? '0',
        sum ?? '',
        cursor ?? '',
      ],
    );

    const row = rows[0]!;

    return {
      entries: JSON.parse(row.body) as T[],
      resumed: row.resumed,
      ...(row.cursor && {cursor: row.cursor}),
    };
  }

  async streams(prefix: string): Promise<string[]> {
    // Recursive loose index scan (skip scan) on log_entries_pkey(account_id, stream, seq):
    // touches one B-tree leaf per distinct stream instead of scanning all log rows.
    const rows = await this.sql.query<{stream: string}>(
      `with recursive s as (
         (
           select stream
           from log_entries
           where account_id = $1
           order by stream asc
           limit 1
         )
         union all
         (
           select l.stream
           from s
           join lateral (
             select stream
             from log_entries
             where account_id = $1 and stream > s.stream
             order by stream asc
             limit 1
           ) l on true
         )
       )
       select stream
       from s
       where left(stream, length($2)) = $2
       order by stream`,
      [this.accountId, prefix],
    );

    return rows.map(r => r.stream);
  }
}
