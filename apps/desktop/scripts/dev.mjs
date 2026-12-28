// Runs electron-vite in watch mode against a warm embedded Postgres cluster and treats Ctrl+C
// as a clean exit, so pnpm doesn't report ELIFECYCLE / ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL on shutdown.
import {execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {homedir, userInfo} from 'node:os';
import {dirname, join} from 'node:path';

import EmbeddedPostgres from 'embedded-postgres';

// macOS labels the Dock icon with the bundle name of the running binary, which in dev is
// node_modules' Electron.app ("Electron"). Rename that bundle so dev shows "n8n Werk" too.
if (process.platform === 'darwin') {
  try {
    const binary = createRequire(import.meta.url)('electron');
    const plist = join(dirname(dirname(binary)), 'Info.plist');

    for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
      try {
        execFileSync('plutil', ['-replace', key, '-string', 'Boxy', plist]);
      } catch {}
    }
  } catch {}
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();

      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not find free port.')));

        return;
      }

      const {port} = addr;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function devPgDirFor(product) {
  if (process.platform === 'darwin') {
    return join(
      homedir(),
      'Library',
      'Application Support',
      product,
      'embedded-pg',
    );
  }

  if (process.platform === 'win32') {
    return join(
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
      product,
      'embedded-pg',
    );
  }

  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    product,
    'embedded-pg',
  );
}

function defaultDevPgDir() {
  return devPgDirFor('Boxy Dev');
}

function normalizeDevArgs(argv) {
  const out = [];
  let userDataDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length).trim();
      if (!value) throw new Error('--user-data-dir requires a non-empty path.');
      userDataDir = value;
      out.push(`--user-data-dir=${value}`);
    } else if (arg === '--user-data-dir') {
      const next = argv[i + 1];
      const value = next && !next.startsWith('-') ? next.trim() : '';
      if (!value) throw new Error('--user-data-dir requires a non-empty path.');
      userDataDir = value;
      out.push(`--user-data-dir=${value}`);
      i++;
    } else {
      out.push(arg);
    }
  }

  return {args: out, userDataDir};
}

function resolveDevPgDir(userDataDir, env = process.env) {
  const explicitDir =
    env.N8N_WERK_DEV_PG_DIR?.trim() || env.N8N_LOOP_DEV_PG_DIR?.trim();

  if (explicitDir) return explicitDir;

  if (userDataDir) return join(userDataDir, 'embedded-pg');

  return defaultDevPgDir();
}

const PG_SHMEM_HEADER_SIZES = new Set([56, 40]);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function normalizeDirKey(dir) {
  let resolved = dir;

  try {
    resolved = realpathSync(dir);
  } catch {}

  const cleaned = resolved.replaceAll('\\', '/').replace(/\/+$/, '');

  return process.platform === 'darwin' || process.platform === 'win32'
    ? cleaned.toLowerCase()
    : cleaned;
}

function parsePostmasterShm(pidContent) {
  const lines = pidContent.split(/\r?\n/);
  const pid = Number(lines[0]?.trim());
  const line = lines[6]?.trim();
  if (!Number.isInteger(pid) || pid <= 0 || !line) return null;

  const match = /^(\d+)\s+(\d+)$/.exec(line);
  if (!match) return null;

  const key = Number(match[1]);
  const shmid = Number(match[2]);

  if (
    !Number.isInteger(key) ||
    key <= 0 ||
    !Number.isInteger(shmid) ||
    shmid < 0
  ) {
    return null;
  }

  return {pid, key: key >>> 0, shmid};
}

function isSysvShmExhaustedError(text) {
  return (
    (/could not create shared memory segment/i.test(text) ||
      /shmget\([^)]*\)/i.test(text)) &&
    /No space left on device|ENOSPC|SHMMNI/i.test(text)
  );
}

function listSysvShmSegments() {
  const segments = [];

  if (process.platform === 'linux') {
    try {
      const out = readFileSync('/proc/sysvipc/shm', 'utf8');

      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('key')) continue;

        const parts = line.split(/\s+/);
        if (parts.length < 14) continue;

        const key = Number(parts[0]);
        const id = Number(parts[1]);
        const perms = Number(parts[2]);
        const segsz = Number(parts[3]);
        const cpid = Number(parts[4]);
        const lpid = Number(parts[5]);
        const nattch = Number(parts[6]);
        const uid = Number(parts[7]);
        const dtime = Number(parts[12]);

        if (
          !Number.isInteger(key) ||
          !Number.isInteger(id) ||
          id < 0 ||
          !Number.isInteger(perms) ||
          !Number.isInteger(segsz) ||
          !Number.isInteger(nattch) ||
          !Number.isInteger(uid) ||
          !Number.isInteger(dtime)
        ) {
          continue;
        }

        const permsStr = String(perms);
        const markedDest = permsStr.length >= 4 && permsStr.startsWith('1');
        const mode = permsStr.slice(-3);

        segments.push({
          id,
          key: key >>> 0,
          owner: '',
          uid,
          mode,
          nattch,
          segsz,
          cpid: Number.isInteger(cpid) && cpid > 0 ? cpid : null,
          lpid: Number.isInteger(lpid) && lpid > 0 ? lpid : null,
          detached: dtime > 0,
          markedDest,
        });
      }
    } catch {}

    return segments;
  }

  if (process.platform !== 'darwin') return [];

  try {
    const out = execFileSync('ipcs', ['-ma'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('m ')) continue;

      const parts = line.split(/\s+/);
      if (parts.length < 14) continue;

      const id = Number(parts[1]);
      const key = Number.parseInt(parts[2] ?? '', 16);
      const mode = parts[3] ?? '';
      const owner = parts[4] ?? '';
      const nattch = Number(parts[8]);
      const segsz = Number(parts[9]);
      const cpid = Number(parts[10]);
      const lpid = Number(parts[11]);
      const dtime = parts[13] ?? '';

      if (
        Number.isInteger(id) &&
        id >= 0 &&
        Number.isInteger(key) &&
        Number.isInteger(nattch) &&
        Number.isInteger(segsz)
      ) {
        segments.push({
          id,
          key: key >>> 0,
          owner,
          uid: null,
          mode,
          nattch,
          segsz,
          cpid: Number.isInteger(cpid) && cpid > 0 ? cpid : null,
          lpid: Number.isInteger(lpid) && lpid > 0 ? lpid : null,
          detached: dtime !== '' && dtime !== 'no-entry',
          markedDest: mode.startsWith('D'),
        });
      }
    }

    return segments;
  } catch {
    return [];
  }
}

function isOrphanedPostgresSegment(seg, currentUser, currentUid) {
  const expectedMode = process.platform === 'darwin' ? '--rw-------' : '600';
  const ownerMatches =
    process.platform === 'linux'
      ? currentUid !== null && seg.uid === currentUid
      : seg.owner === currentUser;

  if (!ownerMatches) return false;
  if (seg.nattch !== 0) return false;
  if (!PG_SHMEM_HEADER_SIZES.has(seg.segsz)) return false;
  if (seg.mode !== expectedMode) return false;
  if (!seg.detached || seg.markedDest) return false;
  if (seg.cpid === null || isPidAlive(seg.cpid)) return false;
  if (seg.lpid !== null && isPidAlive(seg.lpid)) return false;

  return true;
}

function removeShmId(id) {
  try {
    execFileSync('ipcrm', ['-m', String(id)], {
      timeout: 2_000,
      stdio: 'ignore',
    });

    return true;
  } catch {
    return false;
  }
}

function removeOrphanedShmSegment(shm) {
  if (
    !shm ||
    !Number.isInteger(shm.pid) ||
    shm.pid <= 0 ||
    !Number.isInteger(shm.shmid) ||
    shm.shmid < 0 ||
    !Number.isInteger(shm.key) ||
    shm.key <= 0 ||
    (process.platform !== 'darwin' && process.platform !== 'linux')
  ) {
    return false;
  }

  let currentUser;

  try {
    currentUser = userInfo().username;
  } catch {
    return false;
  }

  const currentUid =
    typeof process.getuid === 'function' ? process.getuid() : null;

  const seg = listSysvShmSegments().find(
    s => s.id === shm.shmid && s.key === shm.key >>> 0 && s.cpid === shm.pid,
  );

  if (!seg || !isOrphanedPostgresSegment(seg, currentUser, currentUid)) {
    return false;
  }

  return removeShmId(shm.shmid);
}

function reclaimOrphanedPostgresShmSegments() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return 0;

  let currentUser;

  try {
    currentUser = userInfo().username;
  } catch {
    return 0;
  }

  const currentUid =
    typeof process.getuid === 'function' ? process.getuid() : null;

  let removed = 0;

  for (const seg of listSysvShmSegments()) {
    if (
      isOrphanedPostgresSegment(seg, currentUser, currentUid) &&
      removeShmId(seg.id)
    ) {
      removed++;
    }
  }

  if (removed > 0) {
    console.log(
      `[dev] Reclaimed ${removed} orphaned PostgreSQL System V shared memory segment${removed === 1 ? '' : 's'}`,
    );
  }

  return removed;
}

function clearStalePid(pgDir) {
  const pidFile = join(pgDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const content = readFileSync(pidFile, 'utf8');
    const lines = content.split(/\r?\n/);
    const pid = Number(lines[0]?.trim());
    const recordedDir = lines[1]?.trim();
    const recordedDirMatches =
      Boolean(recordedDir) &&
      normalizeDirKey(recordedDir) === normalizeDirKey(pgDir);

    const shm = recordedDirMatches ? parsePostmasterShm(content) : null;

    if (!Number.isInteger(pid) || pid <= 0) {
      if (shm) removeOrphanedShmSegment(shm);
      unlinkSync(pidFile);

      return;
    }

    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err?.code !== 'EPERM') {
        if (shm) removeOrphanedShmSegment(shm);
        unlinkSync(pidFile);
      }
    }
  } catch {}
}

async function startDevPostgres(userDataDir) {
  // Respect an explicit external Postgres URL when the developer already runs one.
  const pgUrl =
    process.env.N8N_WERK_LOCAL_PG_URL?.trim() ||
    process.env.N8N_LOOP_LOCAL_PG_URL?.trim();

  if (pgUrl) {
    return {
      url: pgUrl,
      stop: async () => {},
    };
  }

  const databaseDir = resolveDevPgDir(userDataDir);
  mkdirSync(databaseDir, {recursive: true, mode: 0o700});
  clearStalePid(databaseDir);

  const port = await findFreePort();
  const user = 'postgres';
  const password = 'loop-local-pg';
  const logLines = [];
  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    authMethod: 'password',
    persistent: true,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    onLog: line => {
      logLines.push(String(line));
      if (logLines.length > 40) logLines.splice(0, logLines.length - 40);
    },
    onError: err => console.error('[dev-pg]', err),
  });

  const runWithShmRecovery = async (step, beforeRetry) => {
    try {
      await step();
    } catch (err) {
      const text = [
        err instanceof Error ? err.message : String(err ?? ''),
        ...logLines,
      ].join('\n');

      if (
        !isSysvShmExhaustedError(text) ||
        reclaimOrphanedPostgresShmSegments() === 0
      ) {
        throw err;
      }

      beforeRetry?.();
      await step();
    }
  };

  if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
    await runWithShmRecovery(
      () => pg.initialise(),
      () => {
        if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
          rmSync(databaseDir, {recursive: true, force: true});
          mkdirSync(databaseDir, {recursive: true, mode: 0o700});
        }
      },
    );
  }

  await runWithShmRecovery(() => pg.start());
  const url = `postgres://${user}:${password}@127.0.0.1:${port}/postgres`;
  console.log(`[dev] Postgres ready on 127.0.0.1:${port}`);

  let stopped = false;

  return {
    url,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await pg.stop().catch(() => {});
    },
  };
}

const {args: forwardedArgs, userDataDir} = normalizeDevArgs(
  process.argv.slice(2),
);

const pg = await startDevPostgres(userDataDir);

const child = spawn('electron-vite', ['dev', '--watch', ...forwardedArgs], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    N8N_WERK_LOCAL_PG_URL: pg.url,
    N8N_LOOP_LOCAL_PG_URL: pg.url,
  },
});

let stopping = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    // The terminal already sends SIGINT to the child too; forward in case it didn't.
    stopping = true;
    if (child.exitCode === null) child.kill(signal);
  });
}

child.on('exit', async (code, signal) => {
  await pg.stop();
  if (stopping || signal === 'SIGINT' || signal === 'SIGTERM') process.exit(0);
  process.exit(code ?? 1);
});
