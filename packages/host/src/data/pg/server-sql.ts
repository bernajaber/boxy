import {createHmac, randomBytes} from 'node:crypto';

import {Client, Pool, type PoolClient, types} from 'pg';

import {param, type ReaderScope, type Sql, type SqlValue} from './sql';

// Keep int8 (OID 20) as text: storage code parses timestamps/numbers explicitly.
types.setTypeParser(20, v => v);

/** How long one statement may take before Postgres cancels it. */
const STATEMENT_MS = 60_000;
/** How long `pool.connect()` waits for a free connection before failing fast instead of hanging requests. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long an idle pooled connection stays open before being returned to Postgres (keeps Cloud SQL connection count low). */
const IDLE_TIMEOUT_MS = 30_000;
/** Recycle pooled connections after this many checkouts to cap per-connection memory growth. */
const MAX_USES = 7_500;
/** Default shared pool size: fits comfortably under Cloud SQL db-f1-micro (~25 max connections). */
const DEFAULT_POOL_MAX = 15;
/** The role migration 9 makes, with rights on `memory_api` only. */
const READER_ROLE = 'loop_memory_reader';
const INSUFFICIENT_PRIVILEGE = '42501';
/** Reader connections open at once; more queries wait their turn. */
const READER_POOL_MAX = 4;

const VALID_SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const VALID_ACCOUNT = /^[a-zA-Z0-9_-]{1,64}$/;

export interface SharedPoolOptions {
  /** Maximum concurrent connections in this pool (default 15). */
  max?: number;
  /** Statement timeout in ms (default 60_000). */
  statementTimeoutMs?: number;
  /** Connection acquisition timeout in ms (default 10_000). */
  connectionTimeoutMs?: number;
  /** Idle connection timeout in ms (default 30_000). */
  idleTimeoutMs?: number;
}

export interface SharedPoolStats {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  max: number;
}

/**
 * One shared `pg.Pool` owned by the server process. Individual accounts borrow lightweight scoped `Sql` handles
 * (`forAccount(accountId)`) that set `app.account_id` per transaction via `SET LOCAL`, so thousands of accounts share
 * one small connection pool while Postgres Row-Level Security enforces strict tenant isolation.
 */
export class SharedPgPool {
  readonly pool: Pool;
  private readonly maxConnections: number;
  private readers: Promise<Pool> | null = null;
  private closed = false;

  constructor(
    private readonly url: string,
    options: SharedPoolOptions = {},
  ) {
    this.maxConnections = options.max ?? DEFAULT_POOL_MAX;
    this.pool = new Pool({
      connectionString: url,
      max: this.maxConnections,
      maxUses: MAX_USES,
      statement_timeout: options.statementTimeoutMs ?? STATEMENT_MS,
      connectionTimeoutMillis:
        options.connectionTimeoutMs ?? CONNECT_TIMEOUT_MS,
      idleTimeoutMillis: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
      allowExitOnIdle: true,
    });

    // Prevent unhandled pool idle-client errors from crashing the process; the pool replaces broken clients.
    this.pool.on('error', err => {
      console.error('Postgres pool error:', err.message);
    });

    // The pool only listens to idle clients. One that loses its connection while in use fails the query it runs, or
    // the next one; without a listener its error would also end the process.
    this.pool.on('connect', client => client.on('error', () => {}));
  }

  /** Live pool connection metrics for diagnostics and leak/saturation assertions. */
  stats(): SharedPoolStats {
    return {
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
      max: this.maxConnections,
    };
  }

  /** A scoped `Sql` handle for one tenant (`app.account_id` set via `SET LOCAL` on every query/transaction). */
  forAccount(
    accountId: string,
    schema?: string,
    options?: {createSchema?: boolean},
  ): Sql {
    return new ScopedPoolSql(this, {
      accountId,
      schema,
      createSchema: options?.createSchema ?? false,
    });
  }

  /** A scoped `Sql` handle for a specific schema without a tenant (e.g. `directory` or migrations). */
  forSchema(schema?: string, options?: {createSchema?: boolean}): Sql {
    return new ScopedPoolSql(this, {
      schema,
      createSchema: options?.createSchema ?? false,
    });
  }

  async ensureSchema(schema: string): Promise<void> {
    if (!VALID_SCHEMA.test(schema))
      throw new Error(`Invalid schema name "${schema}".`);
    const client = await this.pool.connect();

    try {
      await client.query(`create schema if not exists "${schema}"`);
    } finally {
      client.release();
    }
  }

  /** Ensures a non-superuser app role exists or runs a raw admin query on the shared pool. */
  async query<T = Record<string, unknown>>(
    text: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    if (this.closed) throw new Error('The database is closed.');
    const client = await this.pool.connect();

    try {
      return await runQuery<T>(client, text, params);
    } finally {
      client.release();
    }
  }

  /**
   * `Sql.queryAsReader`. The login is the boundary: whatever the text does, it has no rights to go back to. Each query
   * gets a fresh connection, so it can't leave settings behind for the next, and the account is looked up by the
   * connection's process id in a table the reader can't see, since the text can change `app.account_id`.
   */
  async queryAsReader<T = Record<string, unknown>>(
    text: string,
    scope: ReaderScope,
  ): Promise<T[]> {
    if (this.closed) throw new Error('The database is closed.');
    this.readers ??= this.openReaders().catch(err => {
      this.readers = null;
      throw err;
    });

    const client = await (await this.readers).connect();
    // It can end between two statements, when no query is there to reject; unheard, that would end the process.
    client.on('error', () => {});

    try {
      // One transaction, so all of it runs in one backend. Read committed, to see the row the owner adds meanwhile.
      await client.query('begin isolation level read committed read only');

      const [backend] = await runQuery<{pid: number}>(
        client,
        `select pg_backend_pid() as pid,
           set_config('search_path', 'memory_api', false),
           set_config('app.account_id', $1, false),
           set_config('statement_timeout', $2, false)`,
        [scope.accountId, String(Math.floor(scope.timeoutMs))],
      );

      await this.query(
        `insert into memory_api.readers (pid, account_id, visibilities) values ($1, $2, $3)
         on conflict (pid) do update set account_id = excluded.account_id, visibilities = excluded.visibilities`,
        [backend!.pid, scope.accountId, scope.visibilities],
      );

      // Postgres takes only one statement in this mode, whatever the text hides.
      const statement = {text, queryMode: 'extended'};

      try {
        return (await client.query(statement)).rows as T[];
      } finally {
        // On the pool itself, which `close` leaves open for it. A row that stays is overwritten when its pid is used again.
        await this.pool
          .query('delete from memory_api.readers where pid = $1', [
            backend!.pid,
          ])
          .catch(() => {});
      }
    } finally {
      client.release(true);
    }
  }

  /**
   * Lets the reader role log in, with a password every host on this database works out from its own, or a random one
   * when the owner logs in without.
   */
  private async openReaders(): Promise<Pool> {
    const owner = new Client(this.url);
    const {host, port, database, ssl, password} = owner;
    const readerPassword = createHmac('sha256', password || randomBytes(32))
      .update(READER_ROLE)
      .digest('hex');

    // Locked, since Postgres refuses two changes to one role at the same time.
    await this.pool
      .query(
        `select pg_advisory_xact_lock(hashtext('${READER_ROLE}'));
         alter role ${READER_ROLE} login password '${readerPassword}'`,
      )
      .catch((err: Error & {code?: string}) => {
        if (err.code !== INSUFFICIENT_PRIVILEGE) throw err;
        const user = owner.escapeIdentifier(owner.user ?? '');

        // `set role` needs no such right, but the text of a query can go back from it to everything the owner can do.
        throw new Error(
          `Memory queries need a database user that may let ${READER_ROLE} log in. An administrator of the database can allow it with:\nalter role ${user} createrole; grant ${READER_ROLE} to ${user} with admin option;`,
          {cause: err},
        );
      });

    const pool = new Pool({
      host,
      port,
      database,
      ssl,
      user: READER_ROLE,
      password: readerPassword,
      max: READER_POOL_MAX,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      allowExitOnIdle: true,
    });

    pool.on('error', err => {
      console.error('Postgres reader pool error:', err.message);
    });

    return pool;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await (await this.readers?.catch(() => null))?.end();
    await this.pool.end();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

class ScopedPoolSql implements Sql {
  private readonly schema?: string;
  private readonly accountId?: string;
  private readonly shouldCreateSchema: boolean;
  private schemaReady: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly shared: SharedPgPool,
    options: {schema?: string; accountId?: string; createSchema?: boolean},
  ) {
    if (options.schema && !VALID_SCHEMA.test(options.schema))
      throw new Error(`Invalid schema name "${options.schema}".`);

    if (options.accountId && !VALID_ACCOUNT.test(options.accountId))
      throw new Error(`Invalid account id "${options.accountId}".`);
    this.schema = options.schema;
    this.accountId = options.accountId;
    this.shouldCreateSchema = options.createSchema ?? false;
  }

  async query<T = Record<string, unknown>>(
    text: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    // When tenant-scoped, wrap single statements in a short transaction so `SET LOCAL app.account_id`
    // is strictly transaction-scoped and can never leak across pooled checkouts.
    if (this.accountId) {
      return this.transaction(tx => tx.query<T>(text, params));
    }

    return this.withClient(client => runQuery<T>(client, text, params));
  }

  async exec(text: string): Promise<void> {
    if (this.accountId) {
      await this.transaction(tx => tx.exec(text));

      return;
    }

    await this.withClient(client => runExec(client, text));
  }

  async transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
    return this.withClient(async client => {
      // Combine BEGIN + SET LOCAL statements into a single wire round-trip.
      // Both `schema` and `accountId` are validated against strict identifier regexes in the constructor.
      const preamble = ['begin'];
      if (this.schema)
        preamble.push(`set local search_path to "${this.schema}"`);

      if (this.accountId) {
        preamble.push(`set local app.account_id = '${this.accountId}'`);
      }

      await client.query(preamble.join('; '));

      try {
        const tx: Sql = {
          query: <R = Record<string, unknown>>(
            text: string,
            params: readonly SqlValue[] = [],
          ) => runQuery<R>(client, text, params),
          exec: (text: string) => runExec(client, text),
          transaction: <R>(inner: (nested: Sql) => Promise<R>) => inner(tx),
          queryAsReader: (text, scope) => this.queryAsReader(text, scope),
          close: () => Promise.resolve(),
        };

        const result = await fn(tx);
        await client.query('commit');

        return result;
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      }
    });
  }

  async queryAsReader<T = Record<string, unknown>>(
    text: string,
    scope: ReaderScope,
  ): Promise<T[]> {
    if (this.closed) throw new Error('The database is closed.');

    return this.shared.queryAsReader<T>(text, scope);
  }

  /** Closing a scoped handle only marks this handle closed; the underlying `SharedPgPool` stays open for other accounts. */
  close(): Promise<void> {
    this.closed = true;

    return Promise.resolve();
  }

  private async ensureSchema(): Promise<void> {
    if (!this.schema || !this.shouldCreateSchema) return;

    if (!this.schemaReady) {
      const schema = this.schema;
      this.schemaReady = this.shared.ensureSchema(schema).catch(err => {
        this.schemaReady = null;
        throw err;
      });
    }

    await this.schemaReady;
  }

  private async withClient<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (this.closed || this.shared.isClosed)
      throw new Error('The database is closed.');
    await this.ensureSchema();
    const client = await this.shared.pool.connect();

    try {
      if (this.schema && !this.accountId) {
        await client.query(`set search_path to "${this.schema}"`);
      }

      return await fn(client);
    } finally {
      if (this.schema && !this.accountId) {
        await client.query('reset search_path').catch(() => {});
      }

      client.release();
    }
  }
}

/**
 * Standalone native async Postgres driver backed by its own `pg.Pool`. Useful in tests and scripts; multi-tenant
 * servers should prefer `SharedPgPool` so all accounts share one bounded pool.
 */
export class ServerSql implements Sql {
  private readonly shared: SharedPgPool;
  private readonly inner: Sql;

  constructor(
    url: string,
    schema?: string,
    accountId?: string,
    options?: {createSchema?: boolean; max?: number},
  ) {
    this.shared = new SharedPgPool(url, {max: options?.max ?? 8});
    const createSchema = options?.createSchema ?? Boolean(schema);
    this.inner = accountId
      ? this.shared.forAccount(accountId, schema, {createSchema})
      : this.shared.forSchema(schema, {createSchema});
  }

  query<T = Record<string, unknown>>(
    text: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    return this.inner.query<T>(text, params);
  }

  exec(text: string): Promise<void> {
    return this.inner.exec(text);
  }

  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
    return this.inner.transaction(fn);
  }

  queryAsReader<T = Record<string, unknown>>(
    text: string,
    scope: ReaderScope,
  ): Promise<T[]> {
    return this.inner.queryAsReader<T>(text, scope);
  }

  async close(): Promise<void> {
    await this.inner.close();
    await this.shared.close();
  }
}

async function runQuery<T>(
  client: PoolClient,
  text: string,
  params: readonly SqlValue[],
): Promise<T[]> {
  const res = await client.query({text, values: params.map(param)});

  return (res.rows ?? []) as T[];
}

async function runExec(client: PoolClient, text: string): Promise<void> {
  await client.query(text);
}
