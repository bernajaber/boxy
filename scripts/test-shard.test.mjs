import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  discoverTestFiles,
  KNOWN_WEIGHTS,
  parseShardSpec,
  partitionShards,
  selectShard,
} from './test-shard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('parseShardSpec parses valid 1-based index/total specs and rejects invalid ones', () => {
  assert.deepEqual(parseShardSpec('1/3'), {index: 1, total: 3});
  assert.deepEqual(parseShardSpec('2/2'), {index: 2, total: 2});

  for (const bad of ['', '0/3', '4/3', '1/0', '-1/2', 'a/b', '1/2/3']) {
    assert.throws(
      () => parseShardSpec(bad),
      /shard/i,
      `expected ${bad} to fail`,
    );
  }
});

test('partitionShards covers every file exactly once without omissions or duplicates', () => {
  const entries = [
    {path: 'test/a.test.ts', size: 1_000},
    {path: 'test/b.test.ts', size: 2_000},
    {path: 'test/c.test.ts', size: 3_000},
    {path: 'test/d.test.ts', size: 4_000},
    {path: 'test/e.test.ts', size: 5_000},
    {path: 'test/f.test.ts', size: 6_000},
    {path: 'test/g.test.ts', size: 7_000},
  ];

  const shards = partitionShards(entries, 3);
  assert.equal(shards.length, 3);

  const combined = shards.flat();
  assert.equal(combined.length, entries.length, 'no omissions or duplicates');
  assert.equal(new Set(combined).size, entries.length, 'all files unique');
  assert.deepEqual(
    [...combined].sort(),
    entries.map(e => e.path).sort(),
    'exact set equality',
  );
});

test('partitionShards is deterministic regardless of input order', () => {
  const entries = [
    {path: 'test/sync-turns.test.ts', size: 25_000},
    {path: 'test/crash.test.ts', size: 18_000},
    {path: 'test/worktree-service.test.ts', size: 41_000},
    {path: 'test/worktrees.test.ts', size: 47_000},
    {path: 'test/alpha.test.ts', size: 2_000},
    {path: 'test/beta.test.ts', size: 2_000},
  ];

  const forward = partitionShards(entries, 3);
  const reversed = partitionShards([...entries].reverse(), 3);
  assert.deepEqual(forward, reversed);
});

test('partitionShards spreads heavy host tests across shards even when new files are added', () => {
  const baseEntries = [
    {path: 'test/crash.test.ts', size: 18_000},
    {path: 'test/sync-turns.test.ts', size: 26_000},
    {path: 'test/worktree-service.test.ts', size: 41_000},
    {path: 'test/worktrees.test.ts', size: 47_000},
    ...Array.from({length: 30}, (_, i) => ({
      path: `test/unit-${String(i).padStart(2, '0')}.test.ts`,
      size: 3_000 + i * 100,
    })),
  ];

  const heavyTop3 = [
    'test/sync-turns.test.ts',
    'test/crash.test.ts',
    'test/worktree-service.test.ts',
  ];

  const checkSpread = (entries, label) => {
    const shards = partitionShards(entries, 3);
    const shardOf = file => shards.findIndex(s => s.includes(file));
    const heavyShards = heavyTop3.map(shardOf);
    assert.equal(
      new Set(heavyShards).size,
      3,
      `${label}: top 3 heavy host tests must land in 3 distinct shards, got ${JSON.stringify(heavyShards)}`,
    );
  };

  checkSpread(baseEntries, 'baseline');

  // Adding new files alphabetically before 's' (like rewind-starting-turn / queue-starting-turn)
  // must not push heavy tests into the same shard.
  const withNewFiles = [
    ...baseEntries,
    {path: 'test/aaa-new-feature.test.ts', size: 4_000},
    {path: 'test/queue-starting-turn.test.ts', size: 6_000},
    {path: 'test/rewind-starting-turn.test.ts', size: 6_000},
  ];

  checkSpread(withNewFiles, 'after adding alphabetical files');
});

test('partitionShards spreads heavy core tests across 2 shards', () => {
  const entries = [
    {path: 'test/session/memory.test.ts', size: 139_000},
    {path: 'test/tools/run-script.test.ts', size: 110_000},
    {path: 'test/models/subscriptions.test.ts', size: 86_000},
    ...Array.from({length: 20}, (_, i) => ({
      path: `test/misc-${String(i).padStart(2, '0')}.test.ts`,
      size: 4_000,
    })),
  ];

  const shards = partitionShards(entries, 2);
  const shardOf = file => shards.findIndex(s => s.includes(file));

  assert.notEqual(
    shardOf('test/session/memory.test.ts'),
    shardOf('test/tools/run-script.test.ts'),
    'memory.test.ts and run-script.test.ts must not stack in the same core shard',
  );
});

test('discoverTestFiles finds nested *.test.ts files with sorted POSIX paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-shard-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  mkdirSync(join(dir, 'test/sub/deep'), {recursive: true});
  writeFileSync(join(dir, 'test/b.test.ts'), 'export {};\n');
  writeFileSync(join(dir, 'test/sub/a.test.ts'), 'export {};\n');
  writeFileSync(join(dir, 'test/sub/deep/c.test.ts'), 'export {};\n');
  writeFileSync(join(dir, 'test/helper.ts'), 'export {};\n');

  const files = discoverTestFiles(dir);
  assert.deepEqual(
    files.map(f => f.path),
    ['test/b.test.ts', 'test/sub/a.test.ts', 'test/sub/deep/c.test.ts'],
  );
});

test('real packages/host (3 shards) and packages/core (2 shards) partition completely and keep heavy tests separated', () => {
  for (const [pkg, total, heavyFiles] of [
    [
      'packages/host',
      3,
      [
        'test/sync-turns.test.ts',
        'test/crash.test.ts',
        'test/worktree-service.test.ts',
      ],
    ],
    [
      'packages/core',
      2,
      ['test/session/memory.test.ts', 'test/tools/run-script.test.ts'],
    ],
  ]) {
    const pkgDir = join(REPO_ROOT, pkg);
    const all = discoverTestFiles(pkgDir);
    assert.ok(all.length > 0, `${pkg} should have test files`);

    const shards = Array.from({length: total}, (_, i) =>
      selectShard(pkgDir, `${i + 1}/${total}`),
    );

    const flat = shards.flat();
    assert.equal(flat.length, all.length, `${pkg}: no omissions or duplicates`);
    assert.equal(new Set(flat).size, all.length, `${pkg}: all files unique`);
    assert.deepEqual(
      [...flat].sort(),
      all.map(f => f.path).sort(),
      `${pkg}: union matches discovered files`,
    );

    const heavyShards = heavyFiles.map(file => {
      assert.ok(
        file in KNOWN_WEIGHTS,
        `${pkg}: ${file} should have a known weight`,
      );

      return shards.findIndex(s => s.includes(file));
    });

    assert.equal(
      new Set(heavyShards).size,
      heavyFiles.length,
      `${pkg}: heavy tests must be in distinct shards, got ${JSON.stringify(heavyShards)}`,
    );
  }
});
