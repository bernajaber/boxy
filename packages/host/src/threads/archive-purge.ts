import {readdir, realpath, rm, stat} from 'node:fs/promises';
import {join, resolve, sep} from 'node:path';

import {DEFAULT_ARCHIVE_RETENTION_DAYS} from '@n8n-werk/protocol';

import type {AppContext} from '../app-context';
import {stagedDir} from '../canvas/preview';
import {deleteThreadBlobs} from '../data/blob-sync';
import {sweepOrphanPreviewAssets} from '../data/optimize-storage';
import type {DocumentStore} from '../data/storage';
import {VIEW_STATE_DOC} from '../view-state';
import {holdsUnsavedWork} from '../worktrees/unsaved-work';

/** Archived threads older than this are automatically purged along with their blobs and orphaned worktrees. */
export const ARCHIVE_RETENTION_DAYS = DEFAULT_ARCHIVE_RETENTION_DAYS;
export const ARCHIVE_RETENTION_MS =
  ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Minimum age before an unreferenced on-disk file/directory is treated as an orphan (protects in-flight writes). */
export const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/** Staged preview files older than this are deleted during orphan sweep. */
export const STAGED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Sync tombstones older than this are pruned during periodic GC. */
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Per-installation document recording the one-time upgrade GC version. */
export const STORAGE_GC_DOC = 'storage-gc.json';

/** Bump this when a new release needs a one-time cleanup pass on upgrade. */
export const STORAGE_GC_VERSION = 1;

/** Wait briefly after host boot before running the first GC pass so startup stays instant. */
const PURGE_STARTUP_DELAY_MS = 30_000;

/** How often a long-lived host runs GC for expired archived threads and orphaned files. */
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const THREAD_ENTRY_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(?:turns|agents|imported|json|journal\.jsonl))?$/i;

const BLOB_THREAD_KEY_RE =
  /^threads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|\.(?:turns|agents|imported)\/)/i;

export interface ArchivePurgeResult {
  deletedThreads: string[];
  removedWorktrees: string[];
}

export interface OrphanSweepResult {
  removedThreadEntries: number;
  removedWorktreeDirs: number;
  removedStagedEntries: number;
  removedCloudBlobThreads: number;
  removedDbThreadLogs: number;
  removedPreviewAssets: number;
}

export interface ArchivePurgeOptions {
  /** Current timestamp in ms (defaults to `Date.now()`). */
  now?: number;
  /** Retention window in ms (defaults to `ctx.settings.archiveRetentionDays` days, 3 days by default). */
  retentionMs?: number;
  /** Removes an orphaned worktree (even if dirty). Defaults to removing local dirs under `<dataDir>/worktrees`. */
  removeWorktree?: (
    workspaceId: string,
    worktreeId: string,
  ) => unknown | Promise<unknown>;
}

export interface OrphanSweepOptions {
  /** Current timestamp in ms (defaults to `Date.now()`). */
  now?: number;
  /** Grace period for unreferenced local files/dirs (defaults to `ORPHAN_MIN_AGE_MS`, 1 hour). */
  minAgeMs?: number;
  /** Max age for files in `staged/` (defaults to `STAGED_MAX_AGE_MS`, 24 hours). */
  stagedMaxAgeMs?: number;
}

/** Removes deleted thread IDs from unsent composer drafts in `view-state.json`, if present. */
export async function pruneThreadDrafts(
  documents: DocumentStore,
  threadIds: readonly string[],
): Promise<boolean> {
  if (threadIds.length === 0) return false;
  const raw = await documents.read(VIEW_STATE_DOC);
  if (!raw) return false;

  let parsed: Record<string, unknown>;

  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return false;
    parsed = value as Record<string, unknown>;
  } catch {
    return false;
  }

  let changed = false;

  for (const field of ['drafts', 'draftsAt'] as const) {
    const map = parsed[field];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    const record = map as Record<string, unknown>;

    for (const id of threadIds) {
      if (Object.prototype.hasOwnProperty.call(record, id)) {
        delete record[id];
        changed = true;
      }
    }
  }

  if (changed) {
    await documents.write(VIEW_STATE_DOC, JSON.stringify(parsed, null, 2));
  }

  return changed;
}

/**
 * Single source of truth for destroying a thread across every layer: reviewers, live session/queue, DB rows + leases,
 * local & legacy files, cloud blobs, `.n8n-loop/pages`, git snapshots, cloud box, and optional `view-state.json` draft.
 */
export async function destroyThread(
  ctx: AppContext,
  id: string,
  options: {pruneDraft?: boolean} = {},
): Promise<boolean> {
  const meta = ctx.store.thread(id);
  if (!meta) return false;

  ctx.agentReviews.removeReviewers(id);
  ctx.threads.discard(id);
  ctx.queue.clear(id);
  ctx.clearThreadLayout(id);
  await ctx.store.deleteThread(id);

  if (ctx.storage.blobs) {
    await deleteThreadBlobs(ctx.storage.blobs, id).catch(err => {
      console.warn(`Couldn't delete cloud blobs for thread ${id}:`, err);
    });
  }

  if (meta.placement === 'cloud') {
    await ctx.cloud.destroy(id, meta.cloudBoxId).catch(err => {
      console.warn(`Couldn't destroy cloud box for thread ${id}:`, err);
    });
  }

  if (options.pruneDraft !== false) {
    await pruneThreadDrafts(ctx.storage.documents, [id]).catch(err => {
      console.warn(`Couldn't prune draft for thread ${id}:`, err);
    });
  }

  return true;
}

/** Fallback removal for local worktree directories when git can no longer reach the parent repository. */
async function forceRemoveLocalWorktreeFallback(
  ctx: AppContext,
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const project = ctx.store.workspace(workspaceId);
  const worktree = project?.worktrees?.find(w => w.id === worktreeId);
  if (!worktree) return;

  const placement = worktree.placement ?? 'local';

  if (placement === 'local') {
    const rawRoot = join(ctx.env.dataDir, 'worktrees');
    const worktreesRoot = await realpath(rawRoot).catch(() => resolve(rawRoot));

    for (const repo of worktree.repos) {
      const target = await realpath(repo.path).catch(() => resolve(repo.path));

      if (target.startsWith(worktreesRoot + sep)) {
        await rm(target, {recursive: true, force: true});
      }
    }

    ctx.places?.closePlace({workspaceId, worktreeId});
  } else {
    ctx.terminals.closePlace({workspaceId, worktreeId});
  }

  await ctx.mcp?.closeWorktree?.(workspaceId, worktreeId);
  ctx.store.removeWorktree(workspaceId, worktreeId);
}

/**
 * Deletes every non-bot, idle thread whose `archivedAt` is older than `retentionMs` (defaults to the configured
 * `archiveRetentionDays` setting, 3 days by default; 0 disables auto-purge), including its database rows,
 * local/legacy files, cloud blobs, snapshots, drafts, and any worktrees left with zero threads.
 */
export async function purgeExpiredArchivedThreads(
  ctx: AppContext,
  options: ArchivePurgeOptions = {},
): Promise<ArchivePurgeResult> {
  const now = options.now ?? Date.now();
  const configuredDays = ctx.settings.archiveRetentionDays;
  const retentionMs =
    options.retentionMs ??
    (configuredDays > 0 ? configuredDays * 24 * 60 * 60 * 1000 : Infinity);

  if (!Number.isFinite(retentionMs)) {
    return {deletedThreads: [], removedWorktrees: []};
  }

  const cutoff = now - retentionMs;

  const expired = ctx.store.threads.filter(
    t =>
      typeof t.archivedAt === 'number' &&
      t.archivedAt <= cutoff &&
      !ctx.bots.ofThread(t.id) &&
      ctx.threads.status(t.id) === 'idle',
  );

  if (expired.length === 0) {
    return {deletedThreads: [], removedWorktrees: []};
  }

  const candidateWorktrees = new Map<
    string,
    {workspaceId: string; worktreeId: string}
  >();

  const deletedThreads: string[] = [];

  for (const meta of expired) {
    // Re-check in case an earlier iteration removed a hidden reviewer thread or the thread was unarchived.
    const current = ctx.store.thread(meta.id);

    if (
      !current ||
      typeof current.archivedAt !== 'number' ||
      current.archivedAt > cutoff ||
      ctx.bots.ofThread(meta.id) ||
      ctx.threads.status(meta.id) !== 'idle'
    ) {
      continue;
    }

    if (current.worktreeId) {
      candidateWorktrees.set(`${current.workspaceId}:${current.worktreeId}`, {
        workspaceId: current.workspaceId,
        worktreeId: current.worktreeId,
      });
    }

    if (await destroyThread(ctx, meta.id, {pruneDraft: false})) {
      deletedThreads.push(meta.id);
    }
  }

  const removedWorktrees: string[] = [];

  for (const {workspaceId, worktreeId} of candidateWorktrees.values()) {
    const project = ctx.store.workspace(workspaceId);
    const worktree = project?.worktrees?.find(w => w.id === worktreeId);
    if (!worktree) continue;

    // Never remove a worktree that still has a live/non-expired thread or an active unsent draft.
    if (ctx.store.draftWorktreeId === worktreeId) continue;

    const stillUsed = ctx.store.threads.some(
      t => t.workspaceId === workspaceId && t.worktreeId === worktreeId,
    );

    if (stillUsed) continue;

    try {
      if (options.removeWorktree) {
        await options.removeWorktree(workspaceId, worktreeId);
      } else {
        await forceRemoveLocalWorktreeFallback(ctx, workspaceId, worktreeId);
      }

      removedWorktrees.push(worktreeId);
    } catch (err) {
      console.warn(
        `Couldn't cleanly remove worktree ${worktreeId}; falling back to direct cleanup:`,
        err,
      );

      try {
        await forceRemoveLocalWorktreeFallback(ctx, workspaceId, worktreeId);
        removedWorktrees.push(worktreeId);
      } catch (fallbackErr) {
        console.warn(
          `Couldn't remove orphaned worktree ${worktreeId}:`,
          fallbackErr,
        );
      }
    }
  }

  if (deletedThreads.length > 0) {
    await pruneThreadDrafts(ctx.storage.documents, deletedThreads).catch(
      err => {
        console.warn(`Couldn't prune deleted thread drafts:`, err);
      },
    );

    await ctx.store.flush();
    ctx.broadcastWorkspace();
    // Use non-rewriting VACUUM so background GC never locks tables with VACUUM FULL.
    await ctx.storage.compact?.('standard');
  }

  return {deletedThreads, removedWorktrees};
}

async function isOlderThan(path: string, cutoffMs: number): Promise<boolean> {
  try {
    return (await stat(path)).mtimeMs <= cutoffMs;
  } catch {
    return false;
  }
}

async function sweepOrphanThreadFiles(
  ctx: AppContext,
  liveThreads: Set<string>,
  orphanCutoff: number,
): Promise<number> {
  const threadsRoot = join(ctx.env.dataDir, 'threads');
  let removed = 0;

  try {
    for (const name of await readdir(threadsRoot)) {
      const match = THREAD_ENTRY_RE.exec(name);
      if (!match?.[1]) continue;
      const id = match[1];
      if (liveThreads.has(id) || ctx.store.thread(id)) continue;
      const full = join(threadsRoot, name);
      if (!(await isOlderThan(full, orphanCutoff))) continue;
      await rm(full, {recursive: true, force: true});
      removed++;
    }
  } catch {
    // threads/ may not exist yet.
  }

  return removed;
}

/** Whether a thread still works in this worktree, or any project has a checkout inside its folder. */
async function isInUse(
  ctx: AppContext,
  worktreeId: string,
  dir: string,
): Promise<boolean> {
  if (ctx.store.threads.some(t => t.worktreeId === worktreeId)) return true;
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const root = await real(dir);

  for (const project of ctx.store.workspaces) {
    for (const wt of project.worktrees ?? []) {
      if ((wt.placement ?? 'local') !== 'local') continue;

      for (const repo of wt.repos) {
        const path = await real(repo.path);
        if (path === root || path.startsWith(root + sep)) return true;
      }
    }
  }

  return false;
}

async function sweepOrphanWorktreeDirs(
  ctx: AppContext,
  liveProjects: Set<string>,
  liveWorktrees: Set<string>,
  orphanCutoff: number,
): Promise<number> {
  const worktreesRoot = join(ctx.env.dataDir, 'worktrees');
  let removed = 0;

  try {
    for (const workspaceId of await readdir(worktreesRoot)) {
      const projectDir = join(worktreesRoot, workspaceId);
      let entries: string[];

      try {
        entries = await readdir(projectDir);
      } catch {
        continue;
      }

      for (const wtId of entries) {
        if (ctx.store.draftWorktreeId === wtId) continue;
        if (liveWorktrees.has(`${workspaceId}/${wtId}`)) continue;
        const wtDir = join(projectDir, wtId);
        if (!(await isOlderThan(wtDir, orphanCutoff))) continue;
        // The record can be what's missing (a failed save), or the folder can be in use under another worktree's id.
        if (await isInUse(ctx, wtId, wtDir)) continue;

        if (await holdsUnsavedWork(wtDir)) {
          console.warn(`Kept orphaned worktree with unsaved work: ${wtDir}`);
          continue;
        }

        await rm(wtDir, {recursive: true, force: true});
        removed++;
      }

      if (!liveProjects.has(workspaceId)) {
        try {
          if ((await readdir(projectDir)).length === 0) {
            await rm(projectDir, {recursive: true, force: true});
          }
        } catch {
          // Ignore if already removed.
        }
      }
    }
  } catch {
    // worktrees/ may not exist yet.
  }

  return removed;
}

async function sweepStagedFiles(
  dataDir: string,
  stagedCutoff: number,
): Promise<number> {
  const stagedRoot = stagedDir(dataDir);
  let removed = 0;

  try {
    for (const name of await readdir(stagedRoot)) {
      const full = join(stagedRoot, name);
      if (!(await isOlderThan(full, stagedCutoff))) continue;
      await rm(full, {recursive: true, force: true});
      removed++;
    }
  } catch {
    // staged/ may not exist yet.
  }

  return removed;
}

async function sweepOrphanCloudBlobs(
  ctx: AppContext,
  liveThreads: Set<string>,
): Promise<number> {
  if (!ctx.storage.blobs) return 0;
  let removed = 0;

  try {
    const keys = await ctx.storage.blobs.list('threads/');
    const orphanIds = new Set<string>();

    for (const key of keys) {
      const match = BLOB_THREAD_KEY_RE.exec(key);
      if (!match?.[1]) continue;
      const id = match[1];

      if (!liveThreads.has(id) && !ctx.store.thread(id)) {
        orphanIds.add(id);
      }
    }

    for (const id of orphanIds) {
      // Double-check live store right before deleting in case a thread was just created.
      if (ctx.store.thread(id)) continue;
      await deleteThreadBlobs(ctx.storage.blobs, id);
      removed++;
    }
  } catch (err) {
    console.warn('Cloud blob orphan sweep skipped:', err);
  }

  return removed;
}

async function sweepOrphanDbThreadLogs(
  ctx: AppContext,
  liveThreads: Set<string>,
): Promise<number> {
  const threadLog = ctx.storage.threadLog as typeof ctx.storage.threadLog & {
    ids?: () => Promise<string[]>;
  };

  if (!threadLog.ids) return 0;
  let removed = 0;

  try {
    const storedIds = await threadLog.ids();

    for (const id of storedIds) {
      if (liveThreads.has(id) || ctx.store.thread(id)) continue;
      if (ctx.threads.status(id) !== 'idle') continue;
      await ctx.storage.threadLog.remove(id);
      removed++;
    }
  } catch (err) {
    console.warn('Orphaned thread_logs DB sweep skipped:', err);
  }

  return removed;
}

interface StorageGcState {
  version: number;
  lastFullVacuumAt: number;
}

async function readStorageGcState(
  documents: DocumentStore,
): Promise<StorageGcState> {
  const raw = await documents.read(STORAGE_GC_DOC);
  if (!raw) return {version: 0, lastFullVacuumAt: 0};

  try {
    const parsed = JSON.parse(raw) as Partial<StorageGcState>;

    return {
      version: typeof parsed.version === 'number' ? parsed.version : 0,
      lastFullVacuumAt:
        typeof parsed.lastFullVacuumAt === 'number'
          ? parsed.lastFullVacuumAt
          : 0,
    };
  } catch {
    return {version: 0, lastFullVacuumAt: 0};
  }
}

async function writeStorageGcState(
  documents: DocumentStore,
  state: StorageGcState,
): Promise<void> {
  await documents.write(STORAGE_GC_DOC, JSON.stringify(state));
}

/**
 * Mark-and-sweep orphan reconciler against `ctx.store` as source of truth:
 * - Unreferenced `threads/<uuid>*` (folders, `.turns`, `.agents`, `.imported`, legacy `.json`/`.journal.jsonl`)
 * - Unreferenced `worktrees/<workspaceId>/<worktreeId>` directories
 * - Stale `staged/` preview files (> 24h)
 * - Unreferenced cloud `BlobStore` prefixes under `threads/<uuid>*`
 * - Unreferenced `thread_logs` / `thread_messages` / `thread_events` DB rows
 */
export async function sweepOrphanedStorage(
  ctx: AppContext,
  options: OrphanSweepOptions = {},
): Promise<OrphanSweepResult> {
  const now = options.now ?? Date.now();
  const orphanCutoff = now - (options.minAgeMs ?? ORPHAN_MIN_AGE_MS);
  const stagedCutoff = now - (options.stagedMaxAgeMs ?? STAGED_MAX_AGE_MS);

  const liveThreads = new Set(ctx.store.threads.map(t => t.id));
  const liveProjects = new Set(ctx.store.workspaces.map(p => p.id));
  const liveWorktrees = new Set<string>();

  for (const project of ctx.store.workspaces) {
    for (const wt of project.worktrees ?? []) {
      liveWorktrees.add(`${project.id}/${wt.id}`);
    }
  }

  return {
    removedThreadEntries: await sweepOrphanThreadFiles(
      ctx,
      liveThreads,
      orphanCutoff,
    ),
    removedWorktreeDirs: await sweepOrphanWorktreeDirs(
      ctx,
      liveProjects,
      liveWorktrees,
      orphanCutoff,
    ),
    removedStagedEntries: await sweepStagedFiles(ctx.env.dataDir, stagedCutoff),
    removedCloudBlobThreads: await sweepOrphanCloudBlobs(ctx, liveThreads),
    removedDbThreadLogs: await sweepOrphanDbThreadLogs(ctx, liveThreads),
    removedPreviewAssets: ctx.storage.blobs
      ? 0
      : await sweepOrphanPreviewAssets(ctx.env.dataDir, {
          now,
          graceMs: options.minAgeMs ?? ORPHAN_MIN_AGE_MS,
        }),
  };
}

/** Runs archived thread purge, orphan storage sweep, and tombstone pruning shortly after startup and periodically. */
export class ArchivePurger {
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ArchivePurgeResult> | null = null;
  private stopped = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly options: {
      startupDelayMs?: number;
      intervalMs?: number;
      retentionMs?: number;
      removeWorktree?: (
        workspaceId: string,
        worktreeId: string,
      ) => unknown | Promise<unknown>;
    } = {},
  ) {}

  start(): void {
    if (this.stopped || this.startupTimer || this.intervalTimer) return;
    const delay = this.options.startupDelayMs ?? PURGE_STARTUP_DELAY_MS;
    const interval = this.options.intervalMs ?? PURGE_INTERVAL_MS;

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.stopped) return;
      void this.runOnce();
      this.intervalTimer = setInterval(() => {
        if (!this.stopped) void this.runOnce();
      }, interval);

      this.intervalTimer.unref?.();
    }, delay);

    this.startupTimer.unref?.();
  }

  runOnce(): Promise<ArchivePurgeResult> {
    if (this.stopped)
      return Promise.resolve({deletedThreads: [], removedWorktrees: []});
    if (this.inFlight) return this.inFlight;

    const p = (async () => {
      const now = Date.now();
      const gcState = await readStorageGcState(this.ctx.storage.documents);
      const isUpgradeGc = gcState.version < STORAGE_GC_VERSION;

      const result = await purgeExpiredArchivedThreads(this.ctx, {
        now,
        retentionMs: this.options.retentionMs,
        removeWorktree: this.options.removeWorktree,
      });

      const sweep = await sweepOrphanedStorage(this.ctx, {now});
      await this.ctx.storage
        .pruneTombstones?.(now - TOMBSTONE_RETENTION_MS)
        .catch(() => 0);

      // Run non-rewriting VACUUM when the one-time upgrade pass or orphan sweep removed DB rows and
      // purgeExpiredArchivedThreads did not already compact. Never run VACUUM FULL automatically in the
      // background: rewriting every table locks it for tens of seconds.
      const needsExtraCompact =
        (isUpgradeGc || sweep.removedDbThreadLogs > 0) &&
        result.deletedThreads.length === 0;

      if (needsExtraCompact) {
        await this.ctx.storage.compact?.('standard').catch(err => {
          console.warn('Storage GC compaction failed:', err);
        });
      }

      if (isUpgradeGc) {
        await writeStorageGcState(this.ctx.storage.documents, {
          version: STORAGE_GC_VERSION,
          lastFullVacuumAt: gcState.lastFullVacuumAt,
        }).catch(err => {
          console.warn('Could not persist storage GC state:', err);
        });
      }

      const sweptTotal =
        sweep.removedThreadEntries +
        sweep.removedWorktreeDirs +
        sweep.removedStagedEntries +
        sweep.removedCloudBlobThreads +
        sweep.removedDbThreadLogs;

      if (isUpgradeGc || result.deletedThreads.length > 0 || sweptTotal > 0) {
        console.info(
          `Storage GC${isUpgradeGc ? ' (one-time upgrade pass)' : ''}: ` +
            `purged ${result.deletedThreads.length} archived thread(s), ` +
            `${result.removedWorktrees.length} worktree(s), ` +
            `swept ${sweptTotal} orphaned item(s).`,
        );
      }

      return result;
    })()
      .catch(err => {
        console.warn('Storage GC failed:', err);

        return {deletedThreads: [], removedWorktrees: []};
      })
      .finally(() => {
        if (this.inFlight === p) this.inFlight = null;
      });

    this.inFlight = p;

    return p;
  }

  stop(): void {
    this.stopped = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.startupTimer = null;
    this.intervalTimer = null;
  }
}
