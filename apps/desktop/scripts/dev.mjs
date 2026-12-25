// Runs electron-vite in watch mode against a warm embedded Postgres cluster and treats Ctrl+C
// as a clean exit, so pnpm doesn't report ELIFECYCLE / ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL on shutdown.
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, unlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {homedir} from 'node:os';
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

function clearStalePid(pgDir) {
  const pidFile = join(pgDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;

  try {
    const pid = Number(
      readFileSync(pidFile, 'utf8').split(/\r?\n/, 1)[0]?.trim(),
    );

    if (!Number.isInteger(pid) || pid <= 0) {
      unlinkSync(pidFile);

      return;
    }

    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err?.code !== 'EPERM') unlinkSync(pidFile);
    }
  } catch {}
}

async function startDevPostgres() {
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

  const databaseDir = defaultDevPgDir();
  mkdirSync(databaseDir, {recursive: true, mode: 0o700});
  clearStalePid(databaseDir);

  const port = await findFreePort();
  const user = 'postgres';
  const password = 'loop-local-pg';
  const pg = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    authMethod: 'password',
    persistent: true,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    onLog: () => {},
    onError: err => console.error('[dev-pg]', err),
  });

  if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
    await pg.initialise();
  }

  await pg.start();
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

const pg = await startDevPostgres();

const child = spawn(
  'electron-vite',
  ['dev', '--watch', ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      N8N_WERK_LOCAL_PG_URL: pg.url,
      N8N_LOOP_LOCAL_PG_URL: pg.url,
    },
  },
);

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
