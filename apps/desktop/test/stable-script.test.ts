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

test('runStable detaches by default, refuses rebuilding an active snapshot, and supports --foreground', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'boxy-stable-'));
  const stableDir = join(rootDir, '.stable');
  const pkg = {
    name: '@n8n-werk/desktop',
    productName: 'Boxy',
    version: '0.1.96',
  };

  let unrefCalled = false;
  let spawnCount = 0;

  runStable({
    argv: [],
    rootDir,
    stableDir,
    pkg,
    electronBinary: process.execPath,
    buildFn: (outDir: string) => {
      mkdirSync(join(outDir, 'main'), {recursive: true});
      writeFileSync(join(outDir, 'main', 'index.js'), 'export {};\n');
    },
    spawnFn: () => {
      spawnCount += 1;

      return {
        pid: 424242,
        unref() {
          unrefCalled = true;
        },
        on() {},
      };
    },
    isAlive: () => false,
  });

  assert.equal(spawnCount, 1);
  assert.equal(unrefCalled, true);
  assert.equal(readFileSync(`${stableDir}.lock`, 'utf8').trim(), '424242');
  assert.deepEqual(
    JSON.parse(readFileSync(join(stableDir, 'package.json'), 'utf8')),
    {
      name: 'Boxy',
      productName: 'Boxy',
      version: '0.1.96',
      main: './out/main/index.js',
    },
  );

  // Relaunching (with or without --no-build) while the snapshot PID is alive refuses to alter `.stable/` or overwrite the lock.
  for (const argv of [[], ['--no-build']]) {
    assert.throws(
      () =>
        runStable({
          argv,
          rootDir,
          stableDir,
          pkg,
          electronBinary: process.execPath,
          buildFn: () => {
            throw new Error('should not rebuild');
          },
          isAlive: (pid: number) => pid === 424242,
        }),
      /already running \(pid 424242\)/,
    );
  }

  assert.ok(existsSync(join(stableDir, 'out', 'main', 'index.js')));
  assert.equal(readFileSync(`${stableDir}.lock`, 'utf8').trim(), '424242');

  // Foreground mode runs a real child once the prior owner has exited, cleans up the lock, and reports exit code.
  const fgCode = await new Promise<number>(resolve => {
    runStable({
      argv: ['--no-build', '--foreground'],
      rootDir,
      stableDir,
      pkg,
      electronBinary: process.execPath,
      isAlive: () => false,
      spawnFn: (_bin: string, _args: string[], opts: Record<string, unknown>) =>
        spawn(process.execPath, ['-e', 'process.exit(0)'], {
          ...opts,
          stdio: 'ignore',
        }),
      onForegroundExit: resolve,
    });
  });

  assert.equal(fgCode, 0);
  assert.equal(existsSync(`${stableDir}.lock`), false);
});

test('runStable serializes stale mutex recovery and stops spawned child if PID publication fails', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'boxy-stable-recovery-'));
  const stableDir = join(rootDir, '.stable');
  const mutexDir = `${stableDir}.mutex`;
  const recoverDir = `${mutexDir}.recover`;
  const pkg = {
    name: '@n8n-werk/desktop',
    productName: 'Boxy',
    version: '0.1.96',
  };

  // Seed a stale mutex owned by a dead PID AND an active recovery gate held by another contender.
  mkdirSync(mutexDir, {recursive: true});
  writeFileSync(join(mutexDir, 'pid'), '999991\n');
  writeFileSync(join(mutexDir, 'owner'), '999991:old-token\n');
  mkdirSync(recoverDir, {recursive: true});

  assert.throws(
    () =>
      runStable({
        argv: [],
        rootDir,
        stableDir,
        pkg,
        electronBinary: process.execPath,
        buildFn: () => {
          throw new Error(
            'must not build while another contender is recovering',
          );
        },
        isAlive: () => false,
      }),
    /already in progress/,
  );

  // The competing contender must NOT have deleted the mutex while recovery was serialized.
  assert.equal(existsSync(mutexDir), true);

  // If a live successor has already taken ownership of `.stable.mutex` before a contender runs,
  // the contender must detect the live owner inside the recovery gate and leave `.stable.mutex` intact.
  const {rmSync} = await import('node:fs');
  rmSync(recoverDir, {recursive: true, force: true});
  writeFileSync(join(mutexDir, 'owner'), '555555:live-successor\n');

  assert.throws(
    () =>
      runStable({
        argv: [],
        rootDir,
        stableDir,
        pkg,
        electronBinary: process.execPath,
        buildFn: () => {
          throw new Error('must not build while a live successor holds mutex');
        },
        isAlive: (pid: number) => pid === 555555,
      }),
    /already in progress \(pid 555555\)/,
  );

  assert.equal(existsSync(mutexDir), true);
  assert.equal(
    readFileSync(join(mutexDir, 'owner'), 'utf8').trim(),
    '555555:live-successor',
  );

  // Restore dead owner so stale recovery runs, and verify PID publication failure stops the spawned child.
  writeFileSync(join(mutexDir, 'owner'), '999991:old-token\n');
  mkdirSync(join(stableDir, 'out', 'main'), {recursive: true});
  writeFileSync(
    join(stableDir, 'package.json'),
    JSON.stringify({name: 'Boxy', main: './out/main/index.js'}),
  );

  mkdirSync(`${stableDir}.lock`, {recursive: true});

  let spawnedChild: ReturnType<typeof spawn> | undefined;

  assert.throws(() =>
    runStable({
      argv: ['--no-build'],
      rootDir,
      stableDir,
      pkg,
      electronBinary: process.execPath,
      isAlive: () => false,
      spawnFn: (
        _bin: string,
        _args: string[],
        opts: Record<string, unknown>,
      ) => {
        spawnedChild = spawn(
          process.execPath,
          ['-e', 'setTimeout(() => {}, 30000)'],
          {
            ...opts,
            stdio: 'ignore',
          },
        );

        return spawnedChild;
      },
    }),
  );

  assert.ok(spawnedChild?.pid);

  // Wait briefly for SIGTERM to terminate the child that failed PID publication.
  const exited = await new Promise<boolean>(resolve => {
    if (spawnedChild!.exitCode !== null || spawnedChild!.signalCode !== null) {
      resolve(true);

      return;
    }

    const timer = setTimeout(() => resolve(false), 2000);
    spawnedChild!.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

  if (!exited && spawnedChild?.pid) {
    try {
      process.kill(spawnedChild.pid, 'SIGKILL');
    } catch {}
  }

  assert.equal(
    exited,
    true,
    'spawned child must be stopped when lock PID publication fails',
  );
});
