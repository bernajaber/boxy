// Builds and packages a local ad-hoc macOS Boxy.app without Apple Developer ID or notarization.
// Uses dedicated local inputs (out-local/, ../cli/dist-local/) and output (dist-local/) so it never
// collides with release builds. The resulting app uses ~/Library/Application Support/Boxy, disables
// release auto-updates, and bundles Resources/bin/boxy + Resources/cli.
import {execFileSync} from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = join(SCRIPT_DIR, '..');
export const LOCAL_BUILD_MARKER = 'local-build.json';

const APPLE_SIGNING_ENV_KEYS = [
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_KEYCHAIN_PROFILE',
  'APPLE_TEAM_ID',
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_NAME',
  'N8N_WERK_RELEASE_BUILD',
  'N8N_LOOP_RELEASE_BUILD',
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
 * Strips Apple signing/notarization and release-build variables, disables CSC auto-discovery,
 * and directs `@n8n-werk/cli` builds to `dist-local` so local packaging never shares release inputs.
 */
export function localMacEnv(baseEnv = process.env) {
  const env = {...baseEnv};

  for (const key of APPLE_SIGNING_ENV_KEYS) delete env[key];
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  env.BOXY_CLI_OUT_DIR = 'dist-local';

  return env;
}

/** Where electron-builder `--config electron-builder.local-mac.yml --mac dir` writes Boxy.app. */
export function localMacAppPath(desktopRoot, arch) {
  const outFolder = arch === 'x64' ? 'mac' : `mac-${arch}`;

  return join(desktopRoot, 'dist-local', outFolder, 'Boxy.app');
}

/** Verifies dedicated local build inputs exist before running `--no-build`. */
export function verifyLocalBuildInputs(desktopRoot) {
  const required = [
    join(desktopRoot, 'out-local', 'main', 'index.js'),
    join(desktopRoot, 'out-local', 'preload', 'index.mjs'),
    join(desktopRoot, 'out-local', 'renderer', 'index.html'),
    join(desktopRoot, '..', 'cli', 'dist-local', 'werk.mjs'),
    join(desktopRoot, '..', 'cli', 'dist-local', 'app-modules.mjs'),
  ];

  for (const file of required) {
    if (!existsSync(file)) {
      throw new Error(
        `--no-build requires existing local build input (${file}); run without --no-build first.`,
      );
    }
  }
}

/** Marks the packaged bundle as a local ad-hoc build so release auto-update checks stay disabled. */
export function markLocalMacBundle(appPath) {
  const markerPath = join(appPath, 'Contents', 'Resources', LOCAL_BUILD_MARKER);
  writeFileSync(markerPath, `${JSON.stringify({localAdHoc: true}, null, 2)}\n`);

  return markerPath;
}

/** Applies an explicit ad-hoc signature (`-`) and verifies it without touching Keychain or Developer IDs. */
export function adHocSignLocalMacBundle(appPath, run = execFileSync) {
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  });

  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], {
    stdio: 'inherit',
  });
}

/** Verifies the packaged Boxy.app contains the desktop binary, Info.plist branding, local marker, and bundled `boxy` CLI. */
export function verifyLocalMacBundle(appPath) {
  const requiredFiles = [
    join(appPath, 'Contents', 'MacOS', 'Boxy'),
    join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
    join(appPath, 'Contents', 'Resources', 'cli', 'werk.mjs'),
    join(appPath, 'Contents', 'Resources', 'cli', 'app-modules.mjs'),
    join(appPath, 'Contents', 'Resources', LOCAL_BUILD_MARKER),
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

/**
 * Stages and verifies Boxy.app beside `installDir/Boxy.app`, then swaps it in with rollback safety
 * so a failed copy never deletes an existing working installation (or the source bundle itself).
 */
export function installLocalMacApp(
  appPath,
  installDir,
  run = execFileSync,
  verify = verifyLocalMacBundle,
) {
  const src = resolve(appPath);
  const targetDir = resolve(installDir);
  const dest = join(targetDir, 'Boxy.app');

  if (src === dest) {
    throw new Error(
      `Refusing to install Boxy.app onto its own build directory (${dest}).`,
    );
  }

  mkdirSync(targetDir, {recursive: true});
  const suffix = `${process.pid}-${Date.now()}`;
  const staged = join(targetDir, `.Boxy.app.staging-${suffix}`);
  const backup = join(targetDir, `.Boxy.app.backup-${suffix}`);

  try {
    run('/usr/bin/ditto', [src, staged], {stdio: 'inherit'});
    verify(staged);

    const hadExisting = existsSync(dest);

    if (hadExisting) renameSync(dest, backup);

    try {
      renameSync(staged, dest);
    } catch (swapErr) {
      if (hadExisting && existsSync(backup) && !existsSync(dest)) {
        try {
          renameSync(backup, dest);
        } catch {}
      }

      throw swapErr;
    }

    if (hadExisting) rmSync(backup, {recursive: true, force: true});

    return dest;
  } finally {
    if (existsSync(staged)) rmSync(staged, {recursive: true, force: true});
  }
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
        '  --no-build            Skip rebuilding @n8n-werk/cli and electron-vite (reuses out-local/ and cli/dist-local/)',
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

  if (options.skipBuild) {
    verifyLocalBuildInputs(DESKTOP_ROOT);
  } else {
    run('pnpm', ['--filter', '@n8n-werk/cli', 'build']);
    run('pnpm', ['exec', 'electron-vite', 'build', '--outDir', 'out-local']);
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
  markLocalMacBundle(builtApp);
  adHocSignLocalMacBundle(builtApp);
  verifyLocalMacBundle(builtApp);

  const finalApp = options.installDir
    ? installLocalMacApp(builtApp, options.installDir)
    : builtApp;

  const userDataDir = join(homedir(), 'Library', 'Application Support', 'Boxy');

  console.log(`\nPackaged local ad-hoc Boxy.app: ${finalApp}`);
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
