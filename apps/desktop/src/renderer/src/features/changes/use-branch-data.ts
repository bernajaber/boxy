import type {Checkout, Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchLog,
  BranchPr,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {LruMap} from '@/lib/lru-map';

import type {FileChange} from './file-changes';
import type {GitActions} from './use-git-state';

/** Last loaded branch log per checkout+base so switching threads doesn't collapse or flash stale branch headers. */
const branchLogCache = new LruMap<string, BranchLog | null>(20);

/**
 * The thread's branch and latest commits, loaded again after a commit, a push or a discard, when asked, and, for its
 * line count, when the thread's files change or the window regains focus.
 */
function useBranchLog(
  at: Checkout | null,
  git: GitActions,
  base: string | null,
  changes: FileChange[],
  checkoutKey: string | null,
  active = true,
  /** The open pull request's target branch, used while `base` is automatic or no longer exists. */
  target: string | null = null,
  /**
   * Told the branch of each answer the host gives, never of a cached one: the one source of "which branch is this
   * checkout on" that doesn't depend on the comparison base, so learning the pull request's target can't change it.
   */
  onAnswered?: (checkoutKey: string, branch: string | null) => void,
) {
  const cacheKey =
    at && checkoutKey ? `${checkoutKey}\n${base ?? ''}\n${target ?? ''}` : null;

  // The same comparison but for the pull request's target, which is learned after the first answer.
  const group = `${checkoutKey ?? ''}\n${base ?? ''}`;

  const [entry, setEntry] = useState<{
    key: string | null;
    group: string;
    log: BranchLog | null;
  }>(() => ({
    key: cacheKey,
    group,
    log: (cacheKey && branchLogCache.get(cacheKey)) || null,
  }));

  const [reloads, setReloads] = useState(0);
  const shownKey = useRef<string | null>(null);
  // Commits made outside the panel, by the agent or in a terminal, change the unpushed count.
  const unpushed = git.state?.unpushed;
  const edits = changes.reduce((n, c) => n + c.hunks.length, 0);

  useEffect(() => {
    if (!at || !cacheKey || !active) return;
    let live = true;

    const load = () =>
      host
        .getBranchLog(at, base ?? undefined, target ?? undefined)
        // A host older than the `target` argument rejects the call: the log without it is the old behaviour.
        .catch(err =>
          target
            ? host.getBranchLog(at, base ?? undefined)
            : Promise.reject(err),
        )
        .then(
          l => {
            branchLogCache.set(cacheKey, l);

            if (live) {
              setEntry({key: cacheKey, group, log: l});
              if (checkoutKey) onAnswered?.(checkoutKey, l?.branch ?? null);
            }
          },
          () => {
            if (live) setEntry({key: cacheKey, group, log: null});
          },
        );

    // Switching checkouts or base refreshes right away; edits during a turn wait for a pause.
    const switched = shownKey.current !== cacheKey;
    shownKey.current = cacheKey;
    const timer = setTimeout(load, switched ? 0 : 200);
    window.addEventListener('focus', load);

    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener('focus', load);
    };
    // `edits` only triggers a refresh.
  }, [
    at,
    cacheKey,
    group,
    checkoutKey,
    onAnswered,
    git.version,
    git.indexVersion,
    unpushed,
    reloads,
    base,
    target,
    edits,
    active,
  ]);

  // While the log for a newly learned target loads, the one on screen stays, so the panel doesn't go blank in between.
  const log = !cacheKey
    ? null
    : entry.key === cacheKey
      ? entry.log
      : ((entry.group === group ? entry.log : null) ??
        branchLogCache.get(cacheKey) ??
        null);

  return at && log ? {...log, reload: () => setReloads(n => n + 1)} : null;
}

/** The project's git status (dirty count, ahead/behind, defaultBranch), refreshed alongside the panel's git state. */
export function usePlaceStatus(
  place: Place | undefined,
  git: GitActions,
  active = true,
) {
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [reloads, setReloads] = useState(0);
  const projectId = place?.projectId;
  const pl = place?.placement;

  useEffect(() => {
    if (!projectId || !active) return;
    let live = true;
    host.getWorktreeStatus(projectId, pl).then(
      s => live && setStatus(s),
      () => undefined,
    );

    return () => {
      live = false;
    };
  }, [projectId, pl, git.version, git.indexVersion, reloads, active]);

  return {
    status,
    reload: () => setReloads(n => n + 1),
  };
}

/** Last loaded PR per checkout+branch so switching threads doesn't hide and re-show the PR glance strip. */
const branchPrCache = new LruMap<string, BranchPr | null>(30);

/** Asks again in every view that shows a pull request, so refreshing one doesn't leave another on the old target. */
export const prLookups = new Set<() => void>();

export function refreshPrs(): void {
  for (const ask of prLookups) ask();
}

/**
 * The branch's pull request, asked for again when the branch changes, after a commit, on a refresh, and when the window
 * regains focus: it may have been opened or retargeted on GitHub meanwhile. The host asks GitHub at most once a minute.
 */
function useBranchPr(
  at: Checkout | null,
  branch: string | null,
  version: number,
  checkoutKey: string | null,
  active = true,
) {
  const cacheKey = branch && checkoutKey ? `${checkoutKey}\n${branch}` : null;
  const [entry, setEntry] = useState<{
    key: string | null;
    pr: BranchPr | null;
  }>(() => ({
    key: cacheKey,
    pr: (cacheKey && branchPrCache.get(cacheKey)) || null,
  }));

  useEffect(() => {
    if (!at || !branch || !cacheKey || !active) return;
    // Only the newest lookup's answer counts; 0 once this effect is over.
    let latest = 1;

    const load = () => {
      const mine = ++latest;
      host.getBranchPr(at).then(
        p => {
          if (mine !== latest) return;
          branchPrCache.set(cacheKey, p);
          setEntry({key: cacheKey, pr: p});
        },
        () => {
          if (mine === latest)
            setEntry({key: cacheKey, pr: branchPrCache.get(cacheKey) ?? null});
        },
      );
    };

    load();
    prLookups.add(load);
    window.addEventListener('focus', load);

    return () => {
      latest = 0;
      prLookups.delete(load);
      window.removeEventListener('focus', load);
    };
  }, [at, branch, version, cacheKey, active]);

  // A pull request from the branch before a switch isn't this one's.
  if (!cacheKey) return null;

  return entry.key === cacheKey
    ? entry.pr
    : (branchPrCache.get(cacheKey) ?? null);
}

/** The branch each checkout was on when last asked, so coming back to one finds its pull request, and base, at once. */
const lastBranchCache = new LruMap<string, string | null>(30);

/**
 * A checkout's branch log and pull request together: while `base` is null (automatic) or no longer exists, the log
 * compares with the branch the open pull request goes into. Every view of a branch comes through here, so they agree on
 * what it's compared with.
 */
export function useBranchComparison(
  at: Checkout | null,
  git: GitActions,
  base: string | null,
  changes: FileChange[],
  checkoutKey: string | null,
  {
    active = true,
    prAt = at,
    prActive = active,
  }: {active?: boolean; prAt?: Checkout | null; prActive?: boolean} = {},
) {
  // The branch comes from the host's answers, never from the log shown: the log changes with the pull request's target,
  // and the lookup below would feed back into itself.
  const [answered, setAnswered] = useState<{
    key: string;
    branch: string | null;
  } | null>(null);

  const onAnswered = useCallback((key: string, branch: string | null) => {
    lastBranchCache.set(key, branch);
    setAnswered(prev =>
      prev?.key === key && prev.branch === branch ? prev : {key, branch},
    );
  }, []);

  const current = answered?.key === checkoutKey ? answered : null;

  const branch = current
    ? current.branch
    : ((checkoutKey && lastBranchCache.get(checkoutKey)) ?? null);

  // Until the host answers, the branch is a guess: good enough to show what's cached, not to look up and cache more.
  const pr = useBranchPr(
    current ? prAt : null,
    branch,
    git.version,
    checkoutKey,
    prActive,
  );

  const target =
    pr && (pr.state === 'open' || pr.state === 'draft')
      ? (pr.baseRefName ?? null)
      : null;

  const log = useBranchLog(
    at,
    git,
    base,
    changes,
    checkoutKey,
    active,
    target,
    onAnswered,
  );

  return {
    log: log && {
      ...log,
      reload: () => {
        log.reload();
        refreshPrs();
      },
    },
    pr,
  };
}
