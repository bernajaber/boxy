import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {before, mock, test} from 'node:test';
import {promisify} from 'node:util';

import type {CliInstallEnv} from '../src/main/cli-install.ts';

mock.module('electron', {exports: {app: {}}});

type Env = CliInstallEnv;

let mod: typeof import('../src/main/cli-install.ts');

before(async () => {
  mod = await import('../src/main/cli-install.ts');
});

/** The module under test, on `env`. */
const cliInstall = (env: Env) => mod.cliInstall(env);

/** A fake machine: the app's launcher and a `bin` folder in a temp folder, with an admin runner that runs as this user. */
function machine(overrides: Partial<Env> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-install-')));
  const launcher = join(root, 'Boxy.app/Contents/Resources/bin/boxy');
  mkdirSync(join(launcher, '..'), {recursive: true});
  writeFileSync(launcher, '#!/bin/sh\necho app\n', {mode: 0o755});
  const bin = join(root, 'usr/local/bin');
  const admin: string[][] = [];

  const env: Env = {
    platform: 'darwin',
    isPackaged: true,
    inApplications: true,
    launcher,
    target: join(bin, 'boxy'),
    searchPath: () => bin,
    runAsAdmin: async (script, args) => {
      admin.push(args);
      await promisify(execFile)('/bin/sh', ['-c', script, 'boxy', ...args]);
    },
    ...overrides,
  };

  return {root, bin, launcher, target: env.target, admin, env};
}

/** What's at `path`, as `ls -l` would tell it apart: nothing, a link and where to, or a file's text. */
function onDisk(path: string): string {
  try {
    const stat = lstatSync(path);

    return stat.isSymbolicLink()
      ? `link → ${readlinkSync(path)}`
      : `file: ${readFileSync(path, 'utf8')}`;
  } catch {
    return 'nothing';
  }
}

test('status is missing when nothing is at the target', () => {
  const m = machine();

  assert.deepEqual(cliInstall(m.env).status(), {
    state: 'missing',
    path: m.target,
  });
});

test("status is installed for this app's link", async () => {
  const m = machine();
  const status = await cliInstall(m.env).install(false);

  assert.deepEqual(status, {state: 'installed', path: m.target});
  assert.equal(onDisk(m.target), `link → ${m.launcher}`);
  assert.deepEqual(m.admin, [], 'a writable folder needs no password');
});

test("uninstall removes only this app's link", async () => {
  const m = machine();
  const command = cliInstall(m.env);
  await command.install(false);

  assert.deepEqual(await command.uninstall(), {
    state: 'missing',
    path: m.target,
  });

  assert.equal(onDisk(m.target), 'nothing');

  // Someone else's file stays, and so does a link to another app.
  writeFileSync(m.target, 'other');
  await assert.rejects(command.uninstall(), /isn't Boxy's/);
  assert.equal(onDisk(m.target), 'file: other');
});

test(
  'a cancelled admin prompt rejects and leaves the target untouched',
  {skip: process.platform === 'win32'},
  async () => {
    const m = machine({
      runAsAdmin: async () => {
        throw new mod.AdminCancelled();
      },
    });

    mkdirSync(m.bin, {recursive: true});
    chmodSync(m.bin, 0o555);

    try {
      await assert.rejects(cliInstall(m.env).install(false), {
        message: 'Installation cancelled.',
      });

      assert.equal(onDisk(m.target), 'nothing');
    } finally {
      chmodSync(m.bin, 0o755);
    }
  },
);

test('another file at the target is reported as other and kept without replace', async () => {
  const m = machine();
  mkdirSync(m.bin, {recursive: true});
  writeFileSync(m.target, '#!/bin/sh\necho old\n', {mode: 0o755});
  const command = cliInstall(m.env);

  assert.deepEqual(command.status(), {state: 'other', path: m.target});
  await assert.rejects(command.install(false), /already exists/);
  assert.equal(onDisk(m.target), 'file: #!/bin/sh\necho old\n');

  assert.deepEqual(await command.install(true), {
    state: 'installed',
    path: m.target,
  });

  assert.equal(onDisk(m.target), `link → ${m.launcher}`);
});

test(
  'a link to another app is other, with where it points',
  {skip: process.platform === 'win32'},
  () => {
    const m = machine();
    mkdirSync(m.bin, {recursive: true});
    symlinkSync(
      '/Applications/Old Werk.app/Contents/Resources/bin/boxy',
      m.target,
    );

    assert.deepEqual(cliInstall(m.env).status(), {
      state: 'other',
      path: m.target,
      target: '/Applications/Old Werk.app/Contents/Resources/bin/boxy',
    });
  },
);

test(
  'a folder that needs a password installs and uninstalls through the admin runner',
  {skip: process.platform === 'win32'},
  async () => {
    const m = machine();
    mkdirSync(m.bin, {recursive: true});
    // The fake runner runs as this user, so it may write only while the folder is open again.
    const runAsAdmin = m.env.runAsAdmin;
    const env: Env = {
      ...m.env,
      runAsAdmin: async (script, args) => {
        chmodSync(m.bin, 0o755);
        await runAsAdmin(script, args);
      },
    };

    chmodSync(m.bin, 0o555);
    assert.equal((await cliInstall(env).install(false)).state, 'installed');
    assert.equal(onDisk(m.target), `link → ${m.launcher}`);
    assert.deepEqual(m.admin, [[m.launcher, m.target, m.bin]]);

    chmodSync(m.bin, 0o555);
    assert.equal((await cliInstall(env).uninstall()).state, 'missing');
    assert.equal(onDisk(m.target), 'nothing');
    assert.deepEqual(m.admin[1], [m.launcher, m.target]);
  },
);

test('a missing bin folder is created by the install', async () => {
  const m = machine();

  assert.equal((await cliInstall(m.env).install(false)).state, 'installed');
  assert.equal(onDisk(m.target), `link → ${m.launcher}`);
});

test('install and uninstall can run twice with the same result', async () => {
  const m = machine();
  const command = cliInstall(m.env);

  await command.install(false);
  chmodSync(m.bin, 0o555);

  try {
    assert.equal((await command.install(false)).state, 'installed');
    assert.deepEqual(m.admin, [], 'already-installed link needs no password');
    assert.equal(onDisk(m.target), `link → ${m.launcher}`);
  } finally {
    chmodSync(m.bin, 0o755);
  }

  await command.uninstall();
  assert.equal((await command.uninstall()).state, 'missing');
});

test('a folder at the target is never replaced', async () => {
  const m = machine();
  mkdirSync(m.target, {recursive: true});

  await assert.rejects(cliInstall(m.env).install(true), /is a folder/);
  assert.ok(lstatSync(m.target).isDirectory());
});

test(
  'installed names an earlier boxy on PATH that a new terminal runs instead',
  {skip: process.platform === 'win32'},
  async () => {
    const m = machine();
    const npm = join(m.root, 'npm/bin');
    mkdirSync(npm, {recursive: true});
    writeFileSync(join(npm, 'boxy'), '#!/bin/sh\n', {mode: 0o755});
    const plain = join(m.root, 'plain');
    mkdirSync(plain);
    // Not executable, so a shell skips it.
    writeFileSync(join(plain, 'boxy'), 'text');

    const command = cliInstall({
      ...m.env,
      searchPath: () => [plain, npm, m.bin].join(':'),
    });

    assert.deepEqual(await command.install(false), {
      state: 'installed',
      path: m.target,
      shadowedBy: join(npm, 'boxy'),
    });

    // After the target on PATH, another boxy doesn't shadow it.
    const after = cliInstall({
      ...m.env,
      searchPath: () => [m.bin, npm].join(':'),
    });

    assert.deepEqual(after.status(), {state: 'installed', path: m.target});
  },
);

test('unavailable says why, and install refuses with nothing written', async () => {
  const cases = [
    [{platform: 'linux'}, 'not-mac'],
    [{isPackaged: false}, 'not-packaged'],
    [{inApplications: false}, 'not-in-applications'],
  ] as const;

  for (const [overrides, reason] of cases) {
    const m = machine(overrides);
    const command = cliInstall(m.env);

    assert.deepEqual(command.status(), {state: 'unavailable', reason});
    await assert.rejects(command.install(true), /can't install/);
    assert.equal(onDisk(m.target), 'nothing');
  }
});
