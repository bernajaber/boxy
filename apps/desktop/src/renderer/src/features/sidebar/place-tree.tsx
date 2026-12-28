import type {CreateWorktreeInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchPr,
  GitJob,
  Placement,
  Workspace,
  RepoBranchStatus,
  ThreadSummary,
  Worktree,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {
  ChevronRightIcon,
  CloudIcon,
  EyeOffIcon,
  FolderGit2Icon,
  GitBranchIcon,
  InfoIcon,
} from 'lucide-react';
import {type ReactNode, useContext, useState} from 'react';

import {
  ChevronDownIcon,
  MoreIcon,
  SpinnerIcon,
  TrashIcon,
} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  groupWorktreesByIssue,
  stripCommonPrefix,
} from '@/features/issues/group-by-issue';
import {linkedTaskKey} from '@/features/issues/issue-link';
import {IssueLinkDialog} from '@/features/issues/issue-link-dialog';
import {IssueChip, TaskChip} from '@/features/issues/linear';
import {WorkspaceIssuesContext} from '@/features/issues/use-project-issues';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {pageSlice} from '@/lib/page-slice';
import {latestThreadIn} from '@/lib/places';
import {relativeTime} from '@/lib/relative-time';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {type Activity, ActivityLine} from './activity-line';
import {BranchPicker} from './branch-picker';
import {IssueHeading} from './issue-heading';
import {MoreFewer} from './more-fewer';
import {NeedMark} from './need-mark';

/** How many worktrees show per page in active and closed lists before expanding with MoreFewer. */
const WORKTREE_PAGE = 25;
import {mainActions, worktreeActions} from './place-actions';
import {PlaceActionsPicker} from './place-actions-picker';
import {folderFoldScope, usePlaceFolds} from './place-folds';
import {
  BRANCH_LINE,
  type WorktreeFinished,
  branchesOf,
  displayPath,
  repoLine,
  repoName,
  worktreeFinished,
} from './place-format';
import {PlaceGroup} from './place-group';
import {PlaceHeader} from './place-header';
import {PrMark} from './pr-mark';
import {ProjectDrag} from './project-drag';
import {
  emptyLast,
  mainRepoView,
  reposOpenKey,
  showMainPlaceHeader,
} from './project-places';
import {
  SidebarAction,
  SidebarFold,
  SidebarFoldRow,
  SidebarMeta,
} from './sidebar-parts';
import type {GitActions} from './use-git-actions';
import {useMainDraft} from './use-main-draft';
import {useProjectSort} from './use-project-sort';
import {mainMenu, worktreeMenu} from './worktree-menu';

/** What a place's row shows of its threads, and the git changes running or waiting there. */
interface PlaceProps {
  active: boolean;
  onOpenThread?: () => void;
  threads: ThreadSummary[];
  /** The git change running there, started from the sidebar. */
  activity: Activity | null;
  jobs: GitJob[];
}

/** What a project's places share, whichever machine they're on. */
export interface PlaceShared {
  /** Git operations still need every checkout, even when only one group is drawn. */
  project: Workspace;
  visibleWorktrees: Workspace['worktrees'];
  groupId: string;
  /** The project's threads, as the sidebar lists them. */
  threads: ThreadSummary[];
  /** The open thread, lit in its place's list. */
  activeThreadId: string | null;
  /** The place whose new thread page is open, its draft lit: 'local', 'cloud' or a worktree's id. */
  draftPlace: string | null;
  /** The thread the open new thread page drafts a sub-thread of, if it does. */
  draftParentId?: string | null;
  onOpenThread?: () => void;
  /** Starts a thread of the project's own, with no worktree. */
  onNewThread?: () => void;
  git: GitActions;
  /** A place's row props, by its key: 'local', 'cloud' or a worktree's id. */
  placeOf: (key: string, own: ThreadSummary[]) => PlaceProps;
  /** Opens the conflicts page for a main checkout (null) or a worktree, when the app offers one. */
  openConflicts?: (worktreeId: string | null, placement?: Placement) => void;
  /** Opens the in-app PR diff viewer for a worktree's pull request. */
  openPr?: (
    worktreeId: string,
    pr: BranchPr,
    branch: string,
    placement?: Placement,
  ) => void;
  onNewWorktree: (placement: Placement) => void;
  /** The worktrees being made. */
  creating: Creating[];
  /** The worktrees being removed. */
  removing: Removing[];
  /** Makes a worktree behind the scenes, with its row and a notice saying so. */
  onCreateWorktree: (input: CreateWorktreeInput) => void;
  /** Removes a worktree behind the scenes, with its row and a notice saying so. */
  onRemoveWorktree: (
    worktreeId: string,
    placement: Placement,
    force: boolean,
  ) => void;
  /** Worktrees on this computer git knows but the sidebar doesn't have, under this computer's places; 0 hides the line. */
  outsideCount?: number;
  /** Opens the picker that adds them. */
  onImportWorktrees?: () => void;
  /** Tracked worktrees hidden from the sidebar on this placement; 0 hides the line. */
  hiddenCount?: number;
  /** Opens Manage worktrees on the Hidden tab. */
  onManageHidden?: () => void;
  /** Hides a worktree from the sidebar without deleting it from disk. */
  onHideWorktree?: (worktreeId: string) => void;
}

/** A worktree being made: what its row shows until it lands. */
export interface Creating {
  groupId: string;
  placement: Placement;
  name: string;
  /** Its branch, when known. */
  branch: string | null;
  /** The branch a new one is cut from. */
  from: string | null;
  /** When it started: a worktree made since, by its name, is this one, so the stand-in steps aside for it. */
  since: number;
  /** Its place in line among worktrees being made or removed on the machine. */
  turn: number;
}

/** A worktree being removed. */
export interface Removing {
  worktreeId: string;
  placement: Placement;
  /** Its place in line among worktrees being made or removed on the machine. */
  turn: number;
}

/** Whether a worktree operation waits for an earlier one on the same machine: the host does one at a time. */
function waits(
  shared: PlaceShared,
  placement: Placement,
  turn: number,
): boolean {
  return [...shared.creating, ...shared.removing].some(
    o => o.placement === placement && o.turn < turn,
  );
}

/**
 * A main checkout and its worktrees: Local's on this computer, or Cloud's on the project's machine. Cloud mirrors
 * Local, so both are drawn by the same code; only the machine (and what only a folder here can do) differs.
 */
export function PlaceTree({
  shared,
  placement: pl,
  status,
  prs = {},
  folder,
  cloudItems,
  renaming,
  onRenaming,
  group,
  listed,
  hideClosedSection,
}: {
  shared: PlaceShared;
  placement: Placement;
  status: WorktreeStatus | null;
  /** Pull requests for worktree branches, by worktree id. */
  prs?: Record<string, BranchPr | null>;
  /** The project's first folder: Local's path, where its terminal opens. */
  folder: string | null;
  /** Cloud's own menu items. */
  cloudItems: ReactNode;
  /** The worktree whose name is being edited in place. */
  renaming: string | null;
  onRenaming: (worktreeId: string | null) => void;
  /**
   * Drawn as one group of the list grouped by issue status, for that group's worktrees and threads: 'no-issue' (the
   * main checkout's own group), 'no-issue-folded' (folded, it keeps only what's open, like a status group) or
   * 'status'. A status group shows the main checkout only for its linked threads, without its draft, highlight or git
   * activity (No issue shows those, once), and leaves new
   * and outside worktrees to No issue. None reorders worktrees by dragging: each group holds only some of them.
   */
  group?: 'no-issue' | 'no-issue-folded' | 'status';
  /**
   * The worktrees drawn, by id, when only some are (a group of the list grouped by status). The rest still count for
   * the main checkout: what blocks a merge, and the worktrees its branch picker goes to.
   */
  listed?: ReadonlySet<string>;
  /** Keep finished worktrees inline instead of splitting out a nested Closed section (when the caller already groups by PR state). */
  hideClosedSection?: boolean;
}): ReactNode {
  const {project, threads, git, placeOf, openConflicts, openPr} = shared;
  /** Drawn as part of a status group, or a folded No issue: only some places, no new or outside worktrees. */
  const inStatus = group === 'status' || group === 'no-issue-folded';
  /** The main checkout's own group, where its draft, highlight and git activity show. */
  const isDefault = shared.groupId === 'default';
  const ownsMain = isDefault && group !== 'status';
  const boardOn = useFeatureFlag('board');
  const projectsOn = useFeatureFlag('projects');
  const issues = useContext(WorkspaceIssuesContext);
  const dragProject = useContext(ProjectDrag);
  const [swapId, setSwapId] = useState<string | null>(null);
  const [linkingWorktree, setLinkingWorktree] = useState<{
    threadId: string;
    current: string | null;
  } | null>(null);

  const [folds, setFolded] = usePlaceFolds(project.id);
  const foldScope = folderFoldScope(pl, shared.groupId);
  // Without project folders, finished work moves to a Closed section, folded to its one line until opened. Folders
  // keep it in place: there a merge changes only the icon.
  const separatesClosed = !projectsOn && !inStatus && !hideClosedSection;
  const finishedKey = `${pl}:closed-open`;
  const finishedOpen = folds.has(finishedKey);

  const {busy, run} = git;
  const main = pl === 'cloud' ? 'Cloud' : 'Local';
  const defaultBranch = status?.defaultBranch ?? null;
  const localBranch = status?.branch ?? null;
  /** What Local updates from and merges into: the default branch, unless Local is on it. */
  const localBase =
    localBranch && defaultBranch && localBranch !== defaultBranch
      ? defaultBranch
      : null;

  /**
   * A worktree holding the default branch while Local is on another one. Older versions of the app left projects like
   * this; git won't check a branch out twice, so Local can't switch to the default branch or merge into it until the
   * two trade branches.
   */
  const worktrees = project.worktrees.filter(
    w => (w.placement ?? 'local') === pl,
  );

  const stuck = (w: Worktree) =>
    !!defaultBranch &&
    localBranch !== defaultBranch &&
    !w.problem &&
    w.repos.some(r => r.branch === defaultBranch);

  const localNewThread = () => void host.newThread(project.id, undefined, pl);
  const mainThreads = threads.filter(
    t => t.worktreeId === null && t.placement === pl,
  );

  /** Local's git actions, in its branch picker (or their own picker when its repositories are on different branches). */
  const localActions = mainActions({
    project,
    placement: pl,
    status: status?.current,
    branch: localBranch,
    base: localBase,
    busy,
    run,
    mergeBlocked: worktrees.some(stuck),
    onPull: branch => void git.pullLocal(branch, pl),
    onPush: branch => void git.pushPlace(null, branch, pl),
    onFetch: () => void git.fetchAll(pl, pl),
    onConflicts: openConflicts && (() => openConflicts(null, pl)),
  });

  const hasGit = status?.git === true;
  const repos = status?.current.repos ?? [];
  const reposKey = reposOpenKey(pl);
  const reposOpen = folds.has(reposKey);
  const {split, canToggleRepos, showRepos, showRepoTooltip} = mainRepoView(
    hasGit,
    repos,
    reposOpen,
  );

  /** Local's branch picker: for one repository when listed individually, else for all of them. */
  const picker = (repo?: RepoBranchStatus, icon?: ReactNode) => (
    <BranchPicker
      key={repo?.name ?? ''}
      icon={icon}
      triggerTitle={repo ? repoLine(repo) : undefined}
      workspaceId={project.id}
      placement={pl}
      repo={repo?.name}
      current={repo ? repo.branch : localBranch}
      repoCount={repo ? 1 : Math.max(repos.length, 1)}
      dirty={repo ? repo.dirty : (status?.current.dirty ?? 0)}
      disabled={busy}
      onSwitch={(branch, create) =>
        void git.switchLocal(pl, branch, repo?.name, create)
      }
      onAgent={text => void git.askAgentHere(pl, text)}
      onWorktree={branch =>
        shared.onCreateWorktree({existing: branch, placement: pl})
      }
      onGoTo={name => {
        const w = worktrees.find(x => x.name === name);
        if (w) void git.goTo(w.id);
      }}
      onNewWorktree={() => shared.onNewWorktree(pl)}
      // Pulling, updating and merging act on every repository at once, so only the picker for all of them offers them.
      actions={repo ? undefined : localActions}
    />
  );

  // Worktrees being made stand where they will appear, last, until they're in the list.
  const pendingCreating = shared.creating.filter(
    c =>
      !inStatus &&
      c.groupId === shared.groupId &&
      c.placement === pl &&
      !worktrees.some(w => w.createdAt >= c.since && w.name === c.name),
  );

  // Show the main checkout header only when git or worktrees exist on this placement; non-git status groups list threads directly.
  const showMainHeader = showMainPlaceHeader(
    status,
    worktrees.length,
    pendingCreating.length,
  );

  const mainDrafting = group !== 'status' && shared.draftPlace === pl;
  const hasMainDraft = useMainDraft(shared, pl);
  // Elsewhere the main checkout's row only holds threads linked to the group's issue status; No issue shows the rest.
  // A named project's Threads row lights for its own draft, and leaves the checkout's git activity to Default.
  const mainPlace = ownsMain
    ? placeOf(pl, mainThreads)
    : {
        ...placeOf(pl, mainThreads),
        active: mainDrafting,
        activity: null,
        jobs: [],
      };

  const localGroup = (
    <PlaceGroup
      key={pl}
      project={project}
      place={pl}
      threads={mainThreads}
      activeThreadId={shared.activeThreadId}
      drafting={mainDrafting}
      draftParentId={shared.draftParentId ?? null}
      onOpenThread={shared.onOpenThread}
      header={
        isDefault && showMainHeader
          ? fold => (
              <PlaceHeader
                fold={fold}
                kind={pl}
                name={main}
                // One branch for all repositories: the branch stands in for the name, like a worktree's, and the row's icon
                // opens its picker, so a click on the name goes to the place as it does on a worktree's row.
                title={
                  !hasGit || split
                    ? undefined
                    : (localBranch ?? 'detached HEAD')
                }
                trailing={
                  canToggleRepos ? (
                    <button
                      type="button"
                      data-repos-toggle
                      aria-expanded={reposOpen}
                      aria-label={
                        reposOpen
                          ? `Hide ${repos.length} repositories`
                          : `Show ${repos.length} repositories`
                      }
                      title={
                        reposOpen
                          ? `Hide ${repos.length} repositories`
                          : `Show ${repos.length} repositories`
                      }
                      onClick={() => setFolded(reposKey, !reposOpen)}
                      className={cn(
                        'flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded-(--radius-xs) px-1 font-sans text-[11px] font-normal tracking-normal text-muted-soft transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink',
                        reposOpen && 'bg-hairline-soft/60 text-ink',
                      )}
                    >
                      <span className="tabular-nums">{repos.length} repos</span>
                      <ChevronDownIcon
                        size={10}
                        aria-hidden
                        className={cn(
                          'shrink-0 transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
                          !reposOpen && '-rotate-90',
                        )}
                      />
                    </button>
                  ) : undefined
                }
                iconPicker={
                  !hasGit
                    ? undefined
                    : icon =>
                        split ? (
                          // No picker for all repositories to hold them, so the actions get their own.
                          <PlaceActionsPicker
                            name={main}
                            actions={localActions}
                            icon={icon}
                          />
                        ) : (
                          picker(undefined, icon)
                        )
                }
                tooltip={[
                  pl === 'cloud'
                    ? "Cloud · the workspace's cloud machine"
                    : `Local · ${folder ? displayPath(folder) : 'no local folder linked on this computer'}`,
                  pl === 'cloud'
                    ? 'Its own checkout, kept between threads. Threads here run on the machine.'
                    : folder
                      ? 'Your own checkout: what your terminal and editor see.'
                      : 'Edit the project to link a local folder on this computer, or switch to Cloud.',
                  ...(repos.length
                    ? repos.map(repoLine)
                    : hasGit
                      ? [
                          localBranch
                            ? `On ${localBranch}.`
                            : 'Not on a branch (detached HEAD).',
                        ]
                      : []),
                ].join('\n')}
                branchTooltip={
                  hasGit ? (
                    <BranchTooltip
                      displayName={
                        split ? main : (localBranch ?? 'detached HEAD')
                      }
                      branch={localBranch}
                      repos={
                        showRepoTooltip
                          ? repos.map(r => ({name: r.name, branch: r.branch}))
                          : undefined
                      }
                    />
                  ) : undefined
                }
                alwaysShowBranchTooltip={hasGit && (split || showRepoTooltip)}
                branch={
                  // Multi-repo checkouts show a line and branch picker per repo when split or expanded.
                  showRepos && (
                    <div
                      data-repo-list
                      className="mt-0.5 flex min-w-0 flex-col"
                    >
                      {repos.map(r => picker(r))}
                    </div>
                  )
                }
                {...mainPlace}
                status={status?.current}
                base={localBase}
                merged={false}
                onConflicts={openConflicts && (() => openConflicts(null, pl))}
                onNewThread={localNewThread}
                menu={mainMenu({
                  project,
                  placement: pl,
                  status,
                  folder,
                  cloudItems,
                  openConflicts:
                    openConflicts && (() => openConflicts(null, pl)),
                  onNewThread: localNewThread,
                  onNewWorktree: hasGit
                    ? () => shared.onNewWorktree(pl)
                    : undefined,
                  actions: projectsOn ? localActions : undefined,
                })}
              />
            )
          : undefined
      }
    />
  );

  // A named project's threads without a worktree: a group of their own, above its worktrees.
  const threadsGroup = (
    <PlaceGroup
      key={pl}
      project={project}
      place={pl}
      groupId={shared.groupId}
      threads={mainThreads}
      activeThreadId={shared.activeThreadId}
      drafting={mainDrafting}
      draftParentId={shared.draftParentId ?? null}
      onOpenThread={shared.onOpenThread}
      header={fold => (
        <PlaceHeader
          fold={fold}
          kind="folder"
          name="Threads"
          tooltip="Threads without a worktree. They work in the main checkout."
          branch={null}
          {...mainPlace}
          base={null}
          merged={false}
          trailing={
            // Folded, it counts the threads out of sight: its pinned ones stay listed under it.
            fold.folded &&
            fold.offscreen.length > 0 && (
              <SidebarMeta
                title={`${fold.offscreen.length} more ${fold.offscreen.length === 1 ? 'thread' : 'threads'}`}
              >
                {fold.offscreen.length}
              </SidebarMeta>
            )
          }
          onNewThread={() => shared.onNewThread?.()}
          menu={null}
        />
      )}
    />
  );

  const classify = (
    w: Worktree,
  ): {
    ws: WorktreeStatus['worktrees'][string] | undefined;
    pr: BranchPr | null;
    own: ThreadSummary[];
    merged: boolean;
    finished: WorktreeFinished | null;
  } => {
    const ws = status?.worktrees[w.id];
    const pr = prs[w.id] ?? null;
    const own = threads.filter(t => t.worktreeId === w.id);
    const finished = worktreeFinished(w, ws, pr, own.length > 0);
    const merged = finished === 'merged';

    return {ws, pr, own, merged, finished};
  };

  const confirmAndRemove = (
    w: Worktree,
    branch: string,
    ws: WorktreeStatus['worktrees'][string] | undefined,
    own: ThreadSummary[],
  ) => {
    const dirty = ws?.dirty ?? 0;
    const threadNote =
      own.length === 1
        ? 'Its thread is archived'
        : `Its ${own.length} threads are archived`;

    if (
      !confirm(
        `Remove the ${w.name} worktree${pl === 'cloud' ? ' from Cloud' : ''}?\n${own.length ? `${threadNote}. ` : ''}The ${branch} branch is deleted too, unless it has unmerged work.`,
      )
    )
      return;
    const force = dirty > 0;
    if (
      force &&
      !confirm(
        `It has ${dirty} uncommitted ${dirty === 1 ? 'change' : 'changes'} that will be lost. Remove it anyway?`,
      )
    )
      return;
    shared.onRemoveWorktree(w.id, pl, force);
  };

  const renderWorktree = (
    w: Worktree,
    info: ReturnType<typeof classify>,
    sortable?: {
      dragging: boolean;
      onPointerDown?: (e: React.PointerEvent) => void;
    },
    /** Under the heading of an issue it shares with others: its branch, short, read in place of the issue. */
    alias?: string,
  ): ReactNode => {
    const {ws, pr, own, merged, finished} = info;
    const branch = branchesOf(w);
    const base = w.repos[0]?.baseBranch ?? null;
    const blocked = stuck(w);
    const reviewSwap =
      blocked && localBranch ? () => setSwapId(w.id) : undefined;

    const last = Math.max(0, ...own.map(t => t.updatedAt));
    const going = shared.removing.find(r => r.worktreeId === w.id);
    /** Its git actions, in its row's actions picker. */
    const actions = worktreeActions({
      project,
      worktree: w,
      branch,
      base,
      defaultBranch,
      busy,
      ws,
      run,
      blocked,
      placement: pl,
      onPull: b => void git.pullWorktree(w.id, b, pl),
      onPush: b => void git.pushPlace(w.id, b, pl),
      onFetch: () => void git.fetchAll(w.id, pl),
      onConflicts: openConflicts && (() => openConflicts(w.id, pl)),
    });

    const finishedLine =
      finished === 'deleted'
        ? 'Worktree folder was deleted on disk.'
        : finished === 'merged'
          ? pr?.state === 'merged'
            ? `PR #${pr.number} merged.`
            : `Merged into ${base ?? 'its base branch'}.`
          : finished === 'closed' && pr
            ? `PR #${pr.number} closed without merging.`
            : null;

    const isBoardWorktree =
      boardOn && Boolean(w.boardManaged || own.some(t => Boolean(t.board)));

    const showPrBadge = Boolean(
      pr && !(projectsOn && merged && pr.state === 'merged'),
    );

    // Linked to an issue, the worktree reads as it: its ID, then its title in place of the name (the branch stays in
    // the tooltip). Until the issue is read, just the ID. Under its issue's heading, the heading says it already.
    const issueId =
      alias === undefined ? (issues?.worktrees[w.id] ?? null) : null;

    const issue = issueId ? issues?.[pl]?.issues[issueId] : undefined;
    const taskLinks =
      alias === undefined ? (issues?.worktreeTasks[w.id] ?? []) : [];

    const linkedTasksMap = issues?.[pl]?.linkedTasks;
    const visibleTaskLinks = taskLinks.slice(0, 2);
    const extraTaskCount = taskLinks.length - visibleTaskLinks.length;

    return (
      <PlaceGroup
        key={w.id}
        project={project}
        place={w.id}
        threads={own}
        activeThreadId={shared.activeThreadId}
        drafting={shared.draftPlace === w.id}
        draftParentId={shared.draftParentId ?? null}
        defaultFolded={!projectsOn && finished !== null}
        forceFolded={sortable?.dragging ?? false}
        onOpenThread={shared.onOpenThread}
        header={fold => (
          <>
            <PlaceHeader
              fold={fold}
              kind="worktree"
              placement={pl}
              board={isBoardWorktree}
              name={w.name}
              beforeName={
                (issueId || visibleTaskLinks.length > 0) && (
                  <span className="flex shrink-0 items-center gap-1.5">
                    {issueId && (
                      <IssueChip
                        id={issueId}
                        issue={issue}
                        showStatus={group !== 'status'}
                      />
                    )}
                    {visibleTaskLinks.map((link, idx) => (
                      <TaskChip
                        key={linkedTaskKey(link.source, link.id)}
                        link={link}
                        task={
                          linkedTasksMap?.[linkedTaskKey(link.source, link.id)]
                        }
                        iconOnly={Boolean(issueId) || idx > 0}
                      />
                    ))}
                    {extraTaskCount > 0 && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-soft">
                        +{extraTaskCount}
                      </span>
                    )}
                  </span>
                )
              }
              shortName={issue?.title}
              alias={alias}
              hideFinishedIcon={showPrBadge}
              trailing={
                <>
                  {showPrBadge && pr && (
                    <PrMark
                      pr={pr}
                      className="in-[.project-tree]:pr-0"
                      onOpen={
                        openPr &&
                        (pl !== 'cloud' ||
                          Boolean(
                            latestThreadIn(threads, {
                              workspaceId: project.id,
                              worktreeId: w.id,
                              placement: pl,
                            }),
                          ))
                          ? () => openPr(w.id, pr, branch, pl)
                          : undefined
                      }
                    />
                  )}
                  {blocked && defaultBranch && (
                    <SwapInfo
                      main={main}
                      branch={defaultBranch}
                      onReview={reviewSwap}
                    />
                  )}
                </>
              }
              tooltip={[
                `${w.name} · ${isBoardWorktree ? 'board worktree' : 'worktree'}`,
                finishedLine ?? 'A separate folder Boxy keeps for its threads.',
                ...(ws?.repos
                  ? ws.repos.map(
                      r =>
                        `${repoLine(r)}${r.baseBranch ? `, made from ${r.baseBranch}` : ''}`,
                    )
                  : [
                      `On ${branch}${base && base !== defaultBranch ? `, made from ${base}` : ''}.`,
                    ]),
                own.length
                  ? `${own.length} ${own.length === 1 ? 'thread' : 'threads'}, last active ${relativeTime(last)}`
                  : 'No threads yet',
              ].join('\n')}
              branchTooltip={
                <BranchTooltip
                  displayName={issue?.title ?? w.name}
                  branch={branch}
                  repos={
                    w.repos.length > 1
                      ? w.repos.map(r => ({
                          name: repoName(r),
                          branch: r.branch,
                        }))
                      : undefined
                  }
                />
              }
              alwaysShowBranchTooltip={
                w.repos.length > 1 || Boolean(branch && w.name !== branch)
              }
              branch={worktreeBranch(w)}
              pending={
                going && (
                  <RemovingLine
                    name={w.name}
                    branch={branch}
                    folders={w.repos.length}
                    threads={own.length}
                    cloud={pl === 'cloud'}
                    waiting={waits(shared, pl, going.turn)}
                  />
                )
              }
              renaming={renaming === w.id && !going}
              onRename={name => {
                onRenaming(null);
                if (name === null || name === w.name) return;
                void host
                  .renameWorktree(project.id, w.id, name)
                  .catch(err => git.setNotice({error: ipcErrorMessage(err)}));
              }}
              onDragPointerDown={
                dragProject
                  ? e => {
                      // Option-drag and the keyboard shortcuts still sort within this folder.
                      if (e.altKey) sortable?.onPointerDown?.(e);
                      else dragProject(e, w, shared.groupId);
                    }
                  : sortable?.onPointerDown
              }
              dragging={sortable?.dragging ?? false}
              {...placeOf(w.id, own)}
              status={ws}
              base={base}
              merged={merged}
              finished={finished}
              onCleanup={
                finished
                  ? () => confirmAndRemove(w, branch, ws, own)
                  : undefined
              }
              problem={w.problem}
              onConflicts={openConflicts && (() => openConflicts(w.id, pl))}
              iconPicker={icon => (
                <PlaceActionsPicker
                  name={w.name}
                  actions={actions}
                  icon={icon}
                  triggerTitle={isBoardWorktree ? null : undefined}
                />
              )}
              onNewThread={() =>
                void host.newThread(project.id, w.id).catch(() => {})
              }
              menu={worktreeMenu({
                actions: projectsOn ? actions : undefined,
                onSwap: reviewSwap,
                project,
                worktree: w,
                projectsOn,
                branch,
                busy,
                ws,
                run,
                own,
                merged,
                placement: pl,
                mergedPr:
                  projectsOn && merged && pr?.state === 'merged'
                    ? pr
                    : undefined,
                onRename: () => onRenaming(w.id),
                onHide: shared.onHideWorktree
                  ? () => shared.onHideWorktree!(w.id)
                  : undefined,
                onRemove: force => shared.onRemoveWorktree(w.id, pl, force),
                openConflicts: openConflicts && (() => openConflicts(w.id, pl)),
                issueId,
                taskLinks,
                onLinkIssue: own[0]
                  ? () => {
                      const first = own[0];
                      if (first)
                        setLinkingWorktree({
                          threadId: first.id,
                          current: issueId,
                        });
                    }
                  : undefined,
                onUnlinkIssue:
                  issueId && own.length > 0
                    ? () => {
                        for (const t of own) {
                          if (t.issue?.id === issueId)
                            void host
                              .setThreadIssue(t.id, null)
                              .catch((err: unknown) =>
                                notify(ipcErrorMessage(err), 'error'),
                              );
                        }
                      }
                    : undefined,
                onUnlinkTask:
                  taskLinks.length > 0 && own.length > 0
                    ? link => {
                        for (const t of own) {
                          if (
                            t.links?.some(
                              l =>
                                l.source === link.source &&
                                l.id === link.id &&
                                !l.unlinked,
                            )
                          ) {
                            void host
                              .unlinkThreadTask(t.id, link.source, link.id)
                              .catch((err: unknown) =>
                                notify(ipcErrorMessage(err), 'error'),
                              );
                          }
                        }
                      }
                    : undefined,
              })}
            />
            {swapId === w.id && blocked && localBranch && (
              <SwapDialog
                main={main}
                branch={branch}
                localBranch={localBranch}
                busy={busy}
                onClose={() => setSwapId(null)}
                onSwap={() => {
                  setSwapId(null);
                  void run(() => host.swapWithLocal(project.id, w.id), {
                    activity: {
                      at: w.id,
                      text: `Swapping with ${main}…`,
                      title: `Swapping branches with ${main}`,
                    },
                  });
                }}
              />
            )}
          </>
        )}
      />
    );
  };

  const [activeLimit, setActiveLimit] = useState(WORKTREE_PAGE);
  const [finishedLimit, setFinishedLimit] = useState(WORKTREE_PAGE);

  const classified = shared.visibleWorktrees
    .filter(
      w => (w.placement ?? 'local') === pl && (!listed || listed.has(w.id)),
    )
    .map(w => ({w, info: classify(w)}));

  // Worktrees without an open thread go last, each part in its own order; the one being drafted in stays put.
  const activeEntries = emptyLast(
    classified.filter(({info}) => info.finished === null || !separatesClosed),
    ({w, info}) => info.own.length === 0 && shared.draftPlace !== w.id,
  );

  const activeById = new Map(activeEntries.map(entry => [entry.w.id, entry]));

  // Worktrees showing the same issue are drawn under one heading for it, where the first of them stood. The list
  // reorders by these items: a heading drags its worktrees along as one block, kept in their order, and the worktrees
  // under it don't drag on their own, since they can't leave it.
  const items = groupWorktreesByIssue(
    activeEntries.map(({w}) => w),
    w => issues?.worktrees[w.id] ?? null,
  );

  const itemByKey = new Map(items.map(item => [item.key, item]));
  const itemKeys = items.map(item => item.key);

  const moveItem = (key: string, index: number) => {
    const next = [...itemKeys];
    const from = next.indexOf(key);
    if (from === -1 || from === index) return;
    next.splice(from, 1);
    next.splice(index, 0, key);
    const ids = next.flatMap(k => {
      const item = itemByKey.get(k);
      if (!item) return [];

      return item.kind === 'worktree'
        ? [item.worktree.id]
        : item.worktrees.map(w => w.id);
    });

    // The host preserves unlisted slots, including other projects' worktrees.
    void host
      .reorderWorktrees(project.id, ids)
      .catch(err => git.setNotice({error: ipcErrorMessage(err)}));
  };

  const sort = useProjectSort(itemKeys, moveItem);
  const canReorder = sort.order.length > 1 && group === undefined;

  /** Holds the open thread or the open draft, so no fold may hide it. */
  const holdsActive = (w: Worktree) =>
    shared.draftPlace === w.id ||
    (shared.activeThreadId !== null &&
      (activeById
        .get(w.id)
        ?.info.own.some(t => t.id === shared.activeThreadId) ??
        false));

  /**
   * An issue's heading and its worktrees, each read by its branch without the start they all share. Folded, it keeps
   * the worktree with the open thread or draft in view, like a folded status group does.
   */
  const renderIssueGroup = (
    key: string,
    issueId: string,
    members: Worktree[],
    sortable: {
      dragging: boolean;
      onPointerDown?: (e: React.PointerEvent) => void;
    },
  ): ReactNode => {
    const foldKey = `${foldScope}:issue:${issueId}`;
    const folded = folds.has(foldKey);
    // Lifted in a drag, it folds to its heading, like a dragged worktree does.
    const open = !folded && !sortable.dragging;
    const shown = open
      ? members
      : members.filter(w => !sortable.dragging && holdsActive(w));

    const offscreen = members
      .filter(w => !shown.includes(w))
      .flatMap(w => activeById.get(w.id)?.info.own ?? [])
      .filter(t => t.id !== shared.activeThreadId);

    // A worktree on one branch reads by it; one with repositories on different branches (or none) keeps its name.
    const single = members.map(w =>
      new Set(w.repos.map(r => r.branch)).size === 1
        ? (w.repos[0]?.branch ?? null)
        : null,
    );

    const branches = single.filter((b): b is string => b !== null);
    const short = stripCommonPrefix(branches);
    const alias = new Map<string, string>();
    let next = 0;
    members.forEach((w, i) =>
      alias.set(w.id, single[i] !== null ? (short[next++] ?? w.name) : w.name),
    );

    return (
      // Each worktree under it keeps its own space below; folded to its heading, the heading takes that space.
      <div key={key} className={cn(shown.length === 0 && 'mb-1.5')}>
        <IssueHeading
          issueId={issueId}
          issue={issues?.[pl]?.issues[issueId]}
          count={members.length}
          folded={folded || sortable.dragging}
          onToggle={() => setFolded(foldKey, !folded)}
          offscreen={offscreen}
          active={members.some(holdsActive)}
          onOpenThread={shared.onOpenThread}
          onDragPointerDown={sortable.onPointerDown}
          dragging={sortable.dragging}
        />
        {shown.length > 0 && (
          // One level in, on the same guide line a place's threads hang on.
          <div className="ml-[15px] border-l border-hairline-soft pl-1">
            {shown.map(w => {
              const entry = activeById.get(w.id);

              return (
                entry &&
                renderWorktree(w, entry.info, undefined, alias.get(w.id))
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const isPinnedWorktree = (w: Worktree, info: ReturnType<typeof classify>) =>
    shared.draftPlace === w.id ||
    (shared.activeThreadId !== null &&
      info.own.some(t => t.id === shared.activeThreadId));

  const activePage = pageSlice(sort.order, activeLimit, WORKTREE_PAGE, key => {
    const item = itemByKey.get(key);
    if (!item) return false;

    if (item.kind === 'worktree') {
      const entry = activeById.get(item.worktree.id);

      return entry ? isPinnedWorktree(entry.w, entry.info) : false;
    }

    return item.worktrees.some(w => {
      const entry = activeById.get(w.id);

      return entry ? isPinnedWorktree(entry.w, entry.info) : false;
    });
  });

  const visibleActiveKeys = activePage.shown;

  const activeWorktreeGroups =
    sort.order.length > 0 ? (
      <>
        <div
          className={cn(
            'relative',
            sort.dragging && 'select-none [&_*]:pointer-events-none',
          )}
        >
          {visibleActiveKeys.map(key => {
            const item = itemByKey.get(key);
            if (!item) return null;
            const entry =
              item.kind === 'worktree'
                ? activeById.get(item.worktree.id)
                : null;

            if (item.kind === 'worktree' && !entry) return null;
            const sortable = {
              dragging: sort.dragging === key,
              onPointerDown: canReorder
                ? (e: React.PointerEvent) => sort.onPointerDown(key, e)
                : undefined,
            };

            const isRenaming =
              item.kind === 'worktree'
                ? renaming === item.worktree.id
                : item.worktrees.some(w => w.id === renaming);

            return (
              <div
                key={key}
                ref={sort.ref(key)}
                style={sort.styleFor(key)}
                role="presentation"
                className="relative"
                onKeyDown={e => {
                  if (
                    !canReorder ||
                    isRenaming ||
                    !isShortcut('reorder-item', e)
                  )
                    return;
                  e.preventDefault();
                  sort.moveBy(key, e.key === 'ArrowUp' ? -1 : 1);
                }}
              >
                {item.kind === 'worktree'
                  ? entry && renderWorktree(item.worktree, entry.info, sortable)
                  : renderIssueGroup(
                      key,
                      item.issueId,
                      item.worktrees,
                      sortable,
                    )}
              </div>
            );
          })}
        </div>
        <MoreFewer
          more={activePage.more}
          fewer={activePage.fewer}
          onMore={() => setActiveLimit(n => n + WORKTREE_PAGE)}
          onFewer={() => setActiveLimit(WORKTREE_PAGE)}
          noun="worktrees"
          className="mt-px px-2"
        />
      </>
    ) : null;

  const finishedEntries = classified.filter(
    ({info}) => info.finished !== null && separatesClosed,
  );

  const finishedPage = pageSlice(
    finishedEntries,
    finishedLimit,
    WORKTREE_PAGE,
    ({w, info}) => isPinnedWorktree(w, info),
  );

  if (activeLimit > WORKTREE_PAGE && !activePage.fewer) {
    setActiveLimit(WORKTREE_PAGE);
  }

  if (finishedLimit > WORKTREE_PAGE && !finishedPage.fewer) {
    setFinishedLimit(WORKTREE_PAGE);
  }

  const shownFinishedEntries = finishedOpen
    ? finishedPage.shown
    : finishedEntries.filter(({w, info}) => isPinnedWorktree(w, info));

  // What the folded section keeps out of sight; a row in view shows its own dot.
  const hiddenFinishedThreads = finishedOpen
    ? []
    : finishedEntries
        .filter(({w, info}) => !isPinnedWorktree(w, info))
        .flatMap(({info}) => info.own);

  const cleanupAllFinished = () => {
    const dirtyCount = finishedEntries.filter(
      ({info}) => (info.ws?.dirty ?? 0) > 0,
    ).length;

    const totalThreads = finishedEntries.reduce(
      (sum, {info}) => sum + info.own.length,
      0,
    );

    const threadNote = totalThreads
      ? `Its ${totalThreads === 1 ? 'thread is' : `${totalThreads} threads are`} archived. `
      : '';

    if (
      !confirm(
        `Delete ${finishedEntries.length} closed ${finishedEntries.length === 1 ? 'worktree' : 'worktrees'}?\n${threadNote}Branches are deleted too, unless they have unmerged work.`,
      )
    )
      return;
    const force =
      dirtyCount > 0 &&
      confirm(
        `${dirtyCount} of them ${dirtyCount === 1 ? 'has' : 'have'} uncommitted changes that will be lost. Remove those anyway?`,
      );

    for (const {w, info} of finishedEntries) {
      const hasDirty = (info.ws?.dirty ?? 0) > 0;
      if (hasDirty && !force) continue;
      shared.onRemoveWorktree(w.id, pl, hasDirty);
    }
  };

  const pending = pendingCreating.map(c => (
    <div key={`creating-${c.turn}`}>
      <PlaceHeader
        kind="worktree"
        name={c.name}
        tooltip={`${c.name} · worktree, being made`}
        branch={null}
        pending={
          <CreatingLine creating={c} waiting={waits(shared, pl, c.turn)} />
        }
        base={null}
        merged={false}
        menu={null}
        onNewThread={() => {}}
      />
    </div>
  ));

  return (
    <>
      {/* Threads assigned before git was initialized stay in their folder. Only Default owns the checkout. */}
      {(mainThreads.length > 0 ||
        mainDrafting ||
        (!inStatus && (isDefault || hasMainDraft))) &&
        (isDefault ? localGroup : threadsGroup)}
      {activeWorktreeGroups}
      {pending}
      {pl === 'local' &&
      !inStatus &&
      shared.outsideCount &&
      shared.onImportWorktrees ? (
        <button
          type="button"
          onClick={shared.onImportWorktrees}
          title="Worktrees of this repository made outside Boxy"
          className="group flex h-[26px] w-full cursor-pointer items-center gap-1.5 rounded-(--radius-sm) px-2 text-left type-caption text-muted-soft outline-none transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <span className="flex h-5 w-4 shrink-0 items-center justify-center text-muted-soft/80 transition-colors duration-(--duration-fast) group-hover:text-ink">
            <FolderGit2Icon size={12} aria-hidden />
          </span>
          <span className="min-w-0 truncate">
            {shared.outsideCount}{' '}
            {shared.outsideCount === 1 ? 'worktree' : 'worktrees'} outside n8n
            Werk
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-0.5 text-muted-soft/75 transition-colors duration-(--duration-fast) group-hover:text-ink">
            Manage
            <ChevronRightIcon size={11} aria-hidden />
          </span>
        </button>
      ) : null}
      {!inStatus && shared.hiddenCount && shared.onManageHidden ? (
        <button
          type="button"
          onClick={shared.onManageHidden}
          title="Worktrees hidden from the sidebar"
          className="group flex h-[26px] w-full cursor-pointer items-center gap-1.5 rounded-(--radius-sm) px-2 text-left type-caption text-muted-soft outline-none transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <span className="flex h-5 w-4 shrink-0 items-center justify-center text-muted-soft/80 transition-colors duration-(--duration-fast) group-hover:text-ink">
            <EyeOffIcon size={12} aria-hidden />
          </span>
          <span className="min-w-0 truncate">
            {shared.hiddenCount}{' '}
            {shared.hiddenCount === 1 ? 'worktree' : 'worktrees'} hidden
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-0.5 text-muted-soft/75 transition-colors duration-(--duration-fast) group-hover:text-ink">
            Manage
            <ChevronRightIcon size={11} aria-hidden />
          </span>
        </button>
      ) : null}
      {finishedEntries.length > 0 && (
        // The hairline stays at full strength; only what's under it fades, so it matches the sidebar's other dividers. It
        // runs out to the column's left edge like theirs, but stops at the list's scrollbar lane on the right.
        <div className="mt-2 -ml-2 border-t border-hairline-soft pt-1 pl-2">
          <div
            className={cn(
              'opacity-[0.72] transition-opacity duration-(--duration-fast) ease-(--ease-out) hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none dark:opacity-[0.52] dark:hover:opacity-[0.92] dark:focus-within:opacity-[0.92]',
              // Folded, a thread in here that needs you shows at full strength.
              !finishedOpen &&
                'has-[[data-need]]:opacity-100 dark:has-[[data-need]]:opacity-100',
            )}
          >
            <SidebarFoldRow>
              <SidebarFold
                open={finishedOpen}
                count={finishedEntries.length}
                onClick={() => setFolded(finishedKey, !finishedOpen)}
              >
                Closed
              </SidebarFold>
              <span className="mr-auto ml-0.5 flex">
                <NeedMark
                  threads={hiddenFinishedThreads}
                  onOpenThread={shared.onOpenThread}
                />
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <SidebarAction
                      title="Closed worktrees actions"
                      aria-label="Closed worktrees actions"
                    />
                  }
                >
                  <MoreIcon size={14} />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={6}
                  className="min-w-44"
                >
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={cleanupAllFinished}
                  >
                    <TrashIcon size={13} />
                    Delete all
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarFoldRow>
            {shownFinishedEntries.length > 0 && (
              <div>
                {shownFinishedEntries.map(({w, info}) =>
                  renderWorktree(w, info),
                )}
              </div>
            )}
            {finishedOpen && (
              <MoreFewer
                more={finishedPage.more}
                fewer={finishedPage.fewer}
                onMore={() => setFinishedLimit(n => n + WORKTREE_PAGE)}
                onFewer={() => setFinishedLimit(WORKTREE_PAGE)}
                noun="worktrees"
                className="mt-px px-2"
              />
            )}
          </div>
        </div>
      )}
      {linkingWorktree && (
        <IssueLinkDialog
          threadId={linkingWorktree.threadId}
          current={linkingWorktree.current}
          open
          onOpenChange={open => !open && setLinkingWorktree(null)}
        />
      )}
    </>
  );
}

/**
 * Cloud before it's set up: one row, whose new thread opens the page that sets it up (or, while it's being set up,
 * the setup thread).
 */
export function CloudSetupPlace({
  shared,
  cloudAvailable,
  onOpenCloudSettings,
}: {
  shared: PlaceShared;
  /** A cloud provider is connected, so a thread can set Cloud up. */
  cloudAvailable: boolean;
  onOpenCloudSettings?: () => void;
}): ReactNode {
  const {project, threads, placeOf} = shared;
  const cloudState = project.cloud?.state ?? null;
  // While it's being set up, the setup thread is the one to watch.
  const cloudNewThread = () =>
    project.cloud?.setupThreadId
      ? void host.openThread(project.cloud.setupThreadId)
      : cloudAvailable
        ? void host.newThread(project.id, undefined, 'cloud')
        : onOpenCloudSettings?.();

  const cloudMain = threads.filter(
    t => t.placement === 'cloud' && t.worktreeId === null,
  );

  return (
    <div>
      <PlaceHeader
        kind="cloud"
        name="Cloud"
        tooltip={[
          "Cloud · the workspace's cloud machine",
          cloudState === 'setting-up'
            ? 'Being set up: a thread is getting the machine ready.'
            : cloudAvailable
              ? 'Not set up yet. Start a thread here to set it up.'
              : 'Not set up yet: connect a cloud provider in Settings → Cloud.',
        ].join('\n')}
        branch={
          <span className={cn(BRANCH_LINE, 'text-muted-soft')}>
            {cloudState === 'setting-up' && (
              <SpinnerIcon size={10} className="shrink-0" />
            )}
            <span className="min-w-0 truncate">
              {cloudState === 'setting-up' ? 'Setting up…' : 'Not set up'}
            </span>
          </span>
        }
        {...placeOf('cloud', cloudMain)}
        base={null}
        merged={false}
        onNewThread={cloudNewThread}
        menu={
          <DropdownMenuItem
            disabled={!onOpenCloudSettings}
            onClick={() => onOpenCloudSettings?.()}
          >
            <CloudIcon size={13} />
            Cloud settings
          </DropdownMenuItem>
        }
      />
    </div>
  );
}

/** Hover tooltip for a place row: shows the full branch name, and calls out the display name when it differs. */
function BranchTooltip({
  displayName,
  branch,
  repos,
}: {
  displayName: string;
  branch: string | null;
  repos?: Array<{name: string; branch: string | null}>;
}): ReactNode {
  if (repos && repos.length > 1) {
    return (
      <>
        <span className="font-medium text-ink">{displayName}</span>
        <span className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
          {repos.map(r => (
            <span
              key={r.name}
              className="flex items-center gap-1.5 text-[11px] leading-3.5"
            >
              <span className="text-muted-soft">{r.name}</span>
              <span className="font-mono text-ink">
                {r.branch ?? 'detached HEAD'}
              </span>
            </span>
          ))}
        </span>
      </>
    );
  }

  const branchText = branch ?? 'detached HEAD';
  const renamed = Boolean(branch && displayName !== branch);

  return renamed ? (
    <>
      <span className="font-medium text-ink">{displayName}</span>
      <span className="flex items-center gap-1.5 text-[11px] leading-4 text-muted-soft">
        <span className="shrink-0">Branch</span>
        <span className="flex items-center gap-1 font-mono text-[11.5px] text-ink">
          <GitBranchIcon size={11} className="shrink-0 text-muted-soft" />
          <span className="break-all">{branchText}</span>
        </span>
      </span>
    </>
  ) : (
    <span className="flex items-center gap-1.5 font-mono text-[11.5px] leading-4 text-ink">
      <GitBranchIcon size={11} className="shrink-0 text-muted-soft" />
      <span className="break-all">{branchText}</span>
    </span>
  );
}

/**
 * A worktree's branches, only when its repositories are on different ones: a line each. Otherwise nothing, so the
 * header stays on one line like Local's; the branch and where it came from are in the tooltip and under the composer.
 */
function worktreeBranch(w: Worktree): ReactNode {
  if (new Set(w.repos.map(r => r.branch)).size > 1)
    return (
      <div className="flex min-w-0 flex-col">
        {w.repos.map(r => (
          <span
            key={r.path}
            className={cn(BRANCH_LINE, 'text-muted-soft')}
            title={`${repoName(r)}: on ${r.branch}${r.baseBranch ? `, made from ${r.baseBranch}` : ''}`}
          >
            <span className="shrink-0">{repoName(r)}</span>
            <span className="min-w-0 truncate text-muted-ink">{r.branch}</span>
          </span>
        ))}
      </div>
    );

  return null;
}

/** What a worktree being made or removed says while another goes first. */
const WAITING_LINE = 'Starts once the worktree before it is done';
const BIG_CHECKOUT = 'A big checkout can take a little while.';

/** A worktree being made, in place of its branch line: a spinner, with what's happening on hover. */
function CreatingLine({
  creating,
  waiting,
}: {
  creating: Creating;
  /** Another worktree is being made or removed first. */
  waiting: boolean;
}) {
  const {name, branch, from, placement} = creating;
  let checkout = 'Cutting a new branch';
  if (branch)
    checkout = from
      ? `Cutting ${branch} from ${from}`
      : `Checking out ${branch}`;

  return (
    <ActivityLine
      text={waiting ? 'Waiting…' : 'Creating…'}
      title={`Creating ${name}`}
      waiting={waiting}
      lines={[
        ...(waiting ? [WAITING_LINE] : []),
        checkout,
        `Making its folder${placement === 'cloud' ? ' on Cloud' : ''}`,
      ]}
      note={BIG_CHECKOUT}
    />
  );
}

/** A worktree being removed, in place of its branch line: a spinner, with what's happening on hover. */
function RemovingLine({
  name,
  branch,
  folders,
  threads,
  cloud,
  waiting,
}: {
  name: string;
  branch: string;
  folders: number;
  threads: number;
  cloud: boolean;
  /** Another worktree is being made or removed first. */
  waiting: boolean;
}) {
  const steps = [
    `Deleting its ${folders > 1 ? `${folders} folders` : 'folder'}${cloud ? ' from Cloud' : ''}`,
    `Deleting the ${branch} branch, unless it has unmerged work`,
    ...(threads
      ? [`Archiving its ${threads === 1 ? 'thread' : `${threads} threads`}`]
      : []),
  ];

  return (
    <ActivityLine
      text={waiting ? 'Waiting…' : 'Removing…'}
      title={`Removing ${name}`}
      waiting={waiting}
      lines={[...(waiting ? [WAITING_LINE] : []), ...steps]}
      note={BIG_CHECKOUT}
    />
  );
}

function SwapInfo({
  main,
  branch,
  onReview,
}: {
  main: string;
  branch: string;
  onReview?: () => void;
}): ReactNode {
  const reason = `${main} can’t use ${branch} while it’s checked out here.`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="relative z-10 flex size-5 shrink-0 items-center justify-center rounded-full text-warning-ink hover:bg-floor-hover cursor-pointer aria-disabled:cursor-help"
            aria-label={onReview ? 'Review swap with ' + main : reason}
            aria-disabled={!onReview}
            onClick={onReview}
          />
        }
      >
        <InfoIcon size={13} />
      </TooltipTrigger>
      <TooltipContent
        side="right"
        className="max-w-60 whitespace-normal wrap-anywhere"
      >
        <span>
          {reason}
          {onReview && ' Click to review the swap.'}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

function SwapDialog({
  main,
  branch,
  localBranch,
  busy,
  onClose,
  onSwap,
}: {
  main: string;
  branch: string;
  localBranch: string;
  busy: boolean;
  onClose: () => void;
  onSwap: () => void;
}): ReactNode {
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Swap branches with {main}?</DialogTitle>
          <DialogDescription>
            Each thread stays with its branch. No branches are merged or
            deleted.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-md bg-floor-hover p-3 type-small text-muted-ink">
          <dt>{main} gets</dt>
          <dd className="font-mono type-caption wrap-anywhere text-ink">
            {branch}
          </dd>
          <dt>Worktree gets</dt>
          <dd className="font-mono type-caption wrap-anywhere text-ink">
            {localBranch}
          </dd>
        </dl>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={onSwap}>
            Swap branches
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
