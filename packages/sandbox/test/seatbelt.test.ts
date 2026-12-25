import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {resolveRealPath, seatbeltArgs} from '../src/seatbelt.ts';

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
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
