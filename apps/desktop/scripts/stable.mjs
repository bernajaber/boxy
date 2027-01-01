// Builds an immutable copy of the app into `.stable/runs/<id>/` and launches it detached so the copy
// keeps running while the terminal closes, the agent edits the source, or another `desktop:stable` runs.
// Leaves the shared node_modules Electron bundle untouched; for a full macOS Boxy.app bundle, use `pnpm desktop:package:mac`.
// Run with `--prune` to remove unused historical snapshots and aborted staging folders while keeping the current snapshot.
import {spawn, spawnSync} from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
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

  const prune = argv.includes('--prune');

  return {noBuild, foreground, prune};
}

/**
 * Metadata for each immutable snapshot's `package.json`: uses `productName` ("Boxy") as both `name`
 * and `productName` so Electron reports "Boxy" instead of `@n8n-werk/desktop` and shares `~/Library/Application Support/Boxy`.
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

function resolveCurrentSnapshot(stableDir) {
  const pointerPath = join(stableDir, 'current');

  if (existsSync(pointerPath)) {
    const rel = readFileSync(pointerPath, 'utf8').trim();

    if (rel) {
      const candidate = resolve(stableDir, rel);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
  }

  if (existsSync(join(stableDir, 'package.json'))) return stableDir;

  return null;
}

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function defaultHasLiveStableProcess(stableDir) {
  // Fail closed on Windows or if `ps` cannot confirm quiescence.
  if (process.platform === 'win32') return true;
  const resolved = resolve(stableDir);
  const res = spawnSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'});
  if (res.status !== 0 || !res.stdout) return true;

  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    if (match[2].includes(resolved)) return true;
  }

  return false;
}

function buildingDirPid(name) {
  const match = /^\.building-run-\d+-(\d+)-/.exec(name);
  if (!match) return null;
  const pid = Number(match[1]);

  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Offline cleanup: removes obsolete immutable snapshots and dead `.building-*` staging directories
 * under `.stable/runs/` while preserving `current`. Fails closed where quiescence cannot be
 * guaranteed (Windows, live Boxy stable or builder process, live `.building-*` PID, or any
 * `current` pointer change / launch handoff detected before each removal).
 */
export function pruneStableSnapshots(
  stableDir = stable,
  {
    hasLiveProcess = defaultHasLiveStableProcess,
    isAlive = defaultIsAlive,
    resolveCurrent = resolveCurrentSnapshot,
  } = {},
) {
  const runsDir = join(stableDir, 'runs');
  if (!existsSync(runsDir)) return 0;

  // Snapshot the candidate list and current pointer BEFORE checking quiescence so any snapshot
  // renamed into `runs/` after this point is never a deletion candidate.
  const entries = readdirSync(runsDir);
  const beforeCurrent = resolveCurrent(stableDir);

  if (hasLiveProcess(stableDir)) {
    throw new Error(
      'Cannot prune .stable snapshots while Boxy stable is running or building. Quit Boxy first.',
    );
  }

  for (const entry of entries) {
    if (!entry.startsWith('.building-')) continue;
    const pid = buildingDirPid(entry);

    if (pid === null || isAlive(pid)) {
      throw new Error(
        `Cannot prune .stable snapshots while a build is in progress (${entry}).`,
      );
    }
  }

  let removed = 0;

  for (const entry of entries) {
    const full = resolve(runsDir, entry);
    if (beforeCurrent && full === beforeCurrent) continue;

    // Re-verify quiescence and pointer stability right before each deletion to catch a concurrent
    // publication or launch handoff that started after the initial scan.
    if (resolveCurrent(stableDir) !== beforeCurrent) {
      throw new Error(
        'Aborting .stable prune: a new snapshot was published while pruning.',
      );
    }

    if (hasLiveProcess(stableDir)) {
      throw new Error(
        'Aborting .stable prune: Boxy stable started running or building while pruning.',
      );
    }

    rmSync(full, {recursive: true, force: true});
    removed += 1;
  }

  return removed;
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

    if (build.status !== 0) {
      throw new Error(`electron-vite build exited with ${build.status ?? 1}`);
    }
  },
  spawnFn = spawn,
  hasLiveProcess = defaultHasLiveStableProcess,
  isAlive = defaultIsAlive,
  onForegroundExit = code => process.exit(code ?? 0),
} = {}) {
  const {noBuild, foreground, prune} = parseStableArgs(argv);

  if (prune) {
    return pruneStableSnapshots(stableDir, {hasLiveProcess, isAlive});
  }

  const stablePkg = stablePackageJson(pkg);
  let snapshotDir;

  if (!noBuild) {
    const runId = `run-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
    const runsDir = join(stableDir, 'runs');
    const stagingDir = join(runsDir, `.building-${runId}`);
    const relDir = join('runs', runId);
    snapshotDir = join(stableDir, relDir);
    mkdirSync(stagingDir, {recursive: true});

    try {
      buildFn(join(stagingDir, 'out'));
      writeFileSync(
        join(stagingDir, 'package.json'),
        JSON.stringify(stablePkg),
      );

      // Stage the Boxy icon beside `out/` so `window.ts`'s `../../resources/icon.png` lookup
      // finds the Boxy icon in macOS Dock and Linux/Windows windows.
      const sourceIcon = join(rootDir, 'resources', 'icon.png');

      if (existsSync(sourceIcon)) {
        mkdirSync(join(stagingDir, 'resources'), {recursive: true});
        copyFileSync(sourceIcon, join(stagingDir, 'resources', 'icon.png'));
      }

      renameSync(stagingDir, snapshotDir);
      atomicWriteText(join(stableDir, 'current'), `${relDir}\n`);
    } catch (err) {
      rmSync(stagingDir, {recursive: true, force: true});
      throw err;
    }
  } else {
    snapshotDir = resolveCurrentSnapshot(stableDir);

    if (!snapshotDir) {
      throw new Error(
        `No existing snapshot at ${stableDir}; run without --no-build first.`,
      );
    }
  }

  const electron = electronBinary ?? createRequire(import.meta.url)('electron');

  const child = spawnFn(
    electron,
    [snapshotDir],
    stableSpawnOptions({cwd: rootDir, env, foreground}),
  );

  if (foreground) {
    child.on('exit', code => {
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
