import type {
  BranchPr,
  Placement,
  ThreadSummary,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {shareStructure} from '@/app/share-structure';
import {prLookups} from '@/features/changes/use-branch-data';
import {host} from '@/lib/host';

type PrTarget = Pick<ThreadSummary, 'projectId' | 'placement' | 'worktreeId'>;
type ThreadPrs = Record<string, BranchPr | null>;

/** Aligned with `useGitState` and `useCheckoutGit` so turn-end bursts coalesce. */
const REFRESH_DELAY_MS = 400;

const cacheKeyOf = (projectId: string, placement: Placement) =>
  placement === 'cloud'
    ? `rokura.worktreeStatus.cloud.${projectId}`
    : `rokura.worktreeStatus.${projectId}`;

const prCacheKeyOf = (projectId: string, placement: Placement) =>
  placement === 'cloud'
    ? `rokura.worktreePrs.cloud.${projectId}`
    : `rokura.worktreePrs.${projectId}`;

/** What each cache key last parsed to, by its saved text. */
const parsed = new Map<string, {raw: string; value: unknown}>();

/**
 * A cached value, or null when there is none. Lists read these on render, once per thread, so the same saved text is
 * parsed once and gives the same object again: rows memoized on it stay as they are.
 */
function readCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const last = parsed.get(key);

    if (last?.raw === raw) {
      parsed.delete(key);
      parsed.set(key, last);

      return last.value as T;
    }

    const value = JSON.parse(raw) as T;
    parsed.delete(key);
    parsed.set(key, {raw, value});

    if (parsed.size > 64) {
      const oldest = parsed.keys().next().value;
      if (oldest !== undefined) parsed.delete(oldest);
    }

    return value;
  } catch {
    return null;
  }
}

export function useThreadPrs(shown: PrTarget[]): ThreadPrs {
  const [prs, setPrs] = useState<ThreadPrs>({});
  useRefreshThreadPrs(shown, setPrs);

  const cached = useMemo(() => {
    const out: ThreadPrs = {};
    const seen = new Set<string>();

    for (const {projectId, placement, worktreeId} of shown) {
      if (!worktreeId) continue;
      const key = `${projectId}:${placement}`;
      if (seen.has(key)) continue;
      seen.add(key);
      Object.assign(out, cachedWorktreePrs(projectId, placement));
    }

    return out;
  }, [shown]);

  return {...cached, ...prs};
}

/** Slightly longer than the host's 60s per-branch cache so focus polls don't land inside the cache window. */
const POLL_MS = 65_000;

// Check for reviews and CI finishing while Loop stays focused. Match the host's branch cache.
function watchPrs(load: () => Promise<void>, poll: boolean) {
  window.addEventListener('focus', load);
  prLookups.add(load);
  const interval =
    poll &&
    setInterval(() => {
      if (document.hasFocus()) void load();
    }, POLL_MS);

  return () => {
    window.removeEventListener('focus', load);
    prLookups.delete(load);
    if (interval) clearInterval(interval);
  };
}

/** Refresh only visible worktrees, one project at a time (the host parallelizes branches). */
function useRefreshThreadPrs(
  shown: PrTarget[],
  setPrs: React.Dispatch<React.SetStateAction<Record<string, BranchPr | null>>>,
): void {
  interface Group {
    projectId: string;
    placement: Placement;
    ids: string[];
  }
  const groups = new Map<string, Group>();

  for (const {projectId, placement, worktreeId} of shown) {
    if (!worktreeId) continue;
    const key = `${projectId}:${placement}`;
    const group: Group = groups.get(key) ?? {projectId, placement, ids: []};
    if (!group.ids.includes(worktreeId)) group.ids.push(worktreeId);
    groups.set(key, group);
  }

  // Thread updates shouldn't restart a refresh unless the visible branches changed.
  const signature = JSON.stringify(
    [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, group]) => ({...group, ids: group.ids.sort()})),
  );

  useEffect(() => {
    const requests = JSON.parse(signature) as Group[];
    const activeIds = new Set(requests.flatMap(group => group.ids));

    setPrs(prev => {
      const kept: Record<string, BranchPr | null> = {};
      let changed = false;

      for (const [id, pr] of Object.entries(prev)) {
        if (activeIds.has(id)) kept[id] = pr;
        else changed = true;
      }

      return changed ? kept : prev;
    });

    if (!requests.length) return;
    let cancelled = false;
    let latest = 0;

    const load = async () => {
      const mine = ++latest;

      for (const {projectId, placement, ids} of requests) {
        const next = await host
          .getWorktreePrs(projectId, placement, ids)
          .catch(() => null);

        // A newer load asks for them all again.
        if (cancelled || mine !== latest) return;
        if (!next) continue;

        saveWorktreePrs(projectId, placement, {
          ...cachedWorktreePrs(projectId, placement),
          ...next,
        });

        // An answer that changed nothing keeps the object the list already drew from.
        setPrs(prev => shareStructure(prev, {...prev, ...next}));
      }
    };

    const timer = setTimeout(() => void load(), REFRESH_DELAY_MS);
    const stop = watchPrs(load, true);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      stop();
    };
  }, [signature, setPrs]);
}

function saveWorktreePrs(
  projectId: string,
  placement: Placement,
  prs: Record<string, BranchPr | null>,
) {
  try {
    localStorage.setItem(
      prCacheKeyOf(projectId, placement),
      JSON.stringify(prs),
    );
  } catch {
    // Ignore storage quota errors; next load will refresh.
  }
}

export function cachedWorktreePrs(
  projectId: string,
  placement: Placement,
): Record<string, BranchPr | null> {
  return (
    readCache<Record<string, BranchPr | null>>(
      prCacheKeyOf(projectId, placement),
    ) ?? {}
  );
}

/**
 * Pull requests for a project's worktrees, by worktree id. Loaded beside `useWorktreeStatus` so `gh`'s network wait
 * never slows down local git state, and cached so the sidebar keeps its Finished grouping across reloads.
 */
export function useWorktreePrs(
  projectId: string,
  enabled: boolean,
  signature: string,
  placement: Placement,
  /** The project's worktrees now: a failed lookup keeps a worktree's last PR, a removed worktree's is dropped. */
  ids: readonly string[],
): Record<string, BranchPr | null> {
  const [prs, setPrs] = useState<Record<string, BranchPr | null>>(() =>
    cachedWorktreePrs(projectId, placement),
  );

  const worktreeIds = useRef(ids);
  useEffect(() => {
    worktreeIds.current = ids;
  });

  const latest = useRef(0);
  const load = useCallback(async () => {
    const id = ++latest.current;
    const next = await host
      .getWorktreePrs(projectId, placement)
      .catch(() => undefined);

    if (next && id === latest.current) {
      // The host leaves out worktrees whose lookup failed (offline, rate limited): keep what they showed, so a
      // merged worktree doesn't leave Finished over a failed request. Worktrees since removed are left out for good.
      const current = new Set(worktreeIds.current);
      setPrs(prev => {
        const kept = Object.fromEntries(
          Object.entries(prev).filter(
            ([wid]) => !(wid in next) && current.has(wid),
          ),
        );

        const merged = {...kept, ...next};
        const stable = shareStructure(prev, merged);
        if (stable !== prev) saveWorktreePrs(projectId, placement, stable);

        return stable;
      });
    }
  }, [projectId, placement]);

  const loadedOnce = useRef(false);
  useEffect(() => {
    if (!enabled) return;

    if (!loadedOnce.current) {
      loadedOnce.current = true;
      void load();

      return;
    }

    const timer = setTimeout(() => void load(), REFRESH_DELAY_MS);

    return () => clearTimeout(timer);
  }, [enabled, load, signature]);

  useEffect(() => {
    if (!enabled) return;

    return watchPrs(load, true);
  }, [enabled, load]);

  return prs;
}

/**
 * The git state last read for a project, without asking git again: what the sidebar showed, for places that name a
 * checkout the way the sidebar does (e.g. Local by its branch). Null when it was never read.
 */
export function cachedWorktreeStatus(
  projectId: string,
  placement: Placement,
): WorktreeStatus | null {
  return readCache<WorktreeStatus>(cacheKeyOf(projectId, placement));
}

/**
 * A project's git state on one machine: its main checkout and worktrees. Read again when `signature` changes (after a
 * pause, as changes come in bursts) and when the window regains focus. `enabled` may depend on the state last read,
 * e.g. to keep reading a project that has no git yet.
 */
export function useWorktreeStatus(
  projectId: string,
  enabledWhen: boolean | ((status: WorktreeStatus | null) => boolean),
  signature: string,
  placement: Placement,
): readonly [WorktreeStatus | null, () => Promise<void>] {
  // Starts from the last status seen, so after a reload the project keeps its shape (Local, branch, badges) while
  // git is asked again, instead of showing a flat list that jumps once the answer lands.
  const cacheKey = cacheKeyOf(projectId, placement);

  const [status, setStatus] = useState<WorktreeStatus | null>(() =>
    cachedWorktreeStatus(projectId, placement),
  );

  const enabled =
    typeof enabledWhen === 'function' ? enabledWhen(status) : enabledWhen;

  const latest = useRef(0);
  const load = useCallback(async () => {
    // Several loads can be in flight at once; only the newest may land, or an old answer overwrites a new one.
    const id = ++latest.current;
    const next = await host
      .getWorktreeStatus(projectId, placement)
      .catch(() => undefined);

    if (next && id === latest.current) {
      // Git is read again after each burst of changes, mostly to the same answer: that keeps the object the places
      // already drew from, so they don't draw again.
      setStatus(prev => shareStructure(prev, next));

      try {
        localStorage.setItem(cacheKey, JSON.stringify(next));
      } catch {
        // A full or unavailable storage only costs the head start on the next reload.
      }
    }
  }, [projectId, cacheKey, placement]);

  // `signature` is what says the places changed. The first load runs at once; later ones wait for the burst to
  // settle, since each one spawns git per worktree.
  const loadedOnce = useRef(false);
  useEffect(() => {
    if (!enabled) return;

    if (!loadedOnce.current) {
      loadedOnce.current = true;
      load();

      return;
    }

    const timer = setTimeout(load, REFRESH_DELAY_MS);

    return () => clearTimeout(timer);
  }, [enabled, load, signature]);

  useEffect(() => {
    if (!enabled) return;
    // Commits and edits made outside the app show up when the user comes back to it.
    window.addEventListener('focus', load);

    return () => window.removeEventListener('focus', load);
  }, [enabled, load]);

  return [status, load] as const;
}
