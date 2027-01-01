import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';

import {localGit, wslHostEnv} from '../src/git/git-host.ts';
import {locateFile} from '../src/locate-file.ts';
import {wslGitHost, type WslRunner} from '../src/wsl/wsl-git-host.ts';
import {
  decodeWslOutput,
  listWslDistros,
  parseWslList,
  parseWslUncPath,
  parseWslWindowsMount,
  toWslUncPath,
  wslLocaleGitArgs,
} from '../src/wsl/wsl.ts';

test('parseWslList parses UTF-8 and UTF-16LE wsl -l -v output, filters Docker, and flags WSL 1', () => {
  const sample = [
    '  NAME                   STATE           VERSION',
    '* Ubuntu-24.04           Running         2',
    '  Debian                 Stopped         1',
    '  docker-desktop         Running         2',
    '  docker-desktop-data    Stopped         2',
  ].join('\r\n');

  const expected = [
    {
      name: 'Ubuntu-24.04',
      state: 'Running',
      version: 2,
      isDefault: true,
      supported: true,
    },
    {
      name: 'Debian',
      state: 'Stopped',
      version: 1,
      isDefault: false,
      supported: false,
      upgradeHint:
        'Debian is using WSL 1, which is not supported. Upgrade it with "wsl --set-version Debian 2" or open the project as a native Windows folder.',
    },
  ];

  assert.deepEqual(parseWslList(sample), expected);

  // Also verify UTF-16LE buffer (default wsl.exe output when WSL_UTF8 is unset).
  const utf16 = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(sample, 'utf16le'),
  ]);

  assert.equal(decodeWslOutput(utf16).includes('Ubuntu-24.04'), true);
  assert.deepEqual(parseWslList(utf16), expected);
});

test('parseWslUncPath and toWslUncPath convert between \\wsl.localhost and Linux paths', () => {
  assert.deepEqual(
    parseWslUncPath(
      '\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\code\\werk\\',
    ),
    {distro: 'Ubuntu-24.04', linuxPath: '/home/alice/code/werk'},
  );

  assert.deepEqual(parseWslUncPath('\\\\wsl$\\Ubuntu\\'), {
    distro: 'Ubuntu',
    linuxPath: '/',
  });

  assert.equal(parseWslUncPath('C:\\Users\\alice\\code'), null);

  assert.equal(
    toWslUncPath('Ubuntu-24.04', '/home/alice/code/werk'),
    '\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\code\\werk',
  );

  assert.equal(
    toWslUncPath('Ubuntu-24.04', '/'),
    '\\\\wsl.localhost\\Ubuntu-24.04',
  );
});

test('parseWslWindowsMount detects slow /mnt/<drive> paths inside WSL', () => {
  assert.equal(
    parseWslWindowsMount('/mnt/c/Users/alice/code/app/'),
    'C:\\Users\\alice\\code\\app',
  );

  assert.equal(parseWslWindowsMount('/mnt/d'), 'D:\\');
  assert.equal(parseWslWindowsMount('/home/alice/code/app'), null);
});

test('listWslDistros returns empty array off Windows', async () => {
  assert.deepEqual(await listWslDistros('darwin'), []);
  assert.deepEqual(await listWslDistros('linux'), []);
});

test('wslGitHost runs git and fs operations inside the target WSL 2 distro', async () => {
  const calls: Array<{
    distro: string;
    args: readonly string[];
    env?: Record<string, string>;
  }> = [];

  const runner: WslRunner = async (distro, args, opts) => {
    calls.push({distro, args, env: opts?.env});

    if (args.includes('git') && args.includes('rev-parse')) {
      return {stdout: 'main\n', stderr: ''};
    }

    if (args[0] === 'stat') return {stdout: '42\n', stderr: ''};
    if (args[0] === 'realpath')
      return {stdout: '/home/alice/repo\n', stderr: ''};
    if (args[0] === 'cat') return {stdout: 'hello', stderr: ''};

    return {stdout: '', stderr: ''};
  };

  const host = wslGitHost('Ubuntu-24.04', runner);
  assert.equal(
    await host.git('/home/alice/repo', ['rev-parse', '--abbrev-ref', 'HEAD']),
    'main',
  );

  assert.equal(await host.exists('/home/alice/repo/.git'), true);
  assert.equal(await host.size('/home/alice/repo/README.md'), 42);
  assert.equal(await host.realpath('/home/alice/repo'), '/home/alice/repo');
  assert.equal(await host.readFile('/home/alice/repo/README.md'), 'hello');
  assert.match(host.tempPath(), /^\/tmp\/n8n-werk-/);

  // Verify GIT_OPTIONAL_LOCKS=0 and the WSL locale-preserving wrapper were used.
  assert.equal(calls[0]?.distro, 'Ubuntu-24.04');
  assert.deepEqual(
    calls[0]?.args,
    wslLocaleGitArgs([
      '-C',
      '/home/alice/repo',
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]),
  );

  assert.equal(calls[0]?.env?.GIT_OPTIONAL_LOCKS, '0');
});

test('wslGitHost translates WSL UNC paths on input and rev-parse/realpath output', async () => {
  const calls: Array<{distro: string; args: readonly string[]}> = [];
  const host = wslGitHost('Ubuntu', async (distro, args) => {
    calls.push({distro, args});
    if (args.includes('--show-toplevel'))
      return {stdout: '/home/dev/app\n', stderr: ''};
    if (args[0] === 'realpath')
      return {stdout: '/home/dev/app/src\n', stderr: ''};

    return {stdout: 'ok\n', stderr: ''};
  });

  const top = await host.git('\\\\wsl.localhost\\Ubuntu\\home\\dev\\app', [
    'rev-parse',
    '--show-toplevel',
  ]);

  assert.equal(top, '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app');
  assert.deepEqual(
    calls[0]?.args,
    wslLocaleGitArgs(['-C', '/home/dev/app', 'rev-parse', '--show-toplevel']),
  );

  const real = await host.realpath(
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\src',
  );

  assert.equal(real, '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\src');
});

test('wslGitHost translates worktree porcelain output, env UNC paths, and read timeouts', async () => {
  const calls: Array<{
    args: readonly string[];
    env?: Record<string, string>;
    timeout?: number;
  }> = [];

  const host = wslGitHost('Ubuntu', async (_distro, args, opts) => {
    calls.push({args, env: opts?.env, timeout: opts?.timeout});

    if (args.includes('--porcelain')) {
      return {
        stdout:
          'worktree /home/dev/app\nHEAD abc123\nbranch refs/heads/main\n\nworktree /home/dev/app/.worktrees/feat\nHEAD def456\nbranch refs/heads/feat\n',
        stderr: '',
      };
    }

    return {stdout: 'ok\n', stderr: ''};
  });

  const uncDir = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app';
  const porcelain = await host.git(uncDir, ['worktree', 'list', '--porcelain']);

  assert.ok(
    porcelain.includes('worktree \\\\wsl.localhost\\Ubuntu\\home\\dev\\app'),
  );

  assert.ok(
    porcelain.includes(
      'worktree \\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\.worktrees\\feat',
    ),
  );

  assert.equal(calls[0]?.timeout, 60_000);

  const tmp = localGit.tempPath(uncDir);
  assert.match(tmp, /^\\\\wsl\.localhost\\Ubuntu\\tmp\\n8n-werk-/);

  await host.git(uncDir, ['commit', '-m', 'msg'], {GIT_INDEX_FILE: tmp});
  assert.match(calls[1]?.env?.GIT_INDEX_FILE ?? '', /^\/tmp\/n8n-werk-/);
  assert.equal(calls[1]?.timeout, undefined);
});

test('wslGitHost.writeFile streams large payloads via stdin without CLI length limit', async () => {
  let capturedArgs: readonly string[] = [];
  let capturedInput: string | Buffer | undefined;

  const host = wslGitHost('Ubuntu', async (_distro, args, opts) => {
    capturedArgs = args;
    capturedInput = opts?.input;

    return {stdout: '', stderr: ''};
  });

  const big = 'A'.repeat(64 * 1024);
  await host.writeFile(
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\big.txt',
    big,
  );

  assert.equal(capturedInput, big);
  assert.ok(capturedArgs.join(' ').includes('cat > "$1"'));
  assert.ok(capturedArgs.includes('/home/dev/app/big.txt'));
});

test('locateFile maps WSL Linux absolute paths into WSL UNC folders', () => {
  const uncRoot = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app';
  const found = locateFile(
    [{name: 'app', path: uncRoot}],
    '/home/dev/app/src/index.ts',
  );

  assert.deepEqual(found, {
    root: uncRoot,
    absolute: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\src\\index.ts',
  });

  // Path traversal via .. must not escape the WSL project root.
  assert.equal(
    locateFile(
      [{name: 'app', path: uncRoot}],
      '/home/dev/app/../private/secret.txt',
    ),
    null,
  );
});

test('wslGitHost converts each absolute line in multi-line rev-parse output to UNC', async () => {
  const host = wslGitHost('Ubuntu', async () => ({
    stdout:
      '/home/dev/app/.git/worktrees/wt/rebase-apply\n/home/dev/app/.git/worktrees/wt/MERGE_HEAD\nrelative/path\n',
    stderr: '',
  }));

  const out = await host.git('\\\\wsl.localhost\\Ubuntu\\home\\dev\\app', [
    'rev-parse',
    '--git-path',
    'rebase-apply',
    '--git-path',
    'MERGE_HEAD',
  ]);

  assert.deepEqual(out.split('\n'), [
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\.git\\worktrees\\wt\\rebase-apply',
    '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\.git\\worktrees\\wt\\MERGE_HEAD',
    'relative/path',
  ]);
});

test(
  'wslLocaleGitArgs preserves inherited LC_ALL as LC_CTYPE while pinning LC_MESSAGES and LANGUAGE to C',
  {skip: process.platform === 'win32'},
  () => {
    let utf8Locale = 'C.UTF-8';

    for (const candidate of [
      'pt_BR.UTF-8',
      'en_US.UTF-8',
      'C.UTF-8',
      'UTF-8',
    ]) {
      try {
        const charmap = execFileSync('locale', ['charmap'], {
          encoding: 'utf8',
          env: {PATH: process.env.PATH, LC_ALL: candidate},
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();

        if (charmap === 'UTF-8') {
          utf8Locale = candidate;
          break;
        }
      } catch {
        // Try next candidate.
      }
    }

    const wrapped = wslLocaleGitArgs([]);
    // Replace the trailing `git` exec target with `sh -c ...` to inspect the effective locale inside the wrapper.
    const args = [
      ...wrapped.slice(0, -1),
      'sh',
      '-c',
      'printf "LC_MESSAGES=%s\\nLANGUAGE=%s\\nLC_CTYPE=%s\\nLC_ALL_SET=%s\\nCHARMAP=%s\\n" "$LC_MESSAGES" "$LANGUAGE" "$LC_CTYPE" "${LC_ALL+yes}" "$(locale charmap)"',
    ];

    const out = execFileSync(args[0]!, args.slice(1), {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        LANGUAGE: 'pt_BR',
        LC_ALL: utf8Locale,
      },
    });

    assert.match(out, /^LC_MESSAGES=C$/m);
    assert.match(out, /^LANGUAGE=C$/m);
    assert.equal(out.includes(`LC_CTYPE=${utf8Locale}\n`), true, out);
    assert.match(out, /^LC_ALL_SET=$/m);
    assert.match(out, /^CHARMAP=UTF-8$/m);
  },
);

test('wslHostEnv scrubs secrets and preserves LC_ALL for WSLENV forwarding into WSL', () => {
  const env = wslHostEnv(['status'], {
    PATH: '/usr/bin',
    LC_ALL: 'pt_BR.UTF-8',
    WSLENV: 'LC_ALL/u',
    OPENAI_API_KEY: 'sk-secret',
    N8N_WERK_LOCAL_PG_URL: 'postgres://secret',
  });

  assert.equal(env.LC_ALL, 'pt_BR.UTF-8');
  assert.equal(env.WSLENV, 'LC_ALL/u');
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.N8N_WERK_LOCAL_PG_URL, undefined);
});
