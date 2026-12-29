/**
 * Optimizes local n8n Loop synced blob storage:
 * - Migrates legacy uncompressed `threads/<id>/previews/<key>/` folders into `preview-assets/` CAS.
 * - Gzips uncompressed `threads/<id>.agents/*.json` to `.json.gz`.
 * - Gzips uncompressed `threads/<id>.turns/*.patch` to `.patch.gz` and updates `index.json`.
 * - Sweeps unreferenced local `preview-assets/<sha256>.gz` files.
 *
 * Usage:
 *   node --experimental-strip-types packages/host/scripts/optimize-storage.ts [--data-dir <path>] [--limit <n>] [--dry-run]
 *
 * With --limit, later batches still migrate every preview, but the sweep can stay paused: a preview migrated while
 * `preview-assets/` already has files may be a half-saved one, so nothing is swept until its thread is deleted.
 */

import {existsSync} from 'node:fs';
import {homedir, platform} from 'node:os';
import {join} from 'node:path';

import {optimizeStorage} from '../src/data/optimize-storage.ts';

function defaultDataDir(): string {
  const base =
    platform() === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : platform() === 'win32'
        ? (process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'))
        : (process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'));

  const werk = join(base, 'Boxy');

  return existsSync(werk) ? werk : join(base, 'n8n Loop');
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024)
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;

  return `${n} B`;
}

const args = process.argv.slice(2);
let dataDir = defaultDataDir();
let limitThreads: number | undefined;
let dryRun = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];

  if (arg === '--data-dir' && args[i + 1]) {
    dataDir = args[++i]!;
  } else if (arg === '--limit' && args[i + 1]) {
    limitThreads = Number(args[++i]);
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--help' || arg === '-h') {
    console.log(
      [
        'Usage: optimize-storage.ts [--data-dir <path>] [--limit <n>] [--dry-run]',
        '--limit: later batches still migrate previews, but unused shared files may then be kept.',
      ].join('\n'),
    );

    process.exit(0);
  }
}

console.log(
  `${dryRun ? '[dry-run] ' : ''}Optimizing storage in ${dataDir}${limitThreads ? ` (limit: ${limitThreads} threads)` : ''}…`,
);

const result = await optimizeStorage(dataDir, {limitThreads, dryRun});

console.log(
  [
    `Done in ${(result.durationMs / 1000).toFixed(1)}s`,
    `  Synced blobs: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)} (saved ${formatBytes(result.savedBytes)})`,
    `  Previews migrated to CAS: ${result.previewsMigrated}`,
    `  Subagent logs gzipped:    ${result.agentsCompressed}`,
    `  Turn patches gzipped:     ${result.turnsCompressed}`,
    `  Orphan preview assets GC: ${result.previewAssetsRemoved}`,
  ].join('\n'),
);
