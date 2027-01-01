import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  parseStableArgs,
  pruneStableSnapshots,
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

test('parseStableArgs defaults to detached build and supports --foreground / --no-detach / --no-build / --prune', () => {
  assert.deepEqual(parseStableArgs([]), {
    noBuild: false,
    foreground: false,
    prune: false,
  });

  assert.deepEqual(parseStableArgs(['--no-build']), {
    noBuild: true,
    foreground: false,
    prune: false,
  });

  assert.deepEqual(parseStableArgs(['--foreground']), {
    noBuild: false,
    foreground: true,
    prune: false,
  });

  assert.deepEqual(parseStableArgs(['--no-detach', '--no-build']), {
    noBuild: true,
    foreground: true,
    prune: false,
  });

  assert.deepEqual(parseStableArgs(['--prune']), {
    noBuild: false,
    foreground: false,
    prune: true,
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

test('runStable stages Boxy icon into immutable snapshots, keeps earlier snapshots across sequential rebuilds, cleans failed builds and --prune, and propagates non-zero foreground exit', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'boxy-stable-'));
  const stableDir = join(rootDir, '.stable');
  const pkg = {
    name: '@n8n-werk/desktop',
    productName: 'Boxy',
    version: '0.1.96',
  };

  // Seed a Boxy icon at rootDir/resources/icon.png as in apps/desktop.
  mkdirSync(join(rootDir, 'resources'), {recursive: true});
  writeFileSync(join(rootDir, 'resources', 'icon.png'), 'fake-png-bytes');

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

  // First detached build creates an immutable snapshot with staged Boxy icon.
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

  // APP_ICON resolves `../../resources/icon.png` from `out/main/`, which must exist inside the snapshot.
  assert.equal(
    readFileSync(join(firstSnapshot, 'resources', 'icon.png'), 'utf8'),
    'fake-png-bytes',
  );

  // A failed build cleans up its `.building-*` staging folder and leaves `current` pointing at firstSnapshot.
  assert.throws(
    () =>
      runStable({
        argv: [],
        rootDir,
        stableDir,
        pkg,
        electronBinary: process.execPath,
        buildFn: (outDir: string) => {
          mkdirSync(join(outDir, 'main'), {recursive: true});
          throw new Error('simulated build failure');
        },
      }),
    /simulated build failure/,
  );

  assert.equal(
    readdirSync(join(stableDir, 'runs')).some(d => d.startsWith('.building-')),
    false,
    'failed build must remove its staging directory',
  );

  // Immediately after the failed build, --no-build must still resolve and launch firstSnapshot.
  let reusedAfterFailure = '';
  runStable({
    argv: ['--no-build'],
    rootDir,
    stableDir,
    pkg,
    electronBinary: process.execPath,
    spawnFn: (_bin: string, args: string[]) => {
      reusedAfterFailure = args[0]!;

      return {pid: 1001, unref() {}, on() {}};
    },
  });

  assert.equal(
    reusedAfterFailure,
    firstSnapshot,
    'failed build must preserve current pointing at firstSnapshot',
  );

  // A second sequential build creates a new immutable snapshot without altering or deleting the first.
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
  );

  assert.equal(
    readFileSync(join(secondSnapshot, 'out', 'main', 'index.js'), 'utf8'),
    'export const v = 2;\n',
  );

  // --no-build --foreground launches the latest immutable snapshot and propagates a distinct non-zero exit code.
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

        return spawn(process.execPath, ['-e', 'process.exit(7)'], {
          ...opts,
          stdio: 'ignore',
        });
      },
      onForegroundExit: resolve,
    });
  });

  assert.equal(fgSnapshot, secondSnapshot);
  assert.equal(fgCode, 7);

  // --prune must REFUSE when a live process is still running against firstSnapshot (even though secondSnapshot is current).
  const liveRunner = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 30000)', firstSnapshot],
    {stdio: 'ignore'},
  );

  try {
    assert.throws(
      () => pruneStableSnapshots(stableDir),
      /while Boxy stable is running or building/,
    );

    assert.equal(existsSync(firstSnapshot), true);
    assert.equal(existsSync(secondSnapshot), true);
  } finally {
    liveRunner.kill('SIGKILL');
    await new Promise(r => liveRunner.once('exit', r));
  }

  // --prune must also REFUSE when an in-progress `.building-*` directory belongs to a live PID.
  const activeStaging = join(
    stableDir,
    'runs',
    `.building-run-1-${process.pid}-abc123`,
  );

  mkdirSync(activeStaging, {recursive: true});
  assert.throws(
    () =>
      pruneStableSnapshots(stableDir, {
        hasLiveProcess: () => false,
        isAlive: (pid: number) => pid === process.pid,
      }),
    /while a build is in progress/,
  );

  assert.equal(existsSync(activeStaging), true);
  assert.equal(existsSync(firstSnapshot), true);

  // --prune must abort without deleting if `current` changes or a launch starts between the initial scan and deletion (handoff race).
  let currentChecks = 0;
  assert.throws(
    () =>
      pruneStableSnapshots(stableDir, {
        hasLiveProcess: () => false,
        isAlive: () => false,
        resolveCurrent: () => {
          currentChecks += 1;

          return currentChecks === 1 ? secondSnapshot : firstSnapshot;
        },
      }),
    /new snapshot was published while pruning/,
  );

  assert.equal(existsSync(firstSnapshot), true);

  let scanCount = 0;
  assert.throws(
    () =>
      pruneStableSnapshots(stableDir, {
        hasLiveProcess: () => {
          scanCount += 1;

          return scanCount > 1;
        },
        isAlive: () => false,
      }),
    /started running or building while pruning/,
  );

  assert.equal(existsSync(firstSnapshot), true);

  // Once offline (and staging PID is dead), --prune removes firstSnapshot and the dead staging dir while keeping secondSnapshot.
  const pruned = pruneStableSnapshots(stableDir, {
    hasLiveProcess: () => false,
    isAlive: () => false,
  });

  assert.equal(pruned, 2);
  assert.equal(existsSync(firstSnapshot), false);
  assert.equal(existsSync(activeStaging), false);
  assert.equal(existsSync(secondSnapshot), true);
});
