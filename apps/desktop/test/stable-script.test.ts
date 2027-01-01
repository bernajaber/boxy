import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  parseStableArgs,
  stablePackageJson,
  stableSpawnOptions,
  // @ts-expect-error -- Node ESM script without declaration file
} from '../scripts/stable.mjs';

test('stablePackageJson uses Boxy productName for both name and productName', () => {
  assert.deepEqual(
    stablePackageJson({
      name: '@n8n-werk/desktop',
      productName: 'Boxy',
      version: '0.1.96',
    }),
    {
      name: 'Boxy',
      productName: 'Boxy',
      version: '0.1.96',
      main: './out/main/index.js',
    },
  );
});

test('parseStableArgs defaults to detached build and supports --foreground / --no-detach / --no-build', () => {
  assert.deepEqual(parseStableArgs([]), {noBuild: false, foreground: false});
  assert.deepEqual(parseStableArgs(['--no-build']), {
    noBuild: true,
    foreground: false,
  });

  assert.deepEqual(parseStableArgs(['--foreground']), {
    noBuild: false,
    foreground: true,
  });

  assert.deepEqual(parseStableArgs(['--no-detach', '--no-build']), {
    noBuild: true,
    foreground: true,
  });
});

test('stableSpawnOptions detaches by default, strips ELECTRON_RENDERER_URL, and attaches in foreground mode', () => {
  const detached = stableSpawnOptions({
    cwd: '/repo/apps/desktop',
    env: {PATH: '/usr/bin', ELECTRON_RENDERER_URL: 'http://localhost:5173'},
    foreground: false,
  });

  assert.equal(detached.detached, true);
  assert.equal(detached.stdio, 'ignore');
  assert.equal(detached.env.ELECTRON_RENDERER_URL, undefined);
  assert.equal(detached.env.PATH, '/usr/bin');

  const attached = stableSpawnOptions({
    cwd: '/repo/apps/desktop',
    env: {PATH: '/usr/bin', ELECTRON_RENDERER_URL: 'http://localhost:5173'},
    foreground: true,
  });

  assert.equal(attached.detached, false);
  assert.equal(attached.stdio, 'inherit');
  assert.equal(attached.env.ELECTRON_RENDERER_URL, undefined);
});

test('stable.mjs never mutates the shared node_modules Electron bundle Info.plist', () => {
  const src = readFileSync(
    join(import.meta.dirname, '..', 'scripts', 'stable.mjs'),
    'utf8',
  );

  assert.doesNotMatch(src, /plutil|Info\.plist/);
});

test('detached and foreground spawn options produce working child lifecycles', async () => {
  const detachedOpts = stableSpawnOptions({
    cwd: process.cwd(),
    env: process.env,
    foreground: false,
  });

  const detachedChild = spawn(
    process.execPath,
    ['-e', 'process.exit(0)'],
    detachedOpts,
  );

  detachedChild.unref();
  assert.ok(detachedChild.pid);

  const fgOpts = stableSpawnOptions({
    cwd: process.cwd(),
    env: process.env,
    foreground: true,
  });

  const exitCode = await new Promise<number | null>(resolve => {
    spawn(process.execPath, ['-e', 'process.exit(0)'], {
      ...fgOpts,
      stdio: 'ignore',
    }).on('exit', resolve);
  });

  assert.equal(exitCode, 0);
});
