import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  adHocSignLocalMacBundle,
  installLocalMacApp,
  LOCAL_BUILD_MARKER,
  localMacAppPath,
  localMacEnv,
  markLocalMacBundle,
  parseLocalMacArgs,
  recordLocalInputProvenance,
  verifyLocalInputProvenance,
  verifyLocalMacBundle,
  // @ts-expect-error -- Node ESM script without declaration file
} from '../scripts/package-local-mac.mjs';

function makeFakeBundle(appPath: string, versionTag = 'v1') {
  mkdirSync(join(appPath, 'Contents', 'MacOS'), {recursive: true});
  mkdirSync(join(appPath, 'Contents', 'Resources', 'bin'), {recursive: true});
  mkdirSync(join(appPath, 'Contents', 'Resources', 'cli'), {recursive: true});

  writeFileSync(
    join(appPath, 'Contents', 'MacOS', 'Boxy'),
    `#!/bin/sh\n# ${versionTag}\n`,
    {
      mode: 0o755,
    },
  );

  writeFileSync(
    join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
    '#!/bin/sh\n',
    {mode: 0o755},
  );

  writeFileSync(
    join(appPath, 'Contents', 'Resources', 'cli', 'werk.mjs'),
    'export {};\n',
  );

  writeFileSync(
    join(appPath, 'Contents', 'Resources', 'cli', 'app-modules.mjs'),
    'export {};\n',
  );

  writeFileSync(
    join(appPath, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.bernajaber.boxy</string><key>CFBundleName</key><string>Boxy</string></dict></plist>',
  );

  markLocalMacBundle(appPath);
}

test('parseLocalMacArgs resolves defaults and flags', () => {
  assert.deepEqual(parseLocalMacArgs([], 'arm64'), {
    arch: 'arm64',
    skipBuild: false,
    installDir: null,
    openApp: false,
    help: false,
  });

  assert.deepEqual(parseLocalMacArgs([], 'x64'), {
    arch: 'x64',
    skipBuild: false,
    installDir: null,
    openApp: false,
    help: false,
  });

  assert.deepEqual(
    parseLocalMacArgs(['--no-build', '--arch', 'x64', '--install', '--open']),
    {
      arch: 'x64',
      skipBuild: true,
      installDir: '/Applications',
      openApp: true,
      help: false,
    },
  );

  const custom = parseLocalMacArgs(['--install-dir', '/tmp/my-apps']);
  assert.equal(custom.installDir, '/tmp/my-apps');

  assert.throws(() => parseLocalMacArgs(['--arch', 'ia32']), /arm64.*x64/);
  assert.throws(() => parseLocalMacArgs(['--install-dir']), /requires a dir/);
  assert.throws(() => parseLocalMacArgs(['--bogus']), /Unknown option/);
});

test('localMacEnv strips Apple signing and notary credentials and disables CSC auto-discovery', () => {
  const env = localMacEnv({
    PATH: '/usr/bin',
    APPLE_ID: 'user@example.com',
    APPLE_APP_SPECIFIC_PASSWORD: 'secret',
    APPLE_KEYCHAIN_PROFILE: 'notary',
    APPLE_TEAM_ID: 'TEAM123',
    CSC_LINK: '/tmp/cert.p12',
    CSC_KEY_PASSWORD: 'pw',
    CSC_NAME: 'Developer ID',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
  assert.equal(env.APPLE_ID, undefined);
  assert.equal(env.APPLE_APP_SPECIFIC_PASSWORD, undefined);
  assert.equal(env.APPLE_KEYCHAIN_PROFILE, undefined);
  assert.equal(env.APPLE_TEAM_ID, undefined);
  assert.equal(env.CSC_LINK, undefined);
  assert.equal(env.CSC_KEY_PASSWORD, undefined);
  assert.equal(env.CSC_NAME, undefined);
});

test('localMacAppPath writes to separate dist-local folders away from release dist/', () => {
  assert.equal(
    localMacAppPath('/repo/apps/desktop', 'arm64'),
    '/repo/apps/desktop/dist-local/mac-arm64/Boxy.app',
  );

  assert.equal(
    localMacAppPath('/repo/apps/desktop', 'x64'),
    '/repo/apps/desktop/dist-local/mac/Boxy.app',
  );
});

test('adHocSignLocalMacBundle signs ad-hoc (-) and verifies without Developer ID', () => {
  const calls: Array<{cmd: string; args: string[]}> = [];

  adHocSignLocalMacBundle('/tmp/Boxy.app', (cmd: string, args: string[]) => {
    calls.push({cmd, args});
  });

  assert.deepEqual(calls, [
    {
      cmd: '/usr/bin/codesign',
      args: ['--force', '--deep', '--sign', '-', '/tmp/Boxy.app'],
    },
    {
      cmd: '/usr/bin/codesign',
      args: ['--verify', '--deep', '--strict', '/tmp/Boxy.app'],
    },
  ]);
});

test('verifyLocalMacBundle validates Boxy.app binary, local-build marker, CLI launcher, and Info.plist', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-local-mac-'));
  const appPath = join(root, 'Boxy.app');
  makeFakeBundle(appPath);

  const marker = JSON.parse(
    readFileSync(
      join(appPath, 'Contents', 'Resources', LOCAL_BUILD_MARKER),
      'utf8',
    ),
  );

  assert.deepEqual(marker, {localAdHoc: true});

  const verified = verifyLocalMacBundle(appPath);
  assert.equal(verified.appPath, appPath);
  assert.equal(verified.binary, join(appPath, 'Contents', 'MacOS', 'Boxy'));
  assert.equal(
    verified.cliLauncher,
    join(appPath, 'Contents', 'Resources', 'bin', 'boxy'),
  );

  // Wrong bundle id is rejected.
  writeFileSync(
    join(appPath, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>',
  );

  assert.throws(
    () => verifyLocalMacBundle(appPath),
    /CFBundleIdentifier com\.bernajaber\.boxy/,
  );
});

test('installLocalMacApp rejects same source and destination, stages before swap, and preserves existing app on failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-install-mac-'));
  const buildDir = join(root, 'dist-local', 'mac-arm64');
  const srcApp = join(buildDir, 'Boxy.app');
  makeFakeBundle(srcApp, 'new-v2');

  // Installing onto the build directory itself is refused before touching anything.
  assert.throws(
    () => installLocalMacApp(srcApp, buildDir),
    /Refusing to install Boxy\.app onto its own build directory/,
  );

  assert.ok(existsSync(srcApp));

  const appsDir = join(root, 'Applications');
  const existingApp = join(appsDir, 'Boxy.app');
  makeFakeBundle(existingApp, 'old-v1');

  // A failed ditto copy leaves the existing installation intact.
  assert.throws(
    () =>
      installLocalMacApp(srcApp, appsDir, () => {
        throw new Error('disk full');
      }),
    /disk full/,
  );

  assert.match(
    readFileSync(join(existingApp, 'Contents', 'MacOS', 'Boxy'), 'utf8'),
    /old-v1/,
  );

  // A successful staged copy verifies and swaps in the new bundle cleanly.
  const dest = installLocalMacApp(
    srcApp,
    appsDir,
    (_cmd: string, args: string[]) => {
      makeFakeBundle(args[1]!, 'new-v2');
    },
  );

  assert.equal(dest, existingApp);
  assert.match(
    readFileSync(join(dest, 'Contents', 'MacOS', 'Boxy'), 'utf8'),
    /new-v2/,
  );
});

test('verifyLocalInputProvenance rejects missing provenance and release-modified inputs on --no-build', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-prov-'));
  const desktopRoot = join(root, 'apps', 'desktop');
  const cliDist = join(root, 'apps', 'cli', 'dist');
  mkdirSync(join(desktopRoot, 'out', 'main'), {recursive: true});
  mkdirSync(cliDist, {recursive: true});

  writeFileSync(join(desktopRoot, 'out', 'main', 'index.js'), 'local-main');
  writeFileSync(join(cliDist, 'werk.mjs'), 'local-cli');

  assert.throws(
    () => verifyLocalInputProvenance(desktopRoot),
    /requires local build provenance/,
  );

  recordLocalInputProvenance(desktopRoot);
  verifyLocalInputProvenance(desktopRoot);

  // Overwriting an input (e.g. from a release build) invalidates `--no-build`.
  writeFileSync(join(desktopRoot, 'out', 'main', 'index.js'), 'release-main');
  assert.throws(
    () => verifyLocalInputProvenance(desktopRoot),
    /Build inputs changed since the last local macOS build/,
  );
});
