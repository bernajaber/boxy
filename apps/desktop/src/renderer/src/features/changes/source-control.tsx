import type {Checkout, Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchLog,
  ChangeStage,
  Workspace,
  StagedChange,
  UnstagedChange,
} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ChevronDownIcon,
  FileIcon,
  FileMinusIcon,
  FilePlusIcon,
  FolderIcon,
  GitBranchIcon,
  GitMergeIcon,
  ListIcon,
  LoaderIcon,
  MessageSquareIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  Undo2Icon,
  XIcon,
} from 'lucide-react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  isBoolean,
  isNullableString,
  useStoredState,
} from '@/app/use-stored-state';
import {FileThemeIcon} from '@/components/file-theme-icon';
import {PanelAction, PanelEmpty, PanelHeader} from '@/components/panel-header';
import {Button} from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {VirtualRows} from '@/components/virtual-rows';
import {useArtifacts} from '@/features/artifacts/context';
import {fileTabId} from '@/features/artifacts/file-tabs';
import {useChecks} from '@/features/checks/use-checks';
import {
  isModEnabledForWorkspace,
  ModMenuItems,
  useModUiContext,
} from '@/features/mods';
import {
  type Edge,
  SplitContextSubmenu,
  usePaneDrag,
  WithSplitMenu,
} from '@/features/panes';
import {
  BranchPicker,
  GitNotice,
  hasConflicts,
  mainActions,
  type Notice,
  type PlaceAction,
  PlaceActionsPicker,
  SidebarAction,
  worktreeActions,
} from '@/features/sidebar';
import {useAccessibility} from '@/lib/accessibility';
import {host, local as localHost} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {isShortcut} from '@/lib/shortcuts';
import {moveTabFocus} from '@/lib/tab-keys';
import {telemetry} from '@/lib/telemetry';
import {cn} from '@/lib/utils';

import {
  setCommitDraft,
  suggestCommitDraft,
  useCommitDraft,
} from './commit-drafts';
import {CommitTimeline, CompareBase, SectionHeading} from './commit-timeline';
import {DiffMeter, LineStat} from './diff-meter';

export {LineStat};
import type {FileChange} from './file-changes';
import {buildTree, treeOrder} from './file-tree';
import {GitErrorCard} from './git-error';
import type {ReviewComment} from './review';
import {
  sourceControlAction,
  sourceControlMenuItems,
} from './source-control-action';
import {PrTabStatus, SourceControlPrTab} from './source-control-pr';
import {useBranchComparison, usePlaceStatus} from './use-branch-data';
import {type FileStatus, type LoadedDiff, lineStats} from './use-file-diffs';
import type {GitActions} from './use-git-state';
import {useIndex} from './use-index';

const preloadDiffViewer = () => {
  void import('./diff-viewer');
};

/** A file's status is its icon, so the row needs no letter column. */
const STATUS: Record<
  FileStatus,
  {icon: typeof FileIcon; label: string; className: string}
> = {
  new: {icon: FilePlusIcon, label: 'Added', className: 'text-diff-insert-ink'},
  modified: {icon: FileIcon, label: 'Modified', className: 'text-muted-soft'},
  deleted: {
    icon: FileMinusIcon,
    label: 'Deleted',
    className: 'text-diff-delete-ink',
  },
};

/** The main button's dropdown entries, by what `sourceControlMenuItems` returns. */
const MENU_LABEL = {
  commit: 'Commit',
  'commit-push': 'Commit & push',
  push: 'Push',
  pull: 'Pull',
  fetch: 'Fetch',
} as const;

/**
 * Copies the file's full path on this computer; falls back to the git-relative path when that's unknown (a host that
 * isn't this computer). Not `findFile`: its `folder` is the folder's name, not where it is.
 */
async function copyPath(path: string) {
  const full = await localHost()
    ?.filePath(path)
    .catch(() => null);

  await copyText(full ?? path, 'path');
}

/** Copies the file's path relative to the repo, which is what every row already keys off. */
function copyRelativePath(path: string) {
  void copyText(path, 'relative path');
}

/** Puts `text` on the clipboard and says how it went, since a menu click shows nothing else. */
async function copyText(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify(`Copied ${what}`);
  } catch (err) {
    notify(`Couldn't copy ${what}: ${ipcErrorMessage(err)}`, 'error');
  }
}

function splitPath(path: string) {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (i < 0) return {name: path, dir: ''};

  return {name: path.slice(i + 1), dir: path.slice(0, i)};
}

function groupByFolder<T extends {path: string}>(items: T[]) {
  const map = new Map<string, T[]>();

  for (const item of items) {
    const {dir} = splitPath(item.path);
    const key = dir || '.';
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  }

  return Array.from(map.entries());
}

/** Row heights for virtualized file lists: two-line rows in flat mode, single-line rows (and folder headers) in grouped mode. */
const FLAT_ROW_HEIGHT = 44;
const GROUPED_ROW_HEIGHT = 30;

type ListRow<T> = {kind: 'folder'; dir: string} | {kind: 'file'; item: T};

function buildListRows<T extends {path: string}>(
  items: T[],
  grouped: boolean,
): ListRow<T>[] {
  if (!grouped) return items.map(item => ({kind: 'file', item}));

  const rows: ListRow<T>[] = [];

  for (const [dir, groupItems] of groupByFolder(items)) {
    rows.push({kind: 'folder', dir});

    for (const item of groupItems) {
      rows.push({kind: 'file', item});
    }
  }

  return rows;
}

function listRowKey<T extends {path: string}>(row: ListRow<T>): string {
  return row.kind === 'folder' ? `dir:${row.dir}` : row.item.path;
}

/**
 * The right panel's Changes tab (Source Control): branch header with diff bar and primary action,
 * and 3-way Changes / Commits / PR underline tabs.
 */
export const SourceControl = memo(function SourceControl({
  at,
  project,
  place,
  changes,
  diffs,
  statuses,
  comments,
  viewed,
  git,
  running = false,
  cloud,
  active = true,
  worktrees,
  onOpenFile,
  onViewAll,
  onReviewBranch,
  onAskAgent,
  onOpenConflicts,
  prTabSignal,
}: {
  /** What git works on: the thread, or before a new thread starts, its checkout. */
  at: Checkout | null;
  /** The project this checkout belongs to, so the branch menu can offer unified sync and branch actions. */
  project?: Workspace;
  /** The thread's project and worktree, so the remote can be fetched; the branch row shows no Fetch button without it. */
  place?: Place;
  changes: FileChange[];
  diffs: Map<string, LoadedDiff>;
  statuses: Map<string, FileStatus>;
  /** The review's comments and the files marked viewed, shown on each file's row. */
  comments: ReviewComment[];
  viewed: Set<string>;
  git: GitActions;
  /** Whether the agent is currently running a turn in this thread. */
  running?: boolean;
  /** A cloud thread's files can't be staged or committed from here yet (discard works). */
  cloud: boolean;
  /** When false (the right-panel tab is hidden), pause git/PR polling until visible again. */
  active?: boolean;
  /** The project's worktrees, so the branch picker can go to the one that holds a branch. */
  worktrees: {id: string; name: string}[];
  /** A file was clicked: open that row's change, staged, unstaged or committed on the branch since `base`, in a tab. */
  onOpenFile: (
    path: string,
    stage: ChangeStage,
    base?: string,
    newTab?: boolean,
    split?: Edge,
    pane?: string,
  ) => void;
  onViewAll: () => void;
  /** Opens the branch's review against the picked base; null leaves it automatic, as here. */
  onReviewBranch?: (base: string | null) => void;
  /** Send a prompt to the agent in the current thread (e.g. to fix a failing CI check). */
  onAskAgent?: (text: string) => void;
  /** Opens the conflicts page for a checkout. */
  onOpenConflicts?: (place: Place) => void;
  /** Bumped when the user opens a PR from the sidebar so the PR tab comes to the front. */
  prTabSignal?: number;
}) {
  const {showLineCounts} = useAccessibility();
  const [tab, setTab] = useState<'changes' | 'commits' | 'pr'>('changes');
  useEffect(() => {
    if (prTabSignal) setTab('pr');
  }, [prTabSignal]);

  const tabScroller = useRef<HTMLDivElement>(null);

  // The selected tab scrolls into view when it changes, or when the panel or a tab changes width.
  useEffect(() => {
    const box = tabScroller.current;
    if (!box) return;

    const reveal = () => {
      const selected = box.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!selected) return;
      const inset = parseFloat(getComputedStyle(box).paddingLeft);
      const t = selected.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      const left = b.left + inset;
      const right = b.right - inset;
      if (t.left < left) box.scrollLeft -= left - t.left;
      else if (t.right > right) box.scrollLeft += t.right - right;
    };

    reveal();
    const seen = new ResizeObserver(reveal);
    seen.observe(box);
    // Counts and the PR number load late, and a tab that grows moves the ones after it.
    for (const child of box.children) seen.observe(child);

    return () => seen.disconnect();
  }, [tab]);

  const [grouped, setGrouped] = useStoredState(
    'sourceControlGrouped',
    false,
    isBoolean,
  );

  const [showStaged, setShowStaged] = useState(true);
  const [showWorking, setShowWorking] = useState(true);
  const [showBranch, setShowBranch] = useState(true);
  const [showUnpushed, setShowUnpushed] = useState(true);
  const [showOrigin, setShowOrigin] = useState(false);
  const [actionNotice, setActionNotice] = useState<Notice | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [filter, setFilter] = useState('');
  const [stagedMenuPath, setStagedMenuPath] = useState<string | null>(null);
  const [workingMenuPath, setWorkingMenuPath] = useState<string | null>(null);
  const [base, setBase] = useStoredState<string | null>(
    `sourceControlBase:${place?.workspaceId ?? ''}`,
    null,
    isNullableString,
  );

  const checkoutKey = place
    ? `${place.workspaceId}:${place.worktreeId ?? ''}:${place.placement ?? ''}`
    : at
      ? typeof at === 'string'
        ? at
        : `${at.workspaceId}:${at.worktreeId ?? ''}`
      : null;

  const {text: message, generated, writing} = useCommitDraft(checkoutKey);
  // What an action says belongs to the checkout it ran in, which may not be the one on screen when it's done.
  const [noted, setNoted] = useState({
    key: checkoutKey,
    text: null as string | null,
  });

  const note = noted.key === checkoutKey ? noted.text : null;
  const setNote = useCallback(
    (text: string | null) => setNoted({key: checkoutKey, text}),
    [checkoutKey],
  );

  const {log, pr: branchPr} = useBranchComparison(
    at,
    git,
    base,
    changes,
    checkoutKey,
    {active},
  );

  const {staged, working} = useIndex(
    at,
    changes,
    git,
    cloud,
    checkoutKey,
    active,
  );

  const {status: placeStatus, reload: reloadPlaceStatus} = usePlaceStatus(
    place,
    git,
    active,
  );

  const dirty = placeStatus?.current.dirty ?? 0;
  // Writing a message reads the thread's own changes.
  const threadId = typeof at === 'string' ? at : null;

  // Reuse the real Checks API for the PR tab and its inline status badge.
  // Poll actively while the PR tab is open; otherwise use cached / initial load when place is available.
  const checks = useChecks(
    place ?? null,
    active && (tab === 'pr' || branchPr !== null),
  );

  const openPrThreads = useMemo(
    () =>
      checks.view?.kind === 'pr'
        ? checks.view.threads.filter(t => !t.resolved).length
        : 0,
    [checks.view],
  );

  const prNumber =
    checks.view?.kind === 'pr'
      ? checks.view.pr.number
      : (branchPr?.number ?? null);

  const writeMessage = async () => {
    if (!threadId) return;
    setNote(null);

    try {
      await suggestCommitDraft(checkoutKey, () =>
        host.suggestCommitMessage(threadId),
      );
    } catch (err) {
      setNote(ipcErrorMessage(err));
    }
  };

  const fetchRemote = async () => {
    if (!place) return;
    setFetching(true);

    try {
      const ok = await host.fetchBranches(place.workspaceId, place.placement);
      setNote(
        ok ? null : "Couldn't fetch: offline, or the remote wants a sign-in.",
      );

      if (ok) log?.reload();
    } finally {
      setFetching(false);
    }
  };

  // Before `git.state` resolves on a first visit to a thread, `changes` still includes already-committed and gitignored
  // transcript edits; wait for git before showing them (locally `working` already holds the checkout's uncommitted files).
  const threadChanges = useMemo(
    () => (git.loading ? [] : changes),
    [git.loading, changes],
  );

  const opens = useMemo(
    () => new Set(threadChanges.map(c => c.path)),
    [threadChanges],
  );

  // A file whose changes are all staged leaves Changes; a partly staged one stays in both. After the thread's own
  // files come the checkout's others, as an editor lists them.
  const unstaged = useMemo(() => {
    const whole = new Set(staged.filter(s => !s.partial).map(s => s.path));

    return [
      ...threadChanges.filter(c => !whole.has(c.path)),
      ...working.filter(w => !opens.has(w.path)),
    ];
  }, [threadChanges, staged, working, opens]);

  const query = filter.trim().toLowerCase();
  const shownStaged = useMemo(
    () =>
      query ? staged.filter(s => s.path.toLowerCase().includes(query)) : staged,
    [staged, query],
  );

  const shownUnstaged = useMemo(
    () =>
      query
        ? unstaged.filter(c => c.path.toLowerCase().includes(query))
        : unstaged,
    [unstaged, query],
  );

  const branchFiles = useMemo(() => {
    const all = log?.files ?? [];

    return query ? all.filter(f => f.path.toLowerCase().includes(query)) : all;
  }, [log?.files, query]);

  // The thread's files in the Changes page's order, so the list reads like the page.
  const files = useMemo(() => {
    const ours = shownUnstaged.filter(c => 'hunks' in c);

    return [
      ...treeOrder(buildTree(ours)),
      ...shownUnstaged.filter(c => !('hunks' in c)),
    ];
  }, [shownUnstaged]);

  const {canSplit} = useArtifacts();

  const openUnstaged = useCallback(
    (path: string, newTab?: boolean, split?: Edge, pane?: string) =>
      onOpenFile(path, 'unstaged', undefined, newTab, split, pane),
    [onOpenFile],
  );

  const openStaged = useCallback(
    (path: string, newTab?: boolean, split?: Edge, pane?: string) =>
      onOpenFile(path, 'staged', undefined, newTab, split, pane),
    [onOpenFile],
  );

  const logBase = log?.base ?? undefined;
  const openBranch = useCallback(
    (path: string, newTab?: boolean, split?: Edge, pane?: string) =>
      onOpenFile(path, 'branch', logBase, newTab, split, pane),
    [onOpenFile, logBase],
  );

  const {stage: gitStage, unstage: gitUnstage, discard: gitDiscard} = git;

  const stageOne = useCallback(
    (path: string) => {
      void gitStage([path]);
    },
    [gitStage],
  );

  const unstageOne = useCallback(
    (path: string) => {
      void gitUnstage([path]);
    },
    [gitUnstage],
  );

  const notesByPath = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of comments) counts.set(c.path, (counts.get(c.path) ?? 0) + 1);

    return counts;
  }, [comments]);

  const hasChanges = staged.length > 0 || unstaged.length > 0;
  const changeCount = staged.length + unstaged.length;
  const canDiscard = git.busy === null;
  const canCommit =
    !cloud && git.busy === null && staged.length > 0 && !!message.trim();

  const commit = async () => {
    if (await git.commitStaged(message)) {
      telemetry.track('commit_created', {
        generated_message: generated,
        source: 'user',
      });

      setCommitDraft(checkoutKey, {text: '', generated: false});
    }
  };

  const hasUpstream = !!log && log.upstream !== null;
  const effectiveHasPr =
    checks.view?.kind === 'pr'
      ? true
      : checks.view?.kind === 'no-pr'
        ? false
        : null;

  const mainAction = log
    ? sourceControlAction({
        hasUnstaged: unstaged.length > 0,
        hasStaged: staged.length > 0,
        canCommit,
        hasUpstream,
        ahead: log.upstream?.ahead ?? 0,
        behind: log.upstream?.behind ?? 0,
        isDefaultBranch: !!log.branch && log.branch === log.defaultBranch,
        hasPr: effectiveHasPr,
      })
    : null;

  const menuItems = mainAction
    ? sourceControlMenuItems({
        hasStaged: staged.length > 0,
        canCommit,
        hasUpstream,
        main: mainAction.kind,
      })
    : [];

  // Beside the app's own actions, never in place of one: a mod can't hold up a commit.
  const {snapshot: modUi} = useModUiContext();
  const modWorkspaceId = place?.workspaceId ?? project?.id;
  const modMenus = modUi.sourceControlMenus.filter(m =>
    isModEnabledForWorkspace(modUi, m.modId, modWorkspaceId),
  );

  const hasMenu = menuItems.length > 0 || modMenus.length > 0;
  const modMenuItems = modMenus.length > 0 && (
    <>
      {menuItems.length > 0 && <DropdownMenuSeparator />}
      <ModMenuItems
        items={modMenus}
        kind="source-control-menu"
        context={{
          threadId: threadId ?? undefined,
          workspaceId: modWorkspaceId,
          projectId: modWorkspaceId,
          branch: log?.branch ?? undefined,
        }}
        icons={false}
        Item={DropdownMenuItem}
      />
    </>
  );

  const runMainAction = async () => {
    switch (mainAction?.kind) {
      case 'stage-all':
        return void git.stage(unstaged.map(c => c.path));
      case 'commit':
        return commit();
      case 'publish':
      case 'push':
        return git.push();
      case 'pull':
        return git.pull();
      case 'sync':
        // A failed pull keeps its error; pushing anyway would only replace it with git's rejection.
        return git.pull().then(ok => (ok ? git.push() : undefined));
      case 'create-pr':
        return void setTab('pr');
      default:
        return undefined;
    }
  };

  const runMenuItem = async (
    item: 'commit' | 'commit-push' | 'push' | 'pull' | 'fetch',
  ) => {
    switch (item) {
      case 'commit':
        return commit();

      case 'commit-push':
        if (await git.commitStaged(message)) {
          telemetry.track('commit_created', {
            generated_message: generated,
            source: 'user',
          });

          setCommitDraft(checkoutKey, {text: '', generated: false});

          return git.push();
        }

        return undefined;
      case 'push':
        return git.push();
      case 'pull':
        return git.pull();
      case 'fetch':
        return fetchRemote();
    }
  };

  const local = place && !cloud ? place : null;
  const pl = place?.placement ?? 'local';

  const goTo = (name: string) => {
    if (project?.botId) return;
    const w = worktrees.find(x => x.name === name);
    if (place && w)
      void host
        .newThread(place.workspaceId, w.id)
        .catch(err => setActionNotice({error: ipcErrorMessage(err)}));
  };

  const switchBranch = async (branch: string, create?: boolean) => {
    if (!local) return;

    try {
      const result = await host.checkoutLocal(
        local.workspaceId,
        branch,
        pl,
        undefined,
        create,
      );

      setNote(result.warnings.join(' ') || null);
    } catch (err) {
      setNote(ipcErrorMessage(err));
    }

    await git.refresh();
  };

  const createBranch = async (branch: string) => {
    if (!local) return;

    try {
      const result = await host.checkoutLocal(
        local.workspaceId,
        branch,
        pl,
        undefined,
        true,
      );

      setNote(result.warnings.join(' ') || null);
    } catch (err) {
      throw new Error(ipcErrorMessage(err));
    }

    await git.refresh();
    await checks.reload();
  };

  /** Hands a git job to the agent, in a new thread in Local (or the bot's own conversation). */
  const askAgent = async (text: string) => {
    if (!local) return;

    try {
      if (!project?.botId) {
        await host.newThread(local.workspaceId, undefined, pl);
      }

      await host.sendMessage({text, attachments: []});
    } catch (err) {
      setActionNotice({error: ipcErrorMessage(err)});
    }
  };

  /** Runs a branch-level git action (merge/rebase) and refreshes both the panel and place status. */
  const runPlaceAction = async (
    fn: () => Promise<
      import('@n8n-werk/protocol/host-api/types').WorktreeResult
    >,
    options: {
      worktreeId?: string | null;
      inLocal?: boolean;
      again?: Notice['again'];
      placement?: import('@n8n-werk/protocol/host-api/types').Placement;
    },
  ) => {
    setActionBusy(true);

    try {
      const result = await fn();
      setActionNotice({
        result,
        worktreeId: options.worktreeId ?? null,
        inLocal: options.inLocal ?? false,
        again: options.again,
        placement: options.placement ?? pl,
      });
    } catch (err) {
      setActionNotice({error: ipcErrorMessage(err)});
    } finally {
      await Promise.all([git.refresh(), reloadPlaceStatus()]);
      log?.reload();
      setActionBusy(false);
    }
  };

  const panelWorktree =
    project && local?.worktreeId
      ? project.worktrees.find(w => w.id === local.worktreeId)
      : undefined;

  const defaultBranch =
    placeStatus?.defaultBranch ?? log?.defaultBranch ?? null;

  const currentPlaceStatus = panelWorktree
    ? placeStatus?.worktrees[panelWorktree.id]
    : placeStatus?.current;

  const currentBranch =
    log?.branch ??
    panelWorktree?.repos[0]?.branch ??
    placeStatus?.branch ??
    null;

  const isBusy = git.busy !== null || actionBusy || fetching;

  const openHereConflicts = useMemo(
    () =>
      onOpenConflicts && local
        ? () => onOpenConflicts({...local, placement: pl})
        : undefined,
    [onOpenConflicts, local, pl],
  );

  const panelActions: PlaceAction[] = useMemo(() => {
    if (!project || !local) return [];
    const onPull = () => void git.pull();
    const onPush = () => void git.push();
    const onFetch = () => void fetchRemote();

    if (panelWorktree) {
      const wtBranch = currentBranch ?? panelWorktree.name;
      const wtBase =
        panelWorktree.repos[0]?.baseBranch ?? log?.base ?? defaultBranch;

      const blocked =
        !!defaultBranch &&
        placeStatus?.branch !== defaultBranch &&
        !panelWorktree.problem &&
        panelWorktree.repos.some(r => r.branch === defaultBranch);

      return worktreeActions({
        project,
        worktree: panelWorktree,
        branch: wtBranch,
        base: wtBase,
        defaultBranch,
        busy: isBusy,
        ws: placeStatus?.worktrees[panelWorktree.id],
        run: (fn, opts) => runPlaceAction(fn, opts),
        blocked,
        placement: pl,
        hasUpstream,
        onPull,
        onPush,
        onFetch,
        onConflicts: openHereConflicts,
      });
    }

    const localBase =
      currentBranch && defaultBranch && currentBranch !== defaultBranch
        ? defaultBranch
        : null;

    const mergeBlocked = project.worktrees.some(
      w =>
        (w.placement ?? 'local') === pl &&
        !!defaultBranch &&
        currentBranch !== defaultBranch &&
        !w.problem &&
        w.repos.some(r => r.branch === defaultBranch),
    );

    return mainActions({
      project,
      placement: pl,
      status: placeStatus?.current,
      branch: currentBranch,
      base: localBase,
      busy: isBusy,
      run: (fn, opts) => runPlaceAction(fn, opts),
      mergeBlocked,
      hasUpstream,
      onPull,
      onPush,
      onFetch,
      onConflicts: openHereConflicts,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- action closures invoke latest handlers
  }, [
    project,
    local,
    currentBranch,
    panelWorktree,
    defaultBranch,
    placeStatus,
    isBusy,
    hasUpstream,
    pl,
    log?.base,
    openHereConflicts,
  ]);

  const discard = useCallback(
    async (paths: string[]) => {
      const what =
        paths.length === 1
          ? paths[0]?.split(/[\\/]/).at(-1)
          : `all ${paths.length} files`;

      if (!confirm(`Discard the changes in ${what}? This can't be undone.`))
        return;
      // The Changes list holds what isn't staged, so what's staged stays.
      const skipped = await gitDiscard(paths, 'unstaged');
      setNote(
        skipped?.length
          ? `${skipped.length === 1 ? 'One file was' : `${skipped.length} files were`} left as they are: other threads changed them too, or they're outside git.`
          : null,
      );
    },
    [gitDiscard, setNote],
  );

  const discardOne = useCallback(
    (path: string) => {
      void discard([path]);
    },
    [discard],
  );

  const stagedPathSet = useMemo(
    () => new Set(shownStaged.map(s => s.path)),
    [shownStaged],
  );

  const workingPathSet = useMemo(
    () => new Set(files.map(f => f.path)),
    [files],
  );

  const activeStagedMenuPath =
    stagedMenuPath && stagedPathSet.has(stagedMenuPath) ? stagedMenuPath : null;

  const activeWorkingMenuPath =
    workingMenuPath && workingPathSet.has(workingMenuPath)
      ? workingMenuPath
      : null;

  const stagedRows = useMemo(
    () => buildListRows(shownStaged, grouped),
    [shownStaged, grouped],
  );

  const workingRows = useMemo(
    () => buildListRows(files, grouped),
    [files, grouped],
  );

  const branchRows = useMemo(
    () => buildListRows(branchFiles, grouped),
    [branchFiles, grouped],
  );

  const rowHeight = grouped ? GROUPED_ROW_HEIGHT : FLAT_ROW_HEIGHT;
  const showDir = grouped ? 'none' : 'below';
  const busy = git.busy !== null;

  const renderWorkingListRow = useCallback(
    (row: ListRow<FileChange | UnstagedChange>) => {
      if (row.kind === 'folder') return <FolderRow dir={row.dir} />;
      const change = row.item;
      const {path} = change;
      const ours = 'hunks' in change;
      const status = ours ? statuses.get(path) : change.status;
      const diff = diffs.get(path);
      const stats = ours ? lineStats(change, diff) : change.lines;
      const binary = diff && !('error' in diff) && diff.binary;
      const lines = stats && !binary ? stats : undefined;
      const notes = notesByPath.get(path) ?? 0;
      const seen = viewed.has(path);

      return (
        <FileRow
          path={path}
          status={status}
          additions={lines?.additions}
          deletions={lines?.deletions}
          showLineCounts={showLineCounts}
          showDir={showDir}
          indented={grouped}
          seen={seen}
          notes={notes}
          tabId={fileTabId(path, 'unstaged')}
          onSelect={openUnstaged}
          onStage={cloud ? undefined : stageOne}
          onDiscard={discardOne}
          stageDisabled={busy}
          discardDisabled={!canDiscard}
        />
      );
    },
    [
      statuses,
      diffs,
      notesByPath,
      viewed,
      showLineCounts,
      showDir,
      grouped,
      openUnstaged,
      cloud,
      stageOne,
      discardOne,
      busy,
      canDiscard,
    ],
  );

  const renderStagedListRow = useCallback(
    (row: ListRow<StagedChange>) => {
      if (row.kind === 'folder') return <FolderRow dir={row.dir} />;
      const {path, status, partial, lines} = row.item;

      return (
        <FileRow
          path={path}
          status={status}
          additions={lines?.additions}
          deletions={lines?.deletions}
          showLineCounts={showLineCounts}
          showDir={showDir}
          indented={grouped}
          badge={partial ? 'partly' : undefined}
          badgeTitle="It has changes that aren't staged too"
          tabId={fileTabId(path, 'staged')}
          onSelect={openStaged}
          onUnstage={unstageOne}
          stageDisabled={busy}
        />
      );
    },
    [showLineCounts, showDir, grouped, openStaged, unstageOne, busy],
  );

  const renderBranchListRow = useCallback(
    (row: ListRow<BranchLog['files'][0]>) => {
      if (row.kind === 'folder') return <FolderRow dir={row.dir} />;
      const {path, status, lines} = row.item;

      return (
        <WithSplitMenu
          onOpen={() => openBranch(path)}
          onSplit={canSplit ? edge => openBranch(path, true, edge) : undefined}
        >
          <div className="h-full">
            <FileRow
              path={path}
              status={status}
              additions={lines?.additions}
              deletions={lines?.deletions}
              showLineCounts={showLineCounts}
              showDir={showDir}
              indented={grouped}
              tabId={fileTabId(path, 'branch', logBase)}
              onSelect={openBranch}
            />
          </div>
        </WithSplitMenu>
      );
    },
    [showLineCounts, showDir, grouped, openBranch, logBase, canSplit],
  );

  const tabs = [
    {
      id: 'changes' as const,
      label: 'Changes',
      count:
        changeCount > 0
          ? `${changeCount}`
          : log?.files.length
            ? `${log.files.length}`
            : undefined,
    },
    {
      id: 'commits' as const,
      label: 'Commits',
      count: log
        ? log.ahead > 0
          ? `↑${log.ahead}`
          : log.commits.length > 0
            ? `${log.commits.length}`
            : undefined
        : undefined,
    },
    {
      id: 'pr' as const,
      label: 'PR',
      badge: openPrThreads > 0 ? `${openPrThreads}` : undefined,
    },
  ];

  const mainLabel =
    mainAction?.kind === 'stage-all'
      ? `Stage all (${unstaged.length})`
      : mainAction?.kind === 'push' &&
          log &&
          log.upstream &&
          log.upstream.ahead > 0
        ? `Push ${log.upstream.ahead} ${log.upstream.ahead === 1 ? 'commit' : 'commits'}`
        : mainAction?.kind === 'sync' && log?.upstream
          ? `Sync · ↓${log.upstream.behind} ↑${log.upstream.ahead}`
          : mainAction?.label;

  const aheadBehind =
    log && (log.ahead > 0 || log.behind > 0) ? formatAheadBehind(log) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title="Source Control"
        actions={
          log && place ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <PanelAction
                    aria-label="Fetch from remote"
                    disabled={fetching}
                    onClick={() => void fetchRemote()}
                  />
                }
              >
                <RefreshCwIcon
                  size={13}
                  className={cn(fetching && 'animate-spin')}
                />
              </TooltipTrigger>
              <TooltipContent
                align="end"
                className="max-w-56 flex-col items-start gap-1 py-2"
              >
                <span>Fetch from remote</span>
                <span className="text-[11px] leading-3.5 font-normal text-muted-soft">
                  Checks remotes for new commits. Local branches and files stay
                  untouched.
                </span>
                <code className="mt-0.5 rounded-[3px] border border-hairline-soft bg-surface-card px-1.5 py-0.5 font-mono text-[10.5px] leading-3.5 font-normal text-muted-ink">
                  git fetch --all
                </code>
              </TooltipContent>
            </Tooltip>
          ) : undefined
        }
      >
        {log && (
          <>
            {/* Branch identity */}
            <div className="flex items-center gap-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {local && local.worktreeId === null ? (
                  <BranchPicker
                    workspaceId={local.workspaceId}
                    placement={pl}
                    current={log.branch}
                    dirty={dirty}
                    disabled={isBusy}
                    triggerTitle={log.branch ?? 'Detached HEAD'}
                    triggerClassName="-ml-1 flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-(--radius-xs) px-1 py-0.5 font-mono text-[12px] font-medium text-ink hover:bg-floor-hover data-popup-open:bg-floor-hover"
                    trigger={
                      <>
                        <GitBranchIcon
                          size={13}
                          className="shrink-0 text-muted-soft"
                        />
                        <span className="truncate">
                          {log.branch ?? 'Detached HEAD'}
                        </span>
                        <ChevronDownIcon
                          size={12}
                          className="shrink-0 text-muted-soft"
                        />
                      </>
                    }
                    onSwitch={(branch, create) =>
                      void switchBranch(branch, create)
                    }
                    onAgent={text => void askAgent(text)}
                    onWorktree={branch =>
                      void host
                        .createWorktree(local.workspaceId, {
                          existing: branch,
                          placement: pl,
                        })
                        .catch(err =>
                          setActionNotice({error: ipcErrorMessage(err)}),
                        )
                    }
                    onGoTo={goTo}
                    onNewWorktree={() =>
                      void host
                        .createWorktree(local.workspaceId, {placement: pl})
                        .catch(err =>
                          setActionNotice({error: ipcErrorMessage(err)}),
                        )
                    }
                    actions={panelActions}
                  />
                ) : panelWorktree && panelActions.length > 0 ? (
                  <PlaceActionsPicker
                    name={panelWorktree.name}
                    actions={panelActions}
                    triggerTitle={`Git actions for ${log.branch ?? panelWorktree.name}`}
                    triggerClassName="-ml-1 flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-(--radius-xs) px-1 py-0.5 font-mono text-[12px] font-medium text-ink hover:bg-floor-hover data-popup-open:bg-floor-hover"
                    trigger={
                      <>
                        <GitBranchIcon
                          size={13}
                          className="shrink-0 text-muted-soft"
                        />
                        <span className="truncate">
                          {log.branch ?? 'Detached HEAD'}
                        </span>
                        <ChevronDownIcon
                          size={12}
                          className="shrink-0 text-muted-soft"
                        />
                      </>
                    }
                  />
                ) : (
                  <span
                    className="flex min-w-0 items-center gap-1.5 px-1 py-0.5 font-mono text-[12px] font-medium text-ink"
                    title={log.branch ?? 'Detached HEAD'}
                  >
                    <GitBranchIcon
                      size={13}
                      className="shrink-0 text-muted-soft"
                    />
                    <span className="truncate">
                      {log.branch ?? 'Detached HEAD'}
                    </span>
                  </span>
                )}
              </div>
            </div>

            {/* Base branch on its own quiet line */}
            {log.base && log.base !== log.branch && (
              <div className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-soft">
                <span className="shrink-0">from</span>
                {place ? (
                  <CompareBase
                    workspaceId={place.workspaceId}
                    placement={pl}
                    log={log}
                    value={base}
                    onChange={setBase}
                  />
                ) : (
                  <span className="truncate font-mono" title={log.base}>
                    {log.base}
                  </span>
                )}
              </div>
            )}

            {/* Quiet status line: 5-block diff meter (LOC on hover) + ahead/behind */}
            {((log.lines &&
              (log.lines.additions > 0 || log.lines.deletions > 0)) ||
              log.ahead > 0 ||
              log.behind > 0) && (
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-soft">
                <div className="flex items-center gap-2">
                  {log.lines && (
                    <DiffMeter
                      additions={log.lines.additions}
                      deletions={log.lines.deletions}
                      showCounts={showLineCounts}
                      detail={
                        log.base
                          ? `Since ${log.base}, uncommitted included`
                          : undefined
                      }
                    />
                  )}
                </div>
                {aheadBehind && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="inline-flex items-center gap-2 py-0.5 font-mono tabular-nums" />
                      }
                    >
                      {log.ahead > 0 && (
                        <span aria-hidden="true" className="text-ink">
                          ↑{log.ahead}
                        </span>
                      )}
                      {log.behind > 0 && (
                        <span aria-hidden="true">↓{log.behind}</span>
                      )}
                      <span className="sr-only">{aheadBehind.summary}</span>
                    </TooltipTrigger>
                    <TooltipContent
                      align="end"
                      className="max-w-60 flex-col items-start gap-0.5 py-1.5"
                    >
                      <span>{aheadBehind.summary}</span>
                      {aheadBehind.detail && (
                        <span className="text-[11px] leading-3.5 font-normal text-muted-soft">
                          {aheadBehind.detail}
                        </span>
                      )}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
            )}
          </>
        )}

        {currentPlaceStatus && hasConflicts(currentPlaceStatus) && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-(--radius-sm) border border-attention-ring bg-surface px-2.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <GitMergeIcon size={13} className="shrink-0 text-attention-ink" />
              <span className="truncate text-[12px] font-medium text-ink">
                {currentPlaceStatus.conflicts > 0
                  ? `${currentPlaceStatus.conflicts} ${currentPlaceStatus.conflicts === 1 ? 'file has' : 'files have'} conflicts`
                  : 'Merge or rebase in progress'}
              </span>
            </div>
            {openHereConflicts && (
              <button
                type="button"
                onClick={openHereConflicts}
                className="shrink-0 cursor-pointer rounded-(--radius-xs) bg-ink px-2 py-0.5 text-[11.5px] font-medium text-surface transition-colors hover:bg-ink/85"
              >
                Resolve
              </button>
            )}
          </div>
        )}

        {git.error ? (
          <GitErrorCard
            error={git.error}
            running={running}
            onDismiss={git.clearError}
            onAskAgent={onAskAgent}
            className="mt-2"
          />
        ) : note ? (
          <p
            aria-live="polite"
            className="mt-2 px-1 type-caption text-muted-ink"
          >
            {note}
          </p>
        ) : null}

        {/* Unified commit composer (only when working tree has edits) */}
        {!cloud && hasChanges && (
          <div className="mt-2.5 rounded-(--radius-sm) bg-surface transition-shadow focus-within:ring-1 focus-within:ring-hairline">
            <textarea
              dir="auto"
              aria-label="Commit message"
              placeholder="Write a commit message…"
              rows={4}
              value={message}
              onChange={e =>
                setCommitDraft(checkoutKey, {text: e.target.value})
              }
              onKeyDown={e => {
                if (isShortcut('submit-field', e)) {
                  e.preventDefault();
                  if (canCommit) void commit();
                }
              }}
              className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-[12.5px] leading-[1.45] text-ink placeholder:text-muted-soft focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 px-2 pb-2">
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <button
                    type="button"
                    aria-label="Suggest commit message"
                    disabled={!threadId || staged.length === 0 || writing}
                    onClick={() => void writeMessage()}
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1.5 text-[11px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40"
                  >
                    {writing ? (
                      <LoaderIcon size={12} className="animate-spin" />
                    ) : (
                      <SparklesIcon size={12} />
                    )}
                    <span>Suggest</span>
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  {!threadId
                    ? 'Start a thread to suggest a commit message'
                    : staged.length === 0
                      ? 'Stage files to suggest a commit message'
                      : writing
                        ? 'Writing commit message…'
                        : 'Suggest commit message'}
                </TooltipContent>
              </Tooltip>

              {mainAction && (
                <div className="flex items-center">
                  <button
                    type="button"
                    disabled={mainAction.disabled || git.busy !== null}
                    title={
                      mainAction.kind === 'commit' && staged.length === 0
                        ? 'Stage files to commit them'
                        : mainAction.label
                    }
                    onClick={() => void runMainAction()}
                    className={cn(
                      'inline-flex h-6 cursor-pointer items-center px-2.5 text-[11.5px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40',
                      hasMenu
                        ? 'rounded-l-(--radius-xs)'
                        : 'rounded-(--radius-xs)',
                      canCommit
                        ? 'bg-ink text-surface hover:bg-ink/85'
                        : 'bg-floor-hover text-ink hover:bg-selected/25',
                    )}
                  >
                    {mainLabel}
                  </button>
                  {hasMenu && (
                    <DropdownMenu>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <DropdownMenuTrigger
                              render={
                                <button
                                  type="button"
                                  aria-label="More actions"
                                  disabled={git.busy !== null}
                                  className={cn(
                                    'inline-flex h-6 w-5.5 cursor-pointer items-center justify-center rounded-r-(--radius-xs) border-l transition-colors disabled:pointer-events-none disabled:opacity-40',
                                    canCommit
                                      ? 'border-surface/20 bg-ink text-surface hover:bg-ink/85'
                                      : 'border-hairline-soft bg-floor-hover text-muted-ink hover:bg-selected/25 hover:text-ink',
                                  )}
                                />
                              }
                            />
                          }
                        >
                          <ChevronDownIcon size={12} />
                        </TooltipTrigger>
                        <TooltipContent>More actions</TooltipContent>
                      </Tooltip>
                      <DropdownMenuContent align="end">
                        {menuItems.map(item => (
                          <DropdownMenuItem
                            key={item}
                            onClick={() => void runMenuItem(item)}
                          >
                            {MENU_LABEL[item]}
                          </DropdownMenuItem>
                        ))}
                        {modMenuItems}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Standalone primary action when working tree is clean (e.g. Push, Pull, Sync, Create PR) */}
        {!cloud && !hasChanges && mainAction && (
          <div className="mt-2.5 flex">
            <Button
              size="sm"
              className={cn(
                'h-8 flex-1 text-[12px] font-medium',
                hasMenu && 'rounded-r-none',
              )}
              disabled={mainAction.disabled || git.busy !== null}
              title={mainAction.label}
              onClick={() => void runMainAction()}
            >
              {mainLabel}
            </Button>
            {hasMenu && (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <Button
                            size="sm"
                            aria-label="More actions"
                            disabled={git.busy !== null}
                            className="h-8 w-7 rounded-l-none border-l border-canvas/20 px-0"
                          />
                        }
                      />
                    }
                  >
                    <ChevronDownIcon size={13} />
                  </TooltipTrigger>
                  <TooltipContent>More actions</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end">
                  {menuItems.map(item => (
                    <DropdownMenuItem
                      key={item}
                      onClick={() => void runMenuItem(item)}
                    >
                      {MENU_LABEL[item]}
                    </DropdownMenuItem>
                  ))}
                  {modMenuItems}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}

        {/* 3-way underline tabs */}
        <div
          ref={tabScroller}
          // A mouse wheel scrolls the tabs sideways.
          onWheel={e => {
            if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY;
          }}
          className="-mx-3 mt-2.5 flex items-center gap-3.5 overflow-x-auto px-3 [scrollbar-width:none]"
          role="tablist"
          tabIndex={-1}
          aria-label="Source control"
          onKeyDown={moveTabFocus}
        >
          {tabs.map(t => (
            <button
              key={t.id}
              type="button"
              role="tab"
              tabIndex={tab === t.id ? 0 : -1}
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={cn(
                'relative flex shrink-0 cursor-pointer items-center gap-1 pt-0.5 pb-2 text-[12px] font-medium whitespace-nowrap transition-colors focus-visible:outline-offset-[-2px]',
                tab === t.id ? 'text-ink' : 'text-muted-soft hover:text-ink',
              )}
            >
              <span>{t.label}</span>
              {t.id === 'pr' && prNumber !== null && (
                <PrTabStatus number={prNumber} view={checks.view} />
              )}
              {t.count && (
                <span className="font-mono text-[11px] tabular-nums opacity-70">
                  {t.count}
                </span>
              )}
              {t.badge && (
                <span className="rounded-full bg-surface px-1.5 py-[1px] font-mono text-[10px] text-ink tabular-nums">
                  {t.badge}
                </span>
              )}
              {tab === t.id && (
                <span className="absolute right-0 bottom-0 left-0 h-[2px] rounded-full bg-ink" />
              )}
            </button>
          ))}
        </div>
      </PanelHeader>

      {/* Single scrollable tab body */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        {tab === 'changes' && (
          <>
            <InlineFilterBar
              value={filter}
              onChange={setFilter}
              placeholder="Filter files…"
              right={
                <button
                  type="button"
                  onClick={() => setGrouped(g => !g)}
                  title={grouped ? 'Show flat list' : 'Group by folder'}
                  className={cn(
                    'flex h-7 cursor-pointer items-center gap-1 rounded-(--radius-sm) px-2 text-[11px] transition-colors',
                    grouped
                      ? 'bg-selected/15 text-ink'
                      : 'bg-surface text-muted-soft hover:bg-floor-hover hover:text-ink',
                  )}
                >
                  {grouped ? <FolderIcon size={12} /> : <ListIcon size={12} />}
                  <span>{grouped ? 'Tree' : 'Flat'}</span>
                </button>
              }
            />
            <div className="divide-y divide-hairline-soft">
              {shownStaged.length > 0 && (
                <section className="px-2.5 py-2.5">
                  <SectionHeading
                    title="Staged"
                    count={shownStaged.length}
                    collapsible
                    open={showStaged || !!query}
                    onToggle={() => setShowStaged(o => !o)}
                    right={
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <SidebarAction
                              className="-mr-1"
                              aria-label="Unstage all"
                              disabled={git.busy !== null}
                              onClick={() =>
                                void git.unstage(staged.map(s => s.path))
                              }
                            />
                          }
                        >
                          <MinusIcon size={13} />
                        </TooltipTrigger>
                        <TooltipContent>Unstage all</TooltipContent>
                      </Tooltip>
                    }
                  />
                  {(showStaged || !!query) && (
                    <ContextMenu
                      open={activeStagedMenuPath !== null}
                      onOpenChange={(open, details) => {
                        if (!open) {
                          setStagedMenuPath(null);

                          return;
                        }

                        const target = details.event?.target;
                        const path =
                          target instanceof Element
                            ? (target.closest<HTMLElement>('[data-file-path]')
                                ?.dataset.filePath ?? null)
                            : null;

                        if (path && stagedPathSet.has(path)) {
                          setStagedMenuPath(path);
                        }
                      }}
                    >
                      <ContextMenuTrigger
                        render={
                          <div
                            onContextMenuCapture={e => {
                              const path =
                                e.target instanceof Element
                                  ? (e.target.closest<HTMLElement>(
                                      '[data-file-path]',
                                    )?.dataset.filePath ?? null)
                                  : null;

                              if (!path || !stagedPathSet.has(path)) {
                                e.stopPropagation();
                              }
                            }}
                          >
                            <VirtualRows
                              rows={stagedRows}
                              rowHeight={rowHeight}
                              rowKey={listRowKey}
                              renderRow={renderStagedListRow}
                            />
                          </div>
                        }
                      />
                      <ContextMenuContent>
                        {activeStagedMenuPath && (
                          <FileRowMenu
                            path={activeStagedMenuPath}
                            staged
                            cloud={cloud}
                            busy={busy}
                            canDiscard={false}
                            onOpen={() => openStaged(activeStagedMenuPath)}
                            onSplit={
                              canSplit
                                ? edge =>
                                    openStaged(activeStagedMenuPath, true, edge)
                                : undefined
                            }
                            onStage={() => unstageOne(activeStagedMenuPath)}
                          />
                        )}
                      </ContextMenuContent>
                    </ContextMenu>
                  )}
                </section>
              )}

              {files.length > 0 && (
                <section className="px-2.5 py-2.5">
                  <SectionHeading
                    title="Working tree"
                    count={shownUnstaged.length}
                    collapsible
                    open={showWorking || !!query}
                    onToggle={() => setShowWorking(o => !o)}
                    right={
                      <div className="-mr-1 flex items-center gap-0.5">
                        {!cloud && unstaged.length > 0 && (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <SidebarAction
                                  aria-label="Stage all changes"
                                  disabled={git.busy !== null}
                                  onClick={() =>
                                    void git.stage(unstaged.map(c => c.path))
                                  }
                                />
                              }
                            >
                              <PlusIcon size={13} />
                            </TooltipTrigger>
                            <TooltipContent>Stage all changes</TooltipContent>
                          </Tooltip>
                        )}
                        {canDiscard && unstaged.length > 0 && (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <SidebarAction
                                  aria-label="Discard all changes"
                                  onClick={() =>
                                    void discard(unstaged.map(c => c.path))
                                  }
                                />
                              }
                            >
                              <Undo2Icon size={13} />
                            </TooltipTrigger>
                            <TooltipContent>Discard all changes</TooltipContent>
                          </Tooltip>
                        )}
                        {threadId && (
                          <button
                            type="button"
                            onClick={onViewAll}
                            className="inline-flex h-6 cursor-pointer items-center rounded-(--radius-xs) px-1.5 text-[11px] font-medium whitespace-nowrap text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                          >
                            View all
                          </button>
                        )}
                      </div>
                    }
                  />
                  {(showWorking || !!query) && (
                    <ContextMenu
                      open={activeWorkingMenuPath !== null}
                      onOpenChange={(open, details) => {
                        if (!open) {
                          setWorkingMenuPath(null);

                          return;
                        }

                        const target = details.event?.target;
                        const path =
                          target instanceof Element
                            ? (target.closest<HTMLElement>('[data-file-path]')
                                ?.dataset.filePath ?? null)
                            : null;

                        if (path && workingPathSet.has(path)) {
                          setWorkingMenuPath(path);
                        }
                      }}
                    >
                      <ContextMenuTrigger
                        render={
                          <div
                            onContextMenuCapture={e => {
                              const path =
                                e.target instanceof Element
                                  ? (e.target.closest<HTMLElement>(
                                      '[data-file-path]',
                                    )?.dataset.filePath ?? null)
                                  : null;

                              if (!path || !workingPathSet.has(path)) {
                                e.stopPropagation();
                              }
                            }}
                          >
                            <VirtualRows
                              rows={workingRows}
                              rowHeight={rowHeight}
                              rowKey={listRowKey}
                              renderRow={renderWorkingListRow}
                            />
                          </div>
                        }
                      />
                      <ContextMenuContent>
                        {activeWorkingMenuPath && (
                          <FileRowMenu
                            path={activeWorkingMenuPath}
                            staged={false}
                            cloud={cloud}
                            busy={busy}
                            canDiscard={canDiscard}
                            onOpen={() => openUnstaged(activeWorkingMenuPath)}
                            onSplit={
                              canSplit
                                ? edge =>
                                    openUnstaged(
                                      activeWorkingMenuPath,
                                      true,
                                      edge,
                                    )
                                : undefined
                            }
                            onStage={() => stageOne(activeWorkingMenuPath)}
                            onDiscard={() => discardOne(activeWorkingMenuPath)}
                          />
                        )}
                      </ContextMenuContent>
                    </ContextMenu>
                  )}
                </section>
              )}

              {branchFiles.length > 0 && (
                <section className="px-2.5 py-2.5">
                  <SectionHeading
                    title="Changed on branch"
                    count={branchFiles.length}
                    collapsible
                    open={showBranch || !!query}
                    onToggle={() => setShowBranch(o => !o)}
                    countTitle={
                      query
                        ? undefined
                        : `${branchFiles.length} ${branchFiles.length === 1 ? 'file' : 'files'} changed vs ${log?.base}`
                    }
                    right={
                      onReviewBranch ? (
                        <button
                          type="button"
                          onClick={() => onReviewBranch(base)}
                          className="-mr-1 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1 text-[11px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                        >
                          <SparklesIcon
                            size={11}
                            className="shrink-0 opacity-80"
                          />
                          Review
                        </button>
                      ) : !files.length && threadId && staged.length > 0 ? (
                        <button
                          type="button"
                          onClick={onViewAll}
                          className="-mr-1.5 inline-flex h-6 cursor-pointer items-center rounded-(--radius-xs) px-1.5 text-[11px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                        >
                          View all
                        </button>
                      ) : undefined
                    }
                  />
                  {(showBranch || !!query) && (
                    <VirtualRows
                      rows={branchRows}
                      rowHeight={rowHeight}
                      rowKey={listRowKey}
                      renderRow={renderBranchListRow}
                    />
                  )}
                </section>
              )}

              {shownStaged.length === 0 &&
                files.length === 0 &&
                branchFiles.length === 0 && (
                  <PanelEmpty
                    title={
                      query
                        ? `No files matching "${filter.trim()}"`
                        : 'No changes yet'
                    }
                  >
                    {!query &&
                      'Files you or the agent edit in this checkout show up here.'}
                  </PanelEmpty>
                )}
            </div>
          </>
        )}

        {tab === 'commits' && (
          <>
            <InlineFilterBar
              value={filter}
              onChange={setFilter}
              placeholder="Search commits or hash…"
            />
            {log ? (
              <CommitTimeline
                log={log}
                query={query}
                showUnpushed={showUnpushed}
                onToggleUnpushed={() => setShowUnpushed(o => !o)}
                showOrigin={showOrigin}
                onToggleOrigin={() => setShowOrigin(o => !o)}
                onRefresh={log.reload}
              />
            ) : (
              <PanelEmpty title="No commits yet" />
            )}
          </>
        )}

        {tab === 'pr' && (
          <SourceControlPrTab
            place={place}
            threadId={threadId}
            checks={checks}
            branchPr={branchPr}
            onReviewBranch={
              onReviewBranch && branchFiles.length > 0
                ? () => onReviewBranch(base)
                : undefined
            }
            branch={log?.branch ?? log?.defaultBranch ?? null}
            headCommit={log?.commits[0]?.hash ?? null}
            adopted={Boolean(
              place?.worktreeId &&
              project?.worktrees.find(w => w.id === place.worktreeId)?.adopted,
            )}
            defaultBase={
              // A saved base that no longer exists can't take a pull request.
              (log && log.base !== base ? null : base) ??
              log?.base?.replace(/^origin\//, '') ??
              log?.defaultBranch ??
              ''
            }
            basePicker={
              place && log ? (
                <CompareBase
                  variant="field"
                  workspaceId={place.workspaceId}
                  placement={pl}
                  log={log}
                  value={base}
                  onChange={setBase}
                />
              ) : undefined
            }
            uncommittedCount={changeCount}
            dirtyFiles={[
              ...new Set([
                ...staged.map(f => f.path),
                ...files.map(f => f.path),
              ]),
            ]}
            aheadCount={log?.upstream?.ahead ?? log?.ahead ?? 0}
            onCreateBranch={
              local && local.worktreeId === null ? createBranch : undefined
            }
            onAskAgent={onAskAgent}
          />
        )}
      </div>

      {actionNotice && (
        <GitNotice
          notice={actionNotice}
          onDismiss={gone => setActionNotice(n => (n === gone ? null : n))}
          onResolveManually={
            onOpenConflicts && local
              ? () =>
                  onOpenConflicts({
                    workspaceId: local.workspaceId,
                    worktreeId: actionNotice.inLocal
                      ? null
                      : (actionNotice.worktreeId ?? local.worktreeId),
                    placement: actionNotice.placement ?? pl,
                  })
              : undefined
          }
          onFix={
            actionNotice.result?.blocked && actionNotice.again
              ? () => {
                  const blocked = actionNotice.result?.blocked;
                  const again = actionNotice.again;
                  if (!blocked || !again) return;
                  void runPlaceAction(() => again.run(blocked), {
                    worktreeId: actionNotice.worktreeId,
                    inLocal: actionNotice.inLocal,
                    again,
                    placement: actionNotice.placement,
                  });
                }
              : undefined
          }
        />
      )}
    </div>
  );
});

/** Headline and remote-sync detail for the ahead/behind counter tooltip. */
function formatAheadBehind(log: BranchLog): {
  summary: string;
  detail: string | null;
} {
  let summary: string;

  if (log.ahead > 0 && log.behind > 0) {
    summary = `${log.ahead} ahead, ${log.behind} behind${log.base ? ` ${log.base}` : ''}`;
  } else if (log.ahead > 0) {
    const noun = log.ahead === 1 ? 'commit' : 'commits';
    summary = `${log.ahead} ${noun} ahead${log.base ? ` of ${log.base}` : ''}`;
  } else {
    const noun = log.behind === 1 ? 'commit' : 'commits';
    summary = `${log.behind} ${noun} behind${log.base ? ` ${log.base}` : ''}`;
  }

  let detail: string | null = null;

  if (log.upstream === null) {
    detail = 'Not published to a remote yet';
  } else if (log.upstream.ahead === 0 && log.upstream.behind === 0) {
    detail = 'Up to date with remote';
  } else if (
    log.upstream.ahead === log.ahead &&
    log.upstream.behind === log.behind
  ) {
    if (log.upstream.ahead > 0 && log.upstream.behind > 0) {
      detail = 'Diverged from remote. Sync to reconcile';
    } else if (log.upstream.ahead > 0) {
      detail = 'Not yet pushed to remote';
    } else {
      detail = 'Remote has newer commits to pull';
    }
  } else {
    const parts: string[] = [];

    if (log.upstream.ahead > 0) parts.push(`${log.upstream.ahead} to push`);
    if (log.upstream.behind > 0) parts.push(`${log.upstream.behind} to pull`);
    detail = `Remote: ${parts.join(', ')}`;
  }

  return {summary, detail};
}

function InlineFilterBar({
  value,
  onChange,
  placeholder,
  right,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  right?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 px-3 py-2">
      <div className="relative flex-1">
        <SearchIcon
          size={12}
          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
        />
        <input
          type="text"
          aria-label={placeholder}
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={placeholder}
          className="h-7 w-full rounded-(--radius-sm) bg-surface pr-7 pl-7 text-[12px] text-ink placeholder:text-muted-soft focus:ring-1 focus:ring-hairline focus:outline-none"
        />
        {value && (
          <button
            type="button"
            aria-label="Clear filter"
            onClick={() => onChange('')}
            className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-muted-soft hover:text-ink"
          >
            <XIcon size={12} />
          </button>
        )}
      </div>
      {right}
    </div>
  );
}

const FolderRow = memo(function FolderRow({dir}: {dir: string}) {
  const slash = dir.lastIndexOf('/');
  const parent = slash >= 0 ? dir.slice(0, slash) : '';
  const leaf = slash >= 0 ? dir.slice(slash + 1) : dir;

  return (
    <div
      onContextMenu={e => e.stopPropagation()}
      title={dir}
      className="flex h-full items-center gap-1.5 px-2 pt-0.5 text-[11px]"
    >
      <FileThemeIcon
        name={dir}
        dir
        size={12}
        fallback={
          <FolderIcon
            size={12}
            className="shrink-0 text-muted-soft opacity-75"
          />
        }
      />
      <span className="flex min-w-0 items-baseline">
        {parent && (
          <>
            <span className="min-w-0 truncate text-muted-soft opacity-60">
              {parent}
            </span>
            <span className="shrink-0 text-muted-soft opacity-60">/</span>
          </>
        )}
        <span className="shrink-0 font-medium text-muted-ink">{leaf}</span>
      </span>
    </div>
  );
});

const FileRow = memo(function FileRow({
  tabId,
  path,
  status,
  additions,
  deletions,
  showLineCounts = false,
  showDir = 'below',
  indented = false,
  seen,
  notes = 0,
  badge,
  badgeTitle,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
  stageDisabled = false,
  discardDisabled = false,
}: {
  path: string;
  tabId: string;
  status: FileStatus | undefined;
  additions?: number;
  deletions?: number;
  showLineCounts?: boolean;
  showDir?: 'below' | 'none';
  indented?: boolean;
  seen?: boolean;
  notes?: number;
  badge?: string;
  badgeTitle?: string;
  onSelect: (
    path: string,
    newTab?: boolean,
    split?: Edge,
    pane?: string,
  ) => void;
  onStage?: (path: string) => void;
  onUnstage?: (path: string) => void;
  onDiscard?: (path: string) => void;
  stageDisabled?: boolean;
  discardDisabled?: boolean;
}) {
  const {name, dir} = splitPath(path);
  const drag = usePaneDrag();
  // Virtualization can remove the source button before it receives dragend.
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelDrag.current?.(), [tabId]);
  const hasActions = Boolean(onStage || onUnstage || onDiscard);

  return (
    <div
      title={path}
      data-file-path={path}
      className={cn(
        'group/file @container/file relative flex h-full items-center gap-2 rounded-(--radius-sm) transition-colors hover:bg-floor-hover',
        indented
          ? 'pr-2 pl-[26px] before:pointer-events-none before:absolute before:top-0 before:bottom-0 before:left-[13.5px] before:w-px before:bg-hairline before:content-[""]'
          : 'px-2',
      )}
    >
      <button
        type="button"
        draggable={Boolean(drag)}
        onDragStart={e => {
          cancelDrag.current = drag?.start(
            {id: tabId, open: (pane, edge) => onSelect(path, true, edge, pane)},
            e,
          );
        }}
        onDragEnd={() => cancelDrag.current?.()}
        onPointerEnter={preloadDiffViewer}
        onClick={e => onSelect(path, e.metaKey || e.ctrlKey)}
        onContextMenu={e => {
          if (!e.ctrlKey) return;
          e.preventDefault();
          onSelect(path, true);
        }}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        <StatusIcon status={status} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <FileThemeIcon name={name} size={14} fallback={null} />
            <span
              className={cn(
                'truncate text-[13px] leading-tight font-medium',
                seen ? 'text-muted-ink' : 'text-ink',
              )}
            >
              {name}
            </span>
            {seen && (
              <CheckIcon
                size={13}
                aria-label="Viewed"
                className="shrink-0 text-success-ink"
              />
            )}
            {badge && (
              <span
                title={badgeTitle}
                className="shrink-0 type-caption text-muted-ink"
              >
                {badge}
              </span>
            )}
          </div>
          {showDir === 'below' && dir && (
            <div className="truncate text-[11px] leading-tight text-muted-soft">
              {dir}
            </div>
          )}
        </div>
      </button>
      {notes > 0 && (
        <span
          title={`${notes} review comment${notes === 1 ? '' : 's'}`}
          className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-muted-ink"
        >
          <MessageSquareIcon size={11} />
          {notes}
        </span>
      )}
      {hasActions && (
        <div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 rounded-(--radius-xs) bg-floor-hover pl-1 opacity-0 transition-opacity group-focus-within/file:pointer-events-auto group-focus-within/file:opacity-100 group-hover/file:pointer-events-auto group-hover/file:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:static [@media(hover:none)]:translate-y-0 [@media(hover:none)]:bg-transparent [@media(hover:none)]:opacity-100">
          {onStage && (
            <SidebarAction
              title="Stage"
              aria-label={`Stage ${path}`}
              disabled={stageDisabled}
              onClick={e => {
                e.stopPropagation();
                onStage(path);
              }}
            >
              <PlusIcon size={13} />
            </SidebarAction>
          )}
          {onUnstage && (
            <SidebarAction
              title="Unstage"
              aria-label={`Unstage ${path}`}
              disabled={stageDisabled}
              onClick={e => {
                e.stopPropagation();
                onUnstage(path);
              }}
            >
              <MinusIcon size={13} />
            </SidebarAction>
          )}
          {onDiscard && (
            <SidebarAction
              title="Discard changes"
              aria-label={`Discard changes in ${path}`}
              disabled={discardDisabled}
              onClick={e => {
                e.stopPropagation();
                onDiscard(path);
              }}
            >
              <Undo2Icon size={13} />
            </SidebarAction>
          )}
        </div>
      )}
      {additions !== undefined && deletions !== undefined && (
        <span
          className={cn(
            'shrink-0 transition-opacity',
            hasActions &&
              'group-focus-within/file:opacity-0 group-hover/file:opacity-0 [@media(hover:none)]:opacity-100!',
          )}
        >
          <DiffMeter
            additions={additions}
            deletions={deletions}
            nativeTooltip
            showCounts={showLineCounts}
            countsClassName="hidden @[300px]/file:inline"
          />
        </span>
      )}
    </div>
  );
});

/** A file row's right-click menu: open and copy its path, reveal it, and the same stage/unstage and discard the row offers. */
function FileRowMenu({
  path,
  staged,
  cloud,
  busy,
  canDiscard,
  onOpen,
  onSplit,
  onStage,
  onDiscard,
}: {
  path: string;
  staged: boolean;
  cloud: boolean;
  busy: boolean;
  canDiscard: boolean;
  onOpen: () => void;
  onSplit?: (edge: Edge) => void;
  onStage: () => void;
  onDiscard?: () => void;
}) {
  return (
    <>
      <DropdownMenuItem onClick={onOpen}>Open</DropdownMenuItem>
      {onSplit && <SplitContextSubmenu onSplit={onSplit} />}
      <DropdownMenuItem onClick={() => void copyPath(path)}>
        Copy path
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => copyRelativePath(path)}>
        Copy relative path
      </DropdownMenuItem>
      {!!localHost() && (
        <DropdownMenuItem
          onClick={() =>
            void localHost()
              ?.openFile(path, 'reveal')
              .catch(() => undefined)
          }
        >
          Reveal in Finder
        </DropdownMenuItem>
      )}
      {!cloud && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onClick={onStage}>
            {staged ? 'Unstage' : 'Stage'}
          </DropdownMenuItem>
          {onDiscard && (
            <DropdownMenuItem disabled={!canDiscard} onClick={onDiscard}>
              Discard changes
            </DropdownMenuItem>
          )}
        </>
      )}
    </>
  );
}

function StatusIcon({status}: {status: FileStatus | undefined}) {
  const {icon: Icon, label, className} = STATUS[status ?? 'modified'];

  return (
    <Icon
      size={14}
      strokeWidth={1.6}
      aria-label={status ? label : undefined}
      className={cn('shrink-0', className)}
    />
  );
}
