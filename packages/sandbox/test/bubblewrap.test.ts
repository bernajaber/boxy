import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {resolvConfBindTarget} from '../src/bubblewrap.ts';
import {LocalSandbox} from '../src/index.ts';

const linux = {skip: process.platform !== 'linux'};

test('resolvConfBindTarget allows /run and /mnt/wsl targets only', () => {
  assert.equal(
    resolvConfBindTarget('/run/systemd/resolve/stub-resolv.conf'),
    '/run/systemd/resolve/stub-resolv.conf',
  );

  assert.equal(
    resolvConfBindTarget('/mnt/wsl/resolv.conf'),
    '/mnt/wsl/resolv.conf',
  );

  assert.equal(resolvConfBindTarget('/etc/resolv.conf'), undefined);
  assert.equal(
    resolvConfBindTarget('/mnt/c/Windows/System32/drivers/etc/hosts'),
    undefined,
  );
});

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'loop-bwrap-'));
  t.after(() => rmSync(parent, {recursive: true, force: true}));
  const root = join(parent, 'project with spaces');
  const other = join(parent, 'other');
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(join(other, 'private'), 'host only');

  return {
    root,
    other,
    sandbox: new LocalSandbox({root, isolation: 'bubblewrap'}),
  };
}

test(
  'saved outputs stay read-only across rebuilds and hidden from other threads',
  linux,
  async t => {
    const {root, other, sandbox: original} = fixture(t);
    const log = join(other, 'job.log');
    writeFileSync(log, 'saved');
    assert.ok(original.toolOutputFiles);
    original.toolOutputFiles.add(log);
    const sandbox = new LocalSandbox({
      root,
      isolation: 'bubblewrap',
      toolOutputFiles: original.toolOutputFiles,
    });

    const unrelated = new LocalSandbox({root, isolation: 'bubblewrap'});
    assert.equal((await unrelated.exec('test ! -e "' + log + '"')).exitCode, 0);
    const read = await sandbox.exec(
      'test ! -e "' + other + '/private" && cat "' + log + '"',
    );

    assert.equal(read.exitCode, 0, read.output);
    assert.equal(read.output, 'saved');
    assert.notEqual(
      (await sandbox.exec('echo overwrite > "' + log + '"')).exitCode,
      0,
    );

    assert.equal(readFileSync(log, 'utf8'), 'saved');
    rmSync(log);
    symlinkSync(join(other, 'private'), log);
    assert.equal((await sandbox.exec('test ! -e "' + log + '"')).exitCode, 0);
  },
);

test('Linux auto stays unisolated for server and CLI', linux, async t => {
  const {root} = fixture(t);
  const sandbox = new LocalSandbox({root});
  assert.equal(sandbox.canEscalate, false);
  assert.match(sandbox.description, /no OS isolation/);
  const result = await sandbox.exec('echo plain-ok');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.output.trim(), 'plain-ok');
});

test(
  'Linux bubblewrap isolates commands, private temp files and host environment',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    assert.equal(sandbox.canEscalate, true);
    assert.match(sandbox.description, /Bubblewrap/);
    symlinkSync(other, join(root, 'outside'));
    const key = 'LOOP_TEST_PRIVATE_TOKEN';
    process.env[key] = 'host only';
    t.after(() => {
      delete process.env[key];
    });

    const result = await sandbox.exec(
      'set -e; echo ok > local; echo temp > /tmp/test; test ! -e outside/private; test -z "$LOOP_TEST_PRIVATE_TOKEN"; test ! -e /run/user/$(id -u)/bus; grep NoNewPrivs /proc/self/status',
    );

    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.output, /NoNewPrivs:\s+1/);
    assert.equal(readFileSync(join(root, 'local'), 'utf8'), 'ok\n');
    assert.notEqual(
      (await sandbox.exec('echo bad > outside/private')).exitCode,
      0,
    );

    assert.equal(readFileSync(join(other, 'private'), 'utf8'), 'host only');
    assert.equal((await sandbox.exec('test ! -e /tmp/test')).exitCode, 0);
    const denied = await sandbox.exec('echo bad > /usr/loop-test-denied');
    assert.equal(denied.sandboxDenied, true);
  },
);

test(
  'approved folders, explicit outside execution and retarget work independently',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    assert.equal(
      (await sandbox.exec('cat "' + other + '/private"', {unsandboxed: true}))
        .output,
      'host only',
    );

    sandbox.allowFolder(other);
    const write = await sandbox.exec('echo ok > approved', {cwd: other});
    assert.equal(write.exitCode, 0, write.output);
    assert.equal(readFileSync(join(other, 'approved'), 'utf8'), 'ok\n');
    writeFileSync(join(root, 'old'), 'old');
    sandbox.retarget([{name: 'new', path: other}]);
    const moved = await sandbox.exec('test ! -e "' + root + '/old" && pwd');
    assert.equal(moved.output.trim(), other);
  },
);

test(
  'a changed mount fails closed instead of following a symlink or retrying on host',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    renameSync(root, root + '-old');
    symlinkSync(other, root);
    await assert.rejects(
      sandbox.exec('touch marker'),
      /folder missing or changed|ELOOP|folder changed/,
    );

    assert.equal(existsSync(join(other, 'marker')), false);
  },
);

test(
  'untrusted .git pointers cannot grant access; real worktree status is readable',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    writeFileSync(join(root, '.git'), 'gitdir: ' + other);
    assert.equal(
      (await sandbox.exec('test ! -e "' + other + '/private"')).exitCode,
      0,
    );

    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
        {cwd: other, stdio: 'ignore'},
      );

    git('init', '-q');
    git('commit', '--allow-empty', '-m', 'initial');
    const linked = join(other, '..', 'linked');
    git('worktree', 'add', '--detach', linked);
    sandbox.retarget([{name: 'repo', path: linked}]);
    const status = await sandbox.exec('git status --porcelain');
    assert.equal(status.exitCode, 0, status.output);
    const write = await sandbox.exec('touch "' + other + '/.git/not-allowed"');
    assert.notEqual(write.exitCode, 0);
    assert.equal(existsSync(join(other, '.git/not-allowed')), false);

    sandbox.allowFolder(other);
    const add = await sandbox.exec(
      'echo ready > staged && git add staged && git diff --cached --name-only',
    );

    assert.equal(add.exitCode, 0, add.output);
    assert.equal(add.output.trim(), 'staged');
  },
);

test(
  'only full networking reaches a host loopback listener',
  linux,
  async t => {
    const {root} = fixture(t);
    const server = createServer(socket => socket.end());
    t.after(() => {
      server.close();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    for (const allowNetwork of ['off', 'git', 'full'] as const) {
      const box = new LocalSandbox({
        root,
        allowNetwork,
        isolation: 'bubblewrap',
      });

      const result = await box.exec(
        "/bin/bash -c 'echo test >/dev/tcp/127.0.0.1/" + address.port + "'",
        {timeoutMs: 3000},
      );

      assert.equal(result.timedOut, false);
      assert.equal(
        result.exitCode === 0,
        allowNetwork === 'full',
        result.output,
      );
    }
  },
);

test('timeout and cancellation stop sandbox children', linux, async t => {
  const {sandbox} = fixture(t);
  const timed = await sandbox.exec('sleep 30', {timeoutMs: 150});
  assert.equal(timed.timedOut, true);
  const controller = new AbortController();
  const stopped = await sandbox.exec('echo ready; sleep 30', {
    signal: controller.signal,
    timeoutMs: 3000,
    onChunk: () => controller.abort(),
  });

  assert.match(stopped.output, /ready/);
  assert.equal(stopped.timedOut, false);
  assert.notEqual(stopped.exitCode, 0);
});

test(
  'if namespaces are denied, the command is not retried on the host',
  linux,
  () => {
    // Exercise a real launch failure without changing kernel or AppArmor settings.
    const script = [
      "import {LocalSandbox} from './src/index.ts';",
      "const box = new LocalSandbox({root: process.cwd(), isolation: 'bubblewrap'});",
      "const result = await box.exec('echo unexpected-execution');",
      'console.log(JSON.stringify(result));',
    ].join('\n');

    const output = execFileSync(
      '/usr/bin/bwrap',
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--unshare-user',
        '--disable-userns',
        '--',
        process.execPath,
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        script,
      ],
      {encoding: 'utf8', cwd: new URL('../', import.meta.url)},
    );

    const result = JSON.parse(output);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /Linux sandbox could not start/);
    assert.doesNotMatch(result.output, /unexpected-execution/);
  },
);

test(
  'unavailable AppImage sandbox never falls back to the system or host',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    const previous = process.env.LOOP_BWRAP;
    process.env.LOOP_BWRAP = 'unavailable';

    try {
      await assert.rejects(
        sandbox.exec('touch unexpected'),
        /Linux sandbox could not start/,
      );

      assert.equal(existsSync(join(root, 'unexpected')), false);
    } finally {
      if (previous === undefined) delete process.env.LOOP_BWRAP;
      else process.env.LOOP_BWRAP = previous;
    }
  },
);

test(
  'missing writable folders block commands until host persistence is restored',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    sandbox.allowFolder(other);
    rmSync(other, {recursive: true, force: true});

    const command =
      'touch started && mkdir -p "' +
      other +
      '" && echo saved > "' +
      other +
      '/out"';

    await assert.rejects(sandbox.exec(command), (err: Error) => {
      assert.ok(err.message.includes(other));
      assert.match(err.message, /Restore.*remove the stale folder approval/);

      return true;
    });

    assert.equal(existsSync(join(root, 'started')), false);
    assert.equal(existsSync(other), false);

    mkdirSync(other);
    const ok = await sandbox.exec(command);
    assert.equal(ok.exitCode, 0, ok.output);
    assert.equal(readFileSync(join(other, 'out'), 'utf8'), 'saved\n');

    rmSync(root, {recursive: true, force: true});
    await assert.rejects(sandbox.exec('pwd'), /folder missing or changed/);
  },
);

test(
  'readOnly folders are readable and executable while nested allowed .state is writable',
  linux,
  async t => {
    const {root, other} = fixture(t);
    const skillDir = join(other, 'my-skill');
    const stateRoot = join(other, '.state');
    mkdirSync(skillDir, {recursive: true});
    mkdirSync(stateRoot, {recursive: true});
    writeFileSync(join(skillDir, 'run.sh'), '#!/bin/sh\necho skill-ok\n');

    const sandbox = new LocalSandbox({
      root,
      readOnly: [other],
      isolation: 'bubblewrap',
    });

    sandbox.allowFolder(stateRoot);

    const ran = await sandbox.exec('bash "' + join(skillDir, 'run.sh') + '"');
    assert.equal(ran.exitCode, 0, ran.output);
    assert.equal(ran.output.trim(), 'skill-ok');

    const writeState = await sandbox.exec(
      'echo saved > "' + join(stateRoot, 'out.txt') + '"',
    );

    assert.equal(writeState.exitCode, 0, writeState.output);
    assert.equal(readFileSync(join(stateRoot, 'out.txt'), 'utf8'), 'saved\n');

    const writeSkill = await sandbox.exec(
      'echo bad > "' + join(skillDir, 'tamper') + '"',
    );

    assert.notEqual(writeSkill.exitCode, 0);
    assert.equal(existsSync(join(skillDir, 'tamper')), false);
  },
);

test(
  'pnpm store and cache are private and writable without exposing home or modifying the toolchain',
  linux,
  async t => {
    const {other, sandbox} = fixture(t);
    const toolchain = join(other, '.local/share/pnpm');
    mkdirSync(toolchain, {recursive: true});
    writeFileSync(join(toolchain, 'pnpm'), 'original');
    mkdirSync(join(other, '.rustup'));
    writeFileSync(join(other, '.rustup/settings.toml'), 'version = "12"');
    writeFileSync(join(other, '.rustup/private'), 'host only');
    const previous = process.env.HOME;
    process.env.HOME = other;
    t.after(() => {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    });

    const result = await sandbox.exec(
      [
        'set -eu',
        'test ! -e "$HOME/private"',
        'test -r "$HOME/.rustup/settings.toml"',
        'test ! -w "$HOME/.rustup/settings.toml"',
        'test ! -e "$HOME/.rustup/private"',
        'tool="$HOME/.local/share/pnpm/pnpm"',
        'test "$(cat "$tool")" = original',
        'if echo modified > "$tool"; then exit 1; fi',
        'test "$npm_config_store_dir" = "$PNPM_CONFIG_STORE_DIR"',
        'test "$npm_config_cache_dir" = "$PNPM_CONFIG_CACHE_DIR"',
        'mkdir -p "$PNPM_CONFIG_STORE_DIR" "$PNPM_CONFIG_CACHE_DIR"',
        'touch "$PNPM_CONFIG_STORE_DIR/pkg" "$PNPM_CONFIG_CACHE_DIR/meta"',
      ].join('\n'),
    );

    assert.equal(result.exitCode, 0, result.output);
    assert.equal(readFileSync(join(toolchain, 'pnpm'), 'utf8'), 'original');
    const fresh = await sandbox.exec(
      'test ! -e "$PNPM_CONFIG_STORE_DIR/pkg" && test ! -e "$PNPM_CONFIG_CACHE_DIR/meta"',
    );

    assert.equal(fresh.exitCode, 0, fresh.output);
  },
);

test(
  'an unmounted login SHELL does not stop sandboxed commands from starting',
  linux,
  async t => {
    const {other, sandbox} = fixture(t);
    const customShell = join(other, 'custom-shell');
    writeFileSync(customShell, '#!/bin/sh\nexit 0\n', {mode: 0o755});

    const previous = process.env.SHELL;
    process.env.SHELL = customShell;

    try {
      const result = await sandbox.exec(
        'test "$SHELL" = /bin/bash && "$SHELL" -c "echo hello-from-bwrap"',
      );

      assert.equal(result.exitCode, 0, result.output);
      assert.equal(result.output.trim(), 'hello-from-bwrap');
    } finally {
      if (previous === undefined) delete process.env.SHELL;
      else process.env.SHELL = previous;
    }
  },
);
