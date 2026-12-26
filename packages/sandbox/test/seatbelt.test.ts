import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync} from 'node:fs';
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
