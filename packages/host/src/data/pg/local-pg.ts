import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import {
  access,
  chmod,
  chown,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

import {machineEnv} from '@n8n-werk/sandbox';

import {osPlatform} from '../../platform';
import {ServerSql} from './server-sql';
import type {ReaderScope, Sql, SqlValue} from './sql';
import {
  isSysvShmExhaustedError,
  parsePostmasterShm,
  reclaimOrphanedPostgresShmSegments,
  removeOrphanedShmSegment,
} from './sysv-shm';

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

/** Postgres runs as long as the app, and any process of the user can read its environment, so no keys go in there. */
const postgresEnv = () => machineEnv(process.env, {LC_MESSAGES: 'C'});

const PG_USER = 'postgres';
/**
 * The fixed password Windows still uses. macOS and Linux replace it with a per-start random one through single-user
 * mode, which Windows cannot run under an elevated token without a restricted-token launcher (not in place yet), so
 * on Windows the local database is not yet protected against a same-user process. See docs/windows-plan.md.
 */
const WINDOWS_PG_PASSWORD = 'loop-local-pg';

/** Stable Postgres schema name for a directory, so profiles stay isolated on a shared local Postgres cluster. */
export function localPgSchema(dir: string): string {
  const hash = createHash('sha256')
    .update(osPlatform.pathKey(dir))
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

const processCommand = (pid: number) => osPlatform.processCommand(pid);

export function isPostgresCommand(cmd: string): boolean {
  const exe = cmd.includes('\0') ? (cmd.split('\0', 1)[0] ?? '') : cmd;

  return /(?:^|["/\\])postgres(?:\.exe)?(?:["\s]|$)/i.test(exe);
}

function splitCommandArgs(cmd: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;

    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }

      continue;
    }

    current += ch;
  }

  if (current) args.push(current);

  return args;
}

function extractPgDataDirFromArgv(args: readonly string[]): string | null {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-D' || arg === '--pgdata') return args[i + 1] ?? null;
    if (arg.startsWith('-D') && arg.length > 2) return arg.slice(2);
    if (arg.startsWith('--pgdata=')) return arg.slice('--pgdata='.length);
  }

  return null;
}

/**
 * Reads a POSIX process's kernel-verified working directory (macOS `lsof -a -p <pid> -d cwd -Fn`).
 * PostgreSQL calls `chdir(DataDir)` at startup before writing `postmaster.pid`, so its CWD gives
 * the exact, unambiguous data directory even when the path contains spaces and dashes.
 */
function posixProcessCwd(pid: number): string | undefined {
  if (process.platform === 'win32') return undefined;

  try {
    const out = execFileSync(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );

    const line = out.split(/\r?\n/).find(l => l.startsWith('n'));

    return line ? line.slice(1) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifies whether a live `postgres` process owns `pgDir` / `targetDir` using only exact,
 * unambiguous boundaries:
 * - Linux `/proc/<pid>/cmdline` (NUL-delimited argv)
 * - Windows `Win32_Process.CommandLine` (quoted argv)
 * - macOS kernel-verified `cwd` (`lsof -d cwd`)
 * Returns `'unknown'` whenever exact boundaries cannot be established so callers preserve the lock.
 */
export function classifyPostgresDataDir(
  cmd: string,
  pgDir: string,
  targetDir: string,
  liveCwd?: string,
): 'match' | 'other' | 'unknown' {
  const norm = (s: string) =>
    osPlatform.matchFold(s.replaceAll('\\', '/').replace(/\/+$/, ''));

  const dirCandidates = [...new Set([pgDir, resolve(pgDir), targetDir])]
    .map(norm)
    .filter(Boolean);

  // 1. NUL-delimited argv (Linux /proc/<pid>/cmdline), quoted command line, or unquoted
  // Windows drive/UNC Win32_Process.CommandLine (which always quotes paths containing spaces):
  // exact argument boundaries are preserved.
  if (
    cmd.includes('\0') ||
    cmd.includes('"') ||
    cmd.includes("'") ||
    /^(?:[A-Za-z]:[\\/]|\\\\)/.test(cmd.trim())
  ) {
    const argv = cmd.includes('\0')
      ? cmd.split('\0').filter(Boolean)
      : splitCommandArgs(cmd);

    const pgDataArg = extractPgDataDirFromArgv(argv);
    if (!pgDataArg) return 'unknown';

    const actual = norm(pgDataArg);

    return dirCandidates.some(d => actual === d) ? 'match' : 'other';
  }

  // 2. Kernel-verified working directory (e.g. macOS lsof -d cwd): exact path comparison with no
  // ambiguity even for paths containing spaces and dashes like `/tmp/My Database - backup`.
  if (liveCwd) {
    const cwdNorm = norm(normalizePath(liveCwd));
    const rawCwdNorm = norm(liveCwd);

    return dirCandidates.some(d => cwdNorm === d || rawCwdNorm === d)
      ? 'match'
      : 'other';
  }

  // Cannot establish exact argument boundaries from unquoted `ps` output alone.
  return 'unknown';
}

export function commandMatchesDataDir(
  cmd: string,
  pgDir: string,
  targetDir: string,
): boolean {
  return classifyPostgresDataDir(cmd, pgDir, targetDir) === 'match';
}

interface PostgresBinaries {
  postgres: string;
  initdb: string;
  pg_ctl: string;
}

const POSIX_BIN_PERMISSIONS = 0o555;

export function embeddedPostgresPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  switch (platform) {
    case 'darwin':
      if (arch === 'arm64' || arch === 'x64') {
        return `@embedded-postgres/darwin-${arch}`;
      }

      break;
    case 'linux':
      if (
        arch === 'arm64' ||
        arch === 'arm' ||
        arch === 'ia32' ||
        arch === 'ppc64' ||
        arch === 'x64'
      ) {
        return `@embedded-postgres/linux-${arch}`;
      }

      break;
    case 'win32':
      if (arch === 'x64') {
        return '@embedded-postgres/windows-x64';
      }

      break;
  }

  throw new Error(
    `Unsupported platform/arch for embedded Postgres: ${platform}/${arch}`,
  );
}

function unpackAsarPath(filePath: string): string {
  return filePath.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
}

async function resolvePostgresBinaries(): Promise<PostgresBinaries> {
  const hostRequire = createRequire(import.meta.url);
  const embeddedPgEntry = hostRequire.resolve('embedded-postgres');
  const embeddedPgRequire = createRequire(embeddedPgEntry);
  const pkgName = embeddedPostgresPackageName();
  const pkgEntry = unpackAsarPath(embeddedPgRequire.resolve(pkgName));
  const mod = (await import(pathToFileURL(pkgEntry).href)) as PostgresBinaries;

  return {
    postgres: unpackAsarPath(mod.postgres),
    initdb: unpackAsarPath(mod.initdb),
    pg_ctl: unpackAsarPath(mod.pg_ctl),
  };
}

/**
 * Ensures a bundled Postgres binary is executable without mutating read-only install directories:
 * - On Windows, POSIX mode bits do not govern execution and `chmod` fails with `EPERM` under `Program Files`.
 * - On POSIX, checks `X_OK` first so already-executable binaries on read-only mounts (AppImage, `/Applications`)
 *   never trigger `chmod`.
 */
export async function ensureBinaryExecutable(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === 'win32') return;

  try {
    await access(filePath, fsConstants.X_OK);

    return;
  } catch {
    // Missing execute bit for the current user; try to add read/execute bits below.
  }

  const info = await stat(filePath);

  if ((info.mode & POSIX_BIN_PERMISSIONS) !== POSIX_BIN_PERMISSIONS) {
    await chmod(filePath, info.mode | POSIX_BIN_PERMISSIONS);
  }
}

/**
 * Verifies (and, when writable, rehydrates) POSIX shared-library symlinks bundled by `@embedded-postgres/*`.
 * Read-only installs (AppImage, `/Applications`) already carry intact symlinks and never write to disk.
 */
async function ensurePostgresSymlinks(postgresPath: string): Promise<void> {
  if (process.platform === 'win32') return;

  const packageRoot = resolve(dirname(postgresPath), '..', '..');
  const hydrateScript = join(packageRoot, 'scripts', 'hydrate-symlinks.js');
  if (!existsSync(hydrateScript)) return;

  const {hydrateSymlinks, symlinkFile} = (await import(
    pathToFileURL(hydrateScript).href
  )) as {
    hydrateSymlinks: () => Promise<void>;
    symlinkFile: string;
  };

  if (!symlinkFile || !existsSync(symlinkFile)) return;

  const verify = async () => {
    const entries = JSON.parse(await readFile(symlinkFile, 'utf8')) as Array<{
      target: string;
    }>;

    await Promise.all(
      entries.map(({target}) => access(resolve(packageRoot, target))),
    );
  };

  try {
    await verify();
  } catch {
    await hydrateSymlinks();
    await verify();
  }
}

function resolvePosixRootDropIds(): {uid: number; gid: number} | undefined {
  if (process.platform === 'win32' || process.getuid?.() !== 0) {
    return undefined;
  }

  try {
    const uid = Number.parseInt(
      execFileSync('id', ['-u', PG_USER], {encoding: 'utf8'}).trim(),
      10,
    );

    const gid = Number.parseInt(
      execFileSync('id', ['-g', PG_USER], {encoding: 'utf8'}).trim(),
      10,
    );

    if (Number.isInteger(uid) && Number.isInteger(gid)) {
      return {uid, gid};
    }
  } catch {
    // Handled below.
  }

  throw new Error(
    `Postgres cannot run as root and no "${PG_USER}" user was found to drop privileges to.`,
  );
}

const activePosixChildren = new Set<ChildProcess>();
let exitHookRegistered = false;

function registerPosixExitCleanup(child: ChildProcess): void {
  activePosixChildren.add(child);
  child.once('exit', () => activePosixChildren.delete(child));

  if (exitHookRegistered) return;
  exitHookRegistered = true;

  process.once('exit', () => {
    for (const proc of activePosixChildren) {
      if (proc.pid) {
        try {
          process.kill(proc.pid, 'SIGINT');
        } catch {
          // Process already exited.
        }
      }
    }

    activePosixChildren.clear();
  });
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
  stopOwner?: () => Promise<void>,
): Promise<void> {
  const pidFile = join(pgDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const pidContent = readFileSync(pidFile, 'utf8');
    const lines = pidContent.split(/\r?\n/);
    // Single-user mode (`postgres --single`) records a negative pid; take the magnitude so a live single-user
    // backend counts as alive and is handled like any live owner below, rather than having its lock unlinked.
    const pid = Math.abs(Number(lines[0]?.trim()));
    const recordedDir = lines[1]?.trim();
    const targetDir = normalizePath(pgDir);
    const recordedDirMatches = recordedDir
      ? osPlatform.pathKey(normalizePath(recordedDir)) ===
        osPlatform.pathKey(targetDir)
      : false;

    const shm = recordedDirMatches ? parsePostmasterShm(pidContent) : null;

    if (!isProcessAlive(pid)) {
      if (shm) removeOrphanedShmSegment(shm);
      unlinkSync(pidFile);

      return;
    }

    // A `postmaster.pid` copied from another live cluster (e.g. APFS clone) points at a different directory:
    // remove our stale copy without touching that other cluster's process.
    if (recordedDir && !recordedDirMatches) {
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

    // Independently verify from exact process arguments (Linux /proc/cmdline, Windows CommandLine) or
    // kernel-verified CWD (macOS lsof) that the live process owns this exact data directory.
    // Preserve the lock if ownership cannot be established unambiguously.
    const liveCwd =
      !cmd.includes('\0') && !cmd.includes('"') && !cmd.includes("'")
        ? posixProcessCwd(pid)
        : undefined;

    const ownership = classifyPostgresDataDir(cmd, pgDir, targetDir, liveCwd);
    if (ownership === 'unknown') return;

    if (ownership === 'other') {
      unlinkSync(pidFile);

      return;
    }

    // Verified orphaned `postgres` holding this exact data directory: request PostgreSQL fast shutdown.
    const log = onLog ?? (line => console.error(`[pg] ${line}`));
    log(`stopping orphaned postgres (pid ${pid}) for ${pgDir}`);

    if (stopOwner) {
      await stopOwner().catch(() => {});
    }

    if (isProcessAlive(pid)) {
      osPlatform.killProcessTree(pid, 'SIGINT');
    }

    let exited = await waitForExit(pid, 3_000);

    if (!exited) {
      log(`orphaned postgres (pid ${pid}) did not exit; forcing termination`);
      osPlatform.killProcessTree(pid, 'SIGKILL');
      exited = await waitForExit(pid, 1_000);
      if (shm) removeOrphanedShmSegment(shm);
    }

    if (exited && existsSync(pidFile)) unlinkSync(pidFile);
  } catch {
    // Let Postgres report any genuine lock problem itself.
  }
}

/**
 * Resets the bundled superuser's password on an already-initialised cluster, using single-user mode: it opens the
 * data directory directly, with no listener and no password, so it replaces whatever password is on disk (including
 * the fixed `loop-local-pg` that builds before 0.1.97 baked in). macOS and Linux call it at every start with a fresh
 * random password kept only in memory, so nothing a same-user process can read - the source, the data folder, the
 * environment, the process arguments, the logs - lets it log in to the local database. The password is hex, so the
 * SQL literal needs no escaping.
 *
 * It also parks `loop_memory_reader` at `nologin` with no password: an older cluster may have left it able to log in
 * with a password derived from the former superuser password, and `openReaders()` re-enables it with a fresh one the
 * moment a memory query needs it.
 */
async function resetSuperuserPassword(
  postgresBin: string,
  databaseDir: string,
  password: string,
  permissionIds: {uid: number; gid: number} | undefined,
): Promise<void> {
  await ensureBinaryExecutable(postgresBin);

  await new Promise<void>((resolveReset, rejectReset) => {
    const child = spawn(
      postgresBin,
      ['--single', '-D', databaseDir, '-c', 'exit_on_error=on', PG_USER],
      {
        ...permissionIds,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
        env: postgresEnv(),
      },
    );

    // No exit-cleanup registration: single-user mode exits on its own when the parent closes its stdin pipe (which
    // the OS does on parent exit), and `clearStalePid` recovers a genuinely orphaned one on the next start.
    let stderrOutput = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrOutput += chunk.toString('utf8');
    });

    child.once('error', rejectReset);
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolveReset();

        return;
      }

      // Keep the generated password out of the error (single-user echoes the failing statement).
      const detail = stderrOutput.split(password).join('***').trim();

      rejectReset(
        new Error(
          `password reset failed (code: ${code ?? 'null'}, signal: ${signal ?? 'null'}): ${detail}`,
        ),
      );
    });

    child.stdin?.end(
      `alter role "${PG_USER}" password '${password}';\n` +
        "do $$ begin if exists (select 1 from pg_roles where rolname = 'loop_memory_reader') " +
        'then alter role loop_memory_reader nologin password null; end if; end $$;\n',
    );
  });
}

/**
 * Starts (initialising if needed) an embedded native Postgres cluster in `pgDir` on a free localhost port.
 * Returns the connection URL and a `stop()` function that shuts the cluster down cleanly.
 */
export async function startEmbeddedPostgres(options: {
  databaseDir: string;
  persistent?: boolean;
  onLog?: (line: string) => void;
  /** Called when the cluster quits without `stop()`. Not on Windows, where `pg_ctl` owns the process. */
  onDeath?: (err: Error) => void;
}): Promise<{url: string; port: number; stop: () => Promise<void>}> {
  const {databaseDir, persistent = true} = options;
  mkdirSync(databaseDir, {recursive: true, mode: 0o700});

  const bins = await resolvePostgresBinaries();
  const isWin = process.platform === 'win32';
  const pgLogFile = join(dirname(databaseDir), 'postgres.log');

  // Use `spawn` with `stdio: 'ignore'` instead of `execFile`: on Windows, `postgres.exe` inherits open
  // stdout/stderr pipes from `pg_ctl.exe`, which would keep `execFile` waiting forever after `pg_ctl` exits.
  const runPgCtl = (args: string[]) =>
    new Promise<void>((resolveCtl, rejectCtl) => {
      const child = spawn(bins.pg_ctl, args, {
        windowsHide: true,
        stdio: 'ignore',
        env: postgresEnv(),
      });

      child.once('error', rejectCtl);
      child.once('exit', code => {
        if (code === 0) {
          resolveCtl();

          return;
        }

        const logTail = existsSync(pgLogFile)
          ? readFileSync(pgLogFile, 'utf8')
              .split(/\r?\n/)
              .filter(Boolean)
              .slice(-5)
              .join(' | ')
          : '';

        rejectCtl(
          new Error(logTail || `pg_ctl exited with code ${code ?? 'unknown'}`),
        );
      });
    });

  await clearStalePid(
    databaseDir,
    options.onLog,
    isWin
      ? () => runPgCtl(['stop', '-D', databaseDir, '-m', 'fast'])
      : undefined,
  );

  const port = await findFreePort();
  const errorLines: string[] = [];

  const recordLog = (line: string) => {
    for (const entry of line.split(/\r?\n/)) {
      const trimmed = entry.trim();
      if (trimmed) errorLines.push(trimmed);
    }

    if (errorLines.length > 20) errorLines.splice(0, errorLines.length - 20);
    options.onLog?.(line);
  };

  // Keep Postgres strictly on loopback and tune planner defaults for local SSD/NVMe.
  // Only allocate larger buffer pools for persistent non-test clusters so parallel test clusters stay lightweight.
  const postgresFlags = [
    '-c',
    'listen_addresses=127.0.0.1',
    '-c',
    'random_page_cost=1.1',
    ...(persistent && !process.env.NODE_TEST_CONTEXT
      ? [
          '-c',
          'shared_buffers=64MB',
          '-c',
          'effective_cache_size=512MB',
          '-c',
          'work_mem=4MB',
          '-c',
          'maintenance_work_mem=32MB',
        ]
      : []),
  ];

  const runPg = async (step: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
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

  const runWithShmRecovery = async (
    step: () => Promise<void>,
    beforeRetry?: () => void,
  ) => {
    try {
      await step();
    } catch (err) {
      const text = [
        err instanceof Error ? err.message : String(err),
        ...errorLines,
      ].join('\n');

      if (
        !isSysvShmExhaustedError(text) ||
        reclaimOrphanedPostgresShmSegments(recordLog) === 0
      ) {
        throw err;
      }

      beforeRetry?.();
      await step();
    }
  };

  await ensurePostgresSymlinks(bins.postgres);
  const permissionIds = resolvePosixRootDropIds();

  const freshCluster = !existsSync(join(databaseDir, 'PG_VERSION'));

  // On macOS and Linux the cluster's password is random and lives only in memory, so nothing a same-user process can
  // read lets it log in: a new cluster is initialised with a throwaway password and an existing one is opened as it
  // is, then single-user mode (below) sets the real password before any listener starts, so the real password never
  // lands on disk. Windows keeps the former fixed password for now: `postgres --single` refuses to run under the
  // elevated token CI and some installs use, and dropping that token needs a restricted-token launcher that is not in
  // place yet. See docs/windows-plan.md.
  const password = isWin
    ? WINDOWS_PG_PASSWORD
    : randomBytes(24).toString('hex');

  const initPassword = isWin
    ? WINDOWS_PG_PASSWORD
    : randomBytes(24).toString('hex');

  if (freshCluster) {
    const runInitdb = async () => {
      await ensureBinaryExecutable(bins.initdb);
      await ensureBinaryExecutable(bins.postgres);

      const passwordFile = resolve(
        tmpdir(),
        `n8n-werk-pg-pw-${randomBytes(6).toString('hex')}`,
      );

      await writeFile(passwordFile, `${initPassword}\n`, {mode: 0o600});

      try {
        if (permissionIds) {
          await chown(passwordFile, permissionIds.uid, permissionIds.gid);
        }

        await new Promise<void>((resolveInit, rejectInit) => {
          // Always initialize clusters with UTF8 so Finder-launched apps (LC_CTYPE=C) never default to SQL_ASCII,
          // where json ->> rejects any \u escape above \u007f.
          const child = spawn(
            bins.initdb,
            [
              `--pgdata=${databaseDir}`,
              '--auth=password',
              `--username=${PG_USER}`,
              `--pwfile=${passwordFile}`,
              '--lc-messages=C',
              '-E',
              'UTF8',
              '--no-locale',
            ],
            {
              ...permissionIds,
              windowsHide: true,
              env: postgresEnv(),
            },
          );

          let stderrOutput = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            recordLog(chunk.toString('utf8'));
          });

          child.stderr?.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            stderrOutput += text;
            recordLog(`[STDERR] ${text}`);
          });

          child.once('error', rejectInit);
          child.once('close', (code, signal) => {
            if (code === 0) {
              resolveInit();

              return;
            }

            rejectInit(
              new Error(
                `initdb failed (code: ${code ?? 'null'}, signal: ${signal ?? 'null'}): ${stderrOutput.trim()}`,
              ),
            );
          });
        });
      } finally {
        await unlink(passwordFile).catch(() => {});
      }
    };

    await runPg('initialise', () =>
      runWithShmRecovery(runInitdb, () => {
        if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
          osPlatform.rmSync(databaseDir);
          mkdirSync(databaseDir, {recursive: true, mode: 0o700});
        }
      }),
    );
  }

  // On macOS and Linux, set the real in-memory password through single-user mode: for a fresh cluster initdb only
  // ever saw the throwaway, and for an existing one this replaces whatever is on disk (including the former fixed
  // password). Windows keeps what initdb wrote (see above).
  if (!isWin) {
    await runPg('secure', () =>
      resetSuperuserPassword(
        bins.postgres,
        databaseDir,
        password,
        permissionIds,
      ),
    );
  }

  const url = `postgres://${PG_USER}:${password}@127.0.0.1:${port}/postgres`;

  // On Windows, spawn via `pg_ctl.exe` instead of direct `postgres.exe`: `pg_ctl.exe` automatically drops
  // elevated Administrator tokens via CreateRestrictedToken (just like `initdb.exe`), hides the console window,
  // waits cleanly with `-w`, and performs a clean fast shutdown instead of `taskkill /F`.
  if (isWin) {
    // Keep postgres.log outside databaseDir: on Windows, crash-recovery SyncDataDirectory() walks every file
    // inside PGDATA and hits a sharing violation if pg_ctl holds postgres.log open there.
    const pgOpts = ['-p', String(port), ...postgresFlags].join(' ');
    const pidFile = join(databaseDir, 'postmaster.pid');
    const prevPidContent = existsSync(pidFile)
      ? readFileSync(pidFile, 'utf8')
      : null;

    try {
      await runPg('start', () =>
        runPgCtl([
          'start',
          '-D',
          databaseDir,
          '-l',
          pgLogFile,
          '-w',
          '-o',
          pgOpts,
        ]),
      );
    } catch (err) {
      // If pg_ctl start -w timed out while Postgres is still starting/recovering, stop the server that this
      // invocation started so it does not keep holding databaseDir without a stop handle.
      if (existsSync(pidFile)) {
        const nextPidContent = readFileSync(pidFile, 'utf8');
        const startedPid = Number(nextPidContent.split(/\r?\n/, 1)[0]?.trim());

        if (nextPidContent !== prevPidContent && isProcessAlive(startedPid)) {
          await runPgCtl(['stop', '-D', databaseDir, '-m', 'fast']).catch(() =>
            runPgCtl(['stop', '-D', databaseDir, '-m', 'immediate']).catch(
              () => {},
            ),
          );
        }
      }

      throw err;
    }

    let stopped = false;
    let stopping: Promise<void> | null = null;

    return {
      url,
      port,
      stop: async () => {
        if (stopped) return;
        if (stopping) return stopping;

        stopping = runPgCtl(['stop', '-D', databaseDir, '-m', 'fast'])
          .then(() => {
            stopped = true;
          })
          .finally(() => {
            stopping = null;
          });

        return stopping;
      },
    };
  }

  let child: ChildProcess | undefined;

  const runPosixStart = async () => {
    await ensureBinaryExecutable(bins.postgres);

    await new Promise<void>((resolveStart, rejectStart) => {
      const MAX_STARTUP_STDERR_CHARS = 16 * 1024;
      let settled = false;
      let stderrOutput = '';
      const proc = spawn(
        bins.postgres,
        ['-D', databaseDir, '-p', String(port), ...postgresFlags],
        {
          ...permissionIds,
          env: postgresEnv(),
        },
      );

      child = proc;
      registerPosixExitCleanup(proc);

      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        recordLog(text);

        if (settled) return;

        if (stderrOutput.length < MAX_STARTUP_STDERR_CHARS) {
          stderrOutput += text.slice(
            0,
            MAX_STARTUP_STDERR_CHARS - stderrOutput.length,
          );
        }

        if (text.includes('database system is ready to accept connections')) {
          settled = true;
          stderrOutput = '';
          resolveStart();
        }
      });

      proc.once('error', err => {
        if (settled) return;
        settled = true;
        stderrOutput = '';
        rejectStart(err);
      });

      proc.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        const detail = stderrOutput.trim();
        stderrOutput = '';
        rejectStart(
          new Error(
            detail
              ? `postgres exited before ready (code: ${code ?? 'null'}, signal: ${signal ?? 'null'}): ${detail}`
              : `postgres exited before ready (code: ${code ?? 'null'}, signal: ${signal ?? 'null'})`,
          ),
        );
      });
    });
  };

  await runPg('start', () => runWithShmRecovery(runPosixStart));

  let stopped = false;
  let stopping: Promise<void> | null = null;

  child?.once('exit', (code, signal) => {
    if (stopping) return;
    const detail = errorLines.slice(-3).join(' | ');
    options.onDeath?.(
      new Error(
        `The local database stopped (code: ${code ?? 'null'}, signal: ${signal ?? 'null'}). Its last log lines: ${detail}`,
      ),
    );
  });

  return {
    url,
    port,
    stop: async () => {
      if (stopped) return;
      if (stopping) return stopping;

      stopping = (async () => {
        const proc = child;

        if (proc && proc.exitCode === null && proc.signalCode === null) {
          await new Promise<void>(resolveStop => {
            proc.once('exit', () => resolveStop());
            proc.kill('SIGINT');
          });
        }

        stopped = true;
      })().finally(() => {
        stopping = null;
      });

      return stopping;
    },
  };
}

class EmbeddedPostgresSql implements Sql {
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

  queryAsReader<T = Record<string, unknown>>(
    text: string,
    scope: ReaderScope,
  ): Promise<T[]> {
    return this.inner.queryAsReader<T>(text, scope);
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
 *
 * `onDeath` is called when a cluster started here quits by itself; a shared one isn't this process's to watch.
 */
export async function openLocalPostgres(
  dir?: string,
  onDeath?: (err: Error) => void,
): Promise<Sql> {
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

  const cluster = await startEmbeddedPostgres({
    databaseDir,
    persistent,
    onDeath,
  });

  try {
    const inner = new ServerSql(cluster.url, undefined, undefined, {max: 4});

    return new EmbeddedPostgresSql(inner, async () => {
      await cluster.stop();
      if (!persistent) osPlatform.rmSync(databaseDir);
    });
  } catch (err) {
    await cluster.stop().catch(() => {});
    if (!persistent) osPlatform.rmSync(databaseDir);
    throw err;
  }
}
