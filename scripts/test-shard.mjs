#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {readdirSync, statSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

/**
 * Deterministic weight-balanced test sharding for packages/host and packages/core.
 *
 * Replaces alphabetical `--test-shard=i/n` so adding new test files never shifts
 * heavy suites (Postgres, git worktrees, crash, memory, run-script, subscriptions)
 * onto the same shard.
 */

export const KNOWN_WEIGHTS = Object.freeze({
  // packages/host heavy suites
  'test/sync-turns.test.ts': 120,
  'test/crash.test.ts': 110,
  'test/worktree-service.test.ts': 100,
  'test/worktrees.test.ts': 90,
  'test/archived-worktrees.test.ts': 75,
  'test/storage-contract.test.ts': 70,
  'test/pg-multi-host.test.ts': 65,
  'test/thread-tail-loading.test.ts': 55,
  'test/remote-storage.test.ts': 50,
  'test/pg-thread-cache.test.ts': 45,
  // packages/core heavy suites
  'test/session/memory.test.ts': 140,
  'test/tools/run-script.test.ts': 115,
  'test/models/subscriptions.test.ts': 90,
});

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;

  return 0;
}

export function parseShardSpec(spec) {
  if (typeof spec !== 'string') {
    throw new Error(`Invalid shard spec: ${String(spec)}`);
  }

  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec.trim());

  if (!match) {
    throw new Error(
      `Invalid shard spec "${spec}": expected "<index>/<total>" with positive integers`,
    );
  }

  const index = Number(match[1]);
  const total = Number(match[2]);

  if (index > total) {
    throw new Error(
      `Invalid shard spec "${spec}": index ${index} exceeds total ${total}`,
    );
  }

  return {index, total};
}

export function discoverTestFiles(rootDir) {
  const testRoot = join(rootDir, 'test');
  const results = [];

  const walk = dir => {
    const entries = readdirSync(dir, {withFileTypes: true}).sort((a, b) =>
      compareLex(a.name, b.name),
    );

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        const relPath = relative(rootDir, fullPath).replaceAll('\\', '/');
        results.push({path: relPath, size: statSync(fullPath).size});
      }
    }
  };

  walk(testRoot);

  return results.sort((a, b) => compareLex(a.path, b.path));
}

export function fileWeight(relPath, sizeBytes, knownWeights = KNOWN_WEIGHTS) {
  if (Object.hasOwn(knownWeights, relPath)) {
    return knownWeights[relPath];
  }

  return Math.max(1, sizeBytes / 4096);
}

/**
 * Partitions test file entries across `totalShards` buckets using deterministic
 * Longest Processing Time (LPT) scheduling: heaviest files are assigned first
 * to whichever shard currently has the lowest total weight.
 */
export function partitionShards(
  entries,
  totalShards,
  knownWeights = KNOWN_WEIGHTS,
) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid shard count: ${String(totalShards)}`);
  }

  const weighted = entries
    .map(entry => ({
      path: entry.path,
      weight: fileWeight(entry.path, entry.size, knownWeights),
    }))
    .sort((a, b) => b.weight - a.weight || compareLex(a.path, b.path));

  const buckets = Array.from({length: totalShards}, () => ({
    totalWeight: 0,
    files: [],
  }));

  for (const item of weighted) {
    let best = 0;

    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].totalWeight < buckets[best].totalWeight) {
        best = i;
      }
    }

    buckets[best].files.push(item.path);
    buckets[best].totalWeight += item.weight;
  }

  return buckets.map(bucket => bucket.files.sort(compareLex));
}

export function selectShard(rootDir, shardSpec, knownWeights = KNOWN_WEIGHTS) {
  const {index, total} = parseShardSpec(shardSpec);
  const entries = discoverTestFiles(rootDir);
  const shards = partitionShards(entries, total, knownWeights);

  return shards[index - 1];
}

function parseCliArgs(argv) {
  let shardSpec;
  let dir = process.cwd();
  let listOnly = false;
  let command = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--') {
      command = argv.slice(i + 1);
      break;
    }

    if (arg === '--shard') {
      shardSpec = argv[++i];
    } else if (arg.startsWith('--shard=')) {
      shardSpec = arg.slice('--shard='.length);
    } else if (arg === '--dir') {
      dir = resolve(argv[++i]);
    } else if (arg.startsWith('--dir=')) {
      dir = resolve(arg.slice('--dir='.length));
    } else if (arg === '--list') {
      listOnly = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!shardSpec) {
    throw new Error('Missing required --shard <index>/<total> argument');
  }

  return {shardSpec, dir, listOnly, command};
}

function main() {
  const {shardSpec, dir, listOnly, command} = parseCliArgs(
    process.argv.slice(2),
  );

  const files = selectShard(dir, shardSpec);

  if (listOnly || command.length === 0) {
    for (const file of files) {
      process.stdout.write(`${file}\n`);
    }

    return;
  }

  if (files.length === 0) {
    return;
  }

  const [cmd, ...args] = command;
  const result = spawnSync(cmd, [...args, ...files], {
    cwd: dir,
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }

  if (result.signal) {
    process.kill(process.pid, result.signal);
  }

  process.exit(result.status ?? 1);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
