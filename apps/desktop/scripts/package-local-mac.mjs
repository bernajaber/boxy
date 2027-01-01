// Builds and packages a local ad-hoc macOS Boxy.app without Apple Developer ID or notarization.
// The resulting app uses ~/Library/Application Support/Boxy, disables release auto-updates,
// and bundles Resources/bin/boxy + Resources/cli.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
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
 * Strips Apple signing/notarization variables and disables CSC auto-discovery so electron-builder
 * skips Keychain queries and notarytool before we apply an explicit ad-hoc signature.
 */
export function localMacEnv(baseEnv = process.env) {
  const env = {...baseEnv};

  for (const key of APPLE_SIGNING_ENV_KEYS) delete env[key];
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';

  return env;
}

/** Where electron-builder `--config electron-builder.local-mac.yml --mac dir` writes Boxy.app. */
export function localMacAppPath(desktopRoot, arch) {
  const outFolder = arch === 'x64' ? 'mac' : `mac-${arch}`;

  return join(desktopRoot, 'dist-local', outFolder, 'Boxy.app');
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** Records SHA-256 provenance of the local build inputs so `--no-build` never packages stale or release artifacts. */
export function recordLocalInputProvenance(desktopRoot) {
  const mainEntry = join(desktopRoot, 'out', 'main', 'index.js');
  const cliEntry = join(desktopRoot, '..', 'cli', 'dist', 'werk.mjs');
  const provenancePath = join(desktopRoot, 'dist-local', '.local-inputs.json');
  mkdirSync(dirname(provenancePath), {recursive: true});

  const record = {
    mode: 'local-mac',
    mainSha256: fileSha256(mainEntry),
    cliSha256: fileSha256(cliEntry),
  };

  writeFileSync(provenancePath, `${JSON.stringify(record, null, 2)}\n`);

  return record;
}

/** Verifies `--no-build` inputs match the last local build provenance (rejecting missing or release-overwritten artifacts). */
export function verifyLocalInputProvenance(desktopRoot) {
  const mainEntry = join(desktopRoot, 'out', 'main', 'index.js');
  const cliEntry = join(desktopRoot, '..', 'cli', 'dist', 'werk.mjs');
  const provenancePath = join(desktopRoot, 'dist-local', '.local-inputs.json');

  if (!existsSync(provenancePath)) {
    throw new Error(
      `--no-build requires local build provenance (${provenancePath}); run without --no-build first.`,
    );
  }

  for (const required of [mainEntry, cliEntry]) {
    if (!existsSync(required)) {
      throw new Error(
        `--no-build requires existing local build output (${required}); run without --no-build first.`,
      );
    }
  }

  const saved = JSON.parse(readFileSync(provenancePath, 'utf8'));

  if (
    saved.mode !== 'local-mac' ||
    saved.mainSha256 !== fileSha256(mainEntry) ||
    saved.cliSha256 !== fileSha256(cliEntry)
  ) {
    throw new Error(
      'Build inputs changed since the last local macOS build (for example, by a release build). Re-run without --no-build.',
    );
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

  if (options.skipBuild) {
    verifyLocalInputProvenance(DESKTOP_ROOT);
  } else {
    run('pnpm', ['--filter', '@n8n-werk/cli', 'build']);
    run('pnpm', ['exec', 'electron-vite', 'build']);
    recordLocalInputProvenance(DESKTOP_ROOT);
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
