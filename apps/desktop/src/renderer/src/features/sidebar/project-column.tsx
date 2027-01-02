import type {
  BranchPr,
  Placement,
  Workspace,
  ThreadSummary,
  AppState,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ChevronDownIcon,
  Columns3Icon,
  FolderGit2Icon,
  GitBranchPlusIcon,
  LayoutGridIcon,
  MessagesSquareIcon,
  PlusIcon,
  Rows3Icon,
} from 'lucide-react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {ComposeIcon, MoreIcon, TerminalIcon} from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {countBoardAttention} from '@/features/board/board-status';
import {
  clearFreshWorktree,
  pickFreshWorktree,
  startsInNewWorktree,
} from '@/features/composer/fresh-worktree';
import {
  useHasDraft,
  useNewThreadDraftKeys,
} from '@/features/composer/kept-drafts';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  WorkspaceIssuesContext,
  type SidebarIssues,
  useWorkspaceIssues,
} from '@/features/issues/use-project-issues';
import {newGroupThread} from '@/features/workspace-groups/new-thread';
import {
  defaultGroup,
  openGroupPage,
  useGroupPage,
  selectGroup,
  useWorkspaceGroup,
} from '@/features/workspace-groups/state';
import {ProjectGlyph, type ProjectTabId} from '@/features/workspaces';
import {useArchiveOrder} from '@/lib/archive';
import {host} from '@/lib/host';
import {pageSlice} from '@/lib/page-slice';
import {newThreadKey, parseNewThreadKey, type Place} from '@/lib/places';
import {useRelativeTimeTick} from '@/lib/relative-time';
import {shortcutHint} from '@/lib/shortcuts';
import {telemetry} from '@/lib/telemetry';
import {
  effectiveThreadGroupBy,
  setThreadGroupBy,
  telemetryThreadGroupBy,
  type ThreadGroupBy,
  useThreadGroupBy,
} from '@/lib/thread-group-by';
import {useGlide} from '@/lib/use-glide';
import {cn} from '@/lib/utils';

import {DraftItem} from './draft-item';
import {useHiddenWorktrees} from './hidden-worktrees';
import {
  getMachineSide,
  getSwitchable,
  useMachineSide,
  useSwitchable,
} from './machine-side';
import {MachineSwitch} from './machine-switch';
import {MoreFewer} from './more-fewer';
import {NeedMark} from './need-mark';
import {
  requestManageWorktrees,
  requestNewWorktree,
} from './new-worktree-request';
import {usePlaceFolds} from './place-folds';
import {worktreeFinished} from './place-format';
import {
  NewProjectRow,
  ProjectFolders,
  type FolderSection,
} from './project-folder';
import {
  cloudFallbackThreads,
  groupPlaces,
  hasProjectCloudGit,
  homePlacement,
  isPlainProject,
  placesSignature,
  sidebarThreads,
} from './project-places';
import {MenuShortcut, ProjectMenu} from './project-section';
import {ProjectThreads} from './project-threads';
import {
  consumeWorkspaceRailClick,
  getPendingWorkspaceRailClick,
  subscribeWorkspaceRailClick,
} from './rail-click';
import {
  SidebarAction,
  SidebarCaption,
  SidebarFold,
  SidebarFoldRow,
  SidebarPageButton,
  SidebarPages,
  SidebarScroll,
  SidebarTop,
  SidebarTopGlyph,
} from './sidebar-parts';
import {PlainStatusGroupedList} from './status-grouped-tree';
import {ThreadGroupItems} from './thread-group-items';
import {
  groupContains,
  groupPlaceThreads,
  pinnedThenRecent,
} from './thread-groups';
import {ThreadListRow} from './thread-list-row';
import {threadPlace} from './thread-place';
import {
  cachedWorktreePrs,
  cachedWorktreeStatus,
  useWorktreeStatus,
} from './use-worktree-status';

const NEW_THREAD_KEY = shortcutHint('new-thread');

/** New thread, beside its list's caption; lit while the new thread view is open. */
function NewThreadAction({
  active,
  onClick,
}: {
  active: boolean;
  onClick: () => void;
}): ReactNode {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SidebarAction
            aria-label="New thread"
            aria-pressed={active}
            onClick={onClick}
            className={
              active ? 'bg-selected text-ink hover:bg-selected' : undefined
            }
          >
            <ComposeIcon size={14} />
          </SidebarAction>
        }
      />
      <TooltipContent side="bottom" sideOffset={6}>
        <span>New thread</span>
        <TooltipShortcut>{NEW_THREAD_KEY}</TooltipShortcut>
      </TooltipContent>
    </Tooltip>
  );
}

function groupLabel(value: ThreadGroupBy, isGit: boolean): string {
  if (value === 'status') return 'Status';
  if (value === 'pr') return 'PR';

  return isGit ? 'Worktree' : 'Threads';
}

/**
 * Groups the Threads list:
 * - Git workspaces: Worktree (default), Issue status (when connected), PR status.
 * - Non-git workspaces: Threads (default), Issue status (when connected).
 */
function GroupByAction({
  value,
  onChange,
  isGit,
  issuesConnected,
  submenu,
}: {
  value: ThreadGroupBy;
  onChange: (value: ThreadGroupBy, source: 'header' | 'menu') => void;
  isGit: boolean;
  issuesConnected: boolean;
  submenu?: boolean;
}): ReactNode {
  const effective = effectiveThreadGroupBy(value, {isGit, issuesConnected});
  const source = submenu ? 'menu' : 'header';

  const items = (
    <>
      <DropdownMenuItem onClick={() => onChange('place', source)}>
        <span className="flex-1">{isGit ? 'Worktree' : 'Threads'}</span>
        {effective === 'place' && (
          <CheckIcon size={12} className="text-muted-soft" />
        )}
      </DropdownMenuItem>
      {issuesConnected && (
        <DropdownMenuItem onClick={() => onChange('status', source)}>
          <span className="flex-1">Issue status</span>
          {effective === 'status' && (
            <CheckIcon size={12} className="text-muted-soft" />
          )}
        </DropdownMenuItem>
      )}
      {isGit && (
        <DropdownMenuItem onClick={() => onChange('pr', source)}>
          <span className="flex-1">PR status</span>
          {effective === 'pr' && (
            <CheckIcon size={12} className="text-muted-soft" />
          )}
        </DropdownMenuItem>
      )}
    </>
  );

  if (submenu)
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <Rows3Icon size={13} />
          Group threads by
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>{items}</DropdownMenuSubContent>
      </DropdownMenuSub>
    );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarAction
            aria-label={`Group threads by ${groupLabel(effective, isGit)}`}
            title={`Group threads by ${groupLabel(effective, isGit)}`}
            className="w-auto gap-0.5 px-1"
          />
        }
      >
        <Rows3Icon size={12} />
        <ChevronDownIcon size={10} className="text-muted-soft" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="min-w-44">
        <div className="px-2 py-1 type-caption font-medium tracking-wide text-muted-soft uppercase">
          Group by
        </div>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * What Local threads go by in Home, from the git state last read for the project (Home doesn't ask git for every
 * project): the branch Local had checked out, Local itself when unknown, nothing in a project without git.
 */
function localBranchOf(project: Workspace): string | null {
  const status = cachedWorktreeStatus(project.id, 'local');
  if (status) return status.git ? (status.branch ?? 'Local') : null;

  return project.worktrees.length || project.cloud ? 'Local' : null;
}

/** Only worktree threads have a stable branch association; their PR, as the sidebar last read it, says if it merged or closed. */
function recentState(thread: ThreadSummary, project: Workspace | undefined) {
  if (!project || !thread.worktreeId) return {};
  const worktree = project.worktrees.find(w => w.id === thread.worktreeId);
  if (!worktree) return {finished: 'deleted'};
  const placement = worktree.placement ?? thread.placement ?? 'local';
  const status = cachedWorktreeStatus(project.id, placement);
  const pr = cachedWorktreePrs(project.id, placement)[worktree.id];

  const finished = worktreeFinished(
    worktree,
    status?.worktrees[worktree.id],
    pr,
    true,
  );

  return {finished};
}

/** What Cloud threads go by in Home: the branch the project's cloud machine had checked out when last read. */
function cloudBranchOf(project: Workspace): string | null {
  return cachedWorktreeStatus(project.id, 'cloud')?.branch ?? null;
}

/** How many threads a list shows before "Show N more". */
const LIMIT = 12;
/** Recent threads on Home show fifteen at a time. */
const RECENT_PAGE = 15;

const byRecent = (a: ThreadSummary, b: ThreadSummary) =>
  b.updatedAt - a.updatedAt;

function useProjectThreads(project: Workspace, all: ThreadSummary[]) {
  const projectsOn = useFeatureFlag('projects');
  const selected = useWorkspaceGroup(project);
  const group = projectsOn ? selected : defaultGroup;

  return useMemo(() => {
    const threads = sidebarThreads(all, project.id);

    return {
      threads,
      signature: placesSignature(project, threads),
      group,
      sections: projectsOn
        ? [
            project.groups?.find(g => g.id === 'default') ?? defaultGroup,
            ...(project.groups ?? []).filter(g => g.id !== 'default'),
          ].map(g => ({group: g, ...groupPlaces(project, threads, g)}))
        : [
            {
              group: defaultGroup,
              visibleWorktrees: project.worktrees,
              visibleThreads: threads,
            },
          ],
    };
  }, [project, all, group, projectsOn]);
}

/**
 * The project column for one project: its name and menu, then its threads. In a git project they're listed under the
 * place each works in, Local and then its worktrees (+ makes one), with the branch actions places always had
 * (switching and making branches, new worktrees, terminals, merging back); without git, as one list, newest first.
 * The compose button starts a thread where the user is.
 * Memoized: it re-renders when the workspace changes, and not each time the open thread's transcript does.
 */
export const ProjectColumn = memo(function ProjectColumn({
  project,
  workspace,
  footer,
  onEditProject,
  onOpenThread,
  onOpenConflicts,
  onOpenPr,
  onOpenTerminal,
  onOpenCloudSettings,
}: {
  project: Workspace;
  workspace: AppState;
  /** Pinned under the list: the usage card. */
  footer?: ReactNode;
  onEditProject: (project: Workspace, tab?: ProjectTabId) => void;
  onOpenThread?: () => void;
  onOpenConflicts?: (place: Place) => void;
  onOpenPr?: (target: {place: Place; pr: BranchPr; branch: string}) => void;
  onOpenTerminal?: (place: Place) => void;
  onOpenCloudSettings?: () => void;
}): ReactNode {
  // The ages its places show move on with nothing else to re-render it.
  useRelativeTimeTick();
  const places = useProjectThreads(project, workspace.threads);
  const {threads, signature, group, sections} = places;
  const own = useMemo(() => [...threads].sort(byRecent), [threads]);
  const [folds, setFolded] = usePlaceFolds(project.id);
  const {hiddenIds} = useHiddenWorktrees(project.id);
  const [naming, setNaming] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);

  const newProject = () => {
    setNaming(true);
    requestAnimationFrame(() => {
      nameInput.current?.focus();
      nameInput.current?.scrollIntoView({block: 'nearest'});
    });
  };

  const reveal = useCallback(
    (id: string) => setFolded('group:' + id, false),
    [setFolded],
  );

  const home = homePlacement(workspace);
  const local = useWorktreeStatus(project.id, true, signature, home);

  const plain = isPlainProject(local[0], project);

  // Archiving the open thread opens the row below it, as the list reads: by place in a git project.
  const [side, setSide] = useMachineSide(project.id);
  const cloudOn = useFeatureFlag('cloud');
  const boardOn = useFeatureFlag('board');
  const projectsOn = useFeatureFlag('projects');
  // While the `cloud` flag is on, a git project's worktrees switch between this computer's and Cloud's.
  const switchable = useSwitchable(project.id);
  // Only checkouts backed by git can create worktrees. When viewing Cloud on a local host, Cloud has its own git clone
  // once ready; on Local (or cloud-only home) the active checkout's status decides.
  const viewingCloud = !plain && cloudOn && switchable && side === 'cloud';
  const canCreateWorktree = viewingCloud
    ? project.cloud?.state === 'ready' && hasProjectCloudGit(project)
    : local[0]?.git === true;

  const activePlacement: Placement =
    !plain && cloudOn && switchable ? side : home;

  const order = useMemo(() => {
    return sections.flatMap(({group, visibleThreads, visibleWorktrees}) => {
      if (projectsOn && folds.has('group:' + group.id)) return [];
      const sorted = [...visibleThreads].sort(pinnedThenRecent);
      if (plain) return sorted;
      const shownWorktrees = visibleWorktrees.filter(w => !hiddenIds.has(w.id));
      if (home !== 'cloud')
        return byPlace(shownWorktrees, sorted, activePlacement);
      if (project.cloud?.state !== 'ready') return sorted;

      return [
        ...byPlace(shownWorktrees, sorted, 'cloud'),
        ...cloudFallbackThreads(project, sorted, true),
      ];
    });
  }, [
    plain,
    home,
    project,
    activePlacement,
    sections,
    folds,
    projectsOn,
    hiddenIds,
  ]);

  useArchiveOrder(order);

  // Plain projects share a folder; a non-default Git project starts in one of its worktrees, unless the thread is
  // asked for as the project's `own`: then it has no worktree and works in the main checkout.
  const startThread = (group: WorkspaceGroup, own = plain) => {
    if (plain && projectsOn) {
      selectGroup(project.id, group.id);
      reveal(group.id);
    }

    const placement = activePlacement;
    const groupId = group.id === 'default' ? undefined : group.id;

    // A thread asked for under a project's own Threads row stays on the main checkout; otherwise, starting a fresh
    // thread from another checkout clears any stale override so the worktree default applies, matching Cmd+N.
    if (own && !plain && groupId) {
      pickFreshWorktree(project.id, placement, false, groupId);
    } else if (
      startsInNewWorktree() &&
      (workspace.activeWorkspaceId !== project.id ||
        workspace.activeThreadId ||
        workspace.activeWorktreeId ||
        (workspace.activePlacement ?? 'local') !== placement ||
        workspace.activeDraftGroupId !== groupId)
    ) {
      clearFreshWorktree(project.id, placement, groupId);
    }

    if (group.id !== 'default') {
      if (
        newGroupThread(
          project,
          group,
          workspace.threads,
          placement,
          workspace.placements,
          own,
        )
      )
        onOpenThread?.();

      return;
    }

    onOpenThread?.();
    if (plain && projectsOn)
      void host.newThread(project.id, null, placement, null, group.id);
    else void host.newThread(project.id, undefined, placement);
  };

  const newThread = () => startThread(group);

  // The workspace's Overview or Board is open, with no thread.
  const groupPage = useGroupPage(project.id);
  const overviewOpen =
    !groupPage &&
    workspace.activeWorkspaceId === project.id &&
    Boolean(workspace.overview);

  const boardOpen =
    workspace.activeWorkspaceId === project.id && Boolean(workspace.board);

  // The new thread view, open in this project, keeps the New thread button lit.
  const drafting =
    workspace.activeWorkspaceId === project.id &&
    workspace.activeThreadId === null &&
    !workspace.overview &&
    !workspace.board;

  const activeThread =
    plain && projectsOn
      ? workspace.threads.find(
          t =>
            t.id === workspace.activeThreadId && t.workspaceId === project.id,
        )
      : undefined;

  const owner = activeThread
    ? (activeThread.workspaceGroupId ?? 'default')
    : plain && projectsOn && drafting
      ? (workspace.activeDraftGroupId ??
        (workspace.activeDraftParentId &&
          workspace.threads.find(t => t.id === workspace.activeDraftParentId)
            ?.workspaceGroupId) ??
        'default')
      : undefined;

  useEffect(() => {
    if (owner) reveal(owner);
  }, [owner, activeThread?.id, reveal]);

  const allIds = useMemo(() => threads.map(t => t.id), [threads]);
  const boardAttention = useMemo(() => countBoardAttention(threads), [threads]);

  const hasWorktreesOnSide = project.worktrees.some(
    w => (w.placement ?? 'local') === activePlacement,
  );

  const canManageWorktrees =
    !plain && (canCreateWorktree || hasWorktreesOnSide);

  const showMachineSwitch = !plain && cloudOn && switchable;

  const isGit = canCreateWorktree || hasWorktreesOnSide;

  // The same read as the places' issues (shared, so not asked for twice): whether Linear is connected on this machine.
  const issues = useWorkspaceIssues(
    project.id,
    activePlacement,
    threads,
    activePlacement === 'local' || project.cloud?.state === 'ready',
  );

  const plainSidebarIssues = useMemo<SidebarIssues>(
    () => ({
      local: activePlacement === 'local' ? issues : null,
      cloud: activePlacement === 'cloud' ? issues : null,
      worktrees: {},
      worktreeTasks: {},
    }),
    [activePlacement, issues],
  );

  const groupBy = useThreadGroupBy(project.id);
  const issuesConnected = issues?.connected === true;
  const effectiveGroupBy = effectiveThreadGroupBy(groupBy, {
    isGit,
    issuesConnected,
  });

  const pendingRailClick = useSyncExternalStore(
    subscribeWorkspaceRailClick,
    getPendingWorkspaceRailClick,
  );

  useEffect(() => {
    if (!pendingRailClick || pendingRailClick.workspaceId !== project.id) {
      return;
    }

    // Wait for navigation to activate this workspace so ProjectThreads restores its active thread's machine side.
    if (workspace.activeWorkspaceId !== project.id) return;

    // ProjectThreads' child effects run before this effect and may have just updated side or switchable.
    // If so, wait for the re-render so placement, isGit, and effectiveGroupBy match what the sidebar displays.
    if (
      getMachineSide(project.id) !== side ||
      getSwitchable(project.id) !== switchable
    ) {
      return;
    }

    const click = consumeWorkspaceRailClick(project.id, pendingRailClick.seq);
    if (!click) return;

    telemetry.track('rail_item_clicked', {
      item: 'workspace',
      already_active: click.alreadyActive,
      placement: activePlacement,
      group_by: telemetryThreadGroupBy(effectiveGroupBy, isGit),
      bots_expanded: click.botsExpanded,
    });
  }, [
    pendingRailClick,
    project.id,
    workspace.activeWorkspaceId,
    side,
    switchable,
    activePlacement,
    effectiveGroupBy,
    isGit,
  ]);

  const setGroupBy = useCallback(
    (next: ThreadGroupBy, source: 'header' | 'menu') => {
      const nextEffective = effectiveThreadGroupBy(next, {
        isGit,
        issuesConnected,
      });

      setThreadGroupBy(project.id, next);

      if (nextEffective !== effectiveGroupBy) {
        telemetry.track('sidebar_group_by_changed', {
          group_by: telemetryThreadGroupBy(nextEffective, isGit),
          previous_group_by: telemetryThreadGroupBy(effectiveGroupBy, isGit),
          placement: activePlacement,
          is_git: isGit,
          source,
        });
      }
    },
    [project.id, isGit, issuesConnected, effectiveGroupBy, activePlacement],
  );

  // Offered on git workspaces (Worktree / PR status / Issue status) and on non-git workspaces when an issue tracker is connected (Threads / Issue status).
  const showGroupBy = isGit || issuesConnected;

  const renderPlain = ({group: target, visibleThreads}: FolderSection) => {
    const selected = !projectsOn || target.id === owner;
    const sorted = [...visibleThreads].sort(pinnedThenRecent);

    return effectiveGroupBy === 'status' ? (
      <PlainStatusGroupedList
        project={project}
        groupId={target.id}
        placement={activePlacement}
        threads={sorted}
        activeThreadId={workspace.activeThreadId}
        drafting={selected && drafting}
        draftParentId={workspace.activeDraftParentId ?? null}
        issues={issues}
        onOpenThread={onOpenThread}
      />
    ) : (
      <PlainThreadList
        project={project}
        workspace={workspace}
        own={sorted}
        drafting={selected && drafting}
        placement={activePlacement}
        groupId={target.id}
        newThread={() => startThread(target)}
        onOpenThread={onOpenThread}
      />
    );
  };

  return (
    <>
      <SidebarTop
        className="h-10"
        title={project.name}
        icon={
          <button
            type="button"
            title="Change icon"
            aria-label={`Change ${project.name}'s icon`}
            onClick={() => onEditProject(project)}
            // 24px to hover, but it takes the 16px of a row's icon, so the name lines up with the rows' text.
            className="-mx-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) hover:bg-floor-hover"
          >
            <ProjectGlyph icon={project.icon} size={15} />
          </button>
        }
        actions={
          <>
            {projectsOn && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <SidebarAction
                      ref={addButton}
                      aria-label="New project"
                      onMouseDown={event => {
                        if (naming) event.preventDefault();
                      }}
                      onClick={newProject}
                    >
                      <PlusIcon size={16} />
                    </SidebarAction>
                  }
                />
                <TooltipContent side="bottom">New project</TooltipContent>
              </Tooltip>
            )}
            <ProjectMenu
              project={project}
              threadIds={plain ? allIds : undefined}
              onEdit={() => onEditProject(project)}
              onNewThread={newThread}
              extra={
                !plain ? (
                  projectsOn && (
                    <>
                      {showGroupBy && (
                        <GroupByAction
                          value={groupBy}
                          onChange={setGroupBy}
                          isGit={isGit}
                          issuesConnected={issuesConnected}
                          submenu
                        />
                      )}
                      {canManageWorktrees && (
                        <DropdownMenuItem
                          onClick={() => requestManageWorktrees(project.id)}
                        >
                          <FolderGit2Icon size={13} />
                          Manage worktrees…
                          <MenuShortcut id="manage-worktrees" />
                        </DropdownMenuItem>
                      )}
                    </>
                  )
                ) : (
                  <>
                    {onOpenTerminal && (
                      <DropdownMenuItem
                        onClick={() =>
                          onOpenTerminal({
                            workspaceId: project.id,
                            worktreeId: null,
                          })
                        }
                      >
                        <TerminalIcon size={13} />
                        Open terminal
                      </DropdownMenuItem>
                    )}
                  </>
                )
              }
            />
          </>
        }
      />
      {/* The workspace's own pages sit above the scrolling threads list. */}
      <SidebarPages
        className={
          boardOn && projectsOn
            ? 'grid-cols-1'
            : boardOn || projectsOn
              ? 'grid-cols-2'
              : 'grid-cols-1'
        }
      >
        <SidebarPageButton
          className={boardOn && projectsOn ? 'justify-start' : undefined}
          active={overviewOpen}
          onClick={() => {
            onOpenThread?.();
            void host.openOverview(project.id);
          }}
        >
          <LayoutGridIcon size={13} />
          <span className="truncate">Threads</span>
        </SidebarPageButton>
        {projectsOn && (
          <SidebarPageButton
            className={boardOn && projectsOn ? 'justify-start' : undefined}
            active={groupPage?.tab === 'All projects'}
            onClick={() => {
              onOpenThread?.();
              openGroupPage(project.id, false, 'All projects');
            }}
          >
            <FolderGit2Icon size={13} />
            <span className="truncate">Projects</span>
          </SidebarPageButton>
        )}
        {boardOn && (
          <SidebarPageButton
            className={boardOn && projectsOn ? 'justify-start' : undefined}
            active={boardOpen}
            onClick={() => {
              onOpenThread?.();
              void host.openBoard(project.id);
            }}
          >
            <Columns3Icon size={13} />
            <span className="truncate">Board</span>
            {boardAttention > 0 && (
              <span className="rounded-full bg-warning-ink/15 px-1.5 py-px text-[10px] font-medium text-warning-ink tabular-nums">
                {boardAttention}
              </span>
            )}
          </SidebarPageButton>
        )}
      </SidebarPages>
      {/* With projects, the tree's rows fill to 4px from each edge (project-drop-zone): a 4px scrollbar lane, its
      thumb as thick as before, and 4px of padding stand in for the usual 8px lane. */}
      <SidebarScroll
        className={cn(
          'pt-1',
          projectsOn &&
            'pr-1 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:border-0',
        )}
      >
        {projectsOn && naming && (
          <NewProjectRow
            project={project}
            inputRef={nameInput}
            onClose={() => setNaming(false)}
            onEscape={() => addButton.current?.focus()}
          />
        )}
        {!projectsOn && (
          <div className="flex h-7 items-center justify-between pr-1">
            {showMachineSwitch ? (
              <MachineSwitch value={side} onChange={setSide} threads={own} />
            ) : (
              <span className="pl-2 type-caption font-medium uppercase tracking-wide text-muted-soft">
                Threads
              </span>
            )}
            <span className="flex items-center gap-0.5">
              {showGroupBy && (
                <GroupByAction
                  value={groupBy}
                  onChange={setGroupBy}
                  isGit={isGit}
                  issuesConnected={issuesConnected}
                />
              )}
              {(canCreateWorktree || canManageWorktrees) && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <SidebarAction
                        aria-label="Thread and worktree actions"
                        title="Thread and worktree actions"
                      />
                    }
                  >
                    <MoreIcon size={14} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={6}
                    className="min-w-48"
                  >
                    <DropdownMenuItem onClick={newThread}>
                      <ComposeIcon size={13} />
                      New thread
                      <MenuShortcut id="new-thread" />
                    </DropdownMenuItem>
                    {canCreateWorktree && (
                      <DropdownMenuItem
                        onClick={() => requestNewWorktree(project.id)}
                      >
                        <GitBranchPlusIcon size={13} />
                        New worktree…
                        <MenuShortcut id="new-worktree" />
                      </DropdownMenuItem>
                    )}
                    {canManageWorktrees && (
                      <DropdownMenuItem
                        onClick={() => requestManageWorktrees(project.id)}
                      >
                        <FolderGit2Icon size={13} />
                        Manage worktrees…
                        <MenuShortcut id="manage-worktrees" />
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </span>
          </div>
        )}
        {projectsOn && showMachineSwitch && (
          <MachineSwitch value={side} onChange={setSide} threads={own} />
        )}
        {projectsOn && plain && showGroupBy && (
          <SidebarCaption
            actions={
              <GroupByAction
                value={groupBy}
                onChange={setGroupBy}
                isGit={isGit}
                issuesConnected={issuesConnected}
              />
            }
          >
            Threads
          </SidebarCaption>
        )}
        {!plain && (
          <ProjectThreads
            {...places}
            project={project}
            workspace={workspace}
            folders={{folds, setFolded, reveal, newProject}}
            home={local}
            onOpenThread={onOpenThread}
            onNewThread={group => startThread(group, true)}
            onOpenConflicts={onOpenConflicts}
            onOpenPr={onOpenPr}
            onOpenCloudSettings={onOpenCloudSettings}
          />
        )}
        {plain && (
          <WorkspaceIssuesContext.Provider value={plainSidebarIssues}>
            {projectsOn ? (
              <ProjectFolders
                project={project}
                sections={sections}
                folders={{folds, setFolded, reveal, newProject}}
                onNewThread={startThread}
              >
                {renderPlain}
              </ProjectFolders>
            ) : (
              sections[0] && renderPlain(sections[0])
            )}
          </WorkspaceIssuesContext.Provider>
        )}
      </SidebarScroll>
      {footer}
    </>
  );
});

function PlainThreadList({
  project,
  workspace,
  own,
  placement,
  groupId,
  drafting,
  onOpenThread,
  newThread,
}: {
  project: Workspace;
  workspace: AppState;
  own: ThreadSummary[];
  placement: Placement;
  groupId: string;
  drafting: boolean;
  onOpenThread?: () => void;
  newThread: () => void;
}) {
  const hasDraft = useHasDraft(
    newThreadKey(project.id, null, placement, null, groupId),
  );

  const [showAll, setShowAll] = useState(false);
  const plainGroups = useMemo(() => groupPlaceThreads(own), [own]);

  const {
    shown: shownGroups,
    more,
    fewer,
  } = pageSlice(
    plainGroups,
    showAll ? plainGroups.length : LIMIT,
    LIMIT,
    g =>
      Boolean(g.root.pinned) ||
      groupContains(g, workspace.activeThreadId) ||
      groupContains(g, workspace.activeDraftParentId ?? null),
  );

  if (showAll && !fewer) setShowAll(false);

  const list = useRef<HTMLUListElement>(null);
  useGlide(
    list,
    shownGroups.map(g => g.root.id),
  );

  return (
    <>
      {/* A new thread being shaped, above the threads already started. */}
      <ul className="flex flex-col gap-px empty:hidden">
        <DraftItem
          project={project}
          place={placement}
          groupId={groupId}
          active={drafting && !workspace.activeDraftParentId}
          onOpen={onOpenThread}
        />
      </ul>
      {own.length === 0 && !hasDraft && !drafting && (
        <p className="mb-1 flex items-center gap-1 px-2 py-1 type-caption text-muted-soft">
          <span>No threads yet ·</span>
          <button
            type="button"
            onClick={newThread}
            className="cursor-pointer rounded-(--radius-xs) text-muted-ink underline-offset-2 transition-colors duration-(--duration-fast) hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
          >
            New thread
          </button>
        </p>
      )}
      {plainGroups.length > 0 && (
        <ul ref={list} className="flex flex-col gap-px">
          <ThreadGroupItems
            project={project}
            groups={shownGroups}
            activeThreadId={workspace.activeThreadId}
            draftParentId={
              drafting ? (workspace.activeDraftParentId ?? null) : null
            }
            onOpenThread={onOpenThread}
          />
        </ul>
      )}
      {(more > 0 || fewer) && (
        <button
          type="button"
          onClick={() => setShowAll(v => !v)}
          className="mt-px w-full cursor-pointer rounded-(--radius-sm) px-2 py-1.5 text-left type-caption text-muted-ink hover:bg-floor-hover hover:text-body-strong"
        >
          {fewer
            ? 'Show fewer'
            : `Show ${plainGroups.length - shownGroups.length} more`}
        </button>
      )}
    </>
  );
}

/**
 * The project's threads in the order its column lists them: by place on the side shown (Local, then worktrees in their
 * sidebar order), newest first in each.
 */
function byPlace(
  worktrees: Workspace['worktrees'],
  threads: ThreadSummary[],
  side: Placement,
): ThreadSummary[] {
  const places = [
    null,
    ...worktrees.filter(w => (w.placement ?? 'local') === side).map(w => w.id),
  ];

  return places.flatMap(id =>
    threads.filter(t =>
      id === null
        ? t.worktreeId === null && (t.placement ?? 'local') === side
        : t.worktreeId === id,
    ),
  );
}

/**
 * Home: New thread, then the most recently active threads across every project, each with its project's icon and
 * where it works. Runs of the old automations are listed with the bot that took each over, not here.
 */
export function HomeColumn({
  workspace,
  projectById,
  threads,
  footer,
  onNewThread,
  onOpenThread,
  overviewActive = false,
  onOverview,
}: {
  workspace: AppState;
  projectById: ReadonlyMap<string, Workspace>;
  /** The live (unarchived) threads. */
  threads: ThreadSummary[];
  footer?: ReactNode;
  onNewThread?: () => void;
  onOpenThread?: () => void;
  /** The Overview of every thread, across workspaces, is open. */
  overviewActive?: boolean;
  /** Opens the Overview of every thread, across workspaces. */
  onOverview?: () => void;
}): ReactNode {
  const [limit, setLimit] = useState(RECENT_PAGE);
  const [closedLimit, setClosedLimit] = useState(RECENT_PAGE);
  const [closedOpen, setClosedOpen] = useState(false);

  const recent = useMemo(() => {
    return [...threads].sort(byRecent).filter(t => {
      // An agent review is opened from its thread's Files view, never listed.
      if (t.reviewOf) return false;
      // A bot's own thread is opened from its conversation.
      if (t.privateTo) return false;
      // Runs of the old automations are listed with the bot that took each over.
      if (t.automationId) return false;

      return true;
    });
  }, [threads]);

  const {activeRecent, mergedRecent, states} = useMemo(() => {
    const states = new Map<string, ReturnType<typeof recentState>>();
    const active: ThreadSummary[] = [];
    const merged: ThreadSummary[] = [];

    for (const t of recent) {
      const state = recentState(t, projectById.get(t.workspaceId));
      states.set(t.id, state);
      if (state.finished) merged.push(t);
      else active.push(t);
    }

    return {activeRecent: active, mergedRecent: merged, states};
  }, [recent, projectById]);

  const closedExpanded = closedOpen;
  const archiveOrder = useMemo(
    () => (closedExpanded ? [...activeRecent, ...mergedRecent] : activeRecent),
    [activeRecent, mergedRecent, closedExpanded],
  );

  useArchiveOrder(archiveOrder);

  // New threads being shaped, across projects: above the recent ones, the last edited first.
  const projectsOn = useFeatureFlag('projects');
  const draftKeys = useNewThreadDraftKeys();

  const drafting =
    workspace.activeWorkspaceId !== null &&
    workspace.activeThreadId === null &&
    !workspace.overview &&
    !workspace.board
      ? newThreadKey(
          workspace.activeWorkspaceId,
          workspace.activeWorktreeId ?? null,
          workspace.activePlacement,
          workspace.activeDraftParentId,
          workspace.activeDraftGroupId,
        )
      : null;

  // The page open now is listed even before anything's typed in it, so it shows where the thread will land; when
  // it's left empty, it stays listed while its row folds shut.
  const [held, setHeld] = useState<string | null>(null);
  const [prevDrafting, setPrevDrafting] = useState(drafting);

  if (drafting !== prevDrafting) {
    setPrevDrafting(drafting);
    setHeld(prevDrafting);
  }

  const shownDraftKeys = useMemo(() => {
    const extra = [drafting, held].filter(
      (k, i, all): k is string =>
        k !== null && !draftKeys.includes(k) && all.indexOf(k) === i,
    );

    return extra.length > 0 ? [...extra, ...draftKeys] : draftKeys;
  }, [drafting, held, draftKeys]);

  const drafts = useMemo(() => {
    return shownDraftKeys.flatMap(key => {
      const parsed = parseNewThreadKey(key);
      if (!parsed) return [];
      const project = projectById.get(parsed.workspaceId);
      const {place, parentId, groupId} = parsed;
      const group = groupId
        ? project?.groups?.find(g => g.id === groupId)
        : undefined;

      // A removed project or worktree leaves its page behind; it has nowhere to open.
      if (
        !project ||
        (groupId && (!projectsOn || !group)) ||
        (place !== 'local' &&
          place !== 'cloud' &&
          !project.worktrees.some(w => w.id === place))
      )
        return [];

      return [{id: key, project, place, parentId, groupId}];
    });
  }, [shownDraftKeys, projectById, projectsOn]);

  const activePage = pageSlice(activeRecent, limit, RECENT_PAGE);
  const closedPage = pageSlice(mergedRecent, closedLimit, RECENT_PAGE);
  const shown = activePage.shown;

  if (limit > RECENT_PAGE && !activePage.fewer) {
    setLimit(RECENT_PAGE);
  }

  if (closedLimit > RECENT_PAGE && !closedPage.fewer) {
    setClosedLimit(RECENT_PAGE);
  }

  const list = useRef<HTMLUListElement>(null);
  useGlide(
    list,
    shown.map(t => t.id),
  );

  const renderThreadRow = (t: ThreadSummary) => {
    const project = projectById.get(t.workspaceId);
    const place = threadPlace(
      t,
      project,
      project ? localBranchOf(project) : null,
      project ? cloudBranchOf(project) : null,
    );

    const {finished} = states.get(t.id) ?? {};

    return (
      <RecentThreadRow
        key={t.id}
        thread={t}
        active={t.id === workspace.activeThreadId}
        project={project}
        place={place?.label}
        finished={finished}
        onOpen={onOpenThread}
      />
    );
  };

  return (
    <>
      <SidebarTop
        className="h-10"
        title="Recent"
        icon={
          <SidebarTopGlyph>
            <MessagesSquareIcon size={15} strokeWidth={1.9} />
          </SidebarTopGlyph>
        }
        actions={
          onNewThread && (
            // The new thread view keeps the button lit.
            <NewThreadAction
              active={
                workspace.activeWorkspaceId !== null &&
                workspace.activeThreadId === null &&
                !workspace.overview &&
                !workspace.board
              }
              onClick={onNewThread}
            />
          )
        }
      />
      {/* The column's own page, as a workspace's: every thread, across workspaces, to filter and sort. */}
      {onOverview && (
        <SidebarPages className="grid-cols-1">
          <SidebarPageButton active={overviewActive} onClick={onOverview}>
            <LayoutGridIcon size={13} />
            <span className="truncate">Overview</span>
          </SidebarPageButton>
        </SidebarPages>
      )}
      <SidebarScroll className="pt-1">
        {/* The same caption a workspace's column opens its list with. */}
        <SidebarCaption>Threads</SidebarCaption>
        <ul className="flex flex-col gap-px empty:hidden">
          {drafts.map((d, i) => (
            <DraftItem
              key={d.id}
              project={d.project}
              place={d.place}
              parentId={d.parentId}
              groupId={d.groupId}
              active={d.id === drafting}
              showProject
              localBranch={localBranchOf(d.project)}
              below={drafts[i + 1]}
              onOpen={onOpenThread}
              onGone={() => setHeld(h => (h === d.id ? null : h))}
            />
          ))}
        </ul>
        {activeRecent.length === 0 && mergedRecent.length === 0 ? (
          drafts.length === 0 && (
            <p className="px-2 py-1 type-small text-muted-ink">
              Your threads will show up here.
            </p>
          )
        ) : (
          <>
            {shown.length > 0 && (
              <ul ref={list} className="flex flex-col gap-px">
                {shown.map(renderThreadRow)}
              </ul>
            )}
            {/* The chevrons sit in the project icons' column. */}
            <MoreFewer
              more={activePage.more}
              fewer={activePage.fewer}
              onMore={() => setLimit(limit + RECENT_PAGE)}
              onFewer={() => setLimit(RECENT_PAGE)}
              className="mt-px px-2"
            />
            {mergedRecent.length > 0 && (
              <div className="mt-2 -ml-2 border-t border-hairline-soft pt-1 pl-2">
                <div
                  className={cn(
                    'opacity-[0.72] transition-opacity duration-(--duration-fast) ease-(--ease-out) hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none dark:opacity-[0.52] dark:hover:opacity-[0.92] dark:focus-within:opacity-[0.92]',
                    // Folded, a thread in here that needs you shows at full strength.
                    !closedExpanded &&
                      'has-[[data-need]]:opacity-100 dark:has-[[data-need]]:opacity-100',
                  )}
                >
                  <SidebarFoldRow>
                    <SidebarFold
                      open={closedExpanded}
                      count={mergedRecent.length}
                      onClick={() => setClosedOpen(v => !v)}
                    >
                      Closed
                    </SidebarFold>
                    {!closedExpanded && (
                      <span className="mr-auto ml-0.5 flex">
                        <NeedMark
                          threads={mergedRecent}
                          onOpenThread={onOpenThread}
                        />
                      </span>
                    )}
                  </SidebarFoldRow>
                  {closedExpanded && (
                    <>
                      <ul className="flex flex-col gap-px">
                        {closedPage.shown.map(renderThreadRow)}
                      </ul>
                      <MoreFewer
                        more={closedPage.more}
                        fewer={closedPage.fewer}
                        onMore={() => setClosedLimit(n => n + RECENT_PAGE)}
                        onFewer={() => setClosedLimit(RECENT_PAGE)}
                        className="mt-px px-2"
                      />
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </SidebarScroll>
      {footer}
    </>
  );
}

/**
 * A thread in Home's Recent list: its project's icon before its title, with the project's name and where the thread
 * works on hover. It takes those as plain values and makes the icon itself, so the memoized row under it re-renders
 * only when what it shows changed.
 */
const RecentThreadRow = memo(function RecentThreadRow({
  thread,
  active,
  project,
  place,
  finished,
  onOpen,
}: {
  thread: ThreadSummary;
  active: boolean;
  project: Workspace | undefined;
  /** Where the thread works: its worktree's name, Cloud, or the branch Local has checked out. */
  place: string | undefined;
  finished: ReturnType<typeof recentState>['finished'];
  onOpen?: () => void;
}): ReactNode {
  const note =
    finished === 'merged'
      ? 'Merged'
      : finished === 'closed'
        ? 'PR closed'
        : finished === 'deleted'
          ? 'Deleted'
          : null;

  return (
    <ThreadListRow
      thread={thread}
      active={active}
      icon={
        project && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className="flex items-center justify-center"
                  aria-label={project.name}
                />
              }
            >
              <ProjectGlyph icon={project.icon} size={14} />
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={6}>
              <span>{project.name}</span>
              {place && (
                <span className="ml-1.5 font-mono text-[11px] text-muted-soft">
                  {place}
                </span>
              )}
            </TooltipContent>
          </Tooltip>
        )
      }
      title={[thread.title, project?.name, place].filter(Boolean).join(' · ')}
      note={note}
      dimmed={Boolean(finished)}
      onOpen={onOpen}
    />
  );
});

/**
 * The open project's worktrees, mounted out of sight while Home shows, so what they offer outside the sidebar (the
 * palette's New worktree, which opens their dialog) keeps working. Memoized like the project column.
 */
export const HiddenPlaces = memo(function HiddenPlaces({
  project,
  workspace,
}: {
  project: Workspace;
  workspace: AppState;
}): ReactNode {
  const places = useProjectThreads(project, workspace.threads);

  const home = useWorktreeStatus(
    project.id,
    true,
    places.signature,
    homePlacement(workspace),
  );

  if (isPlainProject(home[0], project)) return null;

  return (
    <div hidden>
      <ProjectThreads
        {...places}
        project={project}
        workspace={workspace}
        home={home}
      />
    </div>
  );
});
