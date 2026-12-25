import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import type {FileChange} from './file-changes';

/** `stamp` as in {@link FileDiff}: of what was read, or, without one, what the file's was when it was asked for. */
export type LoadedDiff = FileDiff | {error: string; stamp?: string};
export type FileStatus = 'new' | 'deleted' | 'modified';

export function fileStatus(
  diff: LoadedDiff | undefined,
): FileStatus | undefined {
  if (!diff || 'error' in diff) return undefined;
  if (diff.original === '' && diff.modified !== '') return 'new';
  if (diff.modified === '' && diff.original !== '') return 'deleted';

  return 'modified';
}

/**
 * Byte-budgeted LRU of each thread's last loaded diffs, so switching back shows them at once without retaining
 * gigabytes of before/after file text across long sessions.
 */
const MAX_DIFF_CACHE_THREADS = 8;
const MAX_DIFF_CACHE_BYTES = 25 * 1024 * 1024;
const diffCache = new Map<
  string,
  {diffs: Map<string, LoadedDiff>; bytes: number}
>();

let diffCacheBytes = 0;

function diffMapBytes(map: Map<string, LoadedDiff>): number {
  let total = 0;

  for (const d of map.values()) {
    total +=
      ('error' in d ? d.error.length : d.original.length + d.modified.length) *
      2;
  }

  return total;
}

function getCachedDiffs(threadId: string): Map<string, LoadedDiff> | undefined {
  const hit = diffCache.get(threadId);
  if (!hit) return undefined;
  diffCache.delete(threadId);
  diffCache.set(threadId, hit);

  return hit.diffs;
}

function setCachedDiffs(
  threadId: string,
  diffs: Map<string, LoadedDiff>,
): void {
  const prev = diffCache.get(threadId);

  if (prev) {
    diffCacheBytes -= prev.bytes;
    diffCache.delete(threadId);
  }

  const bytes = diffMapBytes(diffs);
  diffCache.set(threadId, {diffs, bytes});
  diffCacheBytes += bytes;

  for (const [k, v] of diffCache) {
    if (
      diffCache.size <= MAX_DIFF_CACHE_THREADS &&
      diffCacheBytes <= MAX_DIFF_CACHE_BYTES
    )
      break;
    if (k === threadId) continue;
    diffCache.delete(k);
    diffCacheBytes -= v.bytes;
  }
}

/** How long edits must pause before diffs reload, so a run of edits loads once instead of once per edit. */
const RELOAD_DELAY_MS = 400;

const EMPTY_DIFFS = new Map<string, LoadedDiff>();

/** Each changed file's before and after text, loaded once for the review page and the sidebar's tree. */
export function useFileDiffs(
  at: Checkout | null,
  changes: FileChange[],
  /** Changes when HEAD moves, e.g. after a commit, so the diffs load again. */
  version = 0,
  /** When false (neither ChangesPage nor SourceControl is visible), defer loading until opened. */
  enabled = true,
  /** Absent for uncommitted changes; {stage: 'branch', base, head} for branch-vs-base diffs at that head. */
  scope?: DiffScope,
  /** For uncommitted changes, what changes with each file on disk, whoever edited it (see `diffStamps`). */
  stamps?: Map<string, string>,
): {diffs: Map<string, LoadedDiff>; ready: boolean} {
  const atKey =
    typeof at === 'string'
      ? at
      : at && scope
        ? `place:${at.projectId}:${at.worktreeId ?? ''}:${at.placement ?? ''}`
        : null;

  // A new head (an amend or rebase can keep every count) is another diff, loaded afresh rather than kept.
  const scopeKey = scope
    ? `branch:${scope.base}@${scope.head ?? 'HEAD'}`
    : 'uncommitted';

  const cacheKey = atKey ? `${atKey}\0${scopeKey}` : null;

  const [entry, setEntry] = useState<{
    cacheKey: string | null;
    version: number;
    signature: string;
    complete: boolean;
    diffs: Map<string, LoadedDiff>;
  }>(() => ({
    cacheKey,
    version,
    signature: '',
    complete: false,
    diffs: (cacheKey && getCachedDiffs(cacheKey)) || EMPTY_DIFFS,
  }));

  // Each file's stamp says when to load it again. Its edit and line counts do where it has none (a branch's files), and
  // sooner than git, which is asked only after a pause.
  const signature = changes
    .map(c =>
      [
        `${c.hunks.length}:${c.additions}:${c.deletions}`,
        stamps?.get(c.path) ?? '',
        c.path,
      ].join('\t'),
    )
    .join('\n');

  // Another thread's (or scope's) diffs may hold the same paths with different text, so they're never shown here.
  const diffs =
    !cacheKey || !signature
      ? EMPTY_DIFFS
      : entry.cacheKey === cacheKey
        ? entry.diffs
        : getCachedDiffs(cacheKey) || EMPTY_DIFFS;

  const ready =
    Boolean(cacheKey && signature) &&
    entry.cacheKey === cacheKey &&
    entry.version === version &&
    entry.signature === signature &&
    entry.complete;

  /** What the last load covered, so the next one fetches only the files edited since. */
  const loaded = useRef<{
    cacheKey: string | null;
    version: number;
    edits: Map<string, {counts: string; stamp: string}>;
  }>({cacheKey: null, version, edits: new Map()});

  useEffect(() => {
    if (!at || !cacheKey || !signature) {
      loaded.current = {cacheKey, version, edits: new Map()};

      return;
    }

    if (!enabled) return;

    const prev = loaded.current;
    const fresh = prev.cacheKey !== cacheKey || prev.version !== version;
    const stampOf = (path: string) =>
      (prev.cacheKey === cacheKey && prev.edits.get(path)?.stamp) || '';

    const current = new Map(
      signature.split('\n').map(line => {
        const [counts = '', stamp = '', ...rest] = line.split('\t');
        const path = rest.join('\t');

        // Git may not have answered for a file yet, which doesn't say it changed.
        return [path, {counts, stamp: stamp || stampOf(path)}] as const;
      }),
    );

    const restamped = (path: string) =>
      current.get(path)!.stamp !== stampOf(path);

    const stale = [...current].flatMap(([path, {counts}]) =>
      fresh || prev.edits.get(path)?.counts !== counts || restamped(path)
        ? [path]
        : [],
    );

    if (stale.length === 0) {
      const timer = setTimeout(() => {
        const existing = getCachedDiffs(cacheKey);
        if (!existing) return;
        const next = new Map(existing);
        let pruned = false;

        for (const path of next.keys()) {
          if (!current.has(path)) {
            next.delete(path);
            pruned = true;
          }
        }

        if (pruned) setCachedDiffs(cacheKey, next);
        loaded.current = {cacheKey, version, edits: current};
        setEntry({cacheKey, version, signature, complete: true, diffs: next});
      }, 0);

      return () => clearTimeout(timer);
    }

    let live = true;

    // Fetch in progressive chunks so large PRs/checkouts (100+ files) paint visible diffs immediately
    // instead of blocking on one huge IPC/git sweep, and cancel cleanly on thread switch.
    const DIFF_CHUNK_SIZE = 24;

    const loadChunks = async () => {
      const doneEdits: typeof prev.edits = new Map(fresh ? [] : prev.edits);

      for (let offset = 0; offset < stale.length; offset += DIFF_CHUNK_SIZE) {
        if (!live) return;
        const batch = stale.slice(offset, offset + DIFF_CHUNK_SIZE);
        const ds: LoadedDiff[] = await host
          .getFileDiffs(at, batch, scope)
          .catch(err => batch.map(() => ({error: ipcErrorMessage(err)})));

        if (!live) return;
        const next =
          fresh && offset === 0
            ? new Map<string, LoadedDiff>()
            : new Map(getCachedDiffs(cacheKey) ?? []);

        batch.forEach((path, i) => {
          const {counts, stamp: asked} = current.get(path)!;
          const stamp = ds[i]!.stamp ?? asked;
          next.set(path, {...ds[i]!, stamp});
          doneEdits.set(path, {counts, stamp});
        });

        // Files the thread no longer lists drop out of both the diff map and doneEdits so an
        // interrupted chunk never leaves a removed file's signature marked as loaded.
        for (const path of next.keys()) {
          if (!current.has(path)) next.delete(path);
        }

        for (const path of doneEdits.keys()) {
          if (!current.has(path)) doneEdits.delete(path);
        }

        const complete = offset + DIFF_CHUNK_SIZE >= stale.length;
        setCachedDiffs(cacheKey, next);
        loaded.current = {cacheKey, version, edits: new Map(doneEdits)};

        setEntry({cacheKey, version, signature, complete, diffs: next});
      }
    };

    // A thread opened fresh loads at once, and so does what git says changed, as it was asked after a pause; edits
    // arriving during a turn wait for one.
    const timer = setTimeout(
      () => {
        void loadChunks();
      },
      stale.every(restamped) || (fresh && prev.cacheKey !== cacheKey)
        ? 0
        : RELOAD_DELAY_MS,
    );

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [at, cacheKey, scope, signature, version, enabled]);

  return {diffs, ready};
}

/** Lines added and removed in a file: git's count once its diff has loaded, the agent's edits until then. */
export function lineStats(
  change: FileChange,
  diff: LoadedDiff | undefined,
): {additions: number; deletions: number} {
  return diff && !('error' in diff) ? diff : change;
}

export function totalStats(
  changes: FileChange[],
  diffs: Map<string, LoadedDiff>,
) {
  let additions = 0;
  let deletions = 0;

  for (const c of changes) {
    const s = lineStats(c, diffs.get(c.path));
    additions += s.additions;
    deletions += s.deletions;
  }

  return {additions, deletions};
}
