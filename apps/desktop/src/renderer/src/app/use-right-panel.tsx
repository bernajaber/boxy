import type {Checkout, Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  ModPanelContribution,
  ModRenderContext,
} from '@n8n-werk/protocol/host-api/mods';
import type {
  Project,
  ThreadSummary,
  Workspace,
} from '@n8n-werk/protocol/host-api/types';
import {type ComponentProps, useMemo} from 'react';

import {AgentSessionsPanel} from '@/features/agent-sessions/agent-sessions-panel';
import {ProjectTree} from '@/features/artifacts';
import {SourceControl} from '@/features/changes';
import type {useFileDiffs} from '@/features/changes/use-file-diffs';
import type {useGitState} from '@/features/changes/use-git-state';
import {IssuePanel} from '@/features/issues/issue-panel';
import {ModSlotRenderer} from '@/features/mods';
import type {Edge} from '@/features/panes';
import {PortsPanel} from '@/features/ports/ports-panel';
import {ScriptsPanel} from '@/features/scripts/scripts-panel';
import {SchedulesPanel} from '@/features/threads/schedules-panel';
import {ProjectPRs} from '@/features/workspace-groups/project-prs';

import {
  type BarPosition,
  modPanelTabId,
  type PanelDock,
  type PanelTab,
} from './panel-state';
import {PanelTabs} from './right-panel';

type SourceControlProps = ComponentProps<typeof SourceControl>;

export interface UseRightPanelOptions {
  explorerKey: string | null;
  isMobile: boolean;
  mobileToolsOpen: boolean;
  activePanelTab: PanelTab;
  setPanelTab: (tab: PanelTab) => void;
  shownPanelTabs: readonly PanelTab[];
  panelBadges: Partial<Record<PanelTab, number>>;
  barPosition: BarPosition;
  setBarPosition: (position: BarPosition) => void;
  panelDock: PanelDock;
  setPanelDock: (dock: PanelDock) => void;
  workspaceGitKnown: boolean;
  workspaceHasGit: boolean;
  revealForExplorer: {path: string; open?: boolean; n: number} | null;
  filesAdded: number;
  fileEdits: number;
  askNewFile: boolean;
  onAskedNewFile: () => void;
  createFile: (path: string) => Promise<string | null>;
  selectedTreePath: string | null;
  onSelectTreeFile: (path: string, newTab?: boolean, split?: Edge) => void;
  fileSearch: number;
  place: Place | null;
  localTerminalRunner: ((command: string, split?: Edge) => void) | undefined;
  gitAt: Checkout | null;
  currentProject: Project | undefined;
  workspace: Workspace | null | undefined;
  localPlace: Place | null;
  changes: SourceControlProps['changes'];
  diffs: ReturnType<typeof useFileDiffs>['diffs'];
  statuses: SourceControlProps['statuses'];
  review: SourceControlProps['comments'];
  viewed: SourceControlProps['viewed'];
  git: ReturnType<typeof useGitState>;
  running: boolean;
  cloudHere: boolean;
  projectWorktrees: {id: string; name: string}[];
  onOpenDiffFile: SourceControlProps['onOpenFile'];
  onViewAllChanges: () => void;
  onReviewBranch: (base: string | null) => void;
  onAskAgentText: (prompt: string) => void;
  onOpenConflicts?: SourceControlProps['onOpenConflicts'];
  prTabSignal?: number;
  onOpenPortUrl: (url: string, split?: Edge) => void;
  /** The open thread, for its Schedules tab; null when none is open or it's a bot's conversation. */
  scheduleThreadId: string | null;
  scheduleThreadStatus: ThreadSummary['status'] | undefined;
  scheduleThreadArchived: boolean;
  /** The open thread when it's linked to a Linear issue, for its Issue tab. */
  issueThread: ThreadSummary | null;
  /** Active mod-registered right/bottom panel tabs. */
  modPanels?: readonly ModPanelContribution[];
  /** Active workspace/thread context passed to mod panel renderers. */
  modContext?: ModRenderContext;
}

/** Builds the memoized right-panel tab contents, header, and side tab bar for both desktop and mobile sheets. */
export function useRightPanel(opts: UseRightPanelOptions) {
  const {
    explorerKey,
    isMobile,
    mobileToolsOpen,
    activePanelTab,
    setPanelTab,
    shownPanelTabs,
    panelBadges,
    barPosition,
    setBarPosition,
    panelDock,
    setPanelDock,
    workspaceGitKnown,
    workspaceHasGit,
    revealForExplorer,
    filesAdded,
    fileEdits,
    askNewFile,
    onAskedNewFile,
    createFile,
    selectedTreePath,
    onSelectTreeFile,
    fileSearch,
    place,
    localTerminalRunner,
    gitAt,
    currentProject,
    workspace,
    localPlace,
    changes,
    diffs,
    statuses,
    review,
    viewed,
    git,
    running,
    cloudHere,
    projectWorktrees,
    onOpenDiffFile,
    onViewAllChanges,
    onReviewBranch,
    onAskAgentText,
    onOpenConflicts,
    prTabSignal,
    onOpenPortUrl,
    scheduleThreadId,
    scheduleThreadStatus,
    scheduleThreadArchived,
    issueThread,
    modPanels = [],
    modContext,
  } = opts;

  const panelContents = useMemo(
    () => ({
      files: (
        // Keyed by thread, so each thread's tree starts at its own project.
        <ProjectTree
          key={explorerKey}
          active={
            isMobile
              ? mobileToolsOpen && activePanelTab === 'files'
              : activePanelTab === 'files'
          }
          hasGit={workspaceGitKnown ? workspaceHasGit : null}
          reveal={revealForExplorer}
          // Re-read when the user made a file, or the agent may have.
          refresh={filesAdded + fileEdits}
          askNew={askNewFile}
          onAskedNew={onAskedNewFile}
          onCreate={createFile}
          selected={selectedTreePath}
          onSelect={onSelectTreeFile}
          search={fileSearch}
        />
      ),
      agents: (
        <AgentSessionsPanel
          place={place}
          active={
            isMobile
              ? mobileToolsOpen && activePanelTab === 'agents'
              : activePanelTab === 'agents'
          }
          hasGit={workspaceHasGit}
          onRun={localTerminalRunner}
        />
      ),
      changes: (
        <SourceControl
          at={gitAt}
          project={currentProject ?? undefined}
          place={localPlace ?? undefined}
          changes={changes}
          diffs={diffs}
          statuses={statuses}
          comments={review}
          viewed={viewed}
          git={git}
          running={running}
          cloud={cloudHere}
          active={
            isMobile
              ? mobileToolsOpen && activePanelTab === 'changes'
              : activePanelTab === 'changes'
          }
          worktrees={projectWorktrees}
          onOpenFile={onOpenDiffFile}
          onViewAll={onViewAllChanges}
          onReviewBranch={onReviewBranch}
          onAskAgent={onAskAgentText}
          onOpenConflicts={onOpenConflicts}
          prTabSignal={prTabSignal}
        />
      ),
      ports: (
        <PortsPanel
          place={localPlace}
          active={
            isMobile
              ? mobileToolsOpen && activePanelTab === 'ports'
              : activePanelTab === 'ports'
          }
          onOpenUrl={onOpenPortUrl}
        />
      ),
      scripts: (
        <ScriptsPanel
          place={localPlace}
          active={
            isMobile
              ? mobileToolsOpen && activePanelTab === 'scripts'
              : activePanelTab === 'scripts'
          }
          onOpenInTerminal={localTerminalRunner}
        />
      ),
      schedules: scheduleThreadId ? (
        // Keyed by thread, so a schedule being typed isn't saved to the thread opened next.
        <SchedulesPanel
          key={scheduleThreadId}
          threadId={scheduleThreadId}
          status={scheduleThreadStatus}
          archived={scheduleThreadArchived}
        />
      ) : null,
      pulls:
        currentProject && workspace ? (
          <ProjectPRs side project={currentProject} workspace={workspace} />
        ) : null,
      issue: issueThread ? <IssuePanel thread={issueThread} /> : null,
      ...Object.fromEntries(
        modPanels.map(p => [
          modPanelTabId(p.modId, p.id),
          <ModSlotRenderer
            key={`${p.modId}:${p.id}`}
            modId={p.modId}
            kind="panel"
            slotId={p.id}
            title={p.title}
            context={modContext}
          />,
        ]),
      ),
    }),
    [
      explorerKey,
      isMobile,
      mobileToolsOpen,
      activePanelTab,
      workspaceGitKnown,
      workspaceHasGit,
      revealForExplorer,
      filesAdded,
      fileEdits,
      askNewFile,
      onAskedNewFile,
      createFile,
      selectedTreePath,
      onSelectTreeFile,
      fileSearch,
      place,
      localTerminalRunner,
      gitAt,
      currentProject,
      workspace,
      localPlace,
      changes,
      diffs,
      statuses,
      review,
      viewed,
      git,
      running,
      cloudHere,
      projectWorktrees,
      onOpenDiffFile,
      onViewAllChanges,
      onReviewBranch,
      onAskAgentText,
      onOpenConflicts,
      prTabSignal,
      onOpenPortUrl,
      scheduleThreadId,
      scheduleThreadStatus,
      scheduleThreadArchived,
      issueThread,
      modPanels,
      modContext,
    ],
  );

  const rightPanelHeader = useMemo(
    () =>
      // With the tabs on the side, each tab's own header names it.
      barPosition === 'top' && (
        <PanelTabs
          tab={activePanelTab}
          onTab={setPanelTab}
          tabs={shownPanelTabs}
          badges={panelBadges}
          modPanels={modPanels}
          position={barPosition}
          onPosition={setBarPosition}
          dock={panelDock}
          onDock={setPanelDock}
        />
      ),
    [
      barPosition,
      activePanelTab,
      setPanelTab,
      shownPanelTabs,
      panelBadges,
      modPanels,
      setBarPosition,
      panelDock,
      setPanelDock,
    ],
  );

  const rightPanelTabs = useMemo(
    () =>
      barPosition === 'side' && (
        <PanelTabs
          tab={activePanelTab}
          onTab={setPanelTab}
          tabs={shownPanelTabs}
          badges={panelBadges}
          modPanels={modPanels}
          position={barPosition}
          onPosition={setBarPosition}
          dock={panelDock}
          onDock={setPanelDock}
        />
      ),
    [
      barPosition,
      activePanelTab,
      setPanelTab,
      shownPanelTabs,
      panelBadges,
      modPanels,
      setBarPosition,
      panelDock,
      setPanelDock,
    ],
  );

  return {panelContents, rightPanelHeader, rightPanelTabs};
}
