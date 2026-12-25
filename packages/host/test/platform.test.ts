import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {test} from 'node:test';

import {isWindowsHolderImage} from '../src/data-lock.ts';
import {
  appendBundledBinToPath,
  bundledBinDir,
  platformFor,
} from '../src/platform.ts';

test('bundledBinDir resolves to an existing directory containing rg', () => {
  const dir = bundledBinDir();
  assert.ok(dir);
  const bin = process.platform === 'win32' ? 'rg.exe' : 'rg';
  assert.ok(existsSync(join(dir, bin)), `expected ${bin} in ${dir}`);
});

test('appendBundledBinToPath appends once at the end without clobbering existing entries', () => {
  const env: NodeJS.ProcessEnv = {PATH: `/usr/bin${delimiter}/bin`};
  appendBundledBinToPath(env, '/app/bin');
  assert.equal(env.PATH, `/usr/bin${delimiter}/bin${delimiter}/app/bin`);

  // Idempotent when already present.
  appendBundledBinToPath(env, '/app/bin');
  assert.equal(env.PATH, `/usr/bin${delimiter}/bin${delimiter}/app/bin`);
});

test('win32 adapter updates existing Path key case-insensitively without duplicating PATH', () => {
  const win = platformFor('win32');
  const env: NodeJS.ProcessEnv = {Path: 'C:\\Windows\\System32'};
  appendBundledBinToPath(env, 'C:\\App\\bin', win);
  assert.equal(env.Path, 'C:\\Windows\\System32;C:\\App\\bin');
  assert.equal('PATH' in env, false);

  appendBundledBinToPath(env, 'c:\\app\\bin', win);
  assert.equal(env.Path, 'C:\\Windows\\System32;C:\\App\\bin');
});

test('win32 adapter merges env keys case-insensitively', () => {
  const win = platformFor('win32');
  const merged = win.mergeEnv(
    {Path: 'C:\\Windows', FOO: '1'},
    {PATH: 'C:\\Custom', foo: '2'},
  );

  assert.equal(merged.PATH, 'C:\\Custom');
  assert.equal('Path' in merged, false);
  assert.equal(merged.foo, '2');
  assert.equal('FOO' in merged, false);
});

test('ipc endpoint uses host.sock on POSIX and a deterministic Named Pipe on win32', () => {
  assert.equal(
    platformFor('darwin').ipc.endpoint('/tmp/werk'),
    join('/tmp/werk', 'host.sock'),
  );

  assert.equal(
    platformFor('linux').ipc.endpoint('/tmp/werk'),
    join('/tmp/werk', 'host.sock'),
  );

  const win = platformFor('win32');
  const pipeA = win.ipc.endpoint(
    'C:\\Users\\Alice\\AppData\\Roaming\\n8n Werk',
  );

  const pipeB = win.ipc.endpoint(
    'c:\\users\\alice\\appdata\\roaming\\n8n werk\\',
  );

  assert.match(pipeA, /^\\\\\.\\pipe\\n8n-werk-[0-9a-f]{16}$/);
  assert.equal(pipeA, pipeB);
});

test('pathKey is case-insensitive on win32 and exact on POSIX', () => {
  assert.equal(
    platformFor('win32').pathKey('/tmp/Foo'),
    platformFor('win32').pathKey('/tmp/foo'),
  );

  assert.notEqual(
    platformFor('linux').pathKey('/tmp/Foo'),
    platformFor('linux').pathKey('/tmp/foo'),
  );
});

test('openExternalCommand uses rundll32 on win32 so OAuth URLs with & are not truncated', () => {
  const url =
    'https://app.n8n.io/auth/start?redirect=http://127.0.0.1:1234&challenge=abc&device=1';

  assert.deepEqual(platformFor('win32').openExternalCommand(url), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', url],
  });

  assert.deepEqual(platformFor('darwin').openExternalCommand(url), {
    command: 'open',
    args: [url],
  });

  assert.deepEqual(platformFor('linux').openExternalCommand(url), {
    command: 'xdg-open',
    args: [url],
  });
});

test('isWindowsHolderImage recognizes Werk/Electron/Node processes and ignores recycled system PIDs', () => {
  assert.equal(
    isWindowsHolderImage('"n8n Werk.exe","4812","Console","1","120,000 K"'),
    true,
  );

  assert.equal(
    isWindowsHolderImage('"electron.exe","1234","Console","1","90,000 K"'),
    true,
  );

  assert.equal(
    isWindowsHolderImage('"node.exe","999","Console","1","45,000 K"'),
    true,
  );

  assert.equal(
    isWindowsHolderImage('"svchost.exe","4812","Services","0","12,000 K"'),
    false,
  );

  assert.equal(
    isWindowsHolderImage(
      'INFO: No tasks are running which match the specified criteria.',
    ),
    false,
  );
});
