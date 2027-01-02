import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '../src/index.ts';
import {
  resolveRealPath,
  seatbeltArgs,
  seatbeltAvailable,
} from '../src/seatbelt.ts';

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

test('resolveRealPath resolves the deepest existing ancestor for paths that do not exist yet', () => {
  const root = tempDir('loop-real-');
  const missing = path.join(root, 'not-yet', 'nested', 'cache');
  assert.equal(resolveRealPath(missing), missing);
});

test('seatbelt profile includes non-existent mount paths and built-in caches without existsSync gating', () => {
  const root = tempDir('loop-extra-');
  const missing = path.join(root, 'future-cache', 'sub');
  const profile = seatbeltArgs(
    '/bin/sh',
    'true',
    [
      {name: 'proj', path: root},
      {name: 'extra', path: missing},
    ],
    'off',
  )[1]!;

  assert.match(
    profile,
    new RegExp(`\\(subpath "${missing.replace(/[.\\/]/g, '\\$&')}"\\)`),
  );

  // Built-in cache dirs are included even if not yet created on disk.
  assert.match(profile, /\.pnpm-store/);
  assert.match(profile, /\.cargo/);
});

test(
  'a read-only command writes to temp folders but not to the workspace, its git dir, allowed folders or caches',
  {skip: !seatbeltAvailable() && 'needs sandbox-exec'},
  async () => {
    const repo = tempDir('loop-main-');
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = path.join(tempDir('loop-wt-'), 'feature');
    git(repo, 'worktree', 'add', '-q', worktree);
    const allowed = tempDir('loop-allowed-');
    const sandbox = new LocalSandbox({root: worktree, isolation: 'seatbelt'});
    sandbox.allowFolder(allowed);

    const writes = async (file: string, readOnly: boolean) => {
      await sandbox.exec(`echo x > '${file}'`, {readOnly});

      return existsSync(file);
    };

    for (const dir of [worktree, path.join(repo, '.git'), allowed]) {
      assert.equal(await writes(path.join(dir, 'ro'), true), false, dir);
      assert.equal(await writes(path.join(dir, 'rw'), false), true, dir);
    }

    assert.equal(
      await writes(path.join(tempDir('loop-tmp-'), 'ro'), true),
      true,
    );

    const [, profile = ''] = seatbeltArgs(
      '/bin/sh',
      'true',
      sandbox.mounts,
      'off',
      true,
    );

    assert.doesNotMatch(profile, /\.npm|\.cargo|Library/);
  },
);

test(
  'seatbelt allows IPv4 (127.0.0.1) and IPv6 (::1) loopback traffic in off and git network modes while blocking non-loopback',
  {skip: !seatbeltAvailable() && 'needs sandbox-exec'},
  async () => {
    const root = tempDir('loop-seatbelt-loopback-');
    const script = [
      "const net = require('node:net');",
      'async function probeLoopback(host) {',
      '  const server = net.createServer(sock => sock.end("ok"));',
      '  await new Promise((resolve, reject) => {',
      '    server.once("error", reject);',
      '    server.listen(0, host, resolve);',
      '  });',
      '  const {port} = server.address();',
      '  const reply = await new Promise((resolve, reject) => {',
      '    const client = net.connect({host, port});',
      '    let data = "";',
      '    client.setEncoding("utf8");',
      '    client.on("data", chunk => { data += chunk; });',
      '    client.on("end", () => resolve(data));',
      '    client.on("error", reject);',
      '  });',
      '  server.close();',
      '  if (reply !== "ok") throw new Error("unexpected reply for " + host + ": " + reply);',
      '}',
      'async function probeExternalBlocked(port) {',
      '  return new Promise(resolve => {',
      '    const client = net.connect({host: "1.1.1.1", port});',
      '    const timer = setTimeout(() => { client.destroy(); resolve("timeout"); }, 500);',
      '    client.on("connect", () => { clearTimeout(timer); client.destroy(); resolve("connected"); });',
      '    client.on("error", err => { clearTimeout(timer); resolve(err.code || err.message); });',
      '  });',
      '}',
      '(async () => {',
      '  await probeLoopback("127.0.0.1");',
      '  await probeLoopback("::1");',
      '  const ext = await probeExternalBlocked(Number(process.argv[2]));',
      '  console.log(JSON.stringify({loopback: "ok", ext}));',
      '})().catch(err => { console.error(err); process.exit(1); });',
    ].join('\n');

    const probeFile = path.join(root, 'probe-loopback.cjs');
    writeFileSync(probeFile, script);

    for (const [allowNetwork, blockedPort] of [
      ['off', 80],
      ['git', 9999],
    ] as const) {
      const sandbox = new LocalSandbox({
        root,
        isolation: 'seatbelt',
        allowNetwork,
      });

      const res = await sandbox.exec(
        `${JSON.stringify(process.execPath)} ${JSON.stringify(probeFile)} ${blockedPort}`,
      );

      assert.equal(res.exitCode, 0, `${allowNetwork}: ${res.output}`);
      const parsed = JSON.parse(res.output.trim()) as {
        loopback: string;
        ext: string;
      };

      assert.equal(parsed.loopback, 'ok', allowNetwork);
      assert.notEqual(
        parsed.ext,
        'connected',
        `${allowNetwork}: ${parsed.ext}`,
      );
    }
  },
);
