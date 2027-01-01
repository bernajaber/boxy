// Builds a frozen copy of the app into .stable/ and launches it detached so the copy keeps running
// while the terminal closes or the agent edits the source, unlike `dev`, which relaunches on changes.
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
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

/** Renames Electron.app's Info.plist on macOS so the Dock and menu bar show "Boxy" instead of "Electron". */
function labelMacElectronBundle(electronBinary, appName) {
  if (process.platform !== 'darwin') return;

  try {
    const plist = join(dirname(dirname(electronBinary)), 'Info.plist');

    for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
      try {
        execFileSync('plutil', ['-replace', key, '-string', appName, plist]);
      } catch {}
    }
  } catch {}
}

function main() {
  const {noBuild, foreground} = parseStableArgs();
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const stablePkg = stablePackageJson(pkg);

  if (!noBuild) {
    rmSync(stable, {recursive: true, force: true});
    mkdirSync(stable, {recursive: true});
    const build = spawnSync(
      'npx',
      ['electron-vite', 'build', '--outDir', join(stable, 'out')],
      {
        cwd: root,
        stdio: 'inherit',
      },
    );

    if (build.status !== 0) process.exit(build.status ?? 1);
    writeFileSync(join(stable, 'package.json'), JSON.stringify(stablePkg));
  }

  const electron = createRequire(import.meta.url)('electron');
  labelMacElectronBundle(electron, stablePkg.productName);

  const child = spawn(
    electron,
    [stable],
    stableSpawnOptions({cwd: root, env: process.env, foreground}),
  );

  if (foreground) {
    child.on('exit', code => process.exit(code ?? 0));
  } else {
    child.unref();
  }
}

const isEntrypoint =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) main();
