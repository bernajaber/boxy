import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  installLocalMacApp,
  localMacAppPath,
  localMacEnv,
  parseLocalMacArgs,
  verifyLocalMacBundle,
  // @ts-expect-error -- Node ESM script without declaration file
} from '../scripts/package-local-mac.mjs';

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

test('localMacAppPath matches electron-builder dir output folders', () => {
  assert.equal(
    localMacAppPath('/repo/apps/desktop', 'arm64'),
    '/repo/apps/desktop/dist/mac-arm64/Boxy.app',
  );

  assert.equal(
    localMacAppPath('/repo/apps/desktop', 'x64'),
    '/repo/apps/desktop/dist/mac/Boxy.app',
  );
});

test('verifyLocalMacBundle validates Boxy.app binary, CLI launcher, and Info.plist', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-local-mac-'));
  const appPath = join(root, 'Boxy.app');
  mkdirSync(join(appPath, 'Contents', 'MacOS'), {recursive: true});
  mkdirSync(join(appPath, 'Contents', 'Resources', 'bin'), {recursive: true});
  mkdirSync(join(appPath, 'Contents', 'Resources', 'cli'), {recursive: true});

  writeFileSync(join(appPath, 'Contents', 'MacOS', 'Boxy'), '#!/bin/sh\n', {
    mode: 0o755,
  });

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

test('installLocalMacApp copies Boxy.app with ditto to target directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxy-install-mac-'));
  const destDir = join(root, 'Applications');
  const calls: Array<{cmd: string; args: string[]}> = [];

  const dest = installLocalMacApp(
    '/tmp/dist/Boxy.app',
    destDir,
    (cmd: string, args: string[]) => {
      calls.push({cmd, args});
    },
  );

  assert.equal(dest, join(destDir, 'Boxy.app'));
  assert.deepEqual(calls, [
    {cmd: '/usr/bin/ditto', args: ['/tmp/dist/Boxy.app', dest]},
  ]);
});
