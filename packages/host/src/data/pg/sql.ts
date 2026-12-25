/** A value a query can take: JSON-able values are sent as JSON text, the rest as Postgres reads them. */
export type SqlValue = string | number | boolean | null | object;

/**
 * The one async query layer the Postgres backend talks to. Implemented by native `pg` against either an embedded
 * local Postgres cluster on desktop or Cloud SQL on the cloud server, so both share the exact same SQL and storage
 * code.
 */
export interface Sql {
  /** Runs one statement with `$1`… parameters and gives its rows. */
  query<T = Record<string, unknown>>(
    text: string,
    params?: readonly SqlValue[],
  ): Promise<T[]>;
  /** Runs statements with no parameters, e.g. a migration. */
  exec(text: string): Promise<void>;
  /** Runs `fn` in a transaction: committed when it resolves, rolled back when it rejects. Nested calls join the outer one. */
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** An `Sql` that can also hold one connection for long-running maintenance. */
export interface SessionSql extends Sql {
  /**
   * Runs `fn` on one connection, outside a transaction (which `create index concurrently` refuses) and without the
   * statement time limit. Aborting `signal` cancels the statement it's on and refuses the next.
   */
  session<T>(
    signal: AbortSignal,
    fn: (query: Sql['query']) => Promise<T>,
  ): Promise<T>;
}

/** A query parameter as Postgres's text format takes it. */
export function param(value: SqlValue): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'number') return String(value);

  return JSON.stringify(value);
}
