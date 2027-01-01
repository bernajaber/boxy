// Builds and packages a local ad-hoc macOS Boxy.app without Apple Developer ID or notarization.
// The resulting app uses ~/Library/Application Support/Boxy and bundles Resources/bin/boxy + Resources/cli.
import {execFileSync} from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = join(SCRIPT_DIR, '..');

const APPLE_SIGNING_ENV_KEYS = [
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_KEYCHAIN_PROFILE',
  'APPLE_TEAM_ID',
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_NAME',
];

export function parseLocalMacArgs(
  argv = process.argv.slice(2),
  hostArch = process.arch,
) {
  let arch = hostArch === 'x64' ? 'x64' : 'arm64';
  let skipBuild = false;
  let installDir = null;
  let openApp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--no-build') {
      skipBuild = true;
    } else if (arg === '--open') {
      openApp = true;
    } else if (arg === '--install') {
      const next = argv[i + 1];

      if (next && !next.startsWith('-')) {
        installDir = resolve(next);
        i++;
      } else {
        installDir = '/Applications';
      }
    } else if (arg === '--install-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-'))
        throw new Error('--install-dir requires a directory path.');
      installDir = resolve(next);
      i++;
    } else if (arg === '--arch') {
      const next = argv[i + 1];
      if (next !== 'arm64' && next !== 'x64')
        throw new Error(
          `--arch must be "arm64" or "x64", got ${JSON.stringify(next)}.`,
        );
      arch = next;
      i++;
    } else if (arg === '--help' || arg === '-h') {
      return {arch, skipBuild, installDir, openApp, help: true};
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {arch, skipBuild, installDir, openApp, help: false};
}

/**
 * Strips Apple signing/notarization variables and disables CSC auto-discovery so electron-builder
 * produces an ad-hoc macOS bundle without querying Keychain or notarytool.
 */
export function localMacEnv(baseEnv = process.env) {
  const env = {...baseEnv};

  for (const key of APPLE_SIGNING_ENV_KEYS) delete env[key];
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';

  return env;
}

/** Where electron-builder `--mac dir` writes Boxy.app for a given architecture. */
export function localMacAppPath(desktopRoot, arch) {
  const outFolder = arch === 'x64' ? 'mac' : `mac-${arch}`;

  return join(desktopRoot, 'dist', outFolder, 'Boxy.app');
}

/** Verifies the packaged Boxy.app contains the desktop binary, Info.plist branding, and bundled `boxy` CLI. */
export function verifyLocalMacBundle(appPath) {
  const requiredFiles = [
    join(appPath, 'Contents', 'MacOS', 'Boxy'),
    join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
    join(appPath, 'Contents', 'Resources', 'cli', 'werk.mjs'),
    join(appPath, 'Contents', 'Resources', 'cli', 'app-modules.mjs'),
    join(appPath, 'Contents', 'Info.plist'),
  ];

  for (const file of requiredFiles) {
    if (!existsSync(file)) {
      throw new Error(`Packaged bundle is missing required file: ${file}`);
    }
  }

  for (const bin of [
    join(appPath, 'Contents', 'MacOS', 'Boxy'),
    join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
  ]) {
    accessSync(bin, constants.X_OK);
  }

  const plist = readFileSync(join(appPath, 'Contents', 'Info.plist'), 'utf8');

  if (!plist.includes('com.bernajaber.boxy')) {
    throw new Error(
      `Expected CFBundleIdentifier com.bernajaber.boxy in ${join(appPath, 'Contents', 'Info.plist')}.`,
    );
  }

  if (!plist.includes('<string>Boxy</string>')) {
    throw new Error(
      `Expected CFBundleName Boxy in ${join(appPath, 'Contents', 'Info.plist')}.`,
    );
  }

  return {
    appPath,
    binary: join(appPath, 'Contents', 'MacOS', 'Boxy'),
    cliLauncher: join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
  };
}

/** Copies Boxy.app into `installDir/Boxy.app` using `ditto` on macOS (preserving symlinks and signatures). */
export function installLocalMacApp(appPath, installDir, run = execFileSync) {
  mkdirSync(installDir, {recursive: true});
  const dest = join(installDir, 'Boxy.app');
  if (existsSync(dest)) rmSync(dest, {recursive: true, force: true});
  run('/usr/bin/ditto', [appPath, dest], {stdio: 'inherit'});

  return dest;
}

function main() {
  const options = parseLocalMacArgs();

  if (options.help) {
    console.log(
      [
        'Usage: node scripts/package-local-mac.mjs [options]',
        '',
        'Options:',
        '  --arch <arm64|x64>    Target macOS architecture (defaults to host arch)',
        '  --no-build            Skip rebuilding @n8n-werk/cli and electron-vite',
        '  --install [dir]       Copy Boxy.app into /Applications (or [dir])',
        '  --install-dir <dir>   Copy Boxy.app into <dir>/Boxy.app',
        '  --open                Launch Boxy.app after packaging',
      ].join('\n'),
    );

    return;
  }

  if (process.platform !== 'darwin') {
    throw new Error('Local macOS packaging requires macOS (darwin).');
  }

  const env = localMacEnv(process.env);

  const run = (cmd, args) => {
    console.log(`\n$ ${cmd} ${args.join(' ')}`);
    execFileSync(cmd, args, {cwd: DESKTOP_ROOT, stdio: 'inherit', env});
  };

  if (!options.skipBuild) {
    run('pnpm', ['--filter', '@n8n-werk/cli', 'build']);
    run('pnpm', ['exec', 'electron-vite', 'build']);
  }

  run('pnpm', [
    'exec',
    'electron-builder',
    '--config',
    'electron-builder.local-mac.yml',
    '--mac',
    'dir',
    `--${options.arch}`,
    '--publish',
    'never',
  ]);

  const builtApp = localMacAppPath(DESKTOP_ROOT, options.arch);
  verifyLocalMacBundle(builtApp);

  const finalApp = options.installDir
    ? installLocalMacApp(builtApp, options.installDir)
    : builtApp;

  const userDataDir = join(homedir(), 'Library', 'Application Support', 'Boxy');

  console.log(`\nPackaged local Boxy.app: ${finalApp}`);
  console.log(`User data folder: ${userDataDir}`);
  console.log(
    `CLI launcher: ${join(finalApp, 'Contents', 'Resources', 'bin', 'boxy')}`,
  );

  console.log(
    'To install `boxy` on PATH: place Boxy.app in /Applications or ~/Applications, then open Settings → Terminal → Shell.',
  );

  if (options.openApp) {
    execFileSync('/usr/bin/open', [finalApp], {stdio: 'inherit'});
  }
}

const isEntrypoint =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) main();
