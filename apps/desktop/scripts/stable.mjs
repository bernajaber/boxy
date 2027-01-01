// Builds a frozen copy of the app into .stable/ and launches it detached so the copy keeps running
// while the terminal closes or the agent edits the source, unlike `dev`, which relaunches on changes.
// Leaves the shared node_modules Electron bundle untouched; for a full macOS Boxy.app bundle, use `pnpm desktop:package:mac`.
import {spawn, spawnSync} from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stable = join(root, '.stable');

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

function readLockPid(lockPath) {
  try {
    const pid = Number(readFileSync(lockPath, 'utf8').trim());

    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Atomically acquires `.stable.lock` beside `stableDir` (with `O_EXCL`) so concurrent launches and
 * `--no-build` retries cannot race or delete an active snapshot out from under a running process.
 */
function acquireStableLock(stableDir, isAlive = defaultIsAlive) {
  const lockPath = `${stableDir}.lock`;
  mkdirSync(dirname(lockPath), {recursive: true});

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);

      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }

      return lockPath;
    } catch (err) {
      if (!(err && typeof err === 'object' && err.code === 'EEXIST')) throw err;
      const existingPid = readLockPid(lockPath);

      if (existingPid !== null && isAlive(existingPid)) {
        throw new Error(
          `Boxy stable snapshot is already running (pid ${existingPid}). Quit it first.`,
        );
      }

      // Stale lock from an exited process; clear once and retry acquisition.
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }

  throw new Error('Could not acquire Boxy stable snapshot lock.');
}

function releaseLockIfOwner(lockPath, ownerPid) {
  if (readLockPid(lockPath) === ownerPid) {
    try {
      unlinkSync(lockPath);
    } catch {}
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
  const lockPath = acquireStableLock(stableDir, isAlive);

  let child;

  try {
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

    child = spawnFn(
      electron,
      [stableDir],
      stableSpawnOptions({cwd: rootDir, env, foreground}),
    );

    if (child.pid) {
      writeFileSync(lockPath, `${child.pid}\n`);
    } else {
      releaseLockIfOwner(lockPath, process.pid);
    }
  } catch (err) {
    releaseLockIfOwner(lockPath, process.pid);
    throw err;
  }

  const ownerPid = child.pid;

  if (foreground) {
    child.on('exit', code => {
      if (ownerPid) releaseLockIfOwner(lockPath, ownerPid);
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
