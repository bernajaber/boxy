import {existsSync} from 'node:fs';
import {readdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';

import {
  deduplicatePreviewDir,
  PREVIEW_ASSETS_DIR,
  PREVIEW_MANIFEST_NAME,
  readPreviewManifest,
} from '../canvas/preview-cas';
import type {TurnIndex} from '../threads/turn-history';
import {walkBlobFiles} from './blob-sync';

export interface OptimizeStorageOptions {
  /**
   * Process at most this many thread IDs (useful for safe small-batch testing). Previews moved by a later batch are
   * marked `mayMissFiles`, which pauses the sweep of `preview-assets/` until their threads are deleted.
   */
  limitThreads?: number;
  /** Measure what would be optimized without modifying any files on disk. */
  dryRun?: boolean;
  /** Abort signal to stop cleanly between items. */
  signal?: AbortSignal;
  /** Override current timestamp (ms) for testing GC grace windows. */
  now?: number;
  /** Skip removing unreferenced `preview-assets/*.gz` newer than this window (default: 5 min). */
  previewAssetGraceMs?: number;
}

export interface OptimizeStorageResult {
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  previewsMigrated: number;
  agentsCompressed: number;
  turnsCompressed: number;
  previewAssetsRemoved: number;
  durationMs: number;
}

const DEFAULT_PREVIEW_ASSET_GRACE_MS = 5 * 60_000;
const ASSET_FILE_RE = /^([0-9a-f]{64})\.gz$/;

async function totalSyncedBlobBytes(dataDir: string): Promise<number> {
  const files = await walkBlobFiles(dataDir);
  let total = 0;

  for (const {full} of files) {
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) total += info.size;
  }

  return total;
}

/** Measures the current size (in bytes) of synced blob storage under `dataDir`. */
export async function measureStorage(
  dataDir: string,
): Promise<{bytes: number}> {
  return {bytes: await totalSyncedBlobBytes(dataDir)};
}

async function safeReaddir(dir: string) {
  try {
    return await readdir(dir, {withFileTypes: true});
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function hasAnyFiles(dir: string): Promise<boolean> {
  const entries = await safeReaddir(dir);

  for (const entry of entries) {
    if (entry.isFile()) return true;

    if (entry.isDirectory() && (await hasAnyFiles(join(dir, entry.name)))) {
      return true;
    }
  }

  return false;
}

async function writeAtomicAsync(path: string, data: Uint8Array | string) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;

  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, {force: true}).catch(() => {});
    throw err;
  }
}

/**
 * Mark-and-sweep GC for `<dataDir>/preview-assets/<sha256>.gz`.
 * Scans every `threads/<id>/previews/<key>/manifest.json` on disk and deletes any local CAS asset
 * not referenced by any surviving manifest (skipping files within `graceMs` to avoid racing an
 * in-flight `deduplicatePreviewDir`).
 *
 * Removes nothing while any page has no readable manifest, or one marked `mayMissFiles`: which assets that page uses
 * is unknown. Without a manifest it can't be told apart from a page kept as plain files. Goes on once the page is
 * repaired or its thread is deleted.
 *
 * Note: intentionally local-only; stateless cloud containers hydrate `threads/` lazily and do not
 * have every thread's `manifest.json` on disk.
 */
export async function sweepOrphanPreviewAssets(
  dataDir: string,
  options: {now?: number; graceMs?: number; dryRun?: boolean} = {},
): Promise<number> {
  const assetsDir = join(dataDir, PREVIEW_ASSETS_DIR);
  const assetEntries = await safeReaddir(assetsDir);
  if (assetEntries.length === 0) return 0;

  const referenced = new Set<string>();
  const uncertain: string[] = [];
  const threadsDir = join(dataDir, 'threads');
  const threadEntries = await safeReaddir(threadsDir);

  for (const entry of threadEntries) {
    if (!entry.isDirectory() || entry.name.includes('.')) continue;
    const previewsDir = join(threadsDir, entry.name, 'previews');
    const previewEntries = await safeReaddir(previewsDir);

    for (const p of previewEntries) {
      if (!p.isDirectory() || p.name.endsWith('.thumbs')) continue;
      const manifest = await readPreviewManifest(join(previewsDir, p.name));

      if (!manifest || manifest.mayMissFiles) {
        uncertain.push(`threads/${entry.name}/previews/${p.name}`);
        continue;
      }

      for (const file of Object.values(manifest.files)) {
        referenced.add(file.sha256);
      }
    }
  }

  if (uncertain.length > 0) {
    console.warn(
      `Kept all shared page files: ${PREVIEW_MANIFEST_NAME} is unreadable or may be incomplete in ${uncertain.join(', ')}`,
    );

    return 0;
  }

  const cutoff =
    (options.now ?? Date.now()) -
    (options.graceMs ?? DEFAULT_PREVIEW_ASSET_GRACE_MS);

  let removed = 0;

  for (const asset of assetEntries) {
    if (!asset.isFile()) continue;
    const match = ASSET_FILE_RE.exec(asset.name);
    if (!match) continue;
    if (referenced.has(match[1]!)) continue;

    const full = join(assetsDir, asset.name);
    const info = await stat(full).catch(() => null);
    if (!info || info.mtimeMs >= cutoff) continue;

    if (!options.dryRun) {
      await rm(full, {force: true});
    }

    removed++;
  }

  return removed;
}

/**
 * Safely optimizes synced blob storage under `dataDir`:
 * 1. Migrates legacy uncompressed `threads/<id>/previews/<key>/` folders to `preview-assets/` CAS.
 * 2. Gzips uncompressed `threads/<id>.agents/*.json` to `.json.gz`.
 * 3. Gzips uncompressed `threads/<id>.turns/*.patch` to `.patch.gz` and updates `index.json`.
 * 4. Sweeps unreferenced local `preview-assets/<sha256>.gz` files.
 *
 * Idempotent and crash-safe: every replacement writes atomically before removing the old file.
 */
export async function optimizeStorage(
  dataDir: string,
  options: OptimizeStorageOptions = {},
): Promise<OptimizeStorageResult> {
  const startedAt = Date.now();
  const dryRun = Boolean(options.dryRun);
  const limit =
    options.limitThreads !== undefined && options.limitThreads > 0
      ? options.limitThreads
      : Infinity;

  const beforeBytes = await totalSyncedBlobBytes(dataDir);
  let previewsMigrated = 0;
  let agentsCompressed = 0;
  let turnsCompressed = 0;

  const threadsDir = join(dataDir, 'threads');
  const entries = await safeReaddir(threadsDir);

  // Collect unique thread IDs across `<id>`, `<id>.agents`, and `<id>.turns` so `limitThreads`
  // bounds the work cleanly by thread.
  const threadIds = new Set<string>();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name.replace(/\.(agents|turns|imported)$/, '');
    if (id) threadIds.add(id);
  }

  // A folder without a manifest is a legacy preview or a half-saved one, whose other files are already in the store.
  // Checked before the first move, which fills the store itself.
  const mayMissFiles = (
    await safeReaddir(join(dataDir, PREVIEW_ASSETS_DIR))
  ).some(e => ASSET_FILE_RE.test(e.name));

  let processedThreads = 0;

  for (const threadId of threadIds) {
    if (options.signal?.aborted) break;
    if (processedThreads >= limit) break;

    let touched = false;

    // 1. Legacy previews -> CAS (`preview-assets/<sha256>.gz` + `manifest.json`).
    const previewsDir = join(threadsDir, threadId, 'previews');
    const previewEntries = await safeReaddir(previewsDir);

    for (const p of previewEntries) {
      if (options.signal?.aborted) break;
      if (!p.isDirectory() || p.name.endsWith('.thumbs')) continue;
      const previewRoot = join(previewsDir, p.name);
      if (existsSync(join(previewRoot, PREVIEW_MANIFEST_NAME))) continue;
      if (!(await hasAnyFiles(previewRoot))) continue;

      if (!dryRun) {
        await deduplicatePreviewDir(previewRoot, dataDir, {mayMissFiles});
      }

      previewsMigrated++;
      touched = true;
    }

    // 2. Uncompressed `.agents/*.json` -> `.json.gz`.
    const agentsDir = join(threadsDir, `${threadId}.agents`);
    const agentEntries = await safeReaddir(agentsDir);

    for (const a of agentEntries) {
      if (options.signal?.aborted) break;
      if (!a.isFile() || !a.name.endsWith('.json')) continue;
      const src = join(agentsDir, a.name);
      const dst = `${src}.gz`;

      if (!dryRun) {
        const raw = await readFile(src);
        await writeAtomicAsync(dst, gzipSync(raw));
        await rm(src, {force: true});
      }

      agentsCompressed++;
      touched = true;
    }

    // 3. Uncompressed `.turns/*.patch` -> `.patch.gz` (and update `index.json`).
    const turnsDir = join(threadsDir, `${threadId}.turns`);
    const turnEntries = await safeReaddir(turnsDir);
    const compressedPatches = new Map<
      string,
      {newName: string; bytes: number}
    >();

    for (const t of turnEntries) {
      if (options.signal?.aborted) break;
      if (!t.isFile() || !t.name.endsWith('.patch')) continue;
      const src = join(turnsDir, t.name);
      const dst = `${src}.gz`;

      if (!dryRun) {
        const raw = await readFile(src);
        const gz = gzipSync(raw);
        await writeAtomicAsync(dst, gz);
        compressedPatches.set(t.name, {
          newName: `${t.name}.gz`,
          bytes: gz.byteLength,
        });
      }

      turnsCompressed++;
      touched = true;
    }

    if (!dryRun && compressedPatches.size > 0) {
      const indexPath = join(turnsDir, 'index.json');

      try {
        const parsed = JSON.parse(
          await readFile(indexPath, 'utf8'),
        ) as TurnIndex;

        if (parsed?.version === 1 && Array.isArray(parsed.turns)) {
          let dirty = false;

          for (const turn of parsed.turns) {
            for (const repo of Object.values(turn.repos)) {
              if (!repo.patch) continue;
              const updated = compressedPatches.get(repo.patch);

              if (updated) {
                repo.patch = updated.newName;
                repo.bytes = updated.bytes;
                dirty = true;
              }
            }
          }

          if (dirty) {
            await writeAtomicAsync(indexPath, JSON.stringify(parsed));
          }
        }
      } catch {
        // Missing or unreadable index.json: TurnHistory.patch() still falls back to .patch.gz.
      }

      for (const oldName of compressedPatches.keys()) {
        await rm(join(turnsDir, oldName), {force: true});
      }
    }

    if (touched) processedThreads++;
  }

  // 4. Sweep unreferenced local `preview-assets/<sha256>.gz`.
  const previewAssetsRemoved = options.signal?.aborted
    ? 0
    : await sweepOrphanPreviewAssets(dataDir, {
        now: options.now,
        graceMs: options.previewAssetGraceMs,
        dryRun,
      });

  const afterBytes = dryRun ? beforeBytes : await totalSyncedBlobBytes(dataDir);

  return {
    beforeBytes,
    afterBytes,
    savedBytes: Math.max(0, beforeBytes - afterBytes),
    previewsMigrated,
    agentsCompressed,
    turnsCompressed,
    previewAssetsRemoved,
    durationMs: Date.now() - startedAt,
  };
}
