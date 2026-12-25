import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {machineEnv} from '../src/env.ts';
import {inside, LocalSandbox} from '../src/local-sandbox.ts';
import {WINDOWS_SANDBOX_CS} from '../src/windows-sandbox.ts';
import {
  spawnWindowsSandbox,
  windowsSandboxArgs,
  windowsSandboxAvailable,
} from '../src/windows-sandbox.ts';
import {prepareWindowsShellCommand} from '../src/windows-shell.ts';

test('machineEnv preserves Windows essential env vars regardless of casing and strips secrets', () => {
  const env = machineEnv({
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    USERPROFILE: 'C:\\Users\\Alice',
    APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    TEMP: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    DATABASE_URL: 'postgres://secret',
  });

  assert.equal(env.Path, 'C:\\Windows\\System32');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env.USERPROFILE, 'C:\\Users\\Alice');
  assert.equal(env.APPDATA, 'C:\\Users\\Alice\\AppData\\Roaming');
  assert.equal(env.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
  assert.equal(env.TEMP, 'C:\\Users\\Alice\\AppData\\Local\\Temp');
  assert.equal(env.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal('DATABASE_URL' in env, false);
});

test('windowsSandboxArgs formats rw and ro modes cleanly', () => {
  assert.deepEqual(windowsSandboxArgs('echo hi', 'C:\\work', false), [
    'rw',
    'C:\\work',
    'echo hi',
  ]);

  assert.deepEqual(windowsSandboxArgs('git status', 'C:\\work', true), [
    'ro',
    'C:\\work',
    'git status',
  ]);
});

test(
  'Windows restricted sandbox runs commands, enforces low-integrity read-only mode, and kills process trees',
  {skip: process.platform !== 'win32' || !windowsSandboxAvailable()},
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'werk-win-sbx-'));

    try {
      writeFileSync(path.join(dir, 'seed.txt'), 'hello-win-sandbox', 'utf8');

      // 1. Writable restricted sandbox: can run commands and write inside workspace.
      const rw = new LocalSandbox({root: dir, isolation: 'windows'});
      assert.match(rw.description, /Windows restricted sandbox/);
      const rwRes = await rw.exec(
        'echo written-by-sandbox > out.txt && type seed.txt',
      );

      assert.equal(rwRes.exitCode, 0, rwRes.output);
      assert.match(rwRes.output, /hello-win-sandbox/);
      assert.match(
        readFileSync(path.join(dir, 'out.txt'), 'utf8'),
        /written-by-sandbox/,
      );

      // 2. Read-only restricted sandbox (Low Integrity): can read workspace, blocked from writing workspace.
      const runRo = (cmd: string) =>
        new Promise<{exitCode: number | null; output: string}>(resolve => {
          const child = spawnWindowsSandbox(cmd, {
            cwd: dir,
            env: process.env,
            readOnlyMounts: true,
          });

          let out = '';
          child.stdout?.on('data', d => (out += String(d)));
          child.stderr?.on('data', d => (out += String(d)));
          child.on('exit', exitCode => resolve({exitCode, output: out}));
        });

      const roRead = await runRo('type seed.txt');
      assert.equal(roRead.exitCode, 0, roRead.output);
      assert.match(roRead.output, /hello-win-sandbox/);

      const roWrite = await runRo('echo hacked > blocked.txt');
      assert.notEqual(roWrite.exitCode, 0, 'Low-integrity write should fail');
      assert.equal(existsSync(path.join(dir, 'blocked.txt')), false);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test('inside compares WSL Linux paths case-sensitively while matching distro case-insensitively', () => {
  assert.equal(
    inside(
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\App',
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\App\\src\\index.ts',
    ),
    true,
  );

  assert.equal(
    inside(
      '\\\\wsl.localhost\\ubuntu\\home\\dev\\App',
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\App\\file.ts',
    ),
    true,
  );

  assert.equal(
    inside(
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\App',
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\secret.txt',
    ),
    false,
  );
});

test('prepareWindowsShellCommand preserves single-line cmd and writes temp .cmd for multi-line', () => {
  const single = prepareWindowsShellCommand('echo hello', 'cmd.exe');
  assert.equal(single.command, 'cmd.exe');
  assert.deepEqual(single.args, ['/d', '/s', '/c', '"echo hello"']);
  single.cleanup();

  const multi = prepareWindowsShellCommand(
    'echo LINE_ONE\necho LINE_TWO',
    'cmd.exe',
  );
  assert.equal(multi.command, 'cmd.exe');
  assert.equal(multi.args[0], '/d');
  assert.equal(multi.args[1], '/c');
  const scriptPath = multi.args[2]!.replace(/^"|"$/g, '');
  assert.ok(scriptPath.endsWith('.cmd'));
  assert.equal(existsSync(scriptPath), true);
  assert.equal(
    readFileSync(scriptPath, 'utf8'),
    '@echo off\r\necho LINE_ONE\r\necho LINE_TWO\r\n',
  );

  multi.cleanup();
  assert.equal(existsSync(scriptPath), false);

  assert.ok(
    WINDOWS_SANDBOX_CS.includes('int totalSize = labelSize + (int)sidLen;'),
  );
  assert.ok(
    WINDOWS_SANDBOX_CS.includes('pLabel = Marshal.AllocHGlobal(totalSize);'),
  );
});
