// Builds a frozen copy of the app into .stable/ and launches it detached so the copy keeps running
// while the terminal closes or the agent edits the source, unlike `dev`, which relaunches on changes.
// Leaves the shared node_modules Electron bundle untouched; for a full macOS Boxy.app bundle, use `pnpm desktop:package:mac`.
import {spawn, spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stable = join(root, '.stable');
const MUTEX_RECOVER_MIN_AGE_MS = 1_000;

export function parseStableArgs(argv = process.argv.slice(2)) {
  const noBuild = argv.includes('--no-build');
  const foreground =
    argv.includes('--foreground') || argv.includes('--no-detach');

  return {noBuild, foreground};
}

/**
 * Metadata for `.stable/package.json`: uses `productName` ("Boxy") as both `name` and `productName`
 * so Electron reports "Boxy" instead of `@n8n-werk/desktop` and shares `~/Library/Application Support/Boxy`.
 */
export function stablePackageJson(pkg) {
  const appName = pkg.productName || 'Boxy';

  return {
    name: appName,
    productName: appName,
    version: pkg.version,
    main: './out/main/index.js',
  };
}

export function stableSpawnOptions({cwd, env, foreground}) {
  const cleanEnv = {...env};
  delete cleanEnv.ELECTRON_RENDERER_URL;

  return {
    cwd,
    env: cleanEnv,
    detached: !foreground,
    stdio: foreground ? 'inherit' : 'ignore',
  };
}

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function readPidFile(filePath) {
  try {
    const pid = Number(readFileSync(filePath, 'utf8').trim());

    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function atomicWritePid(filePath, pid) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, `${pid}\n`, {mode: 0o600});

  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}

    throw err;
  }
}

/**
 * Holds an atomic POSIX directory mutex across the entire check -> build -> spawn -> PID-publish
 * transition so spawn and ownership publication are one indivisible step and no contender can
 * displace a live launcher or abandon a live child. Never reclaims a mutex owned by a live PID.
 */
function withLockMutex(mutexDir, isAlive, fn) {
  mkdirSync(dirname(mutexDir), {recursive: true});

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(mutexDir, {mode: 0o700});
      atomicWritePid(join(mutexDir, 'pid'), process.pid);

      try {
        return fn();
      } finally {
        try {
          rmSync(mutexDir, {recursive: true, force: true});
        } catch {}
      }
    } catch (err) {
      if (!(err && typeof err === 'object' && err.code === 'EEXIST')) throw err;

      const ownerPid = readPidFile(join(mutexDir, 'pid'));

      if (ownerPid !== null && isAlive(ownerPid)) {
        throw new Error(
          `Another Boxy stable launch is already in progress (pid ${ownerPid}). Try again in a moment.`,
        );
      }

      try {
        const ageMs = Date.now() - statSync(mutexDir).mtimeMs;

        if (ownerPid !== null || ageMs > MUTEX_RECOVER_MIN_AGE_MS) {
          rmSync(mutexDir, {recursive: true, force: true});
          continue;
        }
      } catch {
        continue;
      }

      throw new Error(
        'Another Boxy stable launch is already in progress. Try again in a moment.',
      );
    }
  }

  throw new Error('Could not acquire Boxy stable snapshot mutex.');
}

function releaseLockIfOwner(lockPath, mutexDir, isAlive, ownerPid) {
  try {
    withLockMutex(mutexDir, isAlive, () => {
      if (readPidFile(lockPath) === ownerPid) {
        try {
          unlinkSync(lockPath);
        } catch {}
      }
    });
  } catch {
    // Another launcher is inspecting the lock; leave it alone.
  }
}

export function runStable({
  argv = process.argv.slice(2),
  rootDir = root,
  stableDir = stable,
  env = process.env,
  pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')),
  electronBinary,
  buildFn = outDir => {
    const build = spawnSync(
      'npx',
      ['electron-vite', 'build', '--outDir', outDir],
      {
        cwd: rootDir,
        stdio: 'inherit',
      },
    );

    if (build.status !== 0) process.exit(build.status ?? 1);
  },
  spawnFn = spawn,
  isAlive = defaultIsAlive,
  onForegroundExit = code => process.exit(code ?? 0),
} = {}) {
  const {noBuild, foreground} = parseStableArgs(argv);
  const stablePkg = stablePackageJson(pkg);
  const lockPath = `${stableDir}.lock`;
  const mutexDir = `${stableDir}.mutex`;

  const child = withLockMutex(mutexDir, isAlive, () => {
    const existingPid = readPidFile(lockPath);

    if (existingPid !== null && isAlive(existingPid)) {
      throw new Error(
        `Boxy stable snapshot is already running (pid ${existingPid}). Quit it first.`,
      );
    }

    if (!noBuild) {
      rmSync(stableDir, {recursive: true, force: true});
      mkdirSync(stableDir, {recursive: true});
      buildFn(join(stableDir, 'out'));
      writeFileSync(join(stableDir, 'package.json'), JSON.stringify(stablePkg));
    } else if (!existsSync(join(stableDir, 'package.json'))) {
      throw new Error(
        `No existing snapshot at ${stableDir}; run without --no-build first.`,
      );
    }

    const electron =
      electronBinary ?? createRequire(import.meta.url)('electron');

    const spawned = spawnFn(
      electron,
      [stableDir],
      stableSpawnOptions({cwd: rootDir, env, foreground}),
    );

    if (spawned.pid) {
      atomicWritePid(lockPath, spawned.pid);
    }

    return spawned;
  });

  const ownerPid = child.pid;

  if (foreground) {
    child.on('exit', code => {
      if (ownerPid) releaseLockIfOwner(lockPath, mutexDir, isAlive, ownerPid);
      onForegroundExit(code ?? 0);
    });
  } else {
    child.unref();
  }

  return child;
}

const isEntrypoint =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) runStable();
