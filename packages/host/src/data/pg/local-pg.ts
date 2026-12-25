import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import EmbeddedPostgresImport from 'embedded-postgres';

import {ServerSql} from './server-sql';
import type {SessionSql, Sql, SqlValue} from './sql';

// Handle both ESM default export and CJS `{__esModule: true, default}` interop when bundled into Electron main/server.
const EmbeddedPostgres = (
  typeof EmbeddedPostgresImport === 'function'
    ? EmbeddedPostgresImport
    : (
        EmbeddedPostgresImport as unknown as {
          default: typeof EmbeddedPostgresImport;
        }
      ).default
) as typeof EmbeddedPostgresImport;

/**
 * Env var pointing at an already-running local Postgres cluster (e.g. started by `apps/desktop/scripts/dev.mjs` so
 * `electron-vite --watch` restarts reuse a warm cluster). When set, `openLocalPostgres()` connects to it directly
 * with one schema per `dir` instead of spawning its own cluster.
 */
export const LOCAL_PG_URL_ENV = 'N8N_WERK_LOCAL_PG_URL';
const LEGACY_LOCAL_PG_URL_ENV = 'N8N_LOOP_LOCAL_PG_URL';

/** Shared local Postgres URL from either `N8N_WERK_LOCAL_PG_URL` or legacy `N8N_LOOP_LOCAL_PG_URL`. */
export function localPgUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    env[LOCAL_PG_URL_ENV]?.trim() ||
    env[LEGACY_LOCAL_PG_URL_ENV]?.trim() ||
    undefined
  );
}

const PG_USER = 'postgres';
const PG_PASSWORD = 'loop-local-pg';

/** Stable Postgres schema name for a directory, so profiles stay isolated on a shared local Postgres cluster. */
export function localPgSchema(dir: string): string {
  const hash = createHash('sha256')
    .update(resolve(dir))
    .digest('hex')
    .slice(0, 16);

  return `loop_${hash}`;
}

/** Finds an unused TCP port on localhost. */
function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();

      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not determine free port.')));

        return;
      }

      const {port} = addr;
      server.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function normalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Returns the command line for `pid` on POSIX, `null` if it exited, or `undefined` if it cannot be inspected. */
function processCommand(pid: number): string | null | undefined {
  if (process.platform === 'win32') return undefined;

  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    return out || null;
  } catch (err) {
    // `ps` exits with status 1 when the process no longer exists.
    if ((err as {status?: number}).status === 1) return null;

    return undefined;
  }
}

function isPostgresCommand(cmd: string): boolean {
  return /(?:^|\/|\\)postgres(?:\.exe)?(?:\s|$)/i.test(cmd);
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  return !isProcessAlive(pid);
}

/**
 * Cleans up a `postmaster.pid` left behind by a killed/crashed Postgres process (or an APFS clone of a running
 * data folder):
 * - If the PID is dead, recycled by a non-Postgres process, or belongs to a Postgres running on a different data
 *   directory (e.g. a cloned profile), removes the stale `postmaster.pid`.
 * - If the PID is a live `postgres` process still holding THIS exact `pgDir` (e.g. orphaned after an unclean app
 *   exit), stops it cleanly with SIGINT (PostgreSQL fast shutdown), escalating to SIGKILL if needed.
 */
export async function clearStalePid(
  pgDir: string,
  onLog?: (line: string) => void,
): Promise<void> {
  const pidFile = join(pgDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const lines = readFileSync(pidFile, 'utf8').split(/\r?\n/);
    const pid = Number(lines[0]?.trim());
    const recordedDir = lines[1]?.trim();

    if (!isProcessAlive(pid)) {
      unlinkSync(pidFile);

      return;
    }

    const targetDir = normalizePath(pgDir);

    // A `postmaster.pid` copied from another live cluster (e.g. APFS clone) points at a different directory:
    // remove our stale copy without touching that other cluster's process.
    if (recordedDir && normalizePath(recordedDir) !== targetDir) {
      unlinkSync(pidFile);

      return;
    }

    const cmd = processCommand(pid);

    if (cmd === null) {
      if (!isProcessAlive(pid)) unlinkSync(pidFile);

      return;
    }

    if (cmd === undefined) {
      // Cannot inspect the process on this platform; let Postgres report any lock problem itself.
      return;
    }

    if (!isPostgresCommand(cmd)) {
      // The PID was recycled by an unrelated process.
      unlinkSync(pidFile);

      return;
    }

    const dirCandidates = new Set([pgDir, resolve(pgDir), targetDir]);
    const matchesThisDir =
      (recordedDir && normalizePath(recordedDir) === targetDir) ||
      [...dirCandidates].some(dir => cmd.includes(dir));

    if (!matchesThisDir) {
      unlinkSync(pidFile);

      return;
    }

    // Verified orphaned `postgres` holding this exact data directory: request PostgreSQL fast shutdown (SIGINT).
    const log = onLog ?? (line => console.error(`[pg] ${line}`));
    log(`stopping orphaned postgres (pid ${pid}) for ${pgDir}`);

    try {
      process.kill(pid, 'SIGINT');
    } catch {
      // Already exited.
    }

    let exited = await waitForExit(pid, 3_000);

    if (!exited) {
      log(
        `orphaned postgres (pid ${pid}) did not exit on SIGINT; sending SIGKILL`,
      );

      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }

      exited = await waitForExit(pid, 1_000);
    }

    if (exited && existsSync(pidFile)) unlinkSync(pidFile);
  } catch {
    // Let Postgres report any genuine lock problem itself.
  }
}

/**
 * Starts (initialising if needed) an embedded native Postgres cluster in `pgDir` on a free localhost port.
 * Returns the connection URL and a `stop()` function that shuts the cluster down cleanly.
 */
export async function startEmbeddedPostgres(options: {
  databaseDir: string;
  persistent?: boolean;
  onLog?: (line: string) => void;
  onError?: (err: unknown) => void;
}): Promise<{url: string; port: number; stop: () => Promise<void>}> {
  const {databaseDir, persistent = true} = options;
  mkdirSync(databaseDir, {recursive: true, mode: 0o700});
  await clearStalePid(databaseDir, options.onLog);

  const port = await findFreePort();
  const errorLines: string[] = [];
  const forwardError = options.onError ?? (err => console.error('[pg]', err));
  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    user: PG_USER,
    password: PG_PASSWORD,
    authMethod: 'password',
    persistent,
    // Remakes the binaries' symlinks when their postinstall didn't run (npm skips install scripts it wasn't allowed).
    autoRehydrateSymlinks: true,
    // Always initialize clusters with UTF8 so Finder-launched apps (LC_CTYPE=C) never default to SQL_ASCII,
    // where json ->> rejects any \u escape above \u007f.
    initdbFlags: ['-E', 'UTF8', '--no-locale'],
    // Keep Postgres strictly on loopback and tune planner defaults for local SSD/NVMe.
    // Only allocate larger buffer pools for persistent non-test clusters so parallel test clusters stay lightweight.
    postgresFlags: [
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      'random_page_cost=1.1',
      ...(persistent && !process.env.NODE_TEST_CONTEXT
        ? [
            '-c',
            'shared_buffers=256MB',
            '-c',
            'effective_cache_size=2GB',
            '-c',
            'work_mem=16MB',
            '-c',
            'maintenance_work_mem=128MB',
          ]
        : []),
    ],
    onLog: options.onLog ?? (() => {}),
    onError: err => {
      const text = err instanceof Error ? err.message : String(err ?? '');

      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) errorLines.push(trimmed);
      }

      if (errorLines.length > 20) errorLines.splice(0, errorLines.length - 20);
      forwardError(err);
    },
  });

  const runPg = async (step: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      // `embedded-postgres` rejects with `undefined` when `pg_ctl` fails after logging to `onError`.
      let detail = errorLines.slice(-3).join(' | ');

      if (err instanceof Error && err.message) {
        detail = err.message;
      } else if (typeof err === 'string' && err.trim()) {
        detail = err.trim();
      }

      throw new Error(
        detail
          ? `Local Postgres failed to ${step}: ${detail}`
          : `Local Postgres failed to ${step}.`,
        err instanceof Error ? {cause: err} : undefined,
      );
    }
  };

  if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
    await runPg('initialise', () => pg.initialise());
  }

  await runPg('start', () => pg.start());

  const url = `postgres://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${port}/postgres`;
  let stopped = false;

  return {
    url,
    port,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await pg.stop();
    },
  };
}

class EmbeddedPostgresSql implements SessionSql {
  private closed = false;

  constructor(
    private readonly inner: ServerSql,
    private readonly cleanup: () => Promise<void>,
  ) {}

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

  session<T>(
    signal: AbortSignal,
    fn: (query: Sql['query']) => Promise<T>,
  ): Promise<T> {
    return this.inner.session(signal, fn);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    try {
      await this.inner.close();
    } finally {
      await this.cleanup();
    }
  }
}

/** The PostgreSQL major version bundled by `embedded-postgres`. */
const EMBEDDED_PG_MAJOR = '17';

/**
 * Refuses a database this Postgres can't open, with words the user can act on. Releases before 0.1.56 kept data in
 * PGlite (Postgres 18 files), and later ones moved it into Postgres 17 on first launch. That step is gone, so a folder
 * no newer version has opened has to go through one of those first.
 */
export function assertSupportedCluster(pgDir: string): void {
  let version: string;

  try {
    version = readFileSync(join(pgDir, 'PG_VERSION'), 'utf8').trim();
  } catch {
    return;
  }

  if (!version || version === EMBEDDED_PG_MAJOR) return;

  throw new Error(
    `Your data at ${pgDir} is from an older Boxy (database version ${version}) that this version can't open. Install any Boxy from 0.1.56 to 0.1.78, open it once to upgrade your data, then update again.`,
  );
}

/**
 * Opens a local native Postgres database:
 * - When `N8N_LOOP_LOCAL_PG_URL` is set and `dir` does NOT already contain its own on-disk Postgres cluster
 *   (`PG_VERSION`), connects to that warm shared cluster using a schema isolated to `dir` (used in `pnpm desktop`
 *   dev mode so watch restarts don't cold-start Postgres).
 * - If `dir` already contains its own `PG_VERSION` (e.g. a pre-seeded database folder, a cloned profile, or a
 *   migrated user data folder), always starts embedded Postgres directly on `dir` so its on-disk data is preserved.
 * - Otherwise starts an embedded native Postgres cluster: persisted in `dir` when provided, or in an ephemeral temp
 *   folder (removed on `close()`) when `dir` is omitted (e.g. unit tests).
 */
export async function openLocalPostgres(dir?: string): Promise<SessionSql> {
  const sharedUrl = localPgUrl();

  const hasOwnCluster = Boolean(dir && existsSync(join(dir, 'PG_VERSION')));

  if (sharedUrl && !hasOwnCluster) {
    const schema = dir
      ? localPgSchema(dir)
      : `werk_ephemeral_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    return new ServerSql(sharedUrl, schema, undefined, {createSchema: true});
  }

  const persistent = Boolean(dir);
  const databaseDir = dir ?? mkdtempSync(join(tmpdir(), 'n8n-werk-pg-'));

  if (persistent) assertSupportedCluster(databaseDir);

  const cluster = await startEmbeddedPostgres({databaseDir, persistent});

  try {
    const inner = new ServerSql(cluster.url);

    return new EmbeddedPostgresSql(inner, async () => {
      await cluster.stop();
      if (!persistent) rmSync(databaseDir, {recursive: true, force: true});
    });
  } catch (err) {
    await cluster.stop().catch(() => {});
    if (!persistent) rmSync(databaseDir, {recursive: true, force: true});
    throw err;
  }
}
