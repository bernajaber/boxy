import type {Bot, BotsView} from '@n8n-werk/protocol/host-api/bots';
import type {
  Project,
  ThreadSummary,
  Workspace,
} from '@n8n-werk/protocol/host-api/types';
import {
  AlertTriangleIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  GitBranchIcon,
  InboxIcon,
  LayersIcon,
  PlusIcon,
  SearchIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type {PanelTab} from '@/app/panel-state';
import {ComposeIcon} from '@/components/icons';
import {
  type ArtifactAt,
  ArtifactIcon,
  type Artifacts,
  KindTag,
  latest,
} from '@/features/artifacts';
import {BotFace} from '@/features/bots/bot-face';
import {moodOf} from '@/features/bots/bot-palette';
import {useModUiContext} from '@/features/mods';
import {type ProjectTabId, useProjectTabs} from '@/features/projects';
import {type SettingsTabId, useSettingsTabs} from '@/features/settings';
import {NEED_DOT, sideNeed} from '@/features/sidebar/thread-needs';
import {archiveThreads} from '@/lib/archive';
import {
  host,
  NEW_THREAD_EVENT,
  OPEN_BOARD_EVENT,
  OPEN_OVERVIEW_EVENT,
  OPEN_THREAD_EVENT,
} from '@/lib/host';
import type {Place} from '@/lib/places';
import {cn} from '@/lib/utils';

import {MobileBotsView} from './mobile-bots';
import {MobileGitSheet} from './mobile-git-sheet';
import {MobileInboxView} from './mobile-inbox';
import {MobileMoreView} from './mobile-more';
import {BottomTabButton} from './mobile-primitives';
import {MobileProjectDetailView} from './mobile-project-detail';
import {MobileSheet} from './mobile-sheet';
import {MobileThreadActionsSheet} from './mobile-thread-actions-sheet';
import {
  formatBotSchedule,
  type InboxFilter,
  indexThreadsById,
  type MobileScreen,
  type MobileTab,
  PANEL_TAB_LABELS,
  RECENT_PAGE,
  TAB_TITLES,
  type ThreadOrigin,
  threadStateKey,
} from './mobile-types';
import {MobileWorkspacesView} from './mobile-workspaces';

export function MobileShell({
  workspace,
  listedWorkspace,
  threadsByProject,
  project,
  thread,
  place,
  placeLabel,
  botsView,
  botThreads,
  openBotOf,
  memoryPendingCount,
  usageTotalLabel,
  // Active cover / page state
  showSettings,
  settingsTab,
  onSettingsTab,
  railNav,
  showingUsage,
  editingProject,
  projectTab,
  onProjectTab,
  hubTitle,
  showingChanges,
  showingConflicts,
  showingContext,
  showingNewArtifact,
  // Navigation & actions
  onNewThread,
  onOpenThread,
  readOnly = false,
  hasGit = true,
  onNewProject,
  onEditProject,
  onOpenBot,
  onNewBot,
  onBotSettings,
  onOpenMemory,
  onOpenScratchpad,
  onOpenSettings,
  onOpenUsage,
  onOpenPalette,
  onLeaveCovers,
  onOpenConflicts,
  onReviewAll,
  onOpenContext,
  // Workspace tools & Git state
  artifacts,
  onOpenArtifact,
  changesCount,
  conflictsCount,
  panelAllowed,
  shownPanelTabs,
  activePanelTab,
  onPanelTab,
  panels,
  sourceControl,
  toolsSheetOpen: controlledToolsSheetOpen,
  onToolsSheetOpenChange,
  // Bot panel state
  botPanelAllowed,
  botPanelHeader,
  botPanelBody,
  // Main content rendered by App
  mainContent,
}: {
  workspace: Workspace;
  listedWorkspace: Workspace;
  threadsByProject: Map<string, ThreadSummary[]>;
  project: Project | undefined;
  thread: ThreadSummary | undefined;
  place: Place | null;
  placeLabel: string | null;
  botsView: BotsView | null;
  botThreads: ThreadSummary[];
  openBotOf: Bot | undefined;
  memoryPendingCount: number;
  usageTotalLabel?: string | null;
  showSettings: boolean;
  settingsTab: SettingsTabId;
  onSettingsTab: (tab: SettingsTabId) => void;
  railNav: {title: string; label: string; content: ReactNode} | null;
  showingUsage: boolean;
  editingProject: Project | null | undefined;
  projectTab: ProjectTabId;
  onProjectTab: (tab: ProjectTabId) => void;
  hubTitle: string | null;
  showingChanges: boolean;
  showingConflicts: boolean;
  showingContext: boolean;
  showingNewArtifact: boolean;
  onNewThread: (
    projectId?: string,
    worktreeId?: string,
    placement?: 'local' | 'cloud',
  ) => void;
  onOpenThread: (threadId?: string) => void;
  readOnly?: boolean;
  hasGit?: boolean;
  onNewProject: () => void;
  onEditProject: (project: Project) => void;
  onOpenBot: (bot: Bot) => void;
  onNewBot: () => void;
  onBotSettings: (bot: Bot) => void;
  onOpenMemory: () => void;
  onOpenScratchpad: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onOpenUsage: () => void;
  onOpenPalette: () => void;
  onLeaveCovers: () => void;
  onOpenConflicts?: (target: Place) => void;
  onOpenTerminal?: (target: Place) => void;
  onReviewAll?: () => void;
  onOpenContext?: () => void;
  artifacts?: Artifacts;
  onOpenArtifact?: (at: ArtifactAt) => void;
  changesCount: number;
  conflictsCount: number;
  panelAllowed: boolean;
  shownPanelTabs: readonly PanelTab[];
  activePanelTab: PanelTab;
  onPanelTab: (tab: PanelTab) => void;
  panels: Record<PanelTab, ReactNode>;
  sourceControl: ReactNode;
  toolsSheetOpen?: boolean;
  onToolsSheetOpenChange?: (open: boolean) => void;
  botPanelAllowed: boolean;
  botPanelHeader?: ReactNode;
  botPanelBody?: ReactNode;
  mainContent: ReactNode;
}): ReactNode {
  const [tab, setTab] = useState<MobileTab>('inbox');
  const [screen, setScreen] = useState<MobileScreen>('root');
  const [returnToProject, setReturnToProject] = useState(false);
  const [viewedProjectId, setViewedProjectId] = useState<string | null>(null);
  const [recentLimit, setRecentLimit] = useState(RECENT_PAGE);
  const [origin, setOrigin] = useState<ThreadOrigin>('cloud');
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('all');

  const {snapshot: modUi} = useModUiContext();
  const [gitSheetOpen, setGitSheetOpen] = useState(false);
  const [uncontrolledToolsSheetOpen, setUncontrolledToolsSheetOpen] =
    useState(false);

  const toolsSheetOpen = controlledToolsSheetOpen ?? uncontrolledToolsSheetOpen;

  const setToolsSheetOpen = useCallback(
    (open: boolean) => {
      setUncontrolledToolsSheetOpen(open);
      onToolsSheetOpenChange?.(open);
    },
    [onToolsSheetOpenChange],
  );

  const [toolsTabOverride, setToolsTabOverride] = useState<'artifacts' | null>(
    null,
  );

  const [botSheetOpen, setBotSheetOpen] = useState(false);
  const [railNavOpen, setRailNavOpen] = useState(false);
  const [actionsTarget, setActionsTarget] = useState<{
    thread: ThreadSummary;
    fromThreadView: boolean;
  } | null>(null);

  const artifactList = useMemo(
    () => (artifacts ? Array.from(artifacts.byGroup.values()) : []),
    [artifacts],
  );

  const showingArtifactsTab =
    toolsTabOverride === 'artifacts' && artifactList.length > 0;

  const hasToolsSheet =
    (panelAllowed && shownPanelTabs.length > 0) || artifactList.length > 0;

  // Preserve scroll position of each root tab when navigating away & back.
  const rootScrollRef = useRef<HTMLDivElement>(null);
  const scrollByTabRef = useRef<Partial<Record<MobileTab, number>>>({});
  const historyDepthRef = useRef(0);
  const suppressPushRef = useRef(false);

  const isCloudOnly = !host.capabilities.local;

  const isThreadSubPage =
    showingChanges || showingConflicts || showingContext || showingNewArtifact;

  const anyCoverActive =
    showSettings ||
    railNav !== null ||
    showingUsage ||
    editingProject !== undefined ||
    hubTitle !== null ||
    isThreadSubPage;

  // Push browser history state when entering project/content screens so
  // native mobile swipe-back & browser Back navigate inside the app.
  const navigateScreen = useCallback((next: MobileScreen) => {
    setScreen(prev => {
      if (prev === next) return prev;

      if (next !== 'root' && !suppressPushRef.current) {
        try {
          window.history.pushState({loopMobileScreen: next}, '');
          historyDepthRef.current += 1;
        } catch {
          // Ignore in sandboxed iframe previews where pushState may be restricted.
        }
      }

      return next;
    });
  }, []);

  useEffect(() => {
    const onPopState = () => {
      if (gitSheetOpen) {
        setGitSheetOpen(false);

        return;
      }

      if (toolsSheetOpen) {
        setToolsSheetOpen(false);

        return;
      }

      if (botSheetOpen) {
        setBotSheetOpen(false);

        return;
      }

      if (railNavOpen) {
        setRailNavOpen(false);

        return;
      }

      if (actionsTarget) {
        setActionsTarget(null);

        return;
      }

      if (historyDepthRef.current > 0) {
        historyDepthRef.current -= 1;
      }

      suppressPushRef.current = true;

      if (screen === 'content') {
        if (isThreadSubPage) {
          onLeaveCovers();
        } else {
          if (anyCoverActive) onLeaveCovers();
          setScreen(returnToProject && viewedProjectId ? 'project' : 'root');
          setReturnToProject(false);
        }
      } else if (screen === 'project') {
        setScreen('root');
      }

      suppressPushRef.current = false;
    };

    window.addEventListener('popstate', onPopState);

    return () => window.removeEventListener('popstate', onPopState);
  }, [
    screen,
    isThreadSubPage,
    anyCoverActive,
    returnToProject,
    viewedProjectId,
    gitSheetOpen,
    toolsSheetOpen,
    setToolsSheetOpen,
    botSheetOpen,
    railNavOpen,
    actionsTarget,
    onLeaveCovers,
  ]);

  // Restore scroll position when returning to root or switching root tabs.
  useEffect(() => {
    if (screen !== 'root') return;
    const el = rootScrollRef.current;
    if (!el) return;
    const saved = scrollByTabRef.current[tab] ?? 0;
    el.scrollTop = saved;
  }, [screen, tab]);

  useEffect(() => {
    if (anyCoverActive) navigateScreen('content');
  }, [anyCoverActive, navigateScreen]);

  const prevSubPageRef = useRef(false);

  // Push a history entry when opening a thread sub-page (context, changes,
  // conflicts) while already on the content screen so swipe-back returns to
  // the thread instead of leaving it.
  useEffect(() => {
    const wasSubPage = prevSubPageRef.current;
    prevSubPageRef.current = isThreadSubPage;

    if (
      wasSubPage ||
      !isThreadSubPage ||
      screen !== 'content' ||
      suppressPushRef.current
    ) {
      return;
    }

    try {
      window.history.pushState({loopMobileScreen: 'subpage'}, '');
      historyDepthRef.current += 1;
    } catch {
      // Ignore in sandboxed iframe previews where pushState may be restricted.
    }
  }, [isThreadSubPage, screen]);

  useEffect(() => {
    const onOpen = () => {
      setScreen(prev => {
        if (prev === 'project') setReturnToProject(true);

        if (prev !== 'content') {
          try {
            window.history.pushState({loopMobileScreen: 'content'}, '');
            historyDepthRef.current += 1;
          } catch {
            // ignore
          }
        }

        return 'content';
      });
    };

    window.addEventListener(OPEN_THREAD_EVENT, onOpen);
    window.addEventListener(NEW_THREAD_EVENT, onOpen);
    window.addEventListener(OPEN_OVERVIEW_EVENT, onOpen);
    window.addEventListener(OPEN_BOARD_EVENT, onOpen);

    return () => {
      window.removeEventListener(OPEN_THREAD_EVENT, onOpen);
      window.removeEventListener(NEW_THREAD_EVENT, onOpen);
      window.removeEventListener(OPEN_OVERVIEW_EVENT, onOpen);
      window.removeEventListener(OPEN_BOARD_EVENT, onOpen);
    };
  }, []);

  const settingsTabs = useSettingsTabs();
  const projectTabs = useProjectTabs();

  const projectById = useMemo(
    () => new Map(listedWorkspace.projects.map(p => [p.id, p])),
    [listedWorkspace.projects],
  );

  // Pre-index all worktree names by ID for O(1) lookup in thread rows.
  const worktreeNameById = useMemo(() => {
    const map = new Map<string, string>();

    for (const p of listedWorkspace.projects) {
      for (const w of p.worktrees) {
        map.set(w.id, w.name);
      }
    }

    return map;
  }, [listedWorkspace.projects]);

  const botThreadById = useMemo(
    () => indexThreadsById(botThreads),
    [botThreads],
  );

  const liveThreads = useMemo(() => {
    const botIds = new Set((botsView?.bots ?? []).map(b => b.threadId));

    return listedWorkspace.threads
      .filter(t => !t.archivedAt && !botIds.has(t.id))
      .toSorted((a, b) => b.updatedAt - a.updatedAt);
  }, [listedWorkspace.threads, botsView]);

  const cloudThreads = useMemo(
    () => liveThreads.filter(t => t.placement === 'cloud'),
    [liveThreads],
  );

  const localThreads = useMemo(
    () => liveThreads.filter(t => t.placement !== 'cloud'),
    [liveThreads],
  );

  const inboxAttentionCount = useMemo(() => {
    const list = !isCloudOnly
      ? liveThreads
      : origin === 'cloud'
        ? cloudThreads
        : localThreads;

    let n = 0;

    for (const t of list) {
      if (
        t.status === 'waiting' ||
        t.status === 'running' ||
        t.failed ||
        t.interrupted ||
        t.unread
      ) {
        n += 1;
      }
    }

    return n;
  }, [isCloudOnly, liveThreads, origin, cloudThreads, localThreads]);

  const inboxNeed = useMemo(() => sideNeed(liveThreads), [liveThreads]);
  const botsNeed = useMemo(() => sideNeed(botThreads), [botThreads]);

  const viewedProject = useMemo(
    () =>
      (viewedProjectId ? projectById.get(viewedProjectId) : undefined) ??
      project ??
      listedWorkspace.projects[0],
    [viewedProjectId, projectById, project, listedWorkspace.projects],
  );

  const openThreadItem = useCallback(
    (threadId: string, fromProject = false) => {
      void host.openThread(threadId);
      onOpenThread(threadId);
      setReturnToProject(fromProject);
      navigateScreen('content');
    },
    [onOpenThread, navigateScreen],
  );

  const startNewThread = useCallback(
    (fromProject = false, targetProjectId?: string) => {
      const targetId =
        targetProjectId ??
        (fromProject
          ? viewedProject?.id
          : (project?.id ?? listedWorkspace.projects[0]?.id));

      onNewThread(targetId, undefined, isCloudOnly ? 'cloud' : undefined);
      setReturnToProject(fromProject);
      navigateScreen('content');
    },
    [
      viewedProject?.id,
      project?.id,
      listedWorkspace.projects,
      onNewThread,
      isCloudOnly,
      navigateScreen,
    ],
  );

  const goBackFromContent = useCallback(() => {
    setGitSheetOpen(false);
    setToolsSheetOpen(false);
    setBotSheetOpen(false);
    setRailNavOpen(false);
    setActionsTarget(null);

    if (isThreadSubPage) {
      onLeaveCovers();

      return;
    }

    if (anyCoverActive) onLeaveCovers();

    if (returnToProject && viewedProject) {
      setScreen('project');
    } else {
      setScreen('root');
    }

    setReturnToProject(false);
  }, [
    isThreadSubPage,
    anyCoverActive,
    onLeaveCovers,
    returnToProject,
    viewedProject,
    setToolsSheetOpen,
  ]);

  const handleOpenProject = useCallback(
    (projectId: string) => {
      setViewedProjectId(projectId);
      navigateScreen('project');
    },
    [navigateScreen],
  );

  const handleOriginChange = useCallback((next: ThreadOrigin) => {
    setOrigin(next);
    setInboxFilter('all');
    setRecentLimit(RECENT_PAGE);
  }, []);

  const handleNewProject = useCallback(() => {
    onNewProject();
    navigateScreen('content');
  }, [onNewProject, navigateScreen]);

  const handleOpenBot = useCallback(
    (bot: Bot) => {
      onOpenBot(bot);
      setReturnToProject(false);
      navigateScreen('content');
    },
    [onOpenBot, navigateScreen],
  );

  const handleBotSettings = useCallback(
    (bot: Bot) => {
      onBotSettings(bot);
      setReturnToProject(false);
      navigateScreen('content');
    },
    [onBotSettings, navigateScreen],
  );

  const handleNewBot = useCallback(() => {
    onNewBot();
    setReturnToProject(false);
    navigateScreen('content');
  }, [onNewBot, navigateScreen]);

  const handleOpenMemory = useCallback(() => {
    onOpenMemory();
    setReturnToProject(false);
    navigateScreen('content');
  }, [onOpenMemory, navigateScreen]);

  const handleOpenUsage = useCallback(() => {
    onOpenUsage();
    setReturnToProject(false);
    navigateScreen('content');
  }, [onOpenUsage, navigateScreen]);

  const handleOpenSettings = useCallback(
    (t?: SettingsTabId) => {
      onOpenSettings(t);
      setReturnToProject(false);
      navigateScreen('content');
    },
    [onOpenSettings, navigateScreen],
  );

  const isThreadView = !anyCoverActive && !openBotOf;

  const contentTitle = (() => {
    if (showSettings) return 'Settings';
    if (railNav) return railNav.label || railNav.title;
    if (showingUsage) return 'Usage & spend';
    if (editingProject === null) return 'New workspace';
    if (editingProject) return editingProject.name;
    if (hubTitle) return hubTitle;
    if (showingChanges) return 'Review changes';
    if (showingConflicts) return 'Resolve conflicts';
    if (showingContext) return 'Context';
    if (showingNewArtifact) return 'New artefact';
    if (openBotOf) return openBotOf.name;
    if (thread?.title && thread.title !== 'New thread') return thread.title;

    return 'New thread';
  })();

  const openBotThread = openBotOf
    ? botThreadById.get(openBotOf.threadId)
    : undefined;

  const openBotState = openBotThread ? threadStateKey(openBotThread) : null;

  const openBotSubtitle = (() => {
    if (!openBotOf) return '';
    if (openBotState === 'running') return 'Working…';
    if (openBotState === 'waiting') return 'Needs your approval';
    const parts = [
      formatBotSchedule(openBotOf),
      openBotOf.mcpServers?.length
        ? `${openBotOf.mcpServers.length} apps`
        : null,
    ].filter(Boolean);

    return parts.join(' · ') || 'Bot';
  })();

  const canOpenGitSheet = Boolean(
    isThreadView && project && !readOnly && hasGit,
  );

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface text-ink">
      {/* ================================================================ */}
      {/* ROOT SCREEN (4 tabs: Inbox, Workspaces, Bots, More)              */}
      {/* Kept mounted while hidden so tab scroll positions survive.       */}
      {/* ================================================================ */}
      <div
        className={cn(
          'flex h-full min-h-0 flex-1 flex-col bg-surface',
          screen !== 'root' && 'hidden',
        )}
        aria-hidden={screen !== 'root' || undefined}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline-soft bg-surface/95 px-4 pt-[max(0.625rem,env(safe-area-inset-top))] pb-2.5 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-[18px] font-semibold tracking-[-0.02em] text-ink">
              {TAB_TITLES[tab]}
            </h1>
            {tab === 'inbox' && inboxAttentionCount > 0 && (
              <span className="rounded-full bg-floor px-2 py-0.5 text-[11px] font-medium text-ink tabular-nums">
                {inboxAttentionCount}
              </span>
            )}
            {tab === 'bots' && (botsView?.bots.length ?? 0) > 0 && (
              <span className="rounded-full bg-floor px-2 py-0.5 text-[11px] font-medium text-muted-ink tabular-nums">
                {botsView?.bots.length ?? 0}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {tab !== 'more' && (
              <button
                type="button"
                onClick={onOpenPalette}
                aria-label="Search"
                className="flex size-10 items-center justify-center rounded-full text-muted-ink transition-colors hover:bg-floor hover:text-ink active:bg-floor-hover"
              >
                <SearchIcon size={17} strokeWidth={1.9} />
              </button>
            )}
            {tab === 'inbox' && (
              <button
                type="button"
                onClick={() => startNewThread(false)}
                aria-label="New thread"
                className="flex size-9 items-center justify-center rounded-full bg-ink text-surface transition-opacity active:opacity-80"
              >
                <ComposeIcon size={15} />
              </button>
            )}
            {tab === 'workspaces' && (
              <button
                type="button"
                onClick={handleNewProject}
                aria-label="New workspace"
                className="flex size-9 items-center justify-center rounded-full bg-ink text-surface transition-opacity active:opacity-80"
              >
                <PlusIcon size={16} strokeWidth={2.2} />
              </button>
            )}
            {tab === 'bots' && (
              <button
                type="button"
                onClick={handleNewBot}
                aria-label="New bot"
                className="flex size-9 items-center justify-center rounded-full bg-ink text-surface transition-opacity active:opacity-80"
              >
                <PlusIcon size={16} strokeWidth={2.2} />
              </button>
            )}
          </div>
        </header>

        <div
          ref={rootScrollRef}
          onScroll={e => {
            scrollByTabRef.current[tab] = e.currentTarget.scrollTop;
          }}
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain bg-surface pb-6"
        >
          {tab === 'inbox' && (
            <MobileInboxView
              projectsCount={listedWorkspace.projects.length}
              projectById={projectById}
              worktreeNameById={worktreeNameById}
              isCloudOnly={isCloudOnly}
              cloudThreads={cloudThreads}
              localThreads={localThreads}
              origin={origin}
              onOriginChange={handleOriginChange}
              filter={inboxFilter}
              onFilterChange={setInboxFilter}
              recentLimit={recentLimit}
              onShowMore={() => setRecentLimit(n => n + RECENT_PAGE)}
              onShowFewer={() => setRecentLimit(RECENT_PAGE)}
              onOpenThread={id => openThreadItem(id, false)}
              onThreadActions={t =>
                setActionsTarget({thread: t, fromThreadView: false})
              }
              onNewProject={handleNewProject}
              onNewThread={() => startNewThread(false)}
            />
          )}

          {tab === 'workspaces' && (
            <MobileWorkspacesView
              projects={listedWorkspace.projects}
              threadsByProject={threadsByProject}
              isCloudOnly={isCloudOnly}
              cloudThreads={cloudThreads}
              localThreads={localThreads}
              origin={origin}
              onOriginChange={handleOriginChange}
              onOpenProject={handleOpenProject}
              onNewThreadInProject={projectId =>
                startNewThread(false, projectId)
              }
              onNewProject={handleNewProject}
            />
          )}

          {tab === 'bots' && (
            <MobileBotsView
              bots={botsView?.bots ?? []}
              botThreadById={botThreadById}
              onOpenBot={handleOpenBot}
              onBotSettings={handleBotSettings}
              onNewBot={handleNewBot}
            />
          )}

          {tab === 'more' && (
            <MobileMoreView
              isCloudOnly={isCloudOnly}
              memoryPendingCount={memoryPendingCount}
              usageTotalLabel={usageTotalLabel}
              onOpenPalette={onOpenPalette}
              onOpenMemory={handleOpenMemory}
              onOpenScratchpad={() => {
                onOpenScratchpad();
                setReturnToProject(false);
                navigateScreen('content');
              }}
              onOpenUsage={handleOpenUsage}
              onOpenSettings={handleOpenSettings}
            />
          )}
        </div>

        <nav
          aria-label="Primary navigation"
          className="flex shrink-0 items-center border-t border-hairline-soft bg-surface/95 px-2 pb-[env(safe-area-inset-bottom)] backdrop-blur-md"
        >
          <BottomTabButton
            icon={
              <InboxIcon size={20} strokeWidth={tab === 'inbox' ? 2.1 : 1.75} />
            }
            label="Inbox"
            active={tab === 'inbox'}
            dot={inboxNeed?.dot ?? null}
            onClick={() => setTab('inbox')}
          />
          <BottomTabButton
            icon={
              <FolderIcon
                size={20}
                strokeWidth={tab === 'workspaces' ? 2.1 : 1.75}
              />
            }
            label="Workspaces"
            active={tab === 'workspaces'}
            onClick={() => setTab('workspaces')}
          />
          <BottomTabButton
            icon={
              <BotIcon size={20} strokeWidth={tab === 'bots' ? 2.1 : 1.75} />
            }
            label="Bots"
            active={tab === 'bots'}
            dot={botsNeed?.dot ?? null}
            onClick={() => setTab('bots')}
          />
          <BottomTabButton
            icon={
              <EllipsisIcon
                size={20}
                strokeWidth={tab === 'more' ? 2.1 : 1.75}
              />
            }
            label="More"
            active={tab === 'more'}
            badge={memoryPendingCount}
            onClick={() => setTab('more')}
          />
        </nav>
      </div>

      {/* ================================================================ */}
      {/* PROJECT DETAIL SCREEN                                            */}
      {/* ================================================================ */}
      {screen === 'project' && viewedProject && (
        <MobileProjectDetailView
          project={viewedProject}
          threads={threadsByProject.get(viewedProject.id) ?? []}
          worktreeNameById={worktreeNameById}
          isCloudOnly={isCloudOnly}
          origin={origin}
          onOriginChange={handleOriginChange}
          onBack={() => setScreen('root')}
          onEditProject={() => {
            onEditProject(viewedProject);
            setReturnToProject(true);
            navigateScreen('content');
          }}
          onNewThread={() => startNewThread(true, viewedProject.id)}
          onOpenThread={id => openThreadItem(id, true)}
          onThreadActions={t =>
            setActionsTarget({thread: t, fromThreadView: false})
          }
        />
      )}

      {/* ================================================================ */}
      {/* CONTENT SCREEN (Thread, Bot, Settings, Memory, Usage, Review)    */}
      {/* ================================================================ */}
      {screen === 'content' && (
        <div className="flex h-full min-h-0 flex-1 flex-col bg-surface">
          <header className="flex shrink-0 items-center gap-1 border-b border-hairline-soft bg-surface/95 px-2 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 backdrop-blur-md">
            <button
              type="button"
              onClick={goBackFromContent}
              aria-label="Back"
              className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted-ink transition-colors hover:bg-floor hover:text-ink active:bg-floor-hover"
            >
              <ChevronLeftIcon size={20} strokeWidth={2} />
            </button>

            {openBotOf && !anyCoverActive ? (
              <div className="flex min-w-0 flex-1 items-center gap-2.5 pr-1">
                <div className="relative shrink-0">
                  <BotFace
                    face={openBotOf.face}
                    mood={moodOf(openBotThread)}
                    size={30}
                  />
                  {openBotState && (
                    <span
                      className={cn(
                        'absolute -right-0.5 -bottom-0.5 ring-2 ring-surface',
                        NEED_DOT[openBotState],
                      )}
                    />
                  )}
                </div>
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[15px] leading-tight font-semibold text-ink">
                    {contentTitle}
                  </span>
                  <span className="mt-0.5 w-full truncate text-[11.5px] text-muted-ink">
                    {openBotSubtitle}
                  </span>
                </div>
              </div>
            ) : canOpenGitSheet ? (
              <button
                type="button"
                onClick={() => setGitSheetOpen(true)}
                className="flex min-w-0 flex-1 flex-col items-start rounded-lg px-1 py-0.5 text-left transition-colors active:bg-floor-hover"
              >
                <span className="w-full truncate text-[15px] leading-tight font-semibold text-ink">
                  {contentTitle}
                </span>
                {project && (
                  <span className="mt-0.5 flex w-full items-center gap-1 truncate text-[11.5px] text-muted-ink">
                    <span className="truncate">{project.name}</span>
                    {placeLabel && (
                      <>
                        <span className="text-muted-soft">·</span>
                        <span className="truncate font-mono text-[11px]">
                          {placeLabel}
                        </span>
                        <ChevronDownIcon
                          size={11}
                          className="shrink-0 text-muted-soft"
                        />
                      </>
                    )}
                  </span>
                )}
              </button>
            ) : (
              <div className="flex min-w-0 flex-1 flex-col items-start px-1 py-0.5">
                <span className="w-full truncate text-[15px] leading-tight font-semibold text-ink">
                  {contentTitle}
                </span>
                {isThreadView && project && (
                  <span className="mt-0.5 flex w-full items-center gap-1 truncate text-[11.5px] text-muted-ink">
                    <span className="truncate">{project.name}</span>
                    {placeLabel && (
                      <>
                        <span className="text-muted-soft">·</span>
                        <span className="truncate font-mono text-[11px]">
                          {placeLabel}
                        </span>
                      </>
                    )}
                    {readOnly && (
                      <>
                        <span className="text-muted-soft">·</span>
                        <span>Read-only</span>
                      </>
                    )}
                  </span>
                )}
              </div>
            )}

            <div className="flex shrink-0 items-center gap-1 pr-1">
              {canOpenGitSheet && (
                <button
                  type="button"
                  onClick={() => setGitSheetOpen(true)}
                  aria-label="Git & branch"
                  className={cn(
                    'flex h-9 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors',
                    conflictsCount > 0
                      ? 'bg-attention/15 text-attention-ink'
                      : changesCount > 0
                        ? 'bg-floor text-ink ring-1 ring-inset ring-hairline-soft'
                        : 'bg-floor text-muted-ink hover:text-ink',
                  )}
                >
                  {conflictsCount > 0 ? (
                    <AlertTriangleIcon size={13} />
                  ) : (
                    <GitBranchIcon size={13} />
                  )}
                  <span className="tabular-nums">
                    {conflictsCount > 0
                      ? conflictsCount
                      : changesCount > 0
                        ? changesCount
                        : 'Git'}
                  </span>
                </button>
              )}

              {isThreadView && hasToolsSheet && (
                <button
                  type="button"
                  onClick={() => {
                    if (
                      artifactList.length > 0 &&
                      (!panelAllowed || shownPanelTabs.length === 0)
                    ) {
                      setToolsTabOverride('artifacts');
                    }

                    setToolsSheetOpen(true);
                  }}
                  aria-label="Workspace tools & artifacts"
                  className="relative flex h-9 min-w-9 items-center justify-center gap-1 rounded-full bg-floor px-2.5 text-[12px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                >
                  <LayersIcon size={15} />
                  {artifactList.length > 0 && (
                    <span className="text-ink tabular-nums">
                      {artifactList.length}
                    </span>
                  )}
                </button>
              )}

              {botPanelAllowed && openBotOf && (
                <button
                  type="button"
                  onClick={() => setBotSheetOpen(true)}
                  aria-label="Bot panel"
                  className="flex size-9 items-center justify-center rounded-full bg-floor text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                >
                  <LayersIcon size={16} />
                </button>
              )}

              {railNav && (
                <button
                  type="button"
                  onClick={() => setRailNavOpen(true)}
                  aria-label={
                    railNav.title === 'Memory'
                      ? 'Memory topics'
                      : railNav.title === 'Bots'
                        ? 'Bots navigation'
                        : 'Scratchpad pads'
                  }
                  className="flex h-9 items-center gap-1 rounded-full bg-floor px-3 text-[12px] font-medium text-ink ring-1 ring-inset ring-hairline-soft"
                >
                  {railNav.title === 'Memory'
                    ? 'Topics'
                    : railNav.title === 'Bots'
                      ? 'Bots'
                      : 'Pads'}
                </button>
              )}

              {isThreadView && thread && (
                <button
                  type="button"
                  onClick={() =>
                    setActionsTarget({thread, fromThreadView: true})
                  }
                  aria-label="Thread actions"
                  className="flex size-9 items-center justify-center rounded-full text-muted-ink transition-colors hover:bg-floor hover:text-ink"
                >
                  <EllipsisIcon size={16} />
                </button>
              )}
            </div>
          </header>

          {/* Horizontal tab strip for Settings */}
          {showSettings && (
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline-soft bg-surface px-3 py-2 [scrollbar-width:none]">
              {settingsTabs.map(t => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSettingsTab(t.id)}
                  className={cn(
                    'flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors',
                    settingsTab === t.id
                      ? 'bg-ink text-surface'
                      : 'bg-floor text-muted-ink hover:bg-floor-hover hover:text-ink',
                  )}
                >
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
          )}

          {/* Horizontal tab strip for Project settings */}
          {editingProject && (
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline-soft bg-surface px-3 py-2 [scrollbar-width:none]">
              {projectTabs.map(t => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onProjectTab(t.id)}
                  className={cn(
                    'min-h-[34px] shrink-0 rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors',
                    projectTab === t.id
                      ? 'bg-ink text-surface'
                      : 'bg-floor text-muted-ink hover:bg-floor-hover hover:text-ink',
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}

          {/* Main content area */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden pb-[env(safe-area-inset-bottom)]">
            {mainContent}
          </div>
        </div>
      )}

      {/* ================================================================ */}
      {/* BOTTOM SHEETS (lazy-mounted when closed)                         */}
      {/* ================================================================ */}
      {project && hasGit && (
        <MobileGitSheet
          open={gitSheetOpen}
          onClose={() => setGitSheetOpen(false)}
          project={project}
          threads={workspace.threads}
          place={place}
          branchLabel={placeLabel}
          conflictsCount={conflictsCount}
          onOpenConflicts={
            onOpenConflicts && place ? () => onOpenConflicts(place) : undefined
          }
          onReviewAll={onReviewAll}
          sourceControl={sourceControl}
        />
      )}

      {hasToolsSheet && (
        <MobileSheet
          open={toolsSheetOpen}
          onClose={() => setToolsSheetOpen(false)}
          title="Workspace"
          subtitle={
            project
              ? `${project.name}${placeLabel ? ` · ${placeLabel}` : ''}`
              : undefined
          }
          tall
        >
          {(artifactList.length > 0 || shownPanelTabs.length > 1) && (
            <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline-soft px-4 py-2.5 [scrollbar-width:none]">
              {artifactList.length > 0 && (
                <button
                  type="button"
                  onClick={() => setToolsTabOverride('artifacts')}
                  className={cn(
                    'flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors',
                    showingArtifactsTab
                      ? 'bg-ink text-surface'
                      : 'bg-floor text-muted-ink hover:bg-floor-hover hover:text-ink',
                  )}
                >
                  <span>Artifacts</span>
                  <span className="tabular-nums opacity-75">
                    {artifactList.length}
                  </span>
                </button>
              )}
              {panelAllowed &&
                shownPanelTabs.map(t => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => {
                      setToolsTabOverride(null);
                      onPanelTab(t);
                    }}
                    className={cn(
                      'flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors',
                      !showingArtifactsTab && activePanelTab === t
                        ? 'bg-ink text-surface'
                        : 'bg-floor text-muted-ink hover:bg-floor-hover hover:text-ink',
                    )}
                  >
                    <span>
                      {PANEL_TAB_LABELS[t as keyof typeof PANEL_TAB_LABELS] ??
                        modUi.panels.find(p => `mod:${p.modId}:${p.id}` === t)
                          ?.title ??
                        t}
                    </span>
                    {t === 'changes' && changesCount > 0 && (
                      <span className="tabular-nums opacity-75">
                        {changesCount}
                      </span>
                    )}
                  </button>
                ))}
            </div>
          )}
          {toolsSheetOpen && (
            <div
              role="presentation"
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
              onClick={e => {
                if (
                  !showingArtifactsTab &&
                  activePanelTab === 'files' &&
                  (e.target as HTMLElement).closest('button[data-file-path]')
                ) {
                  setToolsSheetOpen(false);
                }
              }}
            >
              {showingArtifactsTab ? (
                <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
                  {artifactList.map((artifact, i) => {
                    const v = latest(artifact);
                    const count = artifact.versions.length;

                    return (
                      <button
                        key={artifact.group}
                        type="button"
                        onClick={() => {
                          setToolsSheetOpen(false);
                          onOpenArtifact?.({
                            group: artifact.group,
                            n: null,
                            page: 0,
                          });
                        }}
                        className="relative flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors active:bg-floor-hover"
                      >
                        {i < artifactList.length - 1 && (
                          <span
                            aria-hidden
                            className="pointer-events-none absolute right-4 bottom-0 left-[52px] h-px bg-hairline-soft"
                          />
                        )}
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-floor text-muted-ink">
                          <ArtifactIcon kind={v.kind} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[14px] font-medium text-ink">
                              {v.title}
                            </span>
                            {count > 1 && (
                              <span className="shrink-0 rounded-full bg-floor px-1.5 text-[11px] text-muted-ink tabular-nums">
                                v{v.n}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <KindTag kind={v.kind} />
                            {v.pages.length > 1 && (
                              <span className="text-[11.5px] text-muted-soft tabular-nums">
                                {v.pages.length} pages
                              </span>
                            )}
                          </div>
                        </div>
                        <ChevronRightIcon
                          size={15}
                          className="shrink-0 text-muted-soft"
                        />
                      </button>
                    );
                  })}
                </div>
              ) : (
                panels[activePanelTab]
              )}
            </div>
          )}
        </MobileSheet>
      )}

      {botPanelAllowed && openBotOf && (
        <MobileSheet
          open={botSheetOpen}
          onClose={() => setBotSheetOpen(false)}
          title={openBotOf.name}
          subtitle="Requests & folders"
          tall
        >
          <div className="shrink-0 border-b border-hairline-soft px-4 py-2">
            {botPanelHeader}
          </div>
          {botSheetOpen && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {botPanelBody}
            </div>
          )}
        </MobileSheet>
      )}

      {railNav && (
        <MobileSheet
          open={railNavOpen}
          onClose={() => setRailNavOpen(false)}
          title={railNav.title}
          tall
        >
          {railNavOpen && (
            <div
              role="presentation"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2"
              onClick={e => {
                if ((e.target as HTMLElement).closest('button, a')) {
                  setRailNavOpen(false);
                }
              }}
            >
              {railNav.content}
            </div>
          )}
        </MobileSheet>
      )}

      <MobileThreadActionsSheet
        open={Boolean(actionsTarget)}
        thread={actionsTarget?.thread ?? null}
        project={
          actionsTarget
            ? projectById.get(actionsTarget.thread.projectId)
            : undefined
        }
        worktreeName={
          actionsTarget?.thread.worktreeId
            ? worktreeNameById.get(actionsTarget.thread.worktreeId)
            : undefined
        }
        onClose={() => setActionsTarget(null)}
        onOpenContext={
          actionsTarget?.fromThreadView && onOpenContext && !readOnly
            ? () => {
                setActionsTarget(null);
                onOpenContext();
              }
            : undefined
        }
        onArchive={async t => {
          const wasViewing = Boolean(actionsTarget?.fromThreadView);
          await archiveThreads([t.id]);
          setActionsTarget(null);
          if (wasViewing) goBackFromContent();
        }}
        onDelete={async t => {
          const wasViewing = Boolean(actionsTarget?.fromThreadView);
          await host.deleteThread(t.id);
          setActionsTarget(null);
          if (wasViewing) goBackFromContent();
        }}
      />
    </div>
  );
}
