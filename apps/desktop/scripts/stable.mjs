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

function readOwnerFile(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    const [pidStr] = raw.split(':');
    const pid = Number(pidStr);

    return {
      raw,
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    };
  } catch {
    return {raw: null, pid: null};
  }
}

function atomicWriteText(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, content, {mode: 0o600});

  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}

    throw err;
  }
}

function atomicWritePid(filePath, pid) {
  atomicWriteText(filePath, `${pid}\n`);
}

function releaseMutexIfOwned(mutexDir, myOwner) {
  try {
    if (readOwnerFile(join(mutexDir, 'owner')).raw !== myOwner) return;
    const trash = `${mutexDir}.release-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    renameSync(mutexDir, trash);
    rmSync(trash, {recursive: true, force: true});
  } catch {}
}

/**
 * Acquires a POSIX directory mutex using a unique per-launch owner token and a serialized
 * `.recover` gate for stale-lock recovery. Release verifies the owner token before moving the
 * directory aside, and stale recovery re-checks liveness inside the recovery gate and installs
 * the new owner before releasing the gate, so competing contenders cannot remove a newer owner.
 */
function withLockMutex(mutexDir, isAlive, fn) {
  mkdirSync(dirname(mutexDir), {recursive: true});
  const token = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const myOwner = `${process.pid}:${token}`;
  const recoverDir = `${mutexDir}.recover`;

  let acquired = false;

  try {
    mkdirSync(mutexDir, {mode: 0o700});
    atomicWriteText(join(mutexDir, 'owner'), `${myOwner}\n`);
    acquired = true;
  } catch (err) {
    if (!(err && typeof err === 'object' && err.code === 'EEXIST')) throw err;

    // Serialize stale-lock inspection and replacement under a short-lived recovery gate.
    try {
      mkdirSync(recoverDir, {mode: 0o700});
    } catch (recErr) {
      if (recErr && typeof recErr === 'object' && recErr.code === 'EEXIST') {
        throw new Error(
          'Another Boxy stable launch is already in progress. Try again in a moment.',
        );
      }

      throw recErr;
    }

    try {
      const owner = readOwnerFile(join(mutexDir, 'owner'));
      const fallbackPid = owner.pid ?? readPidFile(join(mutexDir, 'pid'));

      if (fallbackPid !== null && isAlive(fallbackPid)) {
        throw new Error(
          `Another Boxy stable launch is already in progress (pid ${fallbackPid}). Try again in a moment.`,
        );
      }

      let ageMs = 0;

      try {
        ageMs = Date.now() - statSync(mutexDir).mtimeMs;
      } catch {
        ageMs = MUTEX_RECOVER_MIN_AGE_MS + 1;
      }

      if (fallbackPid === null && ageMs <= MUTEX_RECOVER_MIN_AGE_MS) {
        throw new Error(
          'Another Boxy stable launch is already in progress. Try again in a moment.',
        );
      }

      const staleTrash = `${mutexDir}.stale-${token}`;

      try {
        renameSync(mutexDir, staleTrash);
        rmSync(staleTrash, {recursive: true, force: true});
      } catch {}

      mkdirSync(mutexDir, {mode: 0o700});
      atomicWriteText(join(mutexDir, 'owner'), `${myOwner}\n`);
      acquired = true;
    } finally {
      try {
        rmSync(recoverDir, {recursive: true, force: true});
      } catch {}
    }
  }

  if (!acquired) {
    throw new Error('Could not acquire Boxy stable snapshot mutex.');
  }

  try {
    return fn();
  } finally {
    releaseMutexIfOwned(mutexDir, myOwner);
  }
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
      try {
        atomicWritePid(lockPath, spawned.pid);
      } catch (err) {
        try {
          process.kill(spawned.pid, 'SIGTERM');
        } catch {}

        throw err;
      }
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
