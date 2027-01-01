import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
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
  parseStableArgs,
  runStable,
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

test('runStable writes isolated immutable snapshots, detaches by default, preserves earlier snapshots on rebuild, and supports --no-build and --foreground', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'boxy-stable-'));
  const stableDir = join(rootDir, '.stable');
  const pkg = {
    name: '@n8n-werk/desktop',
    productName: 'Boxy',
    version: '0.1.96',
  };

  // --no-build without a prior snapshot throws clearly.
  assert.throws(
    () =>
      runStable({
        argv: ['--no-build'],
        rootDir,
        stableDir,
        pkg,
        electronBinary: process.execPath,
      }),
    /No existing snapshot/,
  );

  const spawnedDirs: string[] = [];
  let unrefCount = 0;

  // First detached build creates an immutable snapshot under `.stable/runs/<id>`.
  runStable({
    argv: [],
    rootDir,
    stableDir,
    pkg,
    electronBinary: process.execPath,
    buildFn: (outDir: string) => {
      mkdirSync(join(outDir, 'main'), {recursive: true});
      writeFileSync(join(outDir, 'main', 'index.js'), 'export const v = 1;\n');
    },
    spawnFn: (_bin: string, args: string[]) => {
      spawnedDirs.push(args[0]!);

      return {
        pid: 1001,
        unref() {
          unrefCount += 1;
        },
        on() {},
      };
    },
  });

  assert.equal(unrefCount, 1);
  assert.equal(spawnedDirs.length, 1);
  const firstSnapshot = spawnedDirs[0]!;
  assert.deepEqual(
    JSON.parse(readFileSync(join(firstSnapshot, 'package.json'), 'utf8')),
    {
      name: 'Boxy',
      productName: 'Boxy',
      version: '0.1.96',
      main: './out/main/index.js',
    },
  );

  // A concurrent or subsequent rebuild creates a second immutable snapshot without altering or deleting the first.
  runStable({
    argv: [],
    rootDir,
    stableDir,
    pkg,
    electronBinary: process.execPath,
    buildFn: (outDir: string) => {
      mkdirSync(join(outDir, 'main'), {recursive: true});
      writeFileSync(join(outDir, 'main', 'index.js'), 'export const v = 2;\n');
    },
    spawnFn: (_bin: string, args: string[]) => {
      spawnedDirs.push(args[0]!);

      return {
        pid: 1002,
        unref() {
          unrefCount += 1;
        },
        on() {},
      };
    },
  });

  const secondSnapshot = spawnedDirs[1]!;
  assert.notEqual(secondSnapshot, firstSnapshot);
  assert.equal(unrefCount, 2);
  assert.equal(
    readFileSync(join(firstSnapshot, 'out', 'main', 'index.js'), 'utf8'),
    'export const v = 1;\n',
    'rebuilding must never alter or delete an earlier running snapshot',
  );

  assert.equal(
    readFileSync(join(secondSnapshot, 'out', 'main', 'index.js'), 'utf8'),
    'export const v = 2;\n',
  );

  // --no-build --foreground launches the latest immutable snapshot and propagates its exit code cleanly.
  let fgSnapshot = '';

  const fgCode = await new Promise<number>(resolve => {
    runStable({
      argv: ['--no-build', '--foreground'],
      rootDir,
      stableDir,
      pkg,
      electronBinary: process.execPath,
      spawnFn: (
        _bin: string,
        args: string[],
        opts: Record<string, unknown>,
      ) => {
        fgSnapshot = args[0]!;

        return spawn(process.execPath, ['-e', 'process.exit(0)'], {
          ...opts,
          stdio: 'ignore',
        });
      },
      onForegroundExit: resolve,
    });
  });

  assert.equal(fgSnapshot, secondSnapshot);
  assert.equal(fgCode, 0);
  assert.equal(
    existsSync(join(firstSnapshot, 'out', 'main', 'index.js')),
    true,
  );
});
