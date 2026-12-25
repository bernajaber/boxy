import type {Checkout, SharedChoice} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AgentStaging,
  GitState,
  SharedFile,
} from '@n8n-werk/protocol/host-api/types';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {LruMap} from '@/lib/lru-map';

import type {FileChange} from './file-changes';
import type {GitError, GitErrorAction} from './git-error-summary';

export type {GitError};

export interface GitActions {
  state: GitState | null;
  /** Git hasn't answered yet for the thread's changed files, so what's committed or pushed isn't known. */
  loading: boolean;
  busy: GitErrorAction | null;
  error: GitError | null;
  clearError: () => void;
  /** Whether the project asks what to do with files other threads changed too before committing them. */
  warnShared: boolean;
  commit: (message: string, shared?: SharedChoice) => Promise<boolean>;
  /** The changed files other threads changed too; empty when that can't be told. */
  sharedChanges: () => Promise<SharedFile[]>;
  /**
   * Stages what a commit would take, for the agent to commit; null when it failed. Without `others`, changes staged
   * already come back in `otherStaged` and nothing is staged.
   */
  stageForAgent: (
    shared: SharedChoice,
    others?: 'include' | 'unstage',
  ) => Promise<AgentStaging | null>;
  push: () => Promise<void>;
  /** Brings in the upstream's commits, combined with unpushed ones as the user's git settings say; false when it failed. */
  pull: () => Promise<boolean>;
  /**
   * Throws away the uncommitted changes in these files, or with 'unstaged' only what isn't staged; returns the paths left
   * as they were, or null when it failed.
   */
  discard: (files: string[], stage?: 'unstaged') => Promise<string[] | null>;
  /** Puts these files in the git index, or takes them out; false when it failed. */
  stage: (files: string[]) => Promise<boolean>;
  unstage: (files: string[]) => Promise<boolean>;
  /** Commits whatever is staged; false when it failed, or nothing was staged. */
  commitStaged: (message: string) => Promise<boolean>;
  /** Loads the git state and diffs again, after HEAD moved (a branch switch) outside the panel's own actions. */
  refresh: () => Promise<boolean>;
  /** Bumps after a commit, so diffs against HEAD load again. */
  version: number;
  /** Bumps whenever the git index may have changed: through the panel, a commit included, or outside the app. */
  indexVersion: number;
}

/** Each thread's or checkout's last known git state, so switching back shows it at once instead of the previous one's. */
const stateCache = new LruMap<string, GitState | null>(30);

/** How long edits must pause before git is asked again, so a run of edits refreshes once. */
const REFRESH_DELAY_MS = 400;

/** How often git is asked again while the window shows, for anything the checkout's watch missed. */
const SAFETY_REFRESH_MS = 60_000;

/**
 * Counts changes to what git status shows in the checkout (files, the index, branches), however they were made: a
 * terminal, an agent's shell, another app. Only while the window shows; shown again, it catches up. 0 on a remote host.
 */
function useCheckoutWatch(at: Checkout | null): number {
  const [changes, setChanges] = useState(0);

  useEffect(() => {
    const api = local();
    if (!at || !api) return;
    const bump = () => setChanges(n => n + 1);
    const off = api.onCheckoutChanged(bump);
    const watch = () =>
      document.hidden
        ? api.unwatchCheckout().catch(() => {})
        : api.watchCheckout(at).catch(() => {});

    const shown = () => {
      void watch();
      if (!document.hidden) bump();
    };

    void watch();
    document.addEventListener('visibilitychange', shown);
    const timer = setInterval(
      () => !document.hidden && bump(),
      SAFETY_REFRESH_MS,
    );

    return () => {
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', shown);
      void api.unwatchCheckout().catch(() => {});
    };
  }, [at]);

  return changes;
}

/**
 * Whether the thread's changed files are committed and pushed, and the actions that get them there. Before a new
 * thread starts, `at` is its checkout: there are no files of its own, but the checkout's can be staged, committed,
 * pushed, pulled and discarded.
 */
export function useGitState(
  at: Checkout | null,
  changes: FileChange[],
  running: boolean,
  warnShared: boolean,
): GitActions {
  const threadId = typeof at === 'string' ? at : null;
  const key =
    at && (typeof at === 'string' ? at : `${at.projectId}:${at.worktreeId}`);

  const [entry, setEntry] = useState<{
    key: string | null;
    state: GitState | null;
  }>(() => ({key, state: (key && stateCache.get(key)) || null}));

  const paths = changes.map(c => c.path).join('\n');
  // Until the new thread's state arrives, show what it was last time, never the thread before's.
  const state =
    !threadId || !paths
      ? null
      : entry.key === key
        ? entry.state
        : (key && stateCache.get(key)) || null;

  const setState = useCallback(
    (s: GitState | null) => {
      if (key) stateCache.set(key, s);
      setEntry({key, state: s});
    },
    [key],
  );

  // Track in-flight actions per thread/checkout so switching threads never shows another thread's spinner.
  const [busyByKey, setBusyByKey] = useState<
    Record<string, GitActions['busy']>
  >({});

  const busy = (key && busyByKey[key]) || null;

  const setBusyFor = useCallback(
    (opKey: string | null, action: GitActions['busy']) => {
      if (!opKey) return;
      setBusyByKey(prev => {
        if ((prev[opKey] ?? null) === action) return prev;

        if (action === null) {
          const {[opKey]: _, ...rest} = prev;

          return rest;
        }

        return {...prev, [opKey]: action};
      });
    },
    [],
  );

  // Each thread/checkout keeps its error until its next action, never clearing it on background checkout refreshes
  // (e.g. a failing pre-commit hook touching files would otherwise wipe its own error via the file watcher).
  const [errorByKey, setErrorByKey] = useState<Record<string, GitError | null>>(
    {},
  );

  const error = (key && errorByKey[key]) || null;
  const keyRef = useRef(key);
  useLayoutEffect(() => {
    keyRef.current = key;
  }, [key]);

  const setErrorFor = useCallback(
    (opKey: string | null, next: GitError | null) => {
      if (opKey) setErrorByKey(prev => ({...prev, [opKey]: next}));
    },
    [],
  );

  const clearError = useCallback(
    () => setErrorFor(keyRef.current, null),
    [setErrorFor],
  );

  const [version, setVersion] = useState(0);
  const [indexVersion, setIndexVersion] = useState(0);
  const outside = useCheckoutWatch(at);
  const edits = changes.reduce((n, c) => n + c.hunks.length, 0);
  const shownThread = useRef<string | null>(null);
  // The thread and paths git last answered for, so a first answer still on its way can be told from a failed one.
  const asked = `${threadId}\n${paths}`;
  const [answered, setAnswered] = useState<string | null>(null);

  useEffect(() => {
    if (!threadId || !paths) return undefined;
    let live = true;
    const refresh = () =>
      host
        .getGitState(threadId, paths.split('\n'))
        .then(
          s => s,
          () => null,
        )
        .then(s => {
          if (!live) return;
          setState(s);
          setAnswered(asked);
        });

    // A thread just opened refreshes at once; edits during a turn wait for a pause.
    const opened = shownThread.current !== threadId;
    shownThread.current = threadId;
    const timer = setTimeout(refresh, opened ? 0 : REFRESH_DELAY_MS);
    // The user may commit or push outside the app; pick that up when they come back to it.
    window.addEventListener('focus', refresh);

    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
    // `edits`, `running` and `outside` only trigger a refresh.
  }, [threadId, paths, edits, running, outside, setState, asked]);

  const loading =
    Boolean(threadId && paths) && state === null && answered !== asked;

  // Not a ref to the latest: the steps of one action (pull, then push) stay on the checkout it was started in, also when
  // another thread is opened between them.
  const target = useMemo(
    () => ({at, key, threadId, paths, setState}),
    [at, key, threadId, paths, setState],
  );

  const commit = useCallback(
    async (message: string, shared?: SharedChoice) => {
      const {key: opKey, threadId: tid, paths: p, setState: set} = target;

      if (!tid || !p) return false;
      setBusyFor(opKey, 'commit');
      setErrorFor(opKey, null);

      try {
        set(await host.commitChanges(tid, p.split('\n'), message, shared));

        setVersion(v => v + 1);

        return true;
      } catch (err) {
        setErrorFor(opKey, {action: 'commit', message: ipcErrorMessage(err)});

        return false;
      } finally {
        setBusyFor(opKey, null);
      }
    },
    [target, setBusyFor, setErrorFor],
  );

  const sharedChanges = useCallback(async () => {
    const {threadId: tid, paths: p} = target;
    if (!tid || !p) return [];

    try {
      return await host.getSharedChanges(tid, p.split('\n'));
    } catch {
      return [];
    }
  }, [target]);

  const stageForAgent = useCallback(
    async (shared: SharedChoice, others?: 'include' | 'unstage') => {
      const {key: opKey, threadId: tid, paths: p} = target;
      if (!tid || !p) return null;
      setBusyFor(opKey, 'agent');
      setErrorFor(opKey, null);

      try {
        return await host.stageForAgent(tid, p.split('\n'), shared, others);
      } catch (err) {
        setErrorFor(opKey, {action: 'agent', message: ipcErrorMessage(err)});

        return null;
      } finally {
        setBusyFor(opKey, null);
      }
    },
    [target, setBusyFor, setErrorFor],
  );

  const push = useCallback(async () => {
    const {at: curAt, key: opKey, paths: p, setState: set} = target;
    if (!curAt) return;
    setBusyFor(opKey, 'push');
    setErrorFor(opKey, null);

    try {
      set(await host.pushChanges(curAt, p ? p.split('\n') : []));
    } catch (err) {
      setErrorFor(opKey, {action: 'push', message: ipcErrorMessage(err)});
    } finally {
      setBusyFor(opKey, null);
    }
  }, [target, setBusyFor, setErrorFor]);

  const pull = useCallback(async () => {
    const {at: curAt, key: opKey, paths: p, setState: set} = target;
    if (!curAt) return false;
    setBusyFor(opKey, 'pull');
    setErrorFor(opKey, null);

    try {
      set(await host.pullChanges(curAt, p ? p.split('\n') : []));

      // Pulled commits leave the unpushed count alone, so the branch log needs telling.
      setVersion(v => v + 1);

      return true;
    } catch (err) {
      setErrorFor(opKey, {action: 'pull', message: ipcErrorMessage(err)});

      return false;
    } finally {
      setBusyFor(opKey, null);
    }
  }, [target, setBusyFor, setErrorFor]);

  const discard = useCallback(
    async (files: string[], stage?: 'unstaged') => {
      const {
        at: curAt,
        key: opKey,
        threadId: tid,
        paths: p,
        setState: set,
      } = target;

      if (!curAt) return null;
      setBusyFor(opKey, 'discard');
      setErrorFor(opKey, null);

      try {
        const skipped = await host.discardChanges(curAt, files, stage);
        if (tid && p) set(await host.getGitState(tid, p.split('\n')));
        setVersion(v => v + 1);

        return skipped;
      } catch (err) {
        setErrorFor(opKey, {action: 'discard', message: ipcErrorMessage(err)});

        return null;
      } finally {
        setBusyFor(opKey, null);
      }
    },
    [target, setBusyFor, setErrorFor],
  );

  /** Runs an index change, then refreshes what the index and a commit move: git state, and with a commit, the diffs. */
  const changeIndex = useCallback(
    async (work: (at: Checkout) => Promise<unknown>, commit = false) => {
      const {
        at: curAt,
        key: opKey,
        threadId: tid,
        paths: p,
        setState: set,
      } = target;

      if (!curAt) return false;
      const action: GitErrorAction = commit ? 'commit' : 'stage';
      setBusyFor(opKey, action);
      setErrorFor(opKey, null);

      try {
        await work(curAt);
        if (tid && p) set(await host.getGitState(tid, p.split('\n')));
        if (commit) setVersion(v => v + 1);
        setIndexVersion(v => v + 1);

        return true;
      } catch (err) {
        setErrorFor(opKey, {action, message: ipcErrorMessage(err)});

        return false;
      } finally {
        setBusyFor(opKey, null);
      }
    },
    [target, setBusyFor, setErrorFor],
  );

  const stage = useCallback(
    (files: string[]) => changeIndex(a => host.stagePaths(a, files)),
    [changeIndex],
  );

  const unstage = useCallback(
    (files: string[]) => changeIndex(a => host.unstagePaths(a, files)),
    [changeIndex],
  );

  const commitStaged = useCallback(
    (message: string) => changeIndex(a => host.commitStaged(a, message), true),
    [changeIndex],
  );

  const refresh = useCallback(
    () => changeIndex(async () => undefined, true),
    [changeIndex],
  );

  const combinedIndexVersion = indexVersion + outside;

  return useMemo(
    () => ({
      state,
      loading,
      busy,
      error,
      clearError,
      warnShared,
      commit,
      sharedChanges,
      stageForAgent,
      push,
      pull,
      discard,
      stage,
      unstage,
      commitStaged,
      refresh,
      version,
      indexVersion: combinedIndexVersion,
    }),
    [
      state,
      loading,
      busy,
      error,
      clearError,
      warnShared,
      commit,
      sharedChanges,
      stageForAgent,
      push,
      pull,
      discard,
      stage,
      unstage,
      commitStaged,
      refresh,
      version,
      combinedIndexVersion,
    ],
  );
}
