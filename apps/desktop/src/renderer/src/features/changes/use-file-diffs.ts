import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {DiffScope, FileDiff} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef, useState} from 'react';

import {host} from '../../lib/host';
import {ipcErrorMessage} from '../../lib/ipc-error';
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
  /** The thread or git hasn't answered yet, so `changes` may be empty or list files that are already committed. */
  listing = false,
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

  /**
   * What was last asked for, so the next load fetches only the files edited since. Each file's entry is a new object
   * when it's asked for again, which tells an answer still wanted from one that a newer request replaced.
   */
  const asked = useRef<{
    cacheKey: string | null;
    version: number;
    files: Map<string, {edits: string}>;
  }>({cacheKey: null, version, files: new Map()});

  /** The diffs on screen whose list is known: edits to these wait for a pause, anything else was just opened. */
  const shown = useRef<string | null>(null);

  /** When this thread or scope was opened, and the one before it, so clicking past several loads only the last. */
  const opened = useRef({cacheKey, at: 0, before: 0});

  useEffect(() => {
    if (!enabled) shown.current = null;

    if (opened.current.cacheKey !== cacheKey)
      opened.current = {cacheKey, at: Date.now(), before: opened.current.at};

    if (!at || !cacheKey || !signature) {
      asked.current = {cacheKey, version, files: new Map()};
      if (enabled && !listing) shown.current = cacheKey;

      return;
    }

    if (!enabled) return;

    const prev = asked.current;
    const fresh = prev.cacheKey !== cacheKey || prev.version !== version;
    const stale: string[] = [];

    const files = new Map(
      signature.split('\n').map(line => {
        const tab = line.indexOf('\t');
        const path = line.slice(tab + 1);
        const edits = line.slice(0, tab);
        const before = fresh ? undefined : prev.files.get(path);
        if (before?.edits === edits) return [path, before] as const;
        stale.push(path);

        return [path, {edits}] as const;
      }),
    );

    if (stale.length === 0) {
      shown.current = cacheKey;

      // A file that left the list before its diff came isn't waited for.
      for (const path of prev.files.keys())
        if (!files.has(path) && !getCachedDiffs(cacheKey)?.has(path))
          prev.files.delete(path);

      return;
    }

    const load = () => {
      shown.current = cacheKey;
      asked.current = {cacheKey, version, files};
      host
        .getFileDiffs(at, stale, scope)
        .then(
          (ds): LoadedDiff[] => ds,
          (err): LoadedDiff[] =>
            stale.map(() => ({error: ipcErrorMessage(err)})),
        )
        .then(ds => {
          const wanted = asked.current.files;
          const next = new Map(getCachedDiffs(cacheKey) ?? []);
          let changed = false;

          stale.forEach((path, i) => {
            if (wanted.get(path) !== files.get(path)) return;
            next.set(path, ds[i]!);
            changed = true;
          });

          if (!changed) return;
          // Files the thread no longer lists drop out.
          for (const path of next.keys())
            if (!wanted.has(path)) next.delete(path);
          setCachedDiffs(cacheKey, next);
          setEntry({cacheKey, diffs: next});
        });
    };

    // What was just opened loads at once, or as soon as its list is known; edits arriving meanwhile wait for a pause.
    const wait =
      listing ||
      (prev.cacheKey === cacheKey &&
        (shown.current === cacheKey ||
          Date.now() - opened.current.before < RELOAD_DELAY_MS));

    const timer = setTimeout(load, wait ? RELOAD_DELAY_MS : 0);

    return () => clearTimeout(timer);
  }, [at, cacheKey, scope, signature, version, enabled, listing]);

  return diffs;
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
