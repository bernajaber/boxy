import {randomUUID} from 'node:crypto';

import type {Sql, SqlValue} from './sql';

type OrgEventSource = 'thread' | 'session_summary' | (string & {});

export interface OrgEventInput {
  id?: string;
  sourceType: OrgEventSource;
  externalId: string;
  team?: string;
  /** ACL tag: `'org'`, `'team:<id>'`, or `'private'` (default `'org'`). */
  visibility?: string;
  authorId?: string;
  title: string;
  body: string;
  sourceUrl?: string;
  occurredAt: number;
  metadata?: Record<string, unknown>;
}

export interface OrgEventRecord extends OrgEventInput {
  id: string;
  visibility: string;
  ingestedAt: number;
  metadata: Record<string, unknown>;
}

/**
 * Writer for Postgres `org_events` (e.g. Observer `session_summary` rows).
 * Reads go through the unified `events` view via `query_memory`.
 */
export class PgOrgEventStore {
  constructor(
    private readonly sql: Sql,
    private readonly accountId = 'local',
  ) {}

  /** Idempotently ingests or updates an event keyed by `(account_id, source_type, external_id)`. */
  async upsert(input: OrgEventInput): Promise<OrgEventRecord> {
    const id = input.id ?? `oe_${randomUUID()}`;
    const visibility = input.visibility ?? 'org';
    const ingestedAt = Date.now();
    const metadata = input.metadata ?? {};

    const rows = await this.sql.query<{id: string}>(
      `insert into org_events (
         account_id, id, source_type, external_id, team, visibility, author_id,
         title, body, source_url, occurred_at, ingested_at, metadata
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::json)
       on conflict (account_id, source_type, external_id) do update set
         team = excluded.team,
         visibility = excluded.visibility,
         author_id = excluded.author_id,
         title = excluded.title,
         body = excluded.body,
         source_url = excluded.source_url,
         occurred_at = excluded.occurred_at,
         ingested_at = excluded.ingested_at,
         metadata = excluded.metadata
       returning id`,
      [
        this.accountId,
        id,
        input.sourceType,
        input.externalId,
        input.team ?? null,
        visibility,
        input.authorId ?? null,
        input.title,
        input.body,
        input.sourceUrl ?? null,
        input.occurredAt,
        ingestedAt,
        JSON.stringify(metadata),
      ] as SqlValue[],
    );

    return {
      ...input,
      id: rows[0]?.id ?? id,
      visibility,
      ingestedAt,
      metadata,
    };
  }

  async removeSummary(threadId: string): Promise<void> {
    await this.sql.query(
      "delete from org_events where account_id = $1 and source_type = 'session_summary' and external_id = $2",
      [this.accountId, threadId],
    );
  }

  /** Deletes the summaries that earlier versions left when they deleted a thread. */
  async removeOrphanSummaries(): Promise<void> {
    await this.sql.query(
      `delete from org_events e
       where e.account_id = $1 and e.source_type = 'session_summary'
         and not exists (
           select 1 from thread_logs l
           where l.account_id = e.account_id and l.thread_id = e.external_id
         )`,
      [this.accountId],
    );
  }

  /** Bulk ingests events in a single transaction. */
  async upsertBatch(inputs: readonly OrgEventInput[]): Promise<number> {
    if (inputs.length === 0) return 0;
    await this.sql.transaction(async tx => {
      const store = new PgOrgEventStore(tx, this.accountId);

      for (const item of inputs) {
        await store.upsert(item);
      }
    });

    return inputs.length;
  }
}
