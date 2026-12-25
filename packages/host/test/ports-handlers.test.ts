import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';

import type {AppContext} from '../src/app-context.ts';
import {
  authorizedToStop,
  isCommandOwnedByPlace,
  isOwnedByPlace,
  parseLsofListeners,
  parseWindowsListeners,
  portsHandlers,
} from '../src/handlers/ports-handlers.ts';

test('lsof listener parsing dedupes a pid/port repeated across IPv4 and IPv6 lines', () => {
  const output = [
    'p1234',
    'cnode',
    'f10',
    'n*:3000 (LISTEN)',
    'f11',
    'n[::1]:3000 (LISTEN)',
    'p5678',
    'cpython',
    'f4',
    'n127.0.0.1:8000 (LISTEN)',
  ].join('\n');

  assert.deepEqual(parseLsofListeners(output), [
    {pid: 1234, processName: 'node', port: 3000, address: '*'},
    {pid: 5678, processName: 'python', port: 8000, address: '127.0.0.1'},
  ]);
});

test('lsof listener parsing keeps the bind address, including an IPv6 one in brackets', () => {
  const output = ['p42', 'cserver', 'f3', 'n[::1]:9000 (LISTEN)'].join('\n');

  assert.deepEqual(parseLsofListeners(output), [
    {pid: 42, processName: 'server', port: 9000, address: '[::1]'},
  ]);
});

test('a checkout folder owns its own path and subfolders, not siblings', () => {
  const folders = ['/work/app'];

  assert.equal(isOwnedByPlace('/work/app', folders), true);
  assert.equal(isOwnedByPlace('/work/app/packages/api', folders), true);
  assert.equal(isOwnedByPlace('/work/app-other', folders), false);
  assert.equal(isOwnedByPlace('/work/other', folders), false);
  assert.equal(isOwnedByPlace(null, folders), false);
});

test('isOwnedByPlace and parseWindowsListeners handle Windows paths and single/array JSON', () => {
  const folders = ['C:\\Users\\Alice\\Projects\\app'];
  assert.equal(
    isOwnedByPlace(
      'c:\\users\\alice\\projects\\app\\packages\\web',
      folders,
      true,
    ),
    true,
  );

  assert.equal(
    isOwnedByPlace('C:\\Users\\Alice\\Projects\\app-other', folders, true),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\Alice\\Projects\\app\\server.js',
      folders,
    ),
    true,
  );

  // Single-object JSON (PowerShell ConvertTo-Json unwraps 1-element arrays).
  const single = JSON.stringify({
    pid: 4242,
    port: 5173,
    address: '127.0.0.1',
    name: 'node.exe',
    command: 'node.exe C:\\Users\\Alice\\Projects\\app\\vite.js',
  });

  assert.deepEqual(parseWindowsListeners(single, folders), [
    {
      port: 5173,
      pid: 4242,
      processName: 'node',
      command: 'node.exe C:\\Users\\Alice\\Projects\\app\\vite.js',
      ownedByPlace: true,
      bindAddress: '127.0.0.1',
      protocol: 'TCP',
    },
  ]);

  // Array JSON with IPv4/IPv6 duplicate on same pid/port.
  const multi = JSON.stringify([
    {
      pid: 100,
      port: 3000,
      address: '0.0.0.0',
      name: 'python.exe',
      command: 'python -m http.server',
    },
    {
      pid: 100,
      port: 3000,
      address: '::',
      name: 'python.exe',
      command: 'python -m http.server',
    },
  ]);

  assert.deepEqual(parseWindowsListeners(multi, folders), [
    {
      port: 3000,
      pid: 100,
      processName: 'python',
      command: 'python -m http.server',
      ownedByPlace: false,
      bindAddress: '*',
      protocol: 'TCP',
    },
  ]);
});

test('stop is refused for a pid/port the current scan does not report as listening and owned', () => {
  const ports = [
    {
      port: 3000,
      pid: 1234,
      processName: 'node',
      command: null,
      ownedByPlace: true,
      bindAddress: '*',
      protocol: 'TCP' as const,
    },
  ];

  // Right port, wrong pid.
  assert.equal(authorizedToStop(ports, 9999, 3000), false);
  // Right pid, wrong port.
  assert.equal(authorizedToStop(ports, 1234, 4000), false);
  // Listed but not owned by this checkout.
  assert.equal(
    authorizedToStop(
      [
        {
          port: 22,
          pid: 1,
          processName: null,
          command: null,
          ownedByPlace: false,
          bindAddress: '*',
          protocol: 'TCP' as const,
        },
      ],
      1,
      22,
    ),
    false,
  );

  // Matches and owned: allowed.
  assert.equal(authorizedToStop(ports, 1234, 3000), true);
});

test('isCommandOwnedByPlace requires a path boundary and does not match sibling projects', () => {
  const folders = ['C:\\Projects\\app'];

  assert.equal(
    isCommandOwnedByPlace('node C:\\Projects\\app-other\\server.js', folders),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Projects\\app\\server.js"',
      folders,
    ),
    true,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'C:\\Projects\\app\\bin\\dev.exe --port 3000',
      folders,
    ),
    true,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'node --config=C:\\Projects\\app\\cfg.json C:\\Projects\\other\\server.js',
      folders,
    ),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'node --config C:\\Projects\\app\\cfg.json C:\\Projects\\other\\server.js',
      folders,
    ),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'C:\\Tools\\other-server.exe C:\\Projects\\app\\cfg.json',
      folders,
    ),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'ruby -I C:\\Projects\\app\\lib C:\\Projects\\other\\server.rb',
      folders,
    ),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'python -I C:\\Projects\\other\\server.py C:\\Projects\\app\\config.json',
      folders,
    ),
    false,
  );

  assert.equal(
    isCommandOwnedByPlace(
      'python -I C:\\Projects\\app\\server.py C:\\Projects\\other\\config.json',
      folders,
    ),
    true,
  );
});

test(
  'a server started in a checkout reached through a symlink is still the checkout’s',
  {skip: process.platform === 'win32'},
  async () => {
    const real = mkdtempSync(join(tmpdir(), 'loop-ports-'));
    const link = join(
      mkdtempSync(join(tmpdir(), 'loop-ports-link-')),
      'checkout',
    );

    symlinkSync(real, link);
    const server = spawn(
      process.execPath,
      [
        '-e',
        "require('net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })",
      ],
      {cwd: link},
    );

    try {
      const [line] = (await once(server.stdout, 'data')) as [Buffer];
      const port = Number(line.toString().trim());
      const ctx = {
        store: {
          checkoutMounts: () => [{name: 'checkout', path: link}],
        },
      } as unknown as AppContext;

      const ports = await portsHandlers(ctx).listPorts({
        projectId: 'p',
      } as Place);

      assert.equal(ports.find(p => p.port === port)?.ownedByPlace, true);
    } finally {
      server.kill();
    }
  },
);

test('parseWindowsListeners marks relative-path dev servers owned when PEB cwd is inside folder', () => {
  const json = JSON.stringify([
    {
      pid: 4242,
      port: 3000,
      address: '127.0.0.1',
      name: 'node.exe',
      command: 'node server.js',
      cwd: 'C:\\Heavy Workspace Café\\team-a\\app',
    },
    {
      pid: 9999,
      port: 8080,
      address: '127.0.0.1',
      name: 'node.exe',
      command: 'node server.js',
      cwd: 'C:\\other\\app',
    },
  ]);

  const parsed = parseWindowsListeners(json, [
    'C:\\Heavy Workspace Café\\team-a\\app',
  ]);

  assert.equal(parsed.find(p => p.pid === 4242)?.ownedByPlace, true);
  assert.equal(parsed.find(p => p.pid === 9999)?.ownedByPlace, false);
});
