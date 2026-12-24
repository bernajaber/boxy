// Verify the deliverable, not just linux-unpacked. Extraction works on CI without FUSE.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {parse} from 'yaml';

import {verifyPackagedFeed} from './release-assets.mjs';

const desktop = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const {version} = JSON.parse(
  readFileSync(join(desktop, 'package.json'), 'utf8'),
);

const filename = `Boxy-${version}-linux-x86_64.AppImage`;
const image = join(desktop, 'dist', filename);
const info = parse(
  readFileSync(join(desktop, 'dist/latest-linux.yml'), 'utf8'),
);

assert.equal(info.version, version);
assert.equal(info.path, filename);
assert.equal(info.files.length, 1);
const [file] = info.files;
assert.equal(file.url, filename);
assert.equal(file.size, statSync(image).size);
const hash = createHash('sha512');
for await (const chunk of createReadStream(image)) hash.update(chunk);
assert.equal(file.sha512, hash.digest('base64'));
assert.equal(info.sha512, file.sha512);

const cwd = mkdtempSync(join(tmpdir(), 'werk-appimage-'));

try {
  execFileSync(image, ['--appimage-extract'], {
    cwd,
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const root = join(cwd, 'squashfs-root');
  await verifyPackagedFeed(join(root, 'resources/app-update.yml'));
  const entry = readFileSync(join(root, 'boxy.desktop'), 'utf8');
  assert.match(entry, /^Icon=boxy$/m);
  assert.match(entry, /^Exec=AppRun %U$/m);
  assert.doesNotMatch(entry, /--no-sandbox/);

  // Verify the final AppRun overrides electron-builder's fallback. Stub the namespace
  // probe and Electron so this runs without a display or user namespaces in CI.
  const launcher = join(root, 'AppRun');
  const script = readFileSync(launcher, 'utf8');
  assert.equal(script, readFileSync(join(desktop, 'scripts/AppRun'), 'utf8'));
  assert.doesNotMatch(script, /--no-sandbox/);
  const bundle = join(root, 'resources/bubblewrap');
  const bwrap = join(bundle, 'bwrap');
  assert.equal(statSync(bwrap).mode & 0o7777, 0o755);
  assert.equal(
    execFileSync(bwrap, ['--version'], {encoding: 'utf8'}).trim(),
    'bubblewrap 0.13.1',
  );

  assert.match(
    readFileSync(join(bundle, 'COPYING'), 'utf8'),
    /GNU LESSER GENERAL PUBLIC LICENSE/,
  );

  const recipe = readFileSync(
    join(desktop, 'scripts/bubblewrap.Dockerfile'),
    'utf8',
  );

  assert.equal(readFileSync(join(bundle, 'Dockerfile'), 'utf8'), recipe);
  const archive = readFileSync(join(bundle, 'bubblewrap-0.13.1.tar.xz'));
  assert.ok(
    recipe.includes(createHash('sha256').update(archive).digest('hex')),
  );

  assert.deepEqual(
    readFileSync(bwrap),
    readFileSync(
      join(desktop, 'dist/linux-unpacked/resources/bubblewrap/bwrap'),
    ),
  );

  const stub = (name, body) =>
    writeFileSync(join(cwd, name), '#!/bin/sh\n' + body + '\n', {mode: 0o755});

  stub('id', 'echo 1000');
  stub('unshare', 'exit "$PROBE_STATUS"');
  stub('boxy', 'printf "%s\\n" "$@"');
  const args = ['werk://open/test', 'path with spaces'];
  const env = {APPDIR: '/stale/mount', PATH: cwd + ':/usr/bin:/bin'};
  const launchCopy = join(cwd, 'AppRun');
  writeFileSync(launchCopy, script, {mode: 0o755});
  const launch = status =>
    spawnSync(launchCopy, args, {
      encoding: 'utf8',
      env: {...env, PROBE_STATUS: status},
    });

  const allowed = launch('0');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, args.join('\n') + '\n');
  const denied = launch('1');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /unprivileged user namespaces/);
  assert.equal(denied.stdout, '');

  // Exercise all launcher decisions without requiring namespaces on the builder.
  const testLauncher = join(cwd, 'test-launcher');
  writeFileSync(
    testLauncher,
    script
      .replace('probe /usr/bin/bwrap;', 'probe "$SYSTEM_STUB";')
      .replace('$APPDIR/resources/bubblewrap/bwrap', '$APPDIR/bundled'),
    {mode: 0o755},
  );

  stub('system', 'exit "$SYSTEM_STATUS"');
  stub('bundled', 'exit "$BUNDLE_STATUS"');
  stub('boxy', 'echo "$LOOP_BWRAP"');

  for (const [system, bundled, expected] of [
    ['0', '0', 'system'],
    ['1', '0', 'bundled'],
    ['1', '1', 'unavailable'],
  ]) {
    const result = spawnSync(testLauncher, [], {
      encoding: 'utf8',
      env: {
        ...env,
        PROBE_STATUS: '0',
        SYSTEM_STUB: join(cwd, 'system'),
        SYSTEM_STATUS: system,
        BUNDLE_STATUS: bundled,
      },
    });

    assert.equal(result.stdout.trim(), expected, result.stderr);
  }

  // Both the AppImage thumbnail and the desktop launcher use the Mac app artwork.
  const icon = readFileSync(join(desktop, 'resources/icon.png'));

  for (const name of ['.DirIcon', 'boxy.png']) {
    assert.ok(
      readFileSync(join(root, name)).equals(icon),
      name + ' differs from resources/icon.png',
    );
  }

  const modules = join(root, 'resources/app.asar.unpacked/node_modules');

  const pg = join(modules, '@embedded-postgres/linux-x64');
  assert.match(
    readFileSync(join(pg, 'dist/index.js'), 'utf8'),
    /app\.asar\.unpacked/,
  );

  for (const binary of ['postgres', 'initdb', 'pg_ctl']) {
    execFileSync(join(pg, 'native/bin', binary), ['--version'], {
      stdio: 'inherit',
    });
  }

  execFileSync(
    join(modules, '@vscode/ripgrep-linux-x64/bin/rg'),
    ['--version'],
    {stdio: 'inherit'},
  );
} finally {
  rmSync(cwd, {recursive: true, force: true});
}
