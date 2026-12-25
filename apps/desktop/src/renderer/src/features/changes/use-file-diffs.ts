import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import type {FileChange} from './file-changes';

export type LoadedDiff = FileDiff | {error: string};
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
): Map<string, LoadedDiff> {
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
    diffs: Map<string, LoadedDiff>;
  }>(() => ({
    cacheKey,
    diffs: (cacheKey && getCachedDiffs(cacheKey)) || EMPTY_DIFFS,
  }));

  // Each file's edit count: another edit to a listed file changes its hunks, not its path, and should load it again.
  // A file the thread didn't edit has no hunks; git's line counts for it change instead.
  const signature = changes
    .map(c => `${c.hunks.length}:${c.additions}:${c.deletions}\t${c.path}`)
    .join('\n');

  // Another thread's (or scope's) diffs may hold the same paths with different text, so they're never shown here.
  const diffs =
    !cacheKey || !signature
      ? EMPTY_DIFFS
      : entry.cacheKey === cacheKey
        ? entry.diffs
        : getCachedDiffs(cacheKey) || EMPTY_DIFFS;

  /** What the last load covered, so the next one fetches only the files edited since. */
  const loaded = useRef<{
    cacheKey: string | null;
    version: number;
    edits: Map<string, string>;
  }>({cacheKey: null, version, edits: new Map()});

  useEffect(() => {
    if (!at || !cacheKey || !signature) {
      loaded.current = {cacheKey, version, edits: new Map()};

      return;
    }

    if (!enabled) return;

    const current = new Map(
      signature.split('\n').map(line => {
        const tab = line.indexOf('\t');

        return [line.slice(tab + 1), line.slice(0, tab)] as const;
      }),
    );

    const prev = loaded.current;
    const fresh = prev.cacheKey !== cacheKey || prev.version !== version;
    const stale = [...current].flatMap(([path, edits]) =>
      fresh || prev.edits.get(path) !== edits ? [path] : [],
    );

    if (stale.length === 0) return;
    let live = true;

    // A thread opened fresh loads at once; edits arriving during a turn wait for a pause.
    const timer = setTimeout(
      () => {
        host
          .getFileDiffs(at, stale, scope)
          .then(
            (ds): LoadedDiff[] => ds,
            (err): LoadedDiff[] =>
              stale.map(() => ({error: ipcErrorMessage(err)})),
          )
          .then(ds => {
            if (!live) return;
            const next = new Map(getCachedDiffs(cacheKey) ?? []);
            stale.forEach((path, i) => next.set(path, ds[i]!));
            // Files the thread no longer lists drop out.
            for (const path of next.keys())
              if (!current.has(path)) next.delete(path);
            setCachedDiffs(cacheKey, next);
            loaded.current = {cacheKey, version, edits: current};
            setEntry({cacheKey, diffs: next});
          });
      },
      fresh && prev.cacheKey !== cacheKey ? 0 : RELOAD_DELAY_MS,
    );

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [at, cacheKey, scope, signature, version, enabled]);

  return diffs;
}

export interface LineStats {
  additions: number;
  deletions: number;
}

/** Lines added and removed in a file: git's count once its diff has loaded, the agent's edits until then. */
export function lineStats(
  change: LineStats,
  diff: LoadedDiff | undefined,
): LineStats {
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
