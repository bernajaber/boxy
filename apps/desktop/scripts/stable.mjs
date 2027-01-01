// Builds an immutable copy of the app into `.stable/runs/<id>/` and launches it detached so the copy
// keeps running while the terminal closes, the agent edits the source, or another `desktop:stable` runs.
// Leaves the shared node_modules Electron bundle untouched; for a full macOS Boxy.app bundle, use `pnpm desktop:package:mac`.
import {spawn, spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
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
  onForegroundExit = code => process.exit(code ?? 0),
} = {}) {
  const {noBuild, foreground} = parseStableArgs(argv);
  const stablePkg = stablePackageJson(pkg);
  let snapshotDir;

  if (!noBuild) {
    const runId = `run-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
    const relDir = join('runs', runId);
    snapshotDir = join(stableDir, relDir);
    mkdirSync(snapshotDir, {recursive: true});
    buildFn(join(snapshotDir, 'out'));
    writeFileSync(join(snapshotDir, 'package.json'), JSON.stringify(stablePkg));
    atomicWriteText(join(stableDir, 'current'), `${relDir}\n`);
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
