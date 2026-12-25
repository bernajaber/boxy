import {lstat, readdir, rm, rmdir, stat} from 'node:fs/promises';
import {join} from 'node:path';

import type {AppContext} from '../app-context';
import {stagedDir} from '../canvas/preview';
import {deleteThreadBlobs} from '../data/blob-sync';
import {sweepOrphanPreviewAssets} from '../data/optimize-storage';
import {PgOrgEventStore} from '../data/pg/pg-org-events';
import {isPgStorage} from '../data/pg/pg-storage';
import type {DocumentStore} from '../data/storage';
import {localRepos} from '../git/git';
import type {ThreadMeta} from '../stores/workspace/types';
import {VIEW_STATE_DOC} from '../view-state';
import {canDelete} from '../worktrees/remove-clean';
import {worktreePlaces, worktreeService} from '../worktrees/worktree-service';

/** How long an archived thread keeps the worktree it worked in. The thread itself stays. */
export const ARCHIVED_WORKTREE_MS = 3 * 24 * 60 * 60 * 1000;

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
  /** Retention window in ms (defaults to `ctx.settings.archiveRetentionDays` days, or no purge when that's 0). */
  retentionMs?: number;
  /** Removes a worktree left with no threads. */
  removeWorktree: (
    projectId: string,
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

const atRest = (ctx: AppContext, t: ThreadMeta) =>
  ctx.threads.status(t.id) === 'idle' && !ctx.isStartingTurn(t.id);

/** Whether a thread is at rest in the archive since `cutoff` or longer. A bot's conversation never is. */
const archivedSince = (ctx: AppContext, t: ThreadMeta, cutoff: number) =>
  typeof t.archivedAt === 'number' &&
  t.archivedAt <= cutoff &&
  !ctx.bots.ofThread(t.id) &&
  atRest(ctx, t);

/** Forgets a worktree that can't be removed because there's nothing left to remove. False when its folders are there. */
async function forgetGoneWorktree(
  ctx: AppContext,
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  const project = ctx.store.project(projectId);
  const worktree = project?.worktrees?.find(w => w.id === worktreeId);
  if (!project || !worktree) return true;

  if ((worktree.placement ?? 'local') === 'local') {
    for (const repo of worktree.repos)
      if (await localRepos.exists(repo.path)) return false;
    ctx.places?.closePlace({projectId, worktreeId});
  } else {
    if (ctx.env.cloudOnly || project.cloud?.boxId) return false;
    ctx.terminals.closePlace({projectId, worktreeId});
  }

  await ctx.mcp?.closeWorktree?.(projectId, worktreeId);
  const {threadsIn, changed} = worktreePlaces(ctx);
  const threads = threadsIn(projectId, worktreeId);
  ctx.store.removeWorktree(projectId, worktreeId);
  changed(threads.map(t => t.id));

  return true;
}

/** Whether a worktree on this computer (or on another one that shares the project) has work that deleting it loses. */
async function holdsWork(
  ctx: AppContext,
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  const own = ctx.store.project(projectId)?.worktrees ?? [];
  const wt = own.find(w => w.id === worktreeId);
  if (!wt || (wt.placement ?? 'local') !== 'local') return false;
  // Only its entry goes, and that's for the computer it's on to say.
  if (wt.adopted) return wt.repos.some(repo => !repo.path);

  return !(await canDelete(ctx, projectId, own, wt));
}

/**
 * Removes the worktrees on this computer that only archived threads worked in, once all of those have been in the
 * archive for `ARCHIVED_WORKTREE_MS`. The threads stay, in Local, and so do the branch and the threads' snapshots,
 * which a restored thread's next turns are recorded against. One with unsaved work stays; one that the user added from
 * disk only leaves the sidebar.
 */
export async function releaseArchivedWorktrees(
  ctx: AppContext,
  now = Date.now(),
): Promise<string[]> {
  const {store} = ctx;
  const cutoff = now - ARCHIVED_WORKTREE_MS;
  const released: string[] = [];

  for (const {projectId, worktreeId} of store.projects.flatMap(p =>
    (p.worktrees ?? [])
      .filter(w => (w.placement ?? 'local') === 'local')
      .map(w => ({projectId: p.id, worktreeId: w.id})),
  )) {
    const left = () => {
      const threads = store.threads.filter(
        t => t.projectId === projectId && t.worktreeId === worktreeId,
      );

      return (
        threads.length > 0 &&
        store.draftWorktreeId !== worktreeId &&
        // An agent's review goes with the thread it reviews.
        threads.every(
          t =>
            atRest(ctx, t) &&
            archivedSince(ctx, store.thread(t.reviewOf ?? t.id) ?? t, cutoff),
        )
      );
    };

    // Git takes a while, in which a thread can be restored.
    const unused = async () =>
      left() && !(await holdsWork(ctx, projectId, worktreeId)) && left();

    // Asked again under the git lock, which one that stays needn't take: it refuses the user's own git work.
    if (!(await unused())) continue;

    try {
      if (await worktreeService(ctx).release(projectId, worktreeId, unused))
        released.push(worktreeId);
    } catch (err) {
      console.warn(`Couldn't remove worktree ${worktreeId}:`, err);
      if (
        (await unused()) &&
        (await forgetGoneWorktree(ctx, projectId, worktreeId))
      )
        released.push(worktreeId);
    }
  }

  return released;
}

/**
 * Deletes every non-bot, idle thread whose `archivedAt` is older than `retentionMs` (defaults to the configured
 * `archiveRetentionDays` setting; 0, the default, disables auto-purge), including its database rows,
 * local/legacy files, cloud blobs, snapshots, drafts, and any worktrees left with zero threads. The threads of a
 * worktree with unsaved work stay, and so does the worktree.
 */
export async function purgeExpiredArchivedThreads(
  ctx: AppContext,
  options: ArchivePurgeOptions,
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

  const expired = ctx.store.threads.filter(t => archivedSince(ctx, t, cutoff));

  if (expired.length === 0) {
    return {deletedThreads: [], removedWorktrees: []};
  }

  const candidateWorktrees = new Map<
    string,
    {projectId: string; worktreeId: string}
  >();

  const deletedThreads: string[] = [];
  const expiredIds = new Set(expired.map(t => t.id));
  // Worktrees with unsaved work that no other thread would be left in: their threads are the way back to it, so they
  // stay too. A reviewer thread goes with the thread it reviews.
  const keep = new Map<string, boolean>();

  for (const {projectId, worktreeId} of expired) {
    const key = `${projectId}:${worktreeId}`;
    if (!worktreeId || keep.has(key)) continue;

    const stillUsed = ctx.store.threads.some(
      t =>
        t.projectId === projectId &&
        t.worktreeId === worktreeId &&
        !expiredIds.has(t.reviewOf ?? t.id),
    );

    keep.set(key, !stillUsed && (await holdsWork(ctx, projectId, worktreeId)));
  }

  for (const meta of expired) {
    // Re-check in case an earlier iteration removed a hidden reviewer thread or the thread was unarchived.
    const current = ctx.store.thread(meta.id);

    if (
      !current ||
      !archivedSince(ctx, current, cutoff) ||
      keep.get(`${current.projectId}:${current.worktreeId}`)
    ) {
      continue;
    }

    if (current.worktreeId) {
      candidateWorktrees.set(`${current.projectId}:${current.worktreeId}`, {
        projectId: current.projectId,
        worktreeId: current.worktreeId,
      });
    }

    if (await destroyThread(ctx, meta.id, {pruneDraft: false})) {
      deletedThreads.push(meta.id);
    }
  }

  const removedWorktrees: string[] = [];

  for (const {projectId, worktreeId} of candidateWorktrees.values()) {
    const project = ctx.store.project(projectId);
    const worktree = project?.worktrees?.find(w => w.id === worktreeId);
    if (!worktree) continue;

    // Never remove a worktree that still has a live/non-expired thread or an active unsent draft.
    if (ctx.store.draftWorktreeId === worktreeId) continue;

    const stillUsed = ctx.store.threads.some(
      t => t.projectId === projectId && t.worktreeId === worktreeId,
    );

    if (stillUsed) continue;
    // Looked at again, as deleting the threads took a while.
    if (await holdsWork(ctx, projectId, worktreeId)) continue;

    try {
      await options.removeWorktree(projectId, worktreeId);
      removedWorktrees.push(worktreeId);
    } catch (err) {
      console.warn(`Couldn't remove worktree ${worktreeId}:`, err);
      if (await forgetGoneWorktree(ctx, projectId, worktreeId))
        removedWorktrees.push(worktreeId);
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

/** Threads whose record was deleted. One that merely has no record can be a thread whose record was never saved. */
async function deletedThreadIds(ctx: AppContext): Promise<Set<string>> {
  try {
    const deleted = (await ctx.storage.tombstones?.('threads')) ?? [];

    return new Set(deleted.map(t => t.id));
  } catch (err) {
    console.warn('Orphaned threads sweep skipped:', err);

    return new Set();
  }
}

async function sweepOrphanThreadFiles(
  ctx: AppContext,
  deletedThreads: Set<string>,
  orphanCutoff: number,
): Promise<number> {
  const threadsRoot = join(ctx.env.dataDir, 'threads');
  let removed = 0;

  try {
    for (const name of await readdir(threadsRoot)) {
      const match = THREAD_ENTRY_RE.exec(name);
      if (!match?.[1]) continue;
      const id = match[1];
      if (!deletedThreads.has(id) || ctx.store.thread(id)) continue;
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

/** Whether there's anything but folders in `dir`, at any depth. A link is something, and never followed. */
async function holdsFiles(dir: string): Promise<boolean> {
  if (!(await lstat(dir)).isDirectory()) return true;
  const entries = await readdir(dir, {withFileTypes: true});
  if (entries.some(e => !e.isDirectory())) return true;
  for (const e of entries) if (await holdsFiles(join(dir, e.name))) return true;

  return false;
}

/** Deletes a tree of empty folders. `rmdir` refuses one that got a file in the meantime, which `rm` would delete. */
async function removeEmptyTree(dir: string): Promise<void> {
  for (const e of await readdir(dir, {withFileTypes: true}))
    if (e.isDirectory()) await removeEmptyTree(join(dir, e.name));
  await rmdir(dir);
}

/**
 * Clears what closed worktrees leave in the data folder. A folder with files in it stays, record or not: the record can
 * be what was lost (a save that failed on a full disk), and git can't tell for sure that nothing in it matters.
 */
async function sweepOrphanWorktreeDirs(
  ctx: AppContext,
  liveProjects: Set<string>,
  liveWorktrees: Set<string>,
  orphanCutoff: number,
): Promise<number> {
  const worktreesRoot = join(ctx.env.dataDir, 'worktrees');
  let removed = 0;

  try {
    for (const project of await readdir(worktreesRoot, {withFileTypes: true})) {
      if (!project.isDirectory()) continue;
      const projectId = project.name;
      const projectDir = join(worktreesRoot, projectId);
      let entries: string[];

      try {
        entries = await readdir(projectDir);
      } catch {
        continue;
      }

      for (const wtId of entries) {
        if (ctx.store.draftWorktreeId === wtId) continue;
        if (liveWorktrees.has(`${projectId}/${wtId}`)) continue;
        const wtDir = join(projectDir, wtId);
        if (!(await isOlderThan(wtDir, orphanCutoff))) continue;

        try {
          if (await holdsFiles(wtDir)) continue;
          await removeEmptyTree(wtDir);
          removed++;
        } catch {
          // Unreadable, or in use again.
        }
      }

      if (!liveProjects.has(projectId)) {
        try {
          await rmdir(projectDir);
        } catch {
          // Still holds a worktree, or already removed.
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
  deletedThreads: Set<string>,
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

      if (deletedThreads.has(id) && !ctx.store.thread(id)) {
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
  deletedThreads: Set<string>,
): Promise<number> {
  const threadLog = ctx.storage.threadLog as typeof ctx.storage.threadLog & {
    ids?: () => Promise<string[]>;
  };

  if (!threadLog.ids) return 0;
  let removed = 0;

  try {
    const storedIds = await threadLog.ids();

    for (const id of storedIds) {
      if (!deletedThreads.has(id) || ctx.store.thread(id)) continue;
      if (ctx.threads.status(id) !== 'idle') continue;
      await ctx.storage.threadLog.remove(id);
      removed++;
    }

    if (isPgStorage(ctx.storage))
      await new PgOrgEventStore(
        ctx.storage.sql,
        ctx.storage.accountId,
      ).removeOrphanSummaries();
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
 * Clears what deletions left behind:
 * - Deleted threads' `threads/<uuid>*` (folders, `.turns`, `.agents`, `.imported`, legacy `.json`/`.journal.jsonl`)
 * - Unreferenced `worktrees/<projectId>/<worktreeId>` directories
 * - Stale `staged/` preview files (> 24h)
 * - Deleted threads' cloud `BlobStore` prefixes under `threads/<uuid>*`
 * - Deleted threads' `thread_logs` / `thread_messages` / `thread_events` DB rows, and summaries in `org_events`
 */
export async function sweepOrphanedStorage(
  ctx: AppContext,
  options: OrphanSweepOptions = {},
): Promise<OrphanSweepResult> {
  const now = options.now ?? Date.now();
  const orphanCutoff = now - (options.minAgeMs ?? ORPHAN_MIN_AGE_MS);
  const stagedCutoff = now - (options.stagedMaxAgeMs ?? STAGED_MAX_AGE_MS);

  const deletedThreads = await deletedThreadIds(ctx);
  const liveProjects = new Set(ctx.store.projects.map(p => p.id));
  const liveWorktrees = new Set<string>();

  for (const project of ctx.store.projects) {
    for (const wt of project.worktrees ?? []) {
      liveWorktrees.add(`${project.id}/${wt.id}`);
    }
  }

  return {
    removedThreadEntries: await sweepOrphanThreadFiles(
      ctx,
      deletedThreads,
      orphanCutoff,
    ),
    removedWorktreeDirs: await sweepOrphanWorktreeDirs(
      ctx,
      liveProjects,
      liveWorktrees,
      orphanCutoff,
    ),
    removedStagedEntries: await sweepStagedFiles(ctx.env.dataDir, stagedCutoff),
    removedCloudBlobThreads: await sweepOrphanCloudBlobs(ctx, deletedThreads),
    removedDbThreadLogs: await sweepOrphanDbThreadLogs(ctx, deletedThreads),
    removedPreviewAssets: ctx.storage.blobs
      ? 0
      : await sweepOrphanPreviewAssets(ctx.env.dataDir, {
          now,
          graceMs: options.minAgeMs ?? ORPHAN_MIN_AGE_MS,
        }),
  };
}

/** Runs archived thread purge, worktree release, orphan storage sweep, and tombstone pruning shortly after startup and periodically. */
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
      removeWorktree: ArchivePurgeOptions['removeWorktree'];
    },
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

      result.removedWorktrees.push(
        ...(await releaseArchivedWorktrees(this.ctx, now)),
      );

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

      if (
        isUpgradeGc ||
        result.deletedThreads.length > 0 ||
        result.removedWorktrees.length > 0 ||
        sweptTotal > 0
      ) {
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
