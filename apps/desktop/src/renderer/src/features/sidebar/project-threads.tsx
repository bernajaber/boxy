import type {CreateWorktreeInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchPr,
  OutsideWorktree,
  Placement,
  Workspace,
  ThreadSummary,
  AppState,
  WorkspaceGroup,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {type ReactNode, useEffect, useMemo, useState} from 'react';

import {shareStructure} from '@/app/share-structure';
import {useFeatureFlag} from '@/features/feature-flags';
import {CloudPreviewDialog, CloudSecretsDialog} from '@/features/home';
import {worktreeIssueId, worktreeTaskLinks} from '@/features/issues/issue-link';
import {
  WorkspaceIssuesContext,
  type SidebarIssues,
  useWorkspaceIssues,
} from '@/features/issues/use-project-issues';
import {
  assignWorktree,
  defaultGroup,
  selectedGroup,
} from '@/features/workspace-groups/state';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {dismissNotice, showNotice} from '@/lib/notify';
import {pageSlice} from '@/lib/page-slice';
import type {Place} from '@/lib/places';
import {effectiveThreadGroupBy, useThreadGroupBy} from '@/lib/thread-group-by';

import {GitNotice} from './git-notice';
import {useHiddenWorktrees} from './hidden-worktrees';
import {setSwitchable, useMachineSide} from './machine-side';
import {ManageWorktreesDialog} from './manage-worktrees-dialog';
import {MoreFewer} from './more-fewer';
import {NewWorktreeDialog} from './new-worktree-dialog';
import {
  registerManageWorktrees,
  registerNewWorktree,
} from './new-worktree-request';
import {
  CloudSetupPlace,
  type Creating,
  type PlaceShared,
  PlaceTree,
  type Removing,
} from './place-tree';
import {PrGroupedTree} from './pr-grouped-tree';
import {
  ProjectFolders,
  type FolderSection,
  type FolderState,
} from './project-folder';
import {
  cloudFallbackThreads,
  cloudSidebarView,
  groupDraftPlace,
  hasProjectCloudGit,
  homePlacement,
} from './project-places';
import {ProjectThreadRow} from './project-thread-row';
import {StatusGroupedTree} from './status-grouped-tree';
import {useGitActions} from './use-git-actions';
import {useWorktreePrs, useWorktreeStatus} from './use-worktree-status';
import {cloudMenuItems} from './worktree-menu';

/** What a place's row says while a blocked change runs again with the go-ahead. */
const AGAIN_TEXT = {
  merge: 'Merging…',
  update: 'Updating…',
  rebase: 'Rebasing…',
} as const;

/** Local's state on a cloud-only server, which has no Local. */
const NO_STATUS = [null, async () => {}] as const;

let turns = 0;
/** The order worktrees were asked to be made or removed in, which is the order the host gets to them. */
const nextTurn = () => ++turns;

/**
 * A git project's places. A thread belongs to a place: Local, the project's own folders, or one of its worktrees; each
 * gets a row with the branch it has checked out and how it stands, and its threads listed under it, newest first. A
 * place folds into its row, which then counts its threads and shows what they need. A project without git has no
 * places: its column lists its threads on their own.
 */
export function ProjectThreads({
  project,
  workspace,
  threads,
  sections,
  group,
  signature,
  folders,
  home,
  onOpenThread,
  onNewThread,
  onOpenConflicts,
  onOpenPr,
  onOpenCloudSettings,
}: {
  project: Workspace;
  workspace: AppState;
  threads: ThreadSummary[];
  sections: FolderSection[];
  group: WorkspaceGroup;
  signature: string;
  /** Absent while Home keeps just the project's dialogs mounted. */
  folders?: FolderState;
  /**
   * The git state of the project's own checkout and a way to read it again, read by the project's row so it knows
   * whether there's git: Local's, or Cloud's on a cloud-only server (see `homePlacement`).
   */
  home: readonly [WorktreeStatus | null, () => Promise<void>];
  onOpenThread?: () => void;
  /** Starts a thread of a project's own, with no worktree. */
  onNewThread?: (group: WorkspaceGroup) => void;
  onOpenConflicts?: (place: Place) => void;
  /** Opens the in-app PR diff viewer for a worktree's pull request. */
  onOpenPr?: (target: {place: Place; pr: BranchPr; branch: string}) => void;
  /** Opens Settings → Cloud, where the cloud sandbox is set up. */
  onOpenCloudSettings?: () => void;
}): ReactNode {
  /** Opens the conflicts page for Local (null) or a worktree, when the app offers one. */
  const openConflicts = onOpenConflicts
    ? (worktreeId: string | null, placement?: Placement) =>
        onOpenConflicts({
          workspaceId: project.id,
          worktreeId,
          ...(placement === 'cloud' && {placement}),
        })
    : undefined;

  /** Opens the in-app PR diff viewer for a worktree's pull request. */
  const openPr = onOpenPr
    ? (
        worktreeId: string,
        pr: BranchPr,
        branch: string,
        placement?: Placement,
      ) =>
        onOpenPr({
          place: {
            workspaceId: project.id,
            worktreeId,
            ...(placement === 'cloud' && {placement}),
          },
          pr,
          branch,
        })
    : undefined;

  const active = workspace.activeWorkspaceId === project.id;

  // The place a new thread is being started in: 'local', 'cloud' or a worktree's id. While a thread is open, its own
  // row is the lit one, so no place is.
  const activePlace =
    active &&
    workspace.activeThreadId === null &&
    !workspace.overview &&
    !workspace.board
      ? (workspace.activeWorktreeId ??
        (workspace.activePlacement === 'cloud' ? 'cloud' : 'local'))
      : null;

  // On a cloud-only server the project's own checkout is Cloud's: there is no Local to list or switch to.
  const cloudHome = homePlacement(workspace) === 'cloud';
  const [localStatus, reloadLocal] = cloudHome ? NO_STATUS : home;

  const hasLocalWorktrees = project.worktrees.some(
    w => (w.placement ?? 'local') === 'local',
  );

  const localPrs = useWorktreePrs(
    project.id,
    !cloudHome && localStatus?.git === true && hasLocalWorktrees,
    signature,
    'local',
    project.worktrees.map(w => w.id),
  );

  const hasCloudWorktrees = project.worktrees.some(
    w => w.placement === 'cloud',
  );

  /** The machine whose places show: this computer's or Cloud's. */
  const [side, setSide] = useMachineSide(project.id);

  // Cloud is behind its feature flag: off, only this computer's places show, whatever side was saved.
  const cloudOn = useFeatureFlag('cloud');
  const projectsOn = useFeatureFlag('projects');
  const viewingCloud = cloudHome || (cloudOn && side === 'cloud');

  // Cloud's state is read from the project's machine, so only when the user is actually viewing Cloud (never wake
  // the cloud sandbox in the background while working on Local).
  const cloudRead = useWorktreeStatus(
    project.id,
    !cloudHome && viewingCloud && project.cloud?.state === 'ready',
    signature,
    'cloud',
  );

  const [cloudStatus, reloadCloud] = cloudHome ? home : cloudRead;

  const cloudPrs = useWorktreePrs(
    project.id,
    viewingCloud && project.cloud?.state === 'ready' && hasCloudWorktrees,
    signature,
    'cloud',
    project.worktrees.map(w => w.id),
  );

  // The Linear issues the threads link to, read on the machines whose places show, like their pull requests.
  const localIssues = useWorkspaceIssues(
    project.id,
    'local',
    threads,
    !cloudHome,
  );

  const cloudIssues = useWorkspaceIssues(
    project.id,
    'cloud',
    threads,
    viewingCloud && project.cloud?.state === 'ready',
  );

  const issues = useMemo<SidebarIssues>(
    () => ({
      local: localIssues,
      cloud: cloudIssues,
      worktrees: Object.fromEntries(
        project.worktrees.map(w => [
          w.id,
          worktreeIssueId(threads.filter(t => t.worktreeId === w.id)),
        ]),
      ),
      worktreeTasks: Object.fromEntries(
        project.worktrees.map(w => [
          w.id,
          worktreeTaskLinks(threads.filter(t => t.worktreeId === w.id)),
        ]),
      ),
    }),
    [localIssues, cloudIssues, project.worktrees, threads],
  );

  const groupBy = useThreadGroupBy(project.id);
  const git = useGitActions(project, threads, reloadLocal, reloadCloud);
  const {busy, notice, setNotice, run, reload} = git;
  // Capture the destination when the dialog opens, independently of later navigation.
  const [naming, setNaming] = useState<{
    placement: Placement;
    group: WorkspaceGroup;
    goAfter?: boolean;
  } | null>(null);

  const [editingSecrets, setEditingSecrets] = useState(false);
  const [openingPreview, setOpeningPreview] = useState(false);
  /** The worktree whose name is being edited in place. */
  const [renaming, setRenaming] = useState<string | null>(null);
  /** The worktrees being removed: each row says so until it's gone (or the removal failed). */
  const [removing, setRemoving] = useState<Removing[]>([]);
  /** The worktrees being made: a row each says so where it will appear, until it does (or making it failed). */
  const [creating, setCreating] = useState<Creating[]>([]);
  /** Worktrees on disk the sidebar doesn't have, read again whenever the project's worktrees or git state change. */
  const [outside, setOutside] = useState<OutsideWorktree[]>([]);
  const [managing, setManaging] = useState<
    'outside' | 'in-loop' | 'hidden' | null
  >(null);

  const {
    hiddenIds,
    hide: hideWorktreeIds,
    unhide: unhideWorktreeIds,
  } = useHiddenWorktrees(project.id);

  const outsideOn = !cloudHome && localStatus?.git === true;
  const tracked = project.worktrees.length;

  useEffect(() => {
    if (!outsideOn) return;
    let live = true;
    host
      .listOutsideWorktrees(project.id)
      // The same list keeps the one already drawn from, so the places don't draw again.
      .then(list => live && setOutside(prev => shareStructure(prev, list)))
      .catch(() => live && setOutside(prev => shareStructure(prev, [])));

    return () => {
      live = false;
    };
  }, [outsideOn, project.id, signature, tracked]);

  // Opening a thread (or starting one) on the other machine brings its side into view, so it's never hidden.
  const activeThread = active
    ? workspace.threads.find(t => t.id === workspace.activeThreadId)
    : undefined;

  const activeSide: Placement | null = active
    ? (activeThread?.placement ??
      (workspace.activeThreadId === null ? workspace.activePlacement : null) ??
      'local')
    : null;

  useEffect(() => {
    if (activeSide) setSide(activeSide === 'cloud' ? 'cloud' : 'local');
  }, [activeSide, workspace.activeThreadId, setSide]);

  // Cloud works on a clone of the project's git repository, so a project with a local git repo, a recorded remote repo
  // identity (synced from another computer), or an existing cloud machine can switch to Cloud.
  const cloudGit = hasProjectCloudGit(project);
  const switchable = !cloudHome && (localStatus?.git === true || cloudGit);
  /** Whether the project's own checkout is a git repository, which Cloud clones. */
  const hasGit =
    (cloudHome ? cloudStatus : localStatus)?.git === true || cloudGit;

  useEffect(() => {
    setSwitchable(project.id, switchable);
  }, [project.id, switchable]);

  // The palette's "New worktree…" opens this project's dialog on the checkout currently being viewed. Its status is
  // cached, so a folded project still knows it's a git repository. A non-git checkout (even on a synced project with a
  // remote repo recorded elsewhere) has no git repository here to branch from.
  const targetPlacement: Placement =
    cloudHome || (cloudOn && switchable && side === 'cloud')
      ? 'cloud'
      : 'local';

  const canWorktree =
    targetPlacement === 'cloud'
      ? cloudStatus?.git === true
      : localStatus?.git === true;

  useEffect(() => {
    if (!canWorktree) return;

    return registerNewWorktree(
      project.id,
      (target = projectsOn ? selectedGroup(project) : defaultGroup) => {
        setNaming({placement: targetPlacement, group: target, goAfter: true});
      },
    );
  }, [project, canWorktree, targetPlacement, projectsOn]);

  const canManage =
    canWorktree ||
    project.worktrees.some(w => (w.placement ?? 'local') === targetPlacement);

  useEffect(() => {
    if (!canManage) return;

    return registerManageWorktrees(project.id, () => {
      setManaging(
        targetPlacement === 'local' && outside.length > 0
          ? 'outside'
          : 'in-loop',
      );
    });
  }, [project.id, canManage, targetPlacement, outside.length]);

  /**
   * Makes a worktree behind the scenes. Its row appears where it will land, saying it's being made, and a notice says
   * so too, as the sidebar may be folded or hidden (from the palette): checking out a big repository takes a while.
   * Nothing waits for it to be allowed: while another worktree is being made or removed the host lines it up behind,
   * and its row says it's waiting. `after`: a new thread opens in it once it's made.
   */
  const createWorktree = (
    input: CreateWorktreeInput,
    group: WorkspaceGroup,
    after = false,
  ) => {
    const placement = input.placement ?? 'local';
    const branch = (
      input.branch ??
      input.existing ??
      input.adopt
        ?.split(/[\\/]+/)
        .filter(Boolean)
        .pop() ??
      ''
    ).replace(/^origin\//, '');

    const name = input.name ?? (branch || 'New worktree');
    const entry: Creating = {
      groupId: group.id,
      placement,
      name,
      branch: branch || null,
      from: input.existing ? null : (input.from ?? null),
      since: Date.now(),
      turn: nextTurn(),
    };

    setCreating(all => [...all, entry]);

    const progress = showNotice({
      tone: 'busy',
      title: input.adopt
        ? 'Adding worktree'
        : placement === 'cloud'
          ? 'Creating cloud worktree'
          : 'Creating worktree',
      lines: [
        branch
          ? `${branch} · this might take a few seconds`
          : 'This might take a few seconds',
      ],
      sticky: true,
    });

    void host
      .createWorktree(project.id, input)
      .then(async result => {
        setNotice({result});

        if (result.worktreeId && group.id !== 'default') {
          try {
            await assignWorktree(project.id, group.id, result.worktreeId);
          } catch (err) {
            showNotice({
              tone: 'error',
              title: `Worktree created but couldn't add it to ${group.name}`,
              lines: [ipcErrorMessage(err)],
            });
          }
        }

        // From the palette, the user goes on in the new worktree, as the sidebar may be folded or hidden.
        if (after && result.worktreeId)
          void host.newThread(project.id, result.worktreeId).catch(() => {});
      })
      .catch(err =>
        showNotice({
          tone: 'error',
          title: "Couldn't create the worktree",
          lines: [ipcErrorMessage(err)],
        }),
      )
      .finally(() => {
        dismissNotice(progress);
        setCreating(all => all.filter(c => c !== entry));
        void reload(placement);
      });
  };

  /**
   * Removes a worktree behind the scenes, its row saying so until the sidebar has read git again (so it never looks idle
   * while it's still listed). Like making one, it lines up behind any other worktree being made or removed.
   */
  const removeWorktree = (
    worktreeId: string,
    placement: Placement,
    force: boolean,
  ) => {
    // Removing deletes the worktree folder, which can take a while on a big checkout.
    const progress = showNotice({
      tone: 'busy',
      title: 'Removing worktree',
      lines: ['This might take a few seconds'],
      sticky: true,
    });

    const entry: Removing = {worktreeId, placement, turn: nextTurn()};
    setRemoving(all => [...all, entry]);

    void host
      .removeWorktree(project.id, worktreeId, {threads: 'archive', force})
      .then(result => {
        if (!result.blocked && !result.queued) unhideWorktreeIds([worktreeId]);
        setNotice({result});
      })
      .catch(err => setNotice({error: ipcErrorMessage(err)}))
      .finally(() => {
        dismissNotice(progress);
        void reload(placement).finally(() =>
          setRemoving(all => all.filter(r => r !== entry)),
        );
      });
  };

  const handleHideWorktrees = (ids: string[]) => {
    const added = hideWorktreeIds(ids);
    if (!added.length) return;
    const names = added.map(
      id => project.worktrees.find(w => w.id === id)?.name ?? id,
    );

    const title =
      added.length === 1
        ? `Hidden ${names[0]}`
        : `Hidden ${added.length} worktrees`;

    const noticeId = showNotice({
      tone: 'done',
      title,
      lines: ['Still on disk — restore anytime from Manage worktrees.'],
      actions: [
        {
          label: 'Undo',
          onClick: () => {
            unhideWorktreeIds(added);
            dismissNotice(noticeId);
          },
        },
      ],
    });
  };

  const handleUnhideWorktrees = (ids: string[]) => {
    const restored = unhideWorktreeIds(ids);
    if (!restored.length) return;
    const names = restored.map(
      id => project.worktrees.find(w => w.id === id)?.name ?? id,
    );

    showNotice({
      tone: 'done',
      title:
        restored.length === 1
          ? `Restored ${names[0]}`
          : `Restored ${restored.length} worktrees`,
    });
  };

  /** Adds the picked worktrees from disk in one go, with one notice for them all; none of them opens. */
  const importWorktrees = (paths: string[]) => {
    const progress = showNotice({
      tone: 'busy',
      title: `Adding ${paths.length} ${paths.length === 1 ? 'worktree' : 'worktrees'}`,
      lines: ['This might take a few seconds'],
      sticky: true,
    });

    void host
      .importWorktrees(project.id, paths)
      .then(result => setNotice({result}))
      .catch(err => setNotice({error: ipcErrorMessage(err)}))
      .finally(() => {
        dismissNotice(progress);
        void reload('local');
      });
  };

  /** Deletes the picked worktrees from disk in one go, with one notice for them all. */
  const deleteOutsideWorktrees = (paths: string[]) => {
    const progress = showNotice({
      tone: 'busy',
      title: `Deleting ${paths.length} ${paths.length === 1 ? 'worktree' : 'worktrees'}`,
      lines: ['This might take a few seconds'],
      sticky: true,
    });

    void host
      .deleteOutsideWorktrees(project.id, paths)
      .then(result => setNotice({result}))
      .catch(err => setNotice({error: ipcErrorMessage(err)}))
      .finally(() => {
        dismissNotice(progress);
        // The sidebar's own worktrees didn't change, so nothing else reads the list again.
        void host
          .listOutsideWorktrees(project.id)
          .then(setOutside, () => setOutside([]));
      });
  };

  const newWorktree = naming && (
    <NewWorktreeDialog
      workspaceId={project.id}
      placement={naming.placement}
      current={
        (naming.placement === 'cloud' ? cloudStatus : localStatus)?.branch ??
        null
      }
      onClose={() => {
        setNaming(null);
      }}
      onCreate={input => createWorktree(input, naming.group, naming.goAfter)}
    />
  );

  const manageWorktrees = managing && (
    <ManageWorktreesDialog
      project={project}
      placement={targetPlacement}
      threads={threads}
      status={targetPlacement === 'cloud' ? cloudStatus : localStatus}
      prs={targetPlacement === 'cloud' ? cloudPrs : localPrs}
      found={targetPlacement === 'local' ? outside : []}
      initialTab={managing}
      hiddenIds={hiddenIds}
      onHideWorktrees={handleHideWorktrees}
      onUnhideWorktrees={handleUnhideWorktrees}
      onClose={() => setManaging(null)}
      onImport={importWorktrees}
      onDeleteOutside={deleteOutsideWorktrees}
      onRemoveWorktree={(id, force) =>
        removeWorktree(id, targetPlacement, force)
      }
      onOpenWorktree={id => void git.goTo(id)}
      onNewWorktree={
        canWorktree
          ? () => {
              setManaging(null);
              setNaming({placement: targetPlacement, group});
            }
          : undefined
      }
    />
  );

  const reveal = folders?.reveal;
  const activeThreadId = active ? workspace.activeThreadId : null;
  const owner = sections.find(section => {
    if (activeThreadId)
      return section.visibleThreads.some(
        thread => thread.id === activeThreadId,
      );
    if (!activePlace) return false;
    if (activePlace === 'local' || activePlace === 'cloud')
      return section.group.id === (workspace.activeDraftGroupId ?? 'default');

    return section.visibleWorktrees.some(w => w.id === activePlace);
  })?.group.id;

  useEffect(() => {
    if (owner) reveal?.(owner);
  }, [owner, activeThreadId, activePlace, reveal]);

  if (!folders)
    return (
      <>
        {newWorktree}
        {manageWorktrees}
      </>
    );

  /** The project's first bound folder: Local's path, where its terminal opens. */
  const folder =
    project.sources.find(
      (a): a is Extract<Workspace['sources'][number], {kind: 'folder'}> =>
        a.kind === 'folder' && Boolean(a.path),
    )?.path ?? null;

  const renderTree = ({
    group,
    visibleWorktrees,
    visibleThreads,
  }: FolderSection) => {
    const draftPlace = groupDraftPlace(
      activePlace,
      workspace.activeDraftGroupId,
      group.id,
    );

    const shownWorktrees = visibleWorktrees.filter(w => !hiddenIds.has(w.id));
    const hiddenCount = visibleWorktrees.filter(
      w => (w.placement ?? 'local') === targetPlacement && hiddenIds.has(w.id),
    ).length;

    const shared: PlaceShared = {
      project,
      visibleWorktrees: shownWorktrees,
      groupId: group.id,
      threads: visibleThreads,
      activeThreadId: active ? workspace.activeThreadId : null,
      draftPlace,
      draftParentId: draftPlace
        ? (workspace.activeDraftParentId ?? null)
        : null,
      onOpenThread,
      onNewThread: onNewThread && (() => onNewThread(group)),
      // A worktree being made or removed holds the project's other git changes, which the host would refuse meanwhile.
      git: {...git, busy: busy || creating.length > 0 || removing.length > 0},
      placeOf: (key: string, own: ThreadSummary[]) => ({
        active: draftPlace === key,
        onOpenThread,
        threads: own,
        activity: git.activity?.at === key ? git.activity : null,
        jobs: workspace.gitJobs.filter(
          j =>
            j.workspaceId === project.id &&
            (key === 'local' || key === 'cloud'
              ? j.placement === key &&
                (j.worktreeId === null || Boolean(j.also?.includes(null)))
              : j.worktreeId === key || Boolean(j.also?.includes(key))),
        ),
      }),
      openConflicts,
      openPr,
      onNewWorktree: placement => setNaming({placement, group}),
      creating,
      removing,
      onCreateWorktree: input => createWorktree(input, group),
      onRemoveWorktree: removeWorktree,
      outsideCount: outsideOn && group.id === 'default' ? outside.length : 0,
      onImportWorktrees: () => setManaging('outside'),
      hiddenCount,
      onManageHidden: () => setManaging('hidden'),
      onHideWorktree: id => handleHideWorktrees([id]),
    };

    // Grouped by issue status (only while connected) or by PR status (only on git placements), else falls back to default.
    const treeFor = (pl: Placement) => {
      const status = pl === 'local' ? localStatus : cloudStatus;
      const hasWorktrees =
        pl === 'local' ? hasLocalWorktrees : hasCloudWorktrees;

      const effective = effectiveThreadGroupBy(groupBy, {
        isGit: status?.git === true || hasWorktrees,
        issuesConnected: issues[pl]?.connected === true,
      });

      if (effective === 'pr') return PrGroupedTree;
      if (effective === 'status') return StatusGroupedTree;

      return PlaceTree;
    };

    const tree = (pl: Placement) => {
      const Tree = treeFor(pl);

      return (
        <Tree
          key={pl}
          shared={shared}
          placement={pl}
          status={pl === 'local' ? localStatus : cloudStatus}
          prs={pl === 'local' ? localPrs : cloudPrs}
          folder={folder}
          cloudItems={cloudMenuItems({
            project,
            busy,
            onOpenPreview: () => setOpeningPreview(true),
            onEditSecrets: () => setEditingSecrets(true),
            onOpenCloudSettings,
            onError: error => setNotice({error}),
          })}
          renaming={renaming}
          onRenaming={setRenaming}
        />
      );
    };

    // Cloud works on a clone of the project's git repository, so on a local host a project without git has no Cloud.
    // On a cloud-only host (`cloudHome`), always show the Cloud tree (once ready) or setup row, plus any synced threads
    // not already listed in Cloud places so the sidebar never renders blank.
    const cloudReady = project.cloud?.state === 'ready';
    const cloudView = cloudSidebarView({cloudHome, hasGit, cloudReady});
    if (targetPlacement === 'local') return tree('local');

    let cloudPrimary: ReactNode = null;

    if (cloudView === 'tree') cloudPrimary = tree('cloud');
    else if (cloudView === 'setup' && group.id === 'default') {
      cloudPrimary = (
        <CloudSetupPlace
          key="cloud"
          shared={shared}
          cloudAvailable={workspace.placements.includes('cloud')}
          onOpenCloudSettings={onOpenCloudSettings}
        />
      );
    }

    const fallbackThreads = cloudHome
      ? cloudFallbackThreads(project, visibleThreads, cloudReady).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        )
      : [];

    if (!fallbackThreads.length) return cloudPrimary;

    return (
      <>
        {cloudPrimary}
        <FallbackThreads
          project={project}
          threads={fallbackThreads}
          cloudReady={cloudReady}
          activeThreadId={activeThreadId}
          onOpenThread={onOpenThread}
        />
      </>
    );
  };

  return (
    <div className="space-y-1">
      {/* Git work running in a place says so on that place's row. */}
      <WorkspaceIssuesContext.Provider value={issues}>
        <div aria-busy={busy}>
          {projectsOn ? (
            <ProjectFolders
              project={project}
              sections={sections}
              folders={folders}
              onNewThread={onNewThread}
              worktrees
              canWorktree={canWorktree}
            >
              {renderTree}
            </ProjectFolders>
          ) : (
            sections[0] && renderTree(sections[0])
          )}
        </div>
      </WorkspaceIssuesContext.Provider>

      {editingSecrets && (
        <CloudSecretsDialog
          project={project}
          onClose={() => setEditingSecrets(false)}
        />
      )}

      {openingPreview && (
        <CloudPreviewDialog
          project={project}
          onClose={() => setOpeningPreview(false)}
        />
      )}

      {newWorktree}

      {manageWorktrees}

      {notice && (
        <GitNotice
          notice={notice}
          onDismiss={gone => setNotice(n => (n === gone ? null : n))}
          onResolve={
            notice.inLocal || notice.worktreeId
              ? () => {
                  const msg = notice.result?.message ?? '';
                  const operation =
                    notice.again?.verb === 'rebase' || /\brebase\b/i.test(msg)
                      ? 'rebase'
                      : notice.again?.verb === 'merge' || /\bmerge\b/i.test(msg)
                        ? 'merge'
                        : undefined;

                  void git.askAgent(
                    notice.inLocal ? null : (notice.worktreeId ?? null),
                    notice.placement ?? 'local',
                    notice.result?.conflicts ?? [],
                    operation,
                  );
                }
              : undefined
          }
          onResolveManually={
            openConflicts && (notice.inLocal || notice.worktreeId)
              ? () => {
                  openConflicts(
                    notice.inLocal ? null : (notice.worktreeId ?? null),
                    notice.placement,
                  );

                  setNotice(null);
                }
              : undefined
          }
          onFix={
            notice.result?.blocked && notice.again
              ? () => {
                  const blocked = notice.result?.blocked;
                  const again = notice.again;
                  if (!blocked || !again) return;
                  const text = AGAIN_TEXT[again.verb];
                  void run(() => again.run(blocked), {
                    activity: {
                      at: notice.worktreeId ?? notice.placement ?? 'local',
                      text,
                      title: text.slice(0, -1),
                    },
                    worktreeId: notice.worktreeId,
                    inLocal: notice.inLocal,
                    again,
                    placement: notice.placement,
                  });
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

function FallbackThreads({
  threads: fallbackThreads,
  project,
  cloudReady,
  activeThreadId,
  onOpenThread,
}: {
  threads: ThreadSummary[];
  project: Workspace;
  cloudReady: boolean;
  activeThreadId: string | null;
  onOpenThread?: () => void;
}) {
  const [fallbackLimit, setFallbackLimit] = useState(12);
  const {
    shown: shownFallback,
    more,
    fewer,
  } = pageSlice(
    fallbackThreads,
    fallbackLimit,
    12,
    t => t.id === activeThreadId,
  );

  if (fallbackLimit > 12 && !fewer) setFallbackLimit(12);

  return (
    <div className="mt-2.5 border-t border-hairline-soft pt-2.5">
      {cloudReady && (
        <p className="mb-1 px-2 type-caption text-muted-soft">
          Synced from local
        </p>
      )}
      <ul className="flex flex-col gap-px">
        {shownFallback.map(t => (
          <ProjectThreadRow
            key={t.id}
            project={project}
            thread={t}
            active={t.id === activeThreadId}
            onOpen={onOpenThread}
          />
        ))}
      </ul>
      <MoreFewer
        more={more}
        fewer={fewer}
        onMore={() => setFallbackLimit(n => n + 12)}
        onFewer={() => setFallbackLimit(12)}
        className="mt-px px-2"
      />
    </div>
  );
}
