// Builds a frozen copy of the app into .stable/ and launches it detached so the copy keeps running
// while the terminal closes or the agent edits the source, unlike `dev`, which relaunches on changes.
// Leaves the shared node_modules Electron bundle untouched; for a full macOS Boxy.app bundle, use `pnpm desktop:package:mac`.
import {spawn, spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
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

export function runningStablePid(
  stableDir,
  isAlive = pid => {
    try {
      process.kill(pid, 0);

      return true;
    } catch (err) {
      return err && typeof err === 'object' && err.code === 'EPERM';
    }
  },
) {
  const pidFile = join(stableDir, 'pid');
  if (!existsSync(pidFile)) return null;

  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;

  return isAlive(pid) ? pid : null;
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
  isAlive,
  onForegroundExit = code => process.exit(code ?? 0),
} = {}) {
  const {noBuild, foreground} = parseStableArgs(argv);
  const stablePkg = stablePackageJson(pkg);

  if (!noBuild) {
    const activePid = runningStablePid(stableDir, isAlive);

    if (activePid !== null) {
      throw new Error(
        `Boxy stable snapshot is already running (pid ${activePid}). Quit it first or pass --no-build.`,
      );
    }

    rmSync(stableDir, {recursive: true, force: true});
    mkdirSync(stableDir, {recursive: true});
    buildFn(join(stableDir, 'out'));
    writeFileSync(join(stableDir, 'package.json'), JSON.stringify(stablePkg));
  }

  const electron = electronBinary ?? createRequire(import.meta.url)('electron');
  const child = spawnFn(
    electron,
    [stableDir],
    stableSpawnOptions({cwd: rootDir, env, foreground}),
  );

  if (child.pid) {
    mkdirSync(stableDir, {recursive: true});
    writeFileSync(join(stableDir, 'pid'), `${child.pid}\n`);
  }

  if (foreground) {
    child.on('exit', code => {
      try {
        rmSync(join(stableDir, 'pid'), {force: true});
      } catch {}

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
