import {
  MAX_ATTACHMENTS,
  type MessageIntent,
  parseConfirmAnswer,
  type ScratchpadLinkTarget,
} from '@n8n-werk/protocol';
import {workspaceBoardStages} from '@n8n-werk/protocol/host-api/board';
import type {Bot, BotInput} from '@n8n-werk/protocol/host-api/bots';
import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {ModRenderContext} from '@n8n-werk/protocol/host-api/mods';
import type {
  BranchPr,
  ChangeStage,
  Workspace,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {usesWorkspaceThreads} from '@n8n-werk/protocol/host-api/types';
import {
  BotIcon,
  CircleAlertIcon,
  FileDiffIcon,
  GaugeIcon,
  GitMergeIcon,
  LaptopIcon,
  LayersIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PanelTopIcon,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {CSSProperties, ReactNode, SetStateAction} from 'react';
import {flushSync} from 'react-dom';

import {AppContextMenu} from '@/components/app-context-menu';
import {PaperclipIcon} from '@/components/icons';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {UnexpectedSignOutDialog} from '@/components/unexpected-sign-out-dialog';
import {
  type ArtifactFix,
  ArtifactsContext,
  type ArtifactsContextValue,
  collectArtifacts,
  type FileTab,
  getDraft,
  isFileTabId,
  shapesArtifacts,
  startNewFile,
  useCreatedPaths,
  useDirtyPaths,
  versionAt,
} from '@/features/artifacts';
import {
  botPeers,
  BotRequestsScope,
  BotsOverviewNav,
  BotsOverviewPages,
  confirmDeleteBot,
  FoldersPanel,
  lastBot,
  RequestsLine,
  RequestsPanel,
  rememberBot,
  runRoutineNow,
  useBotProjectIds,
  useBots,
} from '@/features/bots';
import {computeBotWork} from '@/features/bots/bot-owner';
import {useBotOwners} from '@/features/bots/bot-owner-context';
import {botsInWorkspace, computeBotWaitingMap} from '@/features/bots/bot-tree';
import {BotsProvider} from '@/features/bots/bots-provider';
import {countRelayedAsks} from '@/features/browser/agent-ask';
import {browserTitle, isBrowserTabId} from '@/features/browser/browser-tabs';
import {
  anchor,
  ChangesBar,
  type ChangesScopeMode,
  CompareBase,
  fileChanges,
  formatReview,
  getReviewDrafts,
  isDotfilePath,
  touchesFiles,
  fileStatus,
  GuideNav,
  type ReviewMode,
  useBranchComparison,
  useFileDiffs,
  useGitState,
  useIndex,
  useReview,
  withOtherFiles,
} from '@/features/changes';
import {
  appCommands,
  THREADS_PAGE,
  threadSearchCommand,
} from '@/features/command-palette/app-commands';
import {CommandPalette} from '@/features/command-palette/command-palette';
import {QuickOpen} from '@/features/command-palette/quick-open';
import {quickOpenPlaces} from '@/features/command-palette/quick-open-logic';
import {
  commentsMessage,
  CommentsTray,
  pendingCount,
  QuoteCapture,
  ThreadCommentsContext,
} from '@/features/comments';
import {
  BtwCard,
  CloudProgressBar,
  Composer,
  ComposerControls,
  ComposerDock,
  ConflictGate,
  GitQueueBar,
  QueueBar,
  StaleBranchTab,
  useAttachments,
  useBtw,
  useFileDrop,
  WorkspaceLine,
} from '@/features/composer';
import {clearFreshWorktree} from '@/features/composer/fresh-worktree';
import {
  fillDraft,
  keptDrafts,
  replaceDraft,
  resetNewThread,
  useHasDraft,
} from '@/features/composer/kept-drafts';
import {segmentsToText} from '@/features/composer/segments';
import {
  ContextPanel,
  ContextToggle,
  textOf,
  useThreadContext,
  observationsAt,
  windowAt,
} from '@/features/context-meter';
import {FEATURE_FLAGS, useFeatureFlag} from '@/features/feature-flags';
import {useInterviewPrompt} from '@/features/feedback';
import {useFindShortcut} from '@/features/find/use-find-shortcut';
import {WebFindBar} from '@/features/find/web-find-bar';
import {BackdropHostContext} from '@/features/home';
import type {HubView} from '@/features/hub';
import {
  McpIconsContext,
  OpenMcpSettingsContext,
  useMcpIcons,
  useMcpInstallListener,
} from '@/features/mcp';
import {MemoryNav, type MemoryView, useMemory} from '@/features/memory';
import {
  EMPTY_DIRECTORY,
  type MentionDirectory,
  MentionDirectoryContext,
  useMentionApps,
} from '@/features/mentions';
import {
  isModEnabledForWorkspace,
  ModComposerBanner,
  modIcon,
  ModRightSidebar,
  ModUiContext,
  openModTab,
  runModCommand,
  useModNotices,
  useMods,
  useModUi,
} from '@/features/mods';
import {ModPromptDialog} from '@/features/mods/mod-prompt-dialog';
import {ModRailSidebar} from '@/features/mods/mod-rail-sidebar';
import {Onboarding} from '@/features/onboarding';
import {
  CHAT,
  type Edge,
  keptFront,
  paneBodyStyle,
  PaneDragProvider,
  PaneFrames,
  type ShownPane,
  type TabDrag,
  usePaneLayout,
} from '@/features/panes';
import {ScratchpadNav, useScratchpad} from '@/features/scratchpad';
import {
  SETTINGS_TABS,
  type SettingsTabId,
  useSettingsSearch,
  useSettingsTabs,
} from '@/features/settings';
import {
  isSubscriptionCredential,
  subscriptionLabel,
  subscriptionProviderFor,
} from '@/features/settings/credential-state';
import {tabToOpen} from '@/features/settings/shown-tabs';
import {
  BotsSection,
  cachedWorktreeStatus,
  canManageWorktrees,
  canNewWorktree,
  fitSidebarWidth,
  NEED_DOT,
  requestManageWorktrees,
  requestNewWorktree,
  Sidebar,
  SidebarResizeHandle,
  useSidebarOpen,
  useSidebarSection,
  useSidebarWidth,
  useWindowHeight,
  useWindowWidth,
} from '@/features/sidebar';
import {useSkills} from '@/features/skills';
import {
  ArchivedThreadBar,
  type NewTabMenuProps,
  type OpenTabChoice,
  type PaneAction,
  pinnedFirst,
  type StripPage,
  type TabActions,
  TabPath,
  TabStrip,
  useTabMarks,
} from '@/features/tabs';
import {useTerminalCwds} from '@/features/terminal/terminal-osc';
import {
  canExport,
  ExportDialog,
  ImportDialog,
  openExport,
  openImport,
} from '@/features/thread-bundle';
import {
  clearPinnedTask,
  formatPinnedTaskMessage,
  setPinnedTask,
  TaskDraftPin,
  TodoRightSidebar,
  TodosNav,
  type TodosView,
  usePinnedTask,
  useTodos,
} from '@/features/todos';
import {awaitingUser, JobBar} from '@/features/transcript';
import {KeyErrorCard} from '@/features/transcript/key-error-card';
import {KeyFixContext} from '@/features/transcript/key-fix';
import {isAuthError} from '@/features/transcript/transcript-reducer';
import {WorktreeErrorCard} from '@/features/transcript/worktree-error-card';
import {UsageCard, useUsage} from '@/features/usage';
import {TRANSCRIPT_TARGET} from '@/features/vim/nav-targets';
import {useVimNavigation} from '@/features/vim/use-vim-navigation';
import {VimIndicator, VimModeSlot} from '@/features/vim/vim-indicator';
import {useActiveEditorSelection} from '@/features/voice/active-selection';
import {useVoiceControl} from '@/features/voice/use-voice-control';
import {findBestByName} from '@/features/voice/voice-actions';
import {VoiceHud} from '@/features/voice/voice-hud';
import type {
  VoiceAppBridge,
  VoiceAppSnapshot,
  VoicePendingApproval,
} from '@/features/voice/voice-types';
import {newGroupThread} from '@/features/workspace-groups/new-thread';
import {SHOW_PROJECT_PRS} from '@/features/workspace-groups/project-prs';
import {
  defaultGroup,
  restoreGroupPage,
  selectedGroup,
  useGroupNavigation,
  useGroupPage,
  useWorkspaceGroup,
} from '@/features/workspace-groups/state';
import type {ProjectTabId} from '@/features/workspaces';
import {WorktreeSetupBanner} from '@/features/worktrees/worktree-setup-banner';
import {
  archiveThreads,
  markDraftSent,
  useArchiveWorkspace,
} from '@/lib/archive';
import {threadCost} from '@/lib/cost';
import {deferred} from '@/lib/deferred';
import {
  clearSteppedSidebarRow,
  COMPOSER_INPUT,
  focusComposerIn,
  hasFocusProtectedOverlay,
  isSteppedSidebarRowFocused,
  isSteppingSidebarRow,
  paneContentOf,
} from '@/lib/focus';
import {useLatest, useStableCallback} from '@/lib/hooks';
import {
  host,
  subscriptionSignIn,
  local as localApi,
  NEW_THREAD_EVENT,
  OPEN_BOARD_EVENT,
  OPEN_OVERVIEW_EVENT,
  OPEN_THREAD_EVENT,
  terminals,
} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {
  newThreadKey,
  openPlace,
  type Place,
  placeKey,
  resolveConflictsRequest,
  returnToPlace,
  samePlace,
} from '@/lib/places';
import {useRailNames} from '@/lib/rail-names';
import {
  getPinnedWorkspaces,
  orderProjectsWithPins,
} from '@/lib/rail-workspaces';
import {telemetry} from '@/lib/telemetry';
import {setThemePreference} from '@/lib/theme';
import {transcriptLink} from '@/lib/transcript-links';
import {useIsMobile} from '@/lib/use-is-mobile';
import {cn} from '@/lib/utils';
import {useVimMode} from '@/lib/vim-mode';
import {WebLinkContext} from '@/lib/web-link-context';

import {type AppActionId, appActions} from './app-actions';
import {AppLoading} from './app-loading';
import {AppRail, type RailView} from './app-rail';
import {buildStripItems} from './build-strip-items';
import {countFinishedTurns} from './finished-turns';
import {MainPage, type MainPageKind, NewArtifact} from './main-page';
import type {PanelShortcut} from './panel-shortcut';
import {
  BAR_POSITIONS,
  type BarPosition,
  type BotPanelTab,
  fitMinPanelWidth,
  fitPanelDock,
  fitPanelHeight,
  fitPanelWidth,
  isBotPanelTab,
  modPanelSurface,
  modPanelTabId,
  PANEL_DOCKS,
  isModPanelTab,
  PANEL_TABS,
  type PanelDock,
  type PanelTab,
  resolveBotPanelTab,
  resolvePanelTab,
  usePanelHeight,
  usePanelWidth,
  visibleBotPanelTabs,
  visiblePanelTabs,
} from './panel-state';
import {useRecentStops} from './recent-stops';
import {BotPanelTabs, PanelAside, RightPanel} from './right-panel';
import {shareStructure} from './share-structure';
import {type TabSlot, ThreadTabDeck} from './thread-tab-deck';
import {Titlebar} from './titlebar';
import {useAgentPanes} from './use-agent-panes';
import {useAppShortcuts} from './use-app-shortcuts';
import {useAppState} from './use-app-state';
import {useCheckoutGit} from './use-checkout-git';
import {useClaudeCliNotice} from './use-claude-cli-notice';
import {useCloudProgress} from './use-cloud-progress';
import {useItemsDerived} from './use-items-derived';
import {useModThreadDraft} from './use-mod-thread-draft';
import {useModUiEffects} from './use-mod-ui-effects';
import {
  isHubPage,
  type NavLocation,
  type useNavHistory,
} from './use-nav-history';
import {useNextNeedy} from './use-next-needy';
import {usePlace} from './use-place';
import {useRightPanel} from './use-right-panel';
import {useScrollFade} from './use-scroll-fade';
import {
  isBoolean,
  isNullableString,
  oneOf,
  useStoredState,
} from './use-stored-state';
import {useThreadTabs} from './use-thread-tabs';
import {useUpdateNotice} from './use-update-notice';
import {coverOf, frontCover, type ThreadPage, useView} from './use-view';
import {useWebLinkOpener} from './use-web-link-opener';
import {DesktopDragBar, Navigation, WindowBar} from './window-bar';

function paletteNames(projects: Workspace[]) {
  const byId = new Map(projects.map(p => [p.id, p]));
  const branches = new Map<string, string>();

  return {
    projectName: (id: string) => byId.get(id)?.name,
    placeName: (thread: ThreadSummary) => {
      const project = byId.get(thread.workspaceId);
      if (!project) return undefined;
      if (thread.worktreeId)
        return project.worktrees.find(w => w.id === thread.worktreeId)?.name;
      if (thread.placement === 'cloud') return 'Cloud';
      if (!project.worktrees.length && !project.cloud) return undefined;
      const cached = branches.get(project.id);
      if (cached) return cached;
      const status = cachedWorktreeStatus(project.id, 'local');
      const names = new Set(status?.current.repos?.map(r => r.branch));
      const name = (names.size < 2 && status?.branch) || 'Local';
      branches.set(project.id, name);

      return name;
    },
  };
}

const MobileShell = deferred(() =>
  import('@/features/mobile/mobile-shell').then(m => m.MobileShell),
);

const EMPTY_WORKTREES: {id: string; name: string}[] = [];

/** How often the frame with the keyboard is looked for, while one has it: a press from one to the next isn't heard. */
const FRAME_WATCH_MS = 150;

export function App() {
  // Terminals and tabs need a host on this machine; without one their buttons are hidden.
  const local = localApi();
  const isMobile = useIsMobile();
  const terminalCwds = useTerminalCwds();
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [mobileBotSheetOpen, setMobileBotSheetOpen] = useState(false);

  // Where the user is: the thread's page, the pages over it and the tab in front. It survives a refresh, and so do
  // the settings tab, provider page and memory view below, which say where in those pages.
  const [view, dispatch] = useView();
  const front = frontCover(view);
  // Usage keeps the page underneath in the stack so closing it returns there, but only Usage is visible meanwhile.
  const usageInFront = front?.kind === 'usage';
  const railCover = coverOf(view, 'rail');
  const rail = usageInFront ? undefined : railCover;
  const showSettings = Boolean(rail);
  const todosOn = useFeatureFlag('todos');
  const showingBots = rail?.page === 'bots';
  const showingThreads = rail?.page === 'threads';
  const showingMemory = rail?.page === 'memory';
  const showingScratchpad = rail?.page === 'scratchpad';
  const scratchpad = useScratchpad(showingScratchpad);
  const openScratchpadTarget = useStableCallback(
    (target: ScratchpadLinkTarget) => {
      scratchpad.openTarget(target);
      dispatch({type: 'cover', cover: {kind: 'rail', page: 'scratchpad'}});
    },
  );

  const showingTodos = todosOn && rail?.page === 'todos';
  const todos = useTodos(todosOn);
  const showUsage = Boolean(coverOf(view, 'usage'));
  const editor = usageInFront ? undefined : coverOf(view, 'workspace')?.editor;
  // The thread's open pages: the one in front, and code review kept open under another.
  const pageOf = <K extends ThreadPage['kind']>(kind: K) =>
    [view.page, view.under].find(
      (p): p is Extract<ThreadPage, {kind: K}> => p?.kind === kind,
    );

  /** A page of the thread is in front of the conversation (it can still sit behind a tab). */
  const pageInFront = (kind: ThreadPage['kind']) =>
    view.page.kind === kind && !view.behind;

  const showChanges = Boolean(pageOf('changes'));
  const showContext = Boolean(pageOf('context'));

  const setActiveTabId = useCallback(
    (tab: string | null) => dispatch({type: 'tab', tab}),
    [dispatch],
  );

  const openPage = useCallback(
    (page: ThreadPage) => dispatch({type: 'open-page', page}),
    [dispatch],
  );

  const closePage = (kind: ThreadPage['kind']) =>
    dispatch({type: 'close-page', kind});

  // First-run setup covers the app until it's finished or skipped; shown while no model has a key.
  const [onboarding, setOnboarding] = useState(false);

  const [modelPickerTick, setModelPickerTick] = useState(0);
  const [storedSettingsTab, setSettingsTab] = useStoredState<SettingsTabId>(
    'rokura.settingsTab',
    'models',
    oneOf(SETTINGS_TABS.map(t => t.id)),
  );

  const boardOn = useFeatureFlag('board');
  const voiceControlOn = useFeatureFlag('voiceControl');
  const modsOn = useFeatureFlag('mods');
  const projectsOn = useFeatureFlag('projects');
  const availableSettingsTabs = useSettingsTabs();
  // A tab whose feature flag is off (e.g. Mods) falls back to Feature flags.
  const settingsTab = tabToOpen<SettingsTabId>(
    storedSettingsTab,
    availableSettingsTabs,
    'flags',
  );

  const showingMods =
    modsOn && rail?.page === 'settings' && settingsTab === 'mods';

  const mods = useMods(showingMods);
  const modUi = useModUi(modsOn);

  // The provider page open under Models, by credential id.
  const [settingsProvider, setSettingsProvider] = useStoredState<string | null>(
    'rokura.settingsProvider',
    null,
    isNullableString,
  );

  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const [updatesSource, setUpdatesSource] = useState<
    'navbar' | 'notice' | 'settings'
  >('settings');

  const [memoryView, setMemoryView] = useStoredState<MemoryView>(
    'rokura.memoryView',
    'scope:user',
    (v): v is MemoryView =>
      v === 'pending' || (typeof v === 'string' && v.startsWith('scope:')),
  );

  const [contextOpen, setContextOpen] = useState(false);
  // Finished browser tasks' panels the user closed; new tasks show again.
  const [hiddenAskIds, setHiddenAskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const dismissAsk = useCallback((id: string) => {
    setHiddenAskIds(prev => (prev.has(id) ? prev : new Set([...prev, id])));
  }, []);

  // The thread an agent commit was asked for in from the review page, for its changes bar to show once it's back.
  const [agentCommitAsked, setAgentCommitAsked] = useState<string | null>(null);
  const [pageRef, pageFade, pageEl] = useScrollFade<HTMLElement>();
  // An artifact's tab puts its versions over the sidebar while it's in front.
  const [artifactSidebarHost, setArtifactSidebarHost] =
    useState<HTMLDivElement | null>(null);

  // Behind the page and edge to edge with the card, past the scrollbar gutter the page reserves.
  const [backdropHost, setBackdropHost] = useState<HTMLDivElement | null>(null);
  // Files first; the guide is opened by choice, per thread.
  const [reviewMode, setReviewMode] = useState<ReviewMode>('files');
  // The project the sidebar asked to open the artefacts page in: it opens once that project's thread is shown,
  // since showing another thread closes the conversation's pages.
  const artifactsAfterSwitch = useRef<string | null>(null);
  // The tab each thread had in front (null for the conversation), so coming back to a thread shows it again.
  const lastTab = useRef(new Map<string, string | null>());

  /**
   * The tab a thread comes back on: the one it was left on, or shown for the first time since the app started, the
   * one its panes were kept with. Nothing else remembers that across a restart.
   */
  const tabToShow = (thread: string): string | null =>
    lastTab.current.has(thread)
      ? (lastTab.current.get(thread) ?? null)
      : isMobile
        ? null
        : (keptFront(thread) ?? null);

  // Whether the thread the app opened on has been shown.
  const opened = useRef(false);
  // The threads with code review open, and how it was left: it stays open until it's closed, committed or sent.
  const openReviews = useRef(
    new Map<string, {behind: boolean; mode: ReviewMode}>(),
  );

  const [isSidebarOpen, toggleSidebarIn] = useSidebarOpen();
  const sidebarWidth = useSidebarWidth();
  const railNames = useRailNames();
  const railWidth = railNames ? 72 : 56;
  // Read from the window as fitted, so a resize re-renders the app only while it narrows the sidebar.
  const sidebarDrawnWidth = useWindowWidth(windowWidth =>
    fitSidebarWidth(sidebarWidth.width, windowWidth, railWidth),
  );

  // The editor-style panel on the page's right: the project's files, agent sessions, source control, checks and ports.
  const threadVisibility = useStoredState('rokura.panel', false, isBoolean);

  const threadSelection = useStoredState<PanelTab>(
    'rokura.panel.tab',
    'changes',
    (v): v is PanelTab =>
      typeof v === 'string' &&
      ((PANEL_TABS as readonly string[]).includes(v) ||
        /^mod:[^:]+:[^:]+$/.test(v)),
  );

  const panelWidth = usePanelWidth();
  const [barPosition, setBarPosition] = useStoredState<BarPosition>(
    'rokura.panel.bar',
    'top',
    oneOf(BAR_POSITIONS),
  );

  // The panel on the page's right, or across its bottom for tall windows; each keeps its own size.
  const [panelDock, setPanelDock] = useStoredState<PanelDock>(
    'rokura.panel.dock',
    'right',
    oneOf(PANEL_DOCKS),
  );

  // The rail and, when it's open, the sidebar: what the page and the panel can't use.
  const leftWidth = railWidth + (isSidebarOpen('main') ? sidebarDrawnWidth : 0);
  const panelDrawnDock = useWindowWidth(windowWidth =>
    fitPanelDock(panelDock, windowWidth, leftWidth),
  );

  // With room only at the bottom, there's nowhere to move it to.
  const canMovePanel = useWindowWidth(
    windowWidth => fitPanelDock('right', windowWidth, leftWidth) === 'right',
  );

  const panelDrawnWidth = useWindowWidth(windowWidth =>
    fitPanelWidth(panelWidth.width, windowWidth, leftWidth),
  );

  const todoPanelDrawnWidth = useWindowWidth(windowWidth =>
    fitMinPanelWidth(panelDrawnWidth, 320, windowWidth, leftWidth),
  );

  const modPanelDrawnWidth = useWindowWidth(windowWidth =>
    fitMinPanelWidth(panelDrawnWidth, 340, windowWidth, leftWidth),
  );

  const panelHeight = usePanelHeight();
  // The page under the window bar (h-10) and above the card's bottom margin (mb-2).
  const panelDrawnHeight = useWindowHeight(windowHeight =>
    fitPanelHeight(panelHeight.width, windowHeight - 48),
  );

  // Bumped by Cmd+Shift+F, so the file tree opens its search.
  const [fileSearch, setFileSearch] = useState(0);
  // Bumped when opening a PR from the sidebar so Source Control brings its PR tab to the front.
  const [prTabSignal, setPrTabSignal] = useState(0);
  // Pending PR review to open once returnToPlace finishes switching to the PR's checkout.
  const prReviewAfterSwitch = useRef<string | null>(null);

  // In a bot's conversation the right panel holds the requests it handed other bots, opened apart from the files panel.
  const [requestsOpen, setRequestsOpen] = useStoredState(
    'rokura.bot.requests',
    false,
    isBoolean,
  );

  // Beside the requests, the folders the bot works in and the panels mods add to bot chats.
  const [botPanelTab, setBotPanelTab] = useStoredState<BotPanelTab>(
    'rokura.bot.panel.tab',
    'requests',
    isBotPanelTab,
  );

  // Code review lists its files in the right panel, so opening it opens the panel on them. Leaving it puts the panel
  // back the way the user had it.
  const [threadPanelOpen, setThreadPanelOpen] = threadVisibility;
  const [threadPanelTab, setThreadPanelTab] = threadSelection;
  const panelBeforeReview = useRef<{open: boolean; tab: PanelTab} | null>(null);

  const showPanelForReview = () => {
    panelBeforeReview.current ??= {open: threadPanelOpen, tab: threadPanelTab};
    setThreadPanelOpen(true);
    setThreadPanelTab('changes');
  };

  useEffect(() => {
    const before = panelBeforeReview.current;
    if (showChanges || !before) return;
    panelBeforeReview.current = null;
    setThreadPanelOpen(before.open);
    setThreadPanelTab(before.tab);
  }, [showChanges, setThreadPanelOpen, setThreadPanelTab]);

  const [savedChangesScope, setSavedChangesScope] =
    useStoredState<ChangesScopeMode>(
      'n8n-werk:changes-scope',
      'uncommitted',
      (v): v is ChangesScopeMode => v === 'uncommitted' || v === 'branch',
    );

  const [changesCompareBase, setChangesCompareBase] = useStoredState<
    string | null
  >('n8n-werk:changes-compare-base', null, isNullableString);

  const openChanges = () => {
    openPage({kind: 'changes'});
    showPanelForReview();
  };

  const {
    settings,
    setSettings,
    workspace,
    session,
    loadError,
    retryLoad,
    skipLoad,
    opening,
    hasEarlierEvents,
    loadingEarlierEvents,
    loadEarlierEvents,
    transcript,
    transcriptStore,
    queued,
    botQueueState,
    sending,
    chimed,
    restored,
    clearRestored,
    draft,
    send: sendMessage,
    queue,
    actOnQueued,
    setBotQueuePaused,
    setThreadComposing,
    answer,
    stop,
    fork,
    rewind,
  } = useAppState({
    onSettingsLoaded: s => {
      if (s.models.every(m => m.keySource === 'missing')) setOnboarding(true);
      // After a factory reset, setup shows even when a key in the environment already connects a model.
      void local
        ?.takeFactoryReset()
        .then(reset => reset && setOnboarding(true));
    },
    onSessionShown: (info, navigated, replaced) => {
      // The thread the app opens on doesn't count as navigated to, and comes back as it was left all the same.
      const first = !opened.current;
      opened.current = true;

      if (first && !navigated && info.threadId) {
        const tab = tabToShow(info.threadId);
        if (tab !== null) dispatch({type: 'tab', tab});
      }

      // A session refresh (settings, a running turn) stays on this page. Opening another thread leaves it, except
      // that archiving or deleting the open thread from a list (the project page, Bots) keeps that list in view.
      if (!navigated) return;
      const kept = info.threadId
        ? openReviews.current.get(info.threadId)
        : undefined;

      dispatch({
        type: 'thread-shown',
        keepCovers: replaced,
        tab: info.threadId ? tabToShow(info.threadId) : null,
        ...(kept && {page: {kind: 'changes'}, behind: kept.behind}),
      });

      setContextOpen(false);
      setReviewMode(kept?.mode ?? 'files');
      if (kept) showPanelForReview();

      if (
        artifactsAfterSwitch.current &&
        artifactsAfterSwitch.current === info.workspaceId
      ) {
        artifactsAfterSwitch.current = null;
        dispatch({type: 'open-page', page: {kind: 'new-artifact'}});
      }

      if (
        prReviewAfterSwitch.current &&
        prReviewAfterSwitch.current === info.workspaceId
      ) {
        prReviewAfterSwitch.current = null;
        setSavedChangesScope('branch');
        setChangesCompareBase(null);
        dispatch({type: 'open-page', page: {kind: 'changes'}});
        showPanelForReview();
        setPrTabSignal(n => n + 1);
      }
    },
  });

  useArchiveWorkspace(workspace);

  // A message sent from a new thread's page starts a thread, which takes what was open on that page (files,
  // terminals): the page's key and when it was sent, so only a thread started then takes them.
  const startedFrom = useRef<{key: string; at: number} | null>(null);
  const where = usePlace(workspace, session, transcript.running);
  const {worktreeId: placeWorktreeId, placement, cloudThread} = where;
  // What the rail picked for the project column: Home, or a project.
  const botsView = useBots();
  const botWaitingMap = useMemo(
    () => computeBotWaitingMap(botsView?.bots ?? [], workspace?.threads ?? []),
    [botsView?.bots, workspace?.threads],
  );

  const botOwners = useBotOwners(botsView?.bots);
  const botWork = useMemo(
    () => computeBotWork(botsView?.bots ?? [], workspace?.threads ?? []),
    [botsView?.bots, workspace?.threads],
  );

  const allBotPeers = useMemo(() => botPeers(botsView), [botsView]);
  const botProjectIds = useBotProjectIds(botsView, workspace?.workspaces);
  // Bots' places and conversations live under Bots, not in the project lists. Kept from one render to the next, so the
  // sidebar's lists re-render when the workspace changes and not with every update of the transcript.
  const listed = useMemo(
    () =>
      !workspace || botProjectIds.size === 0
        ? workspace
        : {
            ...workspace,
            workspaces: workspace.workspaces.filter(
              p => !botProjectIds.has(p.id),
            ),
            threads: workspace.threads.filter(
              t => !botProjectIds.has(t.workspaceId),
            ),
          },
    [workspace, botProjectIds],
  );

  // While a page covers the thread (Bots, Usage, the new project form), the sidebar shows no thread or project as open.
  const listedCovered = useMemo(
    () =>
      listed && {
        ...listed,
        activeWorkspaceId: null,
        activeThreadId: null,
        overview: false,
        board: false,
      },
    [listed],
  );

  // Each project's threads, for the dot on its rail icon, and the bots' own. Reviews live inside the thread they
  // review, and a bot's own threads in its conversation. Made again only when the threads change, so the rail and the
  // Bots section keep theirs from one render to the next.
  const threadLists = useMemo(() => {
    const byProject = new Map<string, ThreadSummary[]>();
    const ofBots: ThreadSummary[] = [];

    for (const t of workspace?.threads ?? []) {
      if (t.archivedAt || t.reviewOf || t.privateTo) continue;

      if (botProjectIds.has(t.workspaceId)) {
        ofBots.push(t);
        continue;
      }

      const list = byProject.get(t.workspaceId);
      if (list) list.push(t);
      else byProject.set(t.workspaceId, [t]);
    }

    return {threadsByProject: byProject, botThreads: ofBots};
  }, [workspace?.threads, botProjectIds]);

  const draftPlace = useMemo(
    () =>
      session?.workspaceId && !session.threadId
        ? {
            workspaceId: session.workspaceId,
            worktreeId: placeWorktreeId,
            placement,
          }
        : null,
    [session?.workspaceId, session?.threadId, placeWorktreeId, placement],
  );

  const column = useSidebarSection(
    workspace,
    botProjectIds,
    draftPlace,
    botsView !== null,
  );

  const activeThreadIsBot = Boolean(
    workspace?.activeThreadId &&
    workspace.threads.some(
      t =>
        t.id === workspace.activeThreadId && botProjectIds.has(t.workspaceId),
    ),
  );

  const isBotHubOpen = coverOf(view, 'hub')?.hub.page === 'bot';
  // Leaving Bots (e.g. via Back, even through Settings → Bots → Back → Back) over a non-bot conversation gives the
  // column back to the workspace, while keeping it for the Bots overview, bot hub pages, and bot conversations.
  useEffect(() => {
    if (
      workspace !== null &&
      botsView !== null &&
      column.bots &&
      !railCover &&
      !isBotHubOpen &&
      !activeThreadIsBot
    ) {
      column.leaveBots();
    }
  }, [workspace, botsView, column, railCover, isBotHubOpen, activeThreadIsBot]);

  const sidebarView = column.bots
    ? 'bots'
    : column.section.kind === 'home'
      ? 'recent'
      : 'project';

  useEffect(() => {
    telemetry.setSuperProperties({sidebar_view: sidebarView});
  }, [sidebarView]);

  /** A new thread's page, one per place, so what's typed or opened in one worktree's page stays there. */
  const blankKey = session?.workspaceId
    ? newThreadKey(
        session.workspaceId,
        placeWorktreeId,
        placement,
        session.threadId ? null : (workspace?.activeDraftParentId ?? null),
        session.threadId ? undefined : workspace?.activeDraftGroupId,
      )
    : null;

  const send: typeof sendMessage = useCallback(
    (...args) => {
      if (blankKey && !session?.threadId) {
        startedFrom.current = {key: blankKey, at: Date.now()};
        // Its row in the sidebar holds still until the thread it becomes takes its place.
        markDraftSent(blankKey);
      }

      return sendMessage(...args);
    },
    // By the thread and not the whole session: that one is made again with each model call (its spend), and every
    // tool row and file link of the transcript reads what this is part of.
    [session?.threadId, blankKey, sendMessage],
  );

  /** Sends a prompt to the agent, or always queues it behind the running turn (never steering or interrupting). */
  const askAgent = useCallback(
    async (text: string, intent?: MessageIntent): Promise<void> => {
      if ((transcript.running || sending) && session?.threadId)
        await queue(text, [], intent, 'queue');
      else await send(text, [], intent, session?.threadId);
    },
    [transcript.running, sending, session?.threadId, queue, send],
  );

  // Each thread keeps its own unsent text and files; a blank thread keeps one per place.
  const draftKey = session?.threadId ?? blankKey ?? 'new:';
  const hasComposerDraft = useHasDraft(draftKey);
  const pinnedTask = usePinnedTask(draftKey);
  const pendingTaskLinkRef = useRef<{
    key: string;
    task: NonNullable<typeof pinnedTask>;
  } | null>(null);

  const attachments = useAttachments(draftKey);
  const drop = useFileDrop(attachments.add);
  const mcpIcons = useMcpIcons();
  // What `@` can name in the composer, and what the chips in sent messages draw with.
  const mentionApps = useMentionApps();
  const mentionDirectory = useMemo(
    (): MentionDirectory =>
      listed
        ? {
            bots: botsView?.bots ?? [],
            projects: listed.workspaces,
            threads: listed.threads,
            apps: mentionApps,
          }
        : EMPTY_DIRECTORY,
    [listed, botsView?.bots, mentionApps],
  );

  const workspaceId = session?.workspaceId ?? null;
  useGroupNavigation(workspace, projectsOn);
  const currentProject = workspace?.workspaces.find(p => p.id === workspaceId);
  const thread = workspace?.threads.find(t => t.id === session?.threadId);
  const rawGroupPage = useGroupPage(currentProject?.id);
  const groupPage = projectsOn ? rawGroupPage : null;

  const overviewGroup = useWorkspaceGroup(
    groupPage ? currentProject : undefined,
  );

  const details =
    workspace?.overview && !session?.threadId && !groupPage?.create
      ? groupPage
      : null;

  // Project details have their own panel so visiting them never changes the thread's saved tab or visibility.
  const detailsVisibility = useState(false);
  const detailsSelection = useState<PanelTab>('pulls');
  const [panelOpen, setPanelOpen] = details
    ? detailsVisibility
    : threadVisibility;

  const [panelTab, setPanelTab] = details ? detailsSelection : threadSelection;

  useEffect(() => {
    if (!details) return;
    setPanelTab('pulls');
  }, [details, setPanelTab]);

  // The skills the open thread's agent sees: in a worktree, the project's skills folders are the worktree's copies.
  const {view: skillsView} = useSkills(
    currentProject?.id ?? null,
    currentProject ? placeWorktreeId : null,
    session?.threadId,
  );

  const usage = useUsage(workspace, showUsage);
  const memoryProjects = useMemo(
    () => listed?.workspaces ?? [],
    [listed?.workspaces],
  );

  const memory = useMemory({
    projects: memoryProjects,
    workspaceId: session?.workspaceId ?? null,
    active: showingMemory,
  });

  const contextThread =
    showContext && !showSettings && !showUsage && editor === undefined
      ? (session?.threadId ?? null)
      : null;

  const threadContext = useThreadContext(contextThread);

  // An artifact's Fix it: sends straight away, or queues behind the running turn, replacing a queued fix for the same
  // version instead of piling up another. A fix is found by the text it went with, or by its key when the text names it.
  const busy = transcript.running || sending;
  const threadId = session?.threadId ?? null;
  const fixTexts = useRef(new Map<string, string>());
  const lastUserText = useMemo(() => {
    const last = transcript.items.findLast(item => item.kind === 'user');

    return last?.kind === 'user' ? last.text : null;
  }, [transcript.items]);

  const artifactFix = useMemo((): ArtifactFix => {
    const sameText = (text: string, key: string) => {
      const sent = fixTexts.current.get(key);

      return sent !== undefined && text.trim() === sent.trim();
    };

    const waiting = (key: string) =>
      queued.find(
        m => !m.steering && (sameText(m.text, key) || m.text.includes(key)),
      );

    return {
      busy,
      send: async (text: string, key: string) => {
        if (!busy || !threadId) {
          fixTexts.current.set(key, text);

          return send(text, []);
        }

        const old = waiting(key);
        fixTexts.current.set(key, text);
        if (old) await actOnQueued(old.id, 'remove');

        return queue(text, [], undefined, 'queue');
      },
      queued: (key: string) => !!waiting(key),
      running: (key: string) =>
        busy &&
        !waiting(key) &&
        lastUserText !== null &&
        sameText(lastUserText, key),
      unqueue: (key: string) => {
        const old = waiting(key);
        if (old) void actOnQueued(old.id, 'remove');
      },
    };
  }, [busy, queued, threadId, send, queue, actOnQueued, lastUserText]);

  // The agent answers comments with a tool call: whenever the transcript moves on, the comments load again.
  const commentsRevision = `${transcript.items.length}:${transcript.running}`;

  // The pages the agent showed in this thread, and the ones open in tabs.
  const artifacts = useItemsDerived(
    transcript.items,
    shapesArtifacts,
    collectArtifacts,
  );

  // The right panel's file tree and the file tabs it opens are keyed by thread, or by place on a new thread's page,
  // so files can be browsed before the first message.
  const explorerKey = threadId ?? blankKey;
  const conflicts = where.conflicts;
  const place: Place | null = currentProject ? where.place : null;

  // Nothing on this computer (files, terminals, ports) belongs to a thread or checkout in the cloud.
  const cloudHere = cloudThread || placement === 'cloud';
  // A synced desktop thread viewed on a cloud-only host is read-only (no sandbox, no edits, no sends).
  const readOnlyLocal =
    where.localOnCloud && !(workspaceId && botProjectIds.has(workspaceId));

  // Terminals for this checkout: on the cloud machine from any app, on this computer only in the desktop app.
  const shells = readOnlyLocal ? null : terminals(placement);

  // The path and quick-open switcher name the main checkout's branch, on this computer or the cloud machine;
  // also read when a worktree is open (when the project has local worktrees) so ⌘P knows the main checkout's branch name.
  // Before Cloud has a machine the host answers with the branch it will check out, without starting one.
  const hasLocalWorktrees =
    currentProject?.worktrees.some(w => (w.placement ?? 'local') === 'local') ??
    false;

  const checkoutGit = useCheckoutGit(
    currentProject?.id ?? null,
    placement,
    !readOnlyLocal &&
      !!currentProject &&
      (placeWorktreeId === null ||
        (placement === 'local' && hasLocalWorktrees)),
    `${currentProject?.worktrees.map(w => w.id).join()}|${transcript.running}|${where.gitThreads.filter(t => t.status !== 'idle').length}`,
  );

  // Source Control and Ports only appear in workspaces that have git.
  // While a project's git status is still loading (`checkoutGit === null`), keep git tabs mounted so switching
  // projects doesn't unmount and remount Source Control.
  const workspaceGitKnown =
    placeWorktreeId !== null ||
    placement === 'cloud' ||
    (currentProject?.worktrees.length ?? 0) > 0 ||
    !currentProject ||
    checkoutGit !== null;

  const workspaceHasGit =
    placeWorktreeId !== null ||
    placement === 'cloud' ||
    (currentProject?.worktrees.length ?? 0) > 0 ||
    (!!currentProject && checkoutGit?.git !== false);

  // The open thread, for the Schedules tab: not a bot's conversation, whose schedules are its routines.
  const scheduleThread =
    threadId && !botsView?.bots.some(b => b.threadId === threadId)
      ? workspace?.threads.find(t => t.id === threadId)
      : undefined;

  // The bot whose conversation is open, if one is.
  const openBotOf =
    thread && botProjectIds.has(thread.workspaceId)
      ? botsView?.bots.find(b => b.threadId === thread.id)
      : undefined;

  // The open thread again, for the Issue/Task tab, while it's linked to any issue or task.
  const issueThread =
    scheduleThread &&
    (scheduleThread.issue?.id ||
      (scheduleThread.links?.some(l => !l.unlinked) ?? false))
      ? scheduleThread
      : null;

  const currentFrontCover = frontCover(view);
  const activeWorkspaceId = currentProject?.id ?? null;

  // A bot can be listed in only some workspaces' sidebars; Bots in the rail always lists every one. The column's
  // workspace decides, not the open thread's, so a bot's own conversation (in its own place) keeps the same list.
  const sidebarWorkspaceId =
    column.section.kind === 'workspace' ? column.section.workspaceId : null;

  const sidebarBots = useMemo(
    () =>
      botsInWorkspace(
        botsView?.bots ?? [],
        sidebarWorkspaceId,
        new Set((listed ?? workspace)?.workspaces.map(w => w.id)),
      ),
    [botsView?.bots, sidebarWorkspaceId, listed, workspace],
  );

  const workspaceModPanels = useMemo(
    () =>
      modUi.snapshot.panels.filter(p =>
        isModEnabledForWorkspace(modUi.snapshot, p.modId, activeWorkspaceId),
      ),
    [modUi.snapshot, activeWorkspaceId],
  );

  const workspaceModRailPages = useMemo(
    () =>
      modUi.snapshot.railPages.filter(p =>
        isModEnabledForWorkspace(modUi.snapshot, p.modId, activeWorkspaceId),
      ),
    [modUi.snapshot, activeWorkspaceId],
  );

  const workspaceModArtifacts = useMemo(
    () =>
      (modUi.snapshot.artifacts ?? []).filter(a =>
        isModEnabledForWorkspace(modUi.snapshot, a.modId, activeWorkspaceId),
      ),
    [modUi.snapshot, activeWorkspaceId],
  );

  const workspaceModCommands = useMemo(
    () =>
      modUi.snapshot.commands.filter(c =>
        isModEnabledForWorkspace(modUi.snapshot, c.modId, activeWorkspaceId),
      ),
    [modUi.snapshot, activeWorkspaceId],
  );

  const railCoverForPanels =
    currentFrontCover?.kind === 'mod' ? currentFrontCover : null;

  const activeModRailForPanels = railCoverForPanels
    ? (workspaceModRailPages.find(
        p =>
          p.modId === railCoverForPanels.modId &&
          p.id === railCoverForPanels.pageId,
      ) ?? null)
    : null;

  const shownPanelTabs = visiblePanelTabs(
    workspaceHasGit,
    scheduleThread !== undefined,
    issueThread !== null,
    workspaceModPanels,
    Boolean(
      projectsOn &&
      currentProject &&
      workspaceHasGit &&
      !usesWorkspaceThreads(currentProject),
    ),
    activeModRailForPanels
      ? {modId: activeModRailForPanels.modId, id: activeModRailForPanels.id}
      : null,
  );

  const activePanelTab = resolvePanelTab(panelTab, shownPanelTabs);

  const shownBotPanelTabs = visibleBotPanelTabs(
    workspaceHasGit,
    workspaceModPanels,
  );

  const activeBotPanelTab = resolveBotPanelTab(botPanelTab, shownBotPanelTabs);

  // Whether the panel in front is a bot chat's. A mod's page over the chat has a panel of its own.
  const botPanelInFront = Boolean(openBotOf) && !activeModRailForPanels;
  const frontPanelTabs: readonly (PanelTab | BotPanelTab)[] = botPanelInFront
    ? shownBotPanelTabs
    : shownPanelTabs;

  const openableModPanels = workspaceModPanels.filter(p =>
    frontPanelTabs.includes(modPanelTabId(p.modId, p.id)),
  );

  // A thread a mod asked to open that isn't in front yet, so what it does to the panel right after goes with that thread.
  const modOpeningThread = useRef<string | null>(null);
  useEffect(() => {
    modOpeningThread.current = null;
  }, [threadId]);

  const isBotChat = (id: string | null) =>
    Boolean(botsView?.bots.some(b => b.threadId === id));

  const targetWorkspaceForOpening = () => {
    const opening = modOpeningThread.current;
    if (!opening) return activeWorkspaceId;

    return (
      workspace?.threads.find(t => t.id === opening)?.workspaceId ??
      botsView?.bots.find(b => b.threadId === opening)?.workspaceId ??
      activeWorkspaceId
    );
  };

  /** Opens or closes a phone's sheet for a bot chat or a thread. Only one is ever open. */
  const setMobileSheet = (bot: boolean, next: SetStateAction<boolean>) => {
    (bot ? setMobileBotSheetOpen : setMobileToolsOpen)(next);
    (bot ? setMobileToolsOpen : setMobileBotSheetOpen)(false);
  };

  /** Opens or closes the panel in front, or of the thread a mod is opening: a thread's, or a bot chat's. */
  const setFrontPanelOpen = (next: SetStateAction<boolean>) => {
    const opening = modOpeningThread.current;
    const bot = opening ? isBotChat(opening) : botPanelInFront;

    if (isMobile) setMobileSheet(bot, next);
    else (bot ? setRequestsOpen : setPanelOpen)(next);
  };

  /** Brings a mod's panel to the front of the conversation it shows in. */
  const showModPanel = (modId: string, panelId: string) => {
    const targetWorkspaceId = targetWorkspaceForOpening();
    const panel = modUi.snapshot.panels.find(
      p =>
        p.modId === modId &&
        p.id === panelId &&
        isModEnabledForWorkspace(modUi.snapshot, p.modId, targetWorkspaceId),
    );

    if (!panel) return;

    const tab = modPanelTabId(modId, panelId);
    const open = isBotChat(modOpeningThread.current ?? threadId)
      ? 'bot'
      : 'thread';

    const surface = panel?.railPage ? 'thread' : modPanelSurface(panel, open);

    if (surface === 'bot') {
      setBotPanelTab(tab);
      setRequestsOpen(true);
    } else {
      setPanelTab(tab);
      setPanelOpen(true);
    }

    // The mobile sheets don't wait for the conversation they belong to, so only the one in front opens.
    if (isMobile && (panel?.railPage || surface === open))
      setMobileSheet(surface === 'bot', true);
  };

  const reviewBehind = !pageInFront('changes');
  useEffect(() => {
    if (!threadId) return;
    if (showChanges)
      openReviews.current.set(threadId, {
        behind: reviewBehind,
        mode: reviewMode,
      });
    else openReviews.current.delete(threadId);
  }, [threadId, showChanges, reviewBehind, reviewMode]);

  const onAgentBrowserOpenRef = useRef<((id: string) => void) | null>(null);
  const handleAgentBrowserOpen = useCallback((id: string) => {
    onAgentBrowserOpenRef.current?.(id);
  }, []);

  const tabs = useThreadTabs({
    threadId,
    explorerKey,
    place,
    placeKnown: where.known && place !== null,
    workspaceId,
    worktreeId: placeWorktreeId,
    artifacts,
    modArtifacts: workspaceModArtifacts,
    items: transcript.items,
    running: transcript.running,
    setActiveTabId,
    onAgentBrowserOpen: handleAgentBrowserOpen,
  });

  const {
    artifactTabs,
    fileTabs,
    commandTabs,
    browserTabs,
    selectTab,
    closeTab,
    openProjectFile,
  } = tabs;

  const openArtifactTab = artifactTabs.open;

  // The pins and colours the user gave tabs from their right-click menu.
  const marks = useTabMarks(explorerKey);

  // When Cmd+D / Cmd+Shift+D opens New artefact in its own split pane, it holds a transient slot in the layout until
  // something is picked or the page is closed.
  const NEW_ARTIFACT_TAB = 'page:new-artifact';
  const [newArtifactSplit, setNewArtifactSplit] = useState(false);
  const pickingNew = Boolean(pageOf('new-artifact'));
  const paneIds = useMemo(
    () =>
      newArtifactSplit && pickingNew
        ? [...tabs.order, NEW_ARTIFACT_TAB]
        : tabs.order,
    [newArtifactSplit, pickingNew, tabs.order],
  );

  const goneTab = tabs.gone;
  const tabGoneWithNew = useCallback(
    (id: string) => id === NEW_ARTIFACT_TAB || goneTab(id),
    [goneTab],
  );

  // The thread area's panes: the chat and the tabs can sit side by side or stacked, each pane with its own strip. The
  // view names one tab in front; its pane is the one with the focus, and the others show what they were left on.
  const panes = usePaneLayout({
    key: explorerKey,
    ids: paneIds,
    viewTab: view.tab,
    select: selectTab,
    enabled: !isMobile,
    swaps: isFileTabId,
    gone: tabGoneWithNew,
    isBrowser: isBrowserTabId,
    // As the strips list them: the chat, the pinned tabs, then the rest.
    listed: ids =>
      pinnedFirst(ids, id => id === CHAT || Boolean(marks.of(id)?.pinned)),
  });

  /** The tab in front of the pane with the focus, or null for the conversation. */
  const activeTabId = panes.focusTab;

  // What was set on a tab goes with it however it closed: with the app, by the agent, replaced by the file tree.
  const {ids: markedIds, forget: forgetMarks} = marks;
  const {order: openIds, gone: tabGone} = tabs;
  useEffect(() => {
    const dead = markedIds.filter(
      id => id !== CHAT && !openIds.includes(id) && tabGone(id),
    );

    if (dead.length > 0) forgetMarks(dead);
  }, [markedIds, openIds, tabGone, forgetMarks]);

  const chatBox = useRef<HTMLDivElement>(null);
  const chatFocused = activeTabId === null;
  const chatDirectFocus = useRef(false);
  const paneOfTab = useLatest(panes.paneOf);

  // The conversation changed pane, from its tab's menu or dropped on another: the press left the keyboard on the
  // strip it was in, or nowhere. It goes to the composer, as a tab that moves takes it into its own panel.
  const chatMoved = panes.refocusing === CHAT;
  useEffect(() => {
    if (chatMoved && !hasFocusProtectedOverlay())
      focusComposerIn(chatBox.current);
  }, [chatMoved]);

  // A press inside a frame (an artifact's page, an HTML or PDF preview) never reaches this document, so its pane
  // can't hear it as it hears any other: the window loses the keyboard to the frame instead, and that says which.
  // From one frame to the next nothing is heard at all, so while a frame has the keyboard it's looked at again every
  // so often, and before a key that main sends from it (Cmd+W, Cmd+T) is acted on.
  const focusPane = panes.focusOn;
  const followFrame = useCallback(() => {
    const at = document.activeElement;
    if (!(at instanceof HTMLIFrameElement)) return false;
    const shown = paneContentOf(at)?.dataset.paneContent;
    if (shown) focusPane(shown);

    return true;
  }, [focusPane]);

  useEffect(() => {
    let watching: number | undefined;

    const stop = () => {
      window.clearInterval(watching);
      watching = undefined;
    };

    const onBlur = () => {
      if (!followFrame() || watching !== undefined) return;

      watching = window.setInterval(() => {
        if (!followFrame()) stop();
      }, FRAME_WATCH_MS);
    };

    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', stop);

    return () => {
      stop();
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', stop);
    };
  }, [followFrame]);

  // Kept as the user moves between tabs, for onSessionShown above. Not while the view's tab is still on its way (a
  // terminal, an artifact with its transcript): what's in front meanwhile isn't where the thread was left.
  const viewTab = view.tab;
  useEffect(() => {
    if (!threadId || (viewTab !== null && viewTab !== activeTabId)) return;
    lastTab.current.set(threadId, activeTabId);
  }, [threadId, activeTabId, viewTab]);

  // The strip's stop in front (as `stops` below names them): a tab, a page, or the chat. Closing it goes back to the
  // one it was switched to from, as in a browser.
  const activeStop =
    activeTabId ??
    (view.page.kind !== 'conversation' && !view.behind
      ? `page:${view.page.kind}`
      : CHAT);

  const recentStops = useRecentStops(explorerKey, activeStop);

  // What's picked on the new-artefact page goes to the pane whose + opened it. The page left, however that was,
  // that pane is asked for nothing more: what opens next goes where it would have anyway.
  const openNextIn = panes.openNextIn;
  useEffect(() => {
    if (!pickingNew) {
      openNextIn(null);
      setNewArtifactSplit(false);
    }
  }, [pickingNew, openNextIn]);

  // Put New artefact behind once a tab in its non-chat pane takes the focus; deciding after the layout renders avoids
  // hiding it when a tab is moved out of that pane into another.
  const tabInNewArtifactPane = Boolean(
    pageInFront('new-artifact') &&
    panes.openingIn &&
    panes.openingIn.pane !== panes.chatPane &&
    view.tab !== null &&
    panes.paneOf(view.tab)?.id === panes.openingIn.pane,
  );

  useEffect(() => {
    if (tabInNewArtifactPane) {
      dispatch({type: 'tab', tab: view.tab, behind: true});
    }
  }, [tabInNewArtifactPane, view.tab, dispatch]);

  // The thread a new thread's page started takes what was open there; any other thread shown leaves it be.
  const adoptTabs = tabs.adopt;
  const adoptPanes = panes.adopt;
  const adoptMarks = marks.adopt;
  useEffect(() => {
    const started = startedFrom.current;
    if (!started || !threadId) return;
    startedFrom.current = null;
    // Its message went out: the page is no longer a draft.
    keptDrafts.drop(started.key);
    const thread = workspace?.threads.find(t => t.id === threadId);

    if (
      thread &&
      started.key ===
        newThreadKey(
          thread.workspaceId,
          thread.worktreeId ?? null,
          thread.placement ?? 'local',
          thread.startedBy ?? null,
          thread.workspaceGroupId,
        ) &&
      thread.createdAt >= started.at - 1000
    ) {
      adoptTabs(started.key, threadId);
      adoptPanes(started.key, threadId);
      adoptMarks(started.key, threadId);

      const pendingTask = pendingTaskLinkRef.current;

      if (pendingTask && pendingTask.key === started.key) {
        pendingTaskLinkRef.current = null;
        void host
          .linkThreadTask(threadId, {
            source: pendingTask.task.source,
            ref: pendingTask.task.id,
            ...(pendingTask.task.key ? {key: pendingTask.task.key} : {}),
          })
          .catch(() => {});
      }
    }
    // Once per thread shown; the tabs are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId]);

  const openFileTab = fileTabs.open;
  const revealFileLine = fileTabs.revealLine;
  const openCommandTab = commandTabs.open;
  const revealPath = tabs.revealPath;
  const openInSplit = panes.openInSplit;

  /** Opens a link in a browser tab of the thread, or in the default browser when there's no thread to hold one. */
  const openBrowserTab = browserTabs.open;
  const openBesideChat = panes.openBesideChat;
  const openInBrowserTab = useCallback(
    async (url: string, side = false, split?: Edge) => {
      const id = local ? await openBrowserTab() : null;
      if (!id || !local) return void window.open(url, '_blank');
      if (split) openInSplit(id, split);
      else if (side) openBesideChat(id);
      selectTab(id);
      await local.browserNavigate(id, url);
    },
    [local, openBrowserTab, openInSplit, openBesideChat, selectTab],
  );

  const leavePage = useCallback(() => dispatch({type: 'leave'}), [dispatch]);
  const openWebLink = useWebLinkOpener({
    canOpenTab: Boolean(local && threadId),
    modPageOpen: frontCover(view)?.kind === 'mod',
    leavePage,
    openTab: openInBrowserTab,
  });

  const activeLocalThread = useLatest(
    local && !cloudHere && workspace?.activeThreadId === threadId
      ? threadId
      : null,
  );

  const pendingModTabs = useRef(new Map<string, Promise<string>>());
  const modTabFocus = useRef(new Map<string, symbol>());
  const openedModTabs = useRef(new Map<string, {id: string; url: string}>());
  const modFocusContext = useMemo(
    () => ({view, activeTabId}),
    [view, activeTabId],
  );

  const currentModFocusContext = useLatest(modFocusContext);
  const openModBrowserTab = useCallback(
    async (origin: string | undefined, url: unknown) => {
      if (!local) throw new Error('Browser tabs require Boxy desktop.');
      if (!origin || origin !== threadId)
        throw new Error('Open a local thread first.');
      await openModTab(url, {
        threadId: origin,
        pending: pendingModTabs.current,
        focus: modTabFocus.current,
        opened: openedModTabs.current,
        view: () => currentModFocusContext.current,
        list: () => local.browserTabs(),
        open: () => browserTabs.open('mod'),
        close: browserTabs.close,
        current: () => origin === activeLocalThread.current,
        select: id => {
          dispatch({type: 'leave'});
          selectTab(id);
        },
        navigate: (id, href) =>
          local.browserNavigate(id, href, {loopbackOnly: true}),
      });
    },
    [
      activeLocalThread,
      browserTabs,
      currentModFocusContext,
      dispatch,
      local,
      selectTab,
      threadId,
    ],
  );

  const modUiValue = useMemo(
    () => ({
      ...modUi,
      activeWorkspaceId,
      openBrowserTab: openModBrowserTab,
    }),
    [modUi, activeWorkspaceId, openModBrowserTab],
  );

  // The workspace's Overview or Board: its own page, with no thread open, so nothing of a thread's (tabs, files) shows.
  const overviewOpen =
    Boolean(currentProject && workspace?.overview) && !session?.threadId;

  const boardOpen =
    boardOn &&
    Boolean(currentProject && workspace?.board) &&
    !session?.threadId;

  const showingThreadArea =
    Boolean(currentProject) && !front && !overviewOpen && !boardOpen;

  useEffect(() => {
    if (!details && !showingThreadArea) return;

    const showPulls = () => {
      setPanelTab('pulls');
      if (isMobile) setMobileToolsOpen(true);
      else setPanelOpen(true);
    };

    window.addEventListener(SHOW_PROJECT_PRS, showPulls);

    return () => window.removeEventListener(SHOW_PROJECT_PRS, showPulls);
  }, [details, showingThreadArea, isMobile, setPanelTab, setPanelOpen]);

  // Returning to the conversation from an artefact tab or thread page (by clicking Chat, closing the tab, or a
  // keyboard shortcut like Ctrl+Tab, Cmd+Shift+[/], Ctrl+`, Escape, Cmd+W) puts the keyboard in the prompt box ready
  // to type. Clicking directly inside the chat pane in a split layout leaves focus where the user clicked.
  const prevStop = useRef({key: explorerKey, stop: activeStop});
  useEffect(() => {
    const prev = prevStop.current;
    prevStop.current = {key: explorerKey, stop: activeStop};

    if (activeStop !== CHAT) {
      chatDirectFocus.current = false;

      return;
    }

    const direct = chatDirectFocus.current;
    chatDirectFocus.current = false;

    if (
      direct ||
      !showingThreadArea ||
      prev.key !== explorerKey ||
      prev.stop === CHAT
    )
      return;

    const focus = () => {
      if (isSteppedSidebarRowFocused() || hasFocusProtectedOverlay()) return;
      const box = chatBox.current;
      const at = document.activeElement;
      if (
        at instanceof HTMLElement &&
        box?.contains(at) &&
        at.matches(COMPOSER_INPUT)
      )
        return;

      if (!focusComposerIn(box)) {
        const tab = paneContentOf(at)?.dataset.paneContent;
        if (
          at instanceof HTMLElement &&
          tab &&
          tab !== CHAT &&
          paneOfTab.current(tab)?.front === tab
        )
          at.blur();
      }
    };

    focus();
    const frame = window.requestAnimationFrame(focus);

    return () => window.cancelAnimationFrame(frame);
  }, [explorerKey, activeStop, showingThreadArea, paneOfTab]);

  const artifactsContext = useMemo(
    (): ArtifactsContextValue => ({
      threadId,
      artifacts,
      canSplit: !isMobile,
      onDraft: draft,
      fix: artifactFix,
      commentsRevision,
      open: (at, split) => {
        const id = openArtifactTab(at);
        if (split) openInSplit(id, split);
        else setActiveTabId(id);
      },
      // A project file opens shown in the file tree; a cloud thread has no tree, so its tab names the path as given. A
      // folder's tab says it's a folder and where its files are, and the right panel opens on the tree with it open.
      openFile: threadId
        ? (path, split, line) => {
            const show = (id: string) => {
              if (line) revealFileLine(id, line);
              if (split) openInSplit(id, split);
              else setActiveTabId(id);
            };

            if (cloudThread) {
              show(openFileTab(path));

              return;
            }

            void host.findFile(path).then(
              found => {
                if (found?.dir) {
                  const dir = `${found.folder}/${found.relative}`;
                  setPanelOpen(true);
                  setPanelTab('files');
                  revealPath(dir, true);
                  show(openFileTab(dir));

                  return;
                }

                show(
                  found
                    ? openProjectFile(`${found.folder}/${found.relative}`)
                    : openFileTab(path),
                );
              },
              () => show(openFileTab(path)),
            );
          }
        : undefined,
      openCommand: threadId
        ? (callId, command, split) => {
            const id = openCommandTab(callId, command);
            if (split) openInSplit(id, split);
            else setActiveTabId(id);
          }
        : undefined,
      // A web link opens in a browser tab of the thread; with no thread (or no local host) to hold one, or with a page
      // such as Settings or Scratchpad covering it (the tab would open out of sight), its menu offers only the default
      // browser.
      openUrl:
        local && threadId && showingThreadArea
          ? (url, split) => void openInBrowserTab(url, false, split)
          : undefined,
      openScratchpad: openScratchpadTarget,
    }),
    [
      threadId,
      artifacts,
      isMobile,
      draft,
      artifactFix,
      commentsRevision,
      openArtifactTab,
      openFileTab,
      revealFileLine,
      openCommandTab,
      openProjectFile,
      openInSplit,
      revealPath,
      setPanelOpen,
      setPanelTab,
      cloudThread,
      setActiveTabId,
      local,
      showingThreadArea,
      openInBrowserTab,
      openScratchpadTarget,
    ],
  );

  // A subagent that edited a file changes its item with each later tool call, to the same list of changes: that keeps
  // the list the panel and the changes bar already drew from.
  const allChanges = useItemsDerived(
    transcript.items,
    touchesFiles,
    fileChanges,
    shareStructure,
  );

  // Open files check whether they changed under them each time the agent edits a file, and when a turn ends (a
  // command may have changed one too).
  const fileEdits = useItemsDerived(
    transcript.items,
    touchesFiles,
    e => e.length,
  );

  const filePulse = fileEdits * 2 + (transcript.running ? 1 : 0);

  // Files with unsaved edits, and the one whose tab asks whether to save them before it closes.
  const unsavedPaths = useDirtyPaths(explorerKey);
  const createdPaths = useCreatedPaths(explorerKey);
  const [askingClose, setAskingClose] = useState<string | null>(null);
  const {
    btw,
    ask: askBtw,
    dismiss: dismissBtw,
  } = useBtw(session?.threadId ?? null);

  // Files the user created, which the tree reads its open folders again for, and the palette's New file, which opens
  // the tree's name field.
  const [filesAdded, setFilesAdded] = useState(0);
  const [askNewFile, setAskNewFile] = useState(false);

  /**
   * Opens a new file named in the tree ("folder-name/rest") as an unsaved tab; nothing is written until it's saved.
   * Returns why it can't be, when the name is taken.
   */
  const createFile = useCallback(
    async (path: string): Promise<string | null> => {
      const at = path.lastIndexOf('/');
      const name = path.slice(at + 1);
      // Its folder may not exist yet (the name made it); then nothing in it can be in the way.
      // Pass `dotfiles: true` so creating a dotfile that already exists on disk is still caught on gitless folders.
      const there = await host
        .listDir(path.slice(0, Math.max(at, 0)), {
          dotfiles: true,
          ignored: true,
        })
        .then(list => list.find(e => e.name === name))
        .catch(() => undefined);

      if (there)
        return there.dir
          ? `${name} is a folder there`
          : `${name} already exists there`;
      startNewFile(explorerKey ?? '', path);
      setActiveTabId(openFileTab(path, {from: 'tree'}));

      return null;
    },
    [explorerKey, setActiveTabId, openFileTab],
  );

  const warnShared = Boolean(currentProject?.warnSharedCommits);
  // What git works on: the thread, or before a new thread starts, the checkout it will work in.
  const draftProjectId = threadId ? null : session?.workspaceId;
  const gitAt = useMemo<Checkout | null>(
    () =>
      readOnlyLocal
        ? null
        : (threadId ??
          (draftProjectId && !cloudHere && where.validWorktree
            ? {workspaceId: draftProjectId, worktreeId: placeWorktreeId}
            : null)),
    [
      readOnlyLocal,
      threadId,
      draftProjectId,
      cloudHere,
      where.validWorktree,
      placeWorktreeId,
    ],
  );

  const git = useGitState(gitAt, allChanges, transcript.running, warnShared);

  // Only what changed since the last commit: committed files drop out, and come back when edited again.
  // On gitless folders (and while git status is still loading, to avoid a flash), hide dotfile/dotfolder edits
  // (e.g. `.n8n-loop/...`) from the changes bar and review view.
  const changes = useMemo(() => {
    const visible =
      workspaceGitKnown && workspaceHasGit
        ? allChanges
        : allChanges.filter(c => !isDotfilePath(c.path));

    if (!git.state) return visible;
    const pending = new Set(git.state.uncommittedPaths);

    return visible.filter(c => pending.has(c.path));
  }, [allChanges, git.state, workspaceGitKnown, workspaceHasGit]);

  // "View all" lists the checkout's other uncommitted files after the thread's; only then are they loaded.
  const pageAll = view.page.kind === 'changes' && view.page.all === true;
  const index = useIndex(pageAll ? gitAt : null, changes, git, cloudHere);
  const pageChanges = useMemo(
    () =>
      pageAll
        ? withOtherFiles(changes, [...index.working, ...index.staged])
        : changes,
    [pageAll, changes, index],
  );

  const sourceControlOpen =
    (isMobile ? mobileToolsOpen : panelOpen) && activePanelTab === 'changes';

  const changesPageOpen = view.page.kind === 'changes';
  const branchCheckoutKey = gitAt
    ? typeof gitAt === 'string'
      ? `thread:${gitAt}`
      : `place:${gitAt.workspaceId}:${gitAt.worktreeId ?? ''}`
    : null;

  const {log: branchLog, pr: branchPr} = useBranchComparison(
    gitAt,
    git,
    changesCompareBase,
    changes,
    branchCheckoutKey,
    {
      active: changesPageOpen || sourceControlOpen,
      prAt: readOnlyLocal ? null : gitAt,
      prActive: changesPageOpen,
    },
  );

  const branchChanges = useMemo(
    () =>
      (branchLog?.files ?? []).map(f => ({
        path: f.path,
        additions: f.lines?.additions ?? 0,
        deletions: f.lines?.deletions ?? 0,
        hunks: [],
        written: false,
      })),
    [branchLog?.files],
  );

  const effectiveChangesScope: ChangesScopeMode = !changesPageOpen
    ? 'uncommitted'
    : savedChangesScope === 'branch'
      ? branchLog !== null &&
        branchChanges.length === 0 &&
        pageChanges.length > 0
        ? 'uncommitted'
        : 'branch'
      : pageChanges.length === 0 && branchChanges.length > 0
        ? 'branch'
        : 'uncommitted';

  const activeReviewChanges =
    effectiveChangesScope === 'branch' ? branchChanges : pageChanges;

  // Read at the head the branch log saw, the commit a GitHub review of these diffs is posted against.
  const activeDiffScope = useMemo(
    () =>
      effectiveChangesScope === 'branch' && branchLog?.base
        ? {
            stage: 'branch' as const,
            base: branchLog.base,
            ...(branchLog.head && {head: branchLog.head}),
          }
        : undefined,
    [effectiveChangesScope, branchLog?.base, branchLog?.head],
  );

  const {diffs, ready: diffsReady} = useFileDiffs(
    readOnlyLocal
      ? null
      : (session?.threadId ?? (activeDiffScope ? gitAt : null)),
    activeReviewChanges,
    git.version,
    changesPageOpen || sourceControlOpen,
    activeDiffScope,
  );

  const reviewState = useReview(
    session?.threadId ?? null,
    diffs,
    useMemo(
      () =>
        (effectiveChangesScope === 'branch' ? branchChanges : changes).map(
          c => c.path,
        ),
      [effectiveChangesScope, branchChanges, changes],
    ),
    activeDiffScope,
    diffsReady,
  );

  const review = reviewState.comments;
  const viewed = reviewState.viewed;
  // The thread's quotes and diff comments, for the transcript, the composer's tray and the Changes page alike; none
  // until there's a thread to keep them.
  const threadComments = session?.threadId ? reviewState : null;
  const pendingComments = pendingCount(threadComments);

  const statuses = useMemo(
    () =>
      new Map(
        [...diffs].flatMap(([path, d]) =>
          fileStatus(d) ? [[path, fileStatus(d)!] as const] : [],
        ),
      ),
    [diffs],
  );

  // A project page closes when its project is removed.
  useEffect(() => {
    if (!workspace || !editor?.workspaceId) return;
    if (!workspace.workspaces.some(p => p.id === editor.workspaceId))
      dispatch({type: 'uncover', kind: 'workspace'});
  }, [workspace, editor, dispatch]);

  const navHistoryRef = useRef<ReturnType<typeof useNavHistory> | null>(null);
  const activeEditorSelection = useActiveEditorSelection();

  const navigation: Parameters<typeof useNavHistory> = [
    {
      thread: session?.threadId ?? null,
      overview:
        workspace?.overview && !session?.threadId
          ? (workspace.activeWorkspaceId ?? null)
          : null,
      groupId: overviewOpen && groupPage ? overviewGroup.id : null,
      board:
        boardOn && workspace?.board && !session?.threadId
          ? (workspace.activeWorkspaceId ?? null)
          : null,
      view,
      settingsTab,
      settingsProvider,
      memoryView,
      todosView: todos.view,
    },
    (l: NavLocation) => {
      const tab = l.view.tab;
      const projectEditor = coverOf(l.view, 'workspace')?.editor;

      // No thread (startup, a new unsaved thread) can't be reopened, so it's only reachable while still on none. The
      // Bots pages don't need theirs: they come back over whatever thread is open. Overview and Board reopen while
      // their project is there.
      return (
        (isHubPage(l) ||
          (l.overview
            ? (workspace?.workspaces.some(
                p =>
                  p.id === l.overview &&
                  (!l.groupId ||
                    (projectsOn &&
                      (l.groupId === 'default' ||
                        p.groups?.some(g => g.id === l.groupId)))),
              ) ?? false)
            : l.board
              ? boardOn &&
                (workspace?.workspaces.some(p => p.id === l.board) ?? false)
              : l.thread === null
                ? !session?.threadId &&
                  !workspace?.overview &&
                  !(boardOn && workspace?.board)
                : (workspace?.threads.some(t => t.id === l.thread) ??
                  false))) &&
        (tab === null || l.thread !== session?.threadId || tabs.tabOpen(tab)) &&
        (!projectEditor?.workspaceId ||
          (workspace?.workspaces.some(
            p => p.id === projectEditor.workspaceId,
          ) ??
            false))
      );
    },
    (l: NavLocation) => {
      if (l.overview && !isHubPage(l))
        restoreGroupPage(l.overview, projectsOn ? l.groupId : null);
      setSettingsTab(l.settingsTab as SettingsTabId);
      setSettingsProvider(l.settingsProvider);
      setUpdatesSource('settings');
      setMemoryView(l.memoryView as MemoryView);
      if (l.todosView) todos.setView(l.todosView as TodosView);
      const tab = l.view.tab && tabs.tabOpen(l.view.tab) ? l.view.tab : null;
      if (coverOf(l.view, 'rail')?.page === 'bots') column.openBots();
      if (coverOf(l.view, 'rail')?.page === 'threads') column.openHome();
      dispatch({type: 'restore', view: {...l.view, tab}});

      if (l.view.page.kind === 'changes' || l.view.under?.kind === 'changes')
        showPanelForReview();
    },
    panes.panes.map(p => (p.front === CHAT ? null : p.front)),
  ];

  // Cmd+P opens a file by name, whenever a project is open.
  const canQuickOpen = Boolean(explorerKey);

  // Read by the shortcuts once they're set up below; assigned each render with what's on screen then.
  const keys = useRef<{
    toggleTerminal(): void;
    close(): void;
    newThread(): void;
    newSubThread(): void;
    archiveThread(): void;
    newTab(): void;
    newBrowser(): void;
    split(edge: 'right' | 'bottom'): void;
    settings(): void;
    cycleTab(step: 1 | -1): void;
    pickWorkspace(n: number): void;
    nextNeedy(): void;
    panel(action: PanelShortcut): boolean;
    newWorktree(): void;
    manageWorktrees(): void;
    workspaceSettings(): void;
    escape(): boolean;
    modContext(): ModRenderContext;
  }>({
    toggleTerminal: () => {},
    close: () => {},
    newThread: () => {},
    newSubThread: () => {},
    archiveThread: () => {},
    newTab: () => {},
    newBrowser: () => {},
    split: () => {},
    settings: () => {},
    cycleTab: () => {},
    pickWorkspace: () => {},
    nextNeedy: () => {},
    panel: () => false,
    newWorktree: () => {},
    manageWorktrees: () => {},
    workspaceSettings: () => {},
    escape: () => false,
    modContext: () => ({}),
  });

  const {palette, quickOpen, setQuickOpen} = useAppShortcuts({
    local,
    canQuickOpen,
    canToggleSidebar: !isMobile,
    onToggleTerminal: () => keys.current.toggleTerminal(),
    // For the pane with the focus: the one whose frame the key came from, seen before the key is acted on.
    onCloseKey: () => {
      flushSync(followFrame);
      keys.current.close();
    },
    onToggleSidebar: () => toggleSidebarIn('main'),
    onPanelKey: action => keys.current.panel(action),
    onNewKey: () => keys.current.newThread(),
    onNewSubThreadKey: () => keys.current.newSubThread(),
    onArchiveThreadKey: () => keys.current.archiveThread(),
    onNewWorktreeKey: () => keys.current.newWorktree(),
    onManageWorktreesKey: () => keys.current.manageWorktrees(),
    onWorkspaceSettingsKey: () => keys.current.workspaceSettings(),
    onNewTabKey: () => {
      flushSync(followFrame);
      keys.current.newTab();
    },
    onNewBrowserKey: () => {
      flushSync(followFrame);
      keys.current.newBrowser();
    },
    onSplitKey: edge => {
      flushSync(followFrame);
      keys.current.split(edge);
    },
    onSettingsKey: () => keys.current.settings(),
    onCycleTab: step => {
      flushSync(followFrame);
      keys.current.cycleTab(step);
    },
    onNextNeedy: () => keys.current.nextNeedy(),
    onPickWorkspace: n => keys.current.pickWorkspace(n),
    onHistory: direction => navHistoryRef.current?.[direction](),
    onEscapeKey: () => keys.current.escape(),
  });

  // Vim-style navigation, off unless chosen in Settings. Set up after the shortcuts above, so theirs run first.
  const vimMode = useVimMode();

  useVimNavigation(
    vimMode,
    {
      openPalette: () => {
        setQuickOpen(false);
        palette.current?.open();
      },
      switchThread: () => {
        setQuickOpen(false);
        palette.current?.close();
        palette.current?.toggle(THREADS_PAGE);
      },
      newThread: () => keys.current.newThread(),
      findFile: () => {
        // As Cmd+P: with no project open there are no files to find, and a finder asked for now would open later.
        if (!canQuickOpen) return;
        palette.current?.close();
        setQuickOpen(true);
      },
      toggleTerminal: () => keys.current.toggleTerminal(),
      toggleSidebar: () => toggleSidebarIn('main'),
      nextTab: () => keys.current.cycleTab(1),
      previousTab: () => keys.current.cycleTab(-1),
      newWorktree: () => keys.current.newWorktree(),
    },
    {
      title: (modId, commandId) =>
        workspaceModCommands.find(c => c.modId === modId && c.id === commandId)
          ?.title,
      run: (modId, commandId) =>
        runModCommand(
          modUi.snapshot,
          modId,
          commandId,
          keys.current.modContext(),
          modsOn,
        ),
    },
  );

  // Cmd+F finds in the window, as in Chrome; an open search follows the window to whatever it shows next.
  const findView = JSON.stringify([
    session?.threadId ?? null,
    activeTabId,
    showSettings,
    rail?.page ?? 'settings',
    showUsage,
    showChanges,
    editor ? [editor.workspaceId, editor.tab] : null,
  ]);

  const cloudProgress = useCloudProgress(
    session?.threadId ?? null,
    where.placement === 'cloud',
  );

  // Settings overlays the current view, so closing it returns to where the user was.
  const selectSettingsTab = (tab: SettingsTabId) => {
    setSettingsProvider(null);
    setUpdatesSource('settings');
    setSettingsTab(tab);
  };

  const settingsSearch = useSettingsSearch({
    active: rail?.page === 'settings',
    currentTab: settingsTab,
    currentProvider: settingsProvider,
    availableTabs: availableSettingsTabs,
    onSelectTab: selectSettingsTab,
    onBeforeFocus: () => {
      if (!isSidebarOpen('main')) toggleSidebarIn('main');
    },
  });

  useFindShortcut(findView, () => {
    if (rail?.page !== 'settings') return false;
    settingsSearch.focusInput();

    return true;
  });

  const openSettings = (
    tab?: SettingsTabId,
    opts?: {
      provider?: string | null;
      section?: string | null;
      updatesSource?: 'navbar' | 'notice' | 'settings';
    },
  ) => {
    settingsSearch.clear();
    if (tab) setSettingsTab(tab);
    setSettingsProvider(opts?.provider ?? null);
    setSettingsSection(opts?.section ?? null);
    setUpdatesSource(opts?.updatesSource ?? 'settings');
    dispatch({type: 'cover', cover: {kind: 'rail', page: 'settings'}});
  };

  const updateBadge = useUpdateNotice(local, () =>
    openSettings('updates', {updatesSource: 'notice'}),
  );

  const activeClaudeSubCredentialId = (() => {
    const model = settings?.models.find(m => m.id === session?.modelId);
    const cred = model?.credentialId
      ? settings?.credentials.find(c => c.id === model.credentialId)
      : undefined;

    return cred &&
      isSubscriptionCredential(cred) &&
      subscriptionProviderFor(cred) === 'anthropic'
      ? cred.id
      : null;
  })();

  useClaudeCliNotice(local, activeClaudeSubCredentialId);

  useModThreadDraft();
  const {activePrompt: modPrompt, respondPrompt: respondModPrompt} =
    useModUiEffects({
      openThread: id => {
        dispatch({type: 'leave'});
        // Already in front: nothing will change to clear it.
        modOpeningThread.current = id === threadId ? null : id;
        void host.openThread(id).catch((err: unknown) => {
          if (modOpeningThread.current === id) modOpeningThread.current = null;
          throw err;
        });
      },
      openFile: (path, line) => {
        dispatch({type: 'leave'});
        const id = openFileTab(path);
        setActiveTabId(id);
        if (line !== undefined) revealFileLine(id, line);
      },
      openModPanel: (modId, panelId) => {
        const targetWorkspaceId = targetWorkspaceForOpening();
        const panel = modUi.snapshot.panels.find(
          p =>
            p.modId === modId &&
            p.id === panelId &&
            isModEnabledForWorkspace(
              modUi.snapshot,
              p.modId,
              targetWorkspaceId,
            ),
        );

        if (!panel) return;

        if (panel.railPage) {
          dispatch({
            type: 'cover',
            cover: {kind: 'mod', modId, pageId: panel.railPage},
          });
        } else {
          dispatch({type: 'leave'});
        }

        showModPanel(modId, panelId);
      },
      closePanel: () => setFrontPanelOpen(false),
      openModRail: (modId, pageId) => {
        const page = workspaceModRailPages.find(
          p => p.modId === modId && p.id === pageId,
        );

        if (!page) return;
        const seq = ++modRailOpenSeqRef.current;

        setPinnedModRail(null);
        dispatch({type: 'cover', cover: {kind: 'mod', modId, pageId}});

        const tid = page?.activeThread?.threadId;

        if (tid) {
          void host
            .openThread(tid)
            .then(() => {
              const cur = frontCover(modRailNavRef.current.view);

              if (
                modRailOpenSeqRef.current !== seq ||
                (cur != null &&
                  (cur.kind !== 'mod' ||
                    cur.modId !== modId ||
                    cur.pageId !== pageId))
              ) {
                return;
              }

              setPinnedModRail({modId, pageId, threadId: tid});
              dispatch({type: 'leave'});
            })
            .catch(() => {});
        }
      },
      openModRailThread: ({modId, pageId, threadId: targetThreadId}) => {
        if (
          !workspaceModRailPages.some(p => p.modId === modId && p.id === pageId)
        ) {
          return;
        }

        const seq = ++modRailOpenSeqRef.current;

        if (targetThreadId === null) {
          setPinnedModRail(null);
          dispatch({type: 'cover', cover: {kind: 'mod', modId, pageId}});
        } else {
          void host
            .openThread(targetThreadId)
            .then(() => {
              if (modRailOpenSeqRef.current !== seq) return;
              setPinnedModRail({modId, pageId, threadId: targetThreadId});
              dispatch({type: 'leave'});
            })
            .catch(() => {});
        }
      },
      openModArtifact: input => {
        const targetWorkspaceId = targetWorkspaceForOpening();

        if (
          !(modUi.snapshot.artifacts ?? []).some(
            a =>
              a.modId === input.modId &&
              a.id === input.artifactId &&
              isModEnabledForWorkspace(
                modUi.snapshot,
                a.modId,
                targetWorkspaceId,
              ),
          )
        ) {
          return;
        }

        dispatch({type: 'leave'});
        const id = tabs.modArtifactTabs.open(input);

        if (input.split === false) {
          setActiveTabId(id);
        } else {
          panes.placeTab(id, {focus: true});
        }
      },
    });

  useInterviewPrompt({
    ready: Boolean(local && settings && workspace && session),
    onboarding,
  });

  useModNotices(modsOn, modId => {
    mods.selectMod(modId);
    openSettings('mods');
  });

  // A server's name on its sign-in card opens it here.
  const openMcpSettings = () => openSettings('mcp');
  useMcpInstallListener(local, openMcpSettings);

  useEffect(() => {
    if (!local) return;
    let checking = false;
    let queued = false;

    const drain = () => {
      if (checking) {
        queued = true;

        return;
      }

      checking = true;
      queued = false;
      void local
        .takePendingScratchpadLink()
        .then(target => {
          if (target) openScratchpadTarget(target);
        })
        .catch(() => {})
        .finally(() => {
          checking = false;
          if (queued) drain();
        });
    };

    const unsubscribe = local.onScratchpadLinkRequested(drain);
    drain();

    return unsubscribe;
  }, [local, openScratchpadTarget]);

  // Starting a thread from anywhere leaves the page covering the thread view (Bots, Usage, Settings),
  // brings the conversation in front of any open tab, and moves focus into the prompt box.
  const wantNewThreadFocus = useRef(false);
  const [newThreadFocusTick, setNewThreadFocusTick] = useState(0);
  useEffect(() => {
    const onNewThread = () => {
      dispatch({type: 'leave'});
      if (isSteppingSidebarRow()) return;
      clearSteppedSidebarRow();
      dispatch({type: 'chat'});
      wantNewThreadFocus.current = true;
      setNewThreadFocusTick(n => n + 1);
    };

    const onOpenThread = () => {
      wantNewThreadFocus.current = false;
    };

    window.addEventListener(NEW_THREAD_EVENT, onNewThread);
    window.addEventListener(OPEN_THREAD_EVENT, onOpenThread);

    return () => {
      window.removeEventListener(NEW_THREAD_EVENT, onNewThread);
      window.removeEventListener(OPEN_THREAD_EVENT, onOpenThread);
    };
  }, [dispatch]);

  // Opening Overview or Board from anywhere leaves any cover or thread page, even when already open underneath.
  useEffect(() => {
    const onProjectPage = () => {
      dispatch({type: 'thread-shown', keepCovers: false});
      setContextOpen(false);
    };

    window.addEventListener(OPEN_OVERVIEW_EVENT, onProjectPage);
    window.addEventListener(OPEN_BOARD_EVENT, onProjectPage);

    return () => {
      window.removeEventListener(OPEN_OVERVIEW_EVENT, onProjectPage);
      window.removeEventListener(OPEN_BOARD_EVENT, onProjectPage);
    };
  }, [dispatch]);

  // The host notifies about a bot's cards only while the user can't see its conversation: a page over it counts.
  const threadCovered = Boolean(frontCover(view));
  useEffect(() => {
    void host.coverThread(threadCovered);
  }, [threadCovered]);

  const closeTabNowRef = useRef<(id: string) => void>(() => {});
  const marksOf = marks.of;
  const isPinnedTab = useCallback(
    (id: string) => Boolean(marksOf(id)?.pinned),
    [marksOf],
  );

  const openAgentBrowserUrl = useCallback(
    async (url: string, targetThreadId: string): Promise<string | null> => {
      if (!local) return null;
      const id = await browserTabs.open('mod', targetThreadId);
      if (!id) return null;
      await local.browserNavigate(id, url);

      return id;
    },
    [local, browserTabs],
  );

  const closeTabFromAgent = useCallback((id: string) => {
    closeTabNowRef.current(id);
  }, []);

  const runningThreadIds = useMemo(() => {
    const ids = new Set<string>();

    for (const t of workspace?.threads ?? []) {
      if (t.status !== 'idle') ids.add(t.id);
    }

    if (transcript.running && threadId) ids.add(threadId);

    return ids;
  }, [workspace?.threads, transcript.running, threadId]);

  const agentPanes = useAgentPanes({
    threadId,
    running: transcript.running,
    runningThreadIds,
    cloudThread,
    targetWorkspaceId: targetWorkspaceForOpening(),
    canSplit: !isMobile,
    leftSidebarOpen: isSidebarOpen('main'),
    rightSidebarOpen: Boolean(
      panelOpen || requestsOpen || todos.inspectorOpen || mods.inspectorOpen,
    ),
    panes: panes.panes,
    chatPane: panes.chatPane,
    focusedPane: panes.focus,
    activeTabId,
    artifacts,
    artifactTabs: artifactTabs.tabs,
    modArtifactTabs: tabs.modArtifactTabs.tabs,
    fileTabs: fileTabs.tabs,
    commandTabs: commandTabs.tabs,
    browserTabs: browserTabs.tabs,
    allBrowserTabs: browserTabs.allTabs,
    toolTabs: tabs.toolTabs,
    modSnapshot: modUi.snapshot,
    isPinned: isPinnedTab,
    paneOf: panes.paneOf,
    placeTab: panes.placeTab,
    openArtifactTab,
    openFileTab,
    openProjectFile,
    revealFileLine,
    openModArtifactTab: tabs.modArtifactTabs.open,
    canOpenBrowser: Boolean(local),
    openBrowserUrl: openAgentBrowserUrl,
    closeBrowserTab: browserTabs.close,
    closeTabNow: closeTabFromAgent,
    leaveOverlay: leavePage,
  });

  useEffect(() => {
    onAgentBrowserOpenRef.current = agentPanes.onAgentBrowserOpen;
  }, [agentPanes.onAgentBrowserOpen]);

  const botConversations = useMemo(
    () => new Map(botsView?.bots.map(b => [b.id, b.threadId])),
    [botsView?.bots],
  );

  const needy = useNextNeedy({
    threads: workspace?.threads,
    chimed,
    botThreads: botConversations,
    watchingId: threadCovered ? null : (workspace?.activeThreadId ?? null),
  });

  const openNextNeedy = () => {
    const id = needy.take()?.target.id;
    if (!id) return;
    // Already open under a page: nothing new is shown, so the page has to be left here.
    if (id === session?.threadId) dispatch({type: 'leave'});
    void host.openThread(id);
  };

  const showingNewThread =
    Boolean(session && !session.threadId && !session.error) &&
    transcript.items.length === 0 &&
    !opening &&
    !threadCovered &&
    !workspace?.overview &&
    !workspace?.board &&
    (view.page.kind === 'conversation' || Boolean(view.behind)) &&
    chatFocused;

  useEffect(() => {
    if (!wantNewThreadFocus.current || !showingNewThread) return;
    wantNewThreadFocus.current = false;

    const focus = () => {
      if (isSteppedSidebarRowFocused() || hasFocusProtectedOverlay()) return;
      const box = chatBox.current;
      const at = document.activeElement;
      if (
        at instanceof HTMLElement &&
        box?.contains(at) &&
        at.matches(COMPOSER_INPUT)
      )
        return;
      focusComposerIn(box);
    };

    focus();
    // Menus (e.g. DropdownMenu) may restore focus to their trigger as they close; re-focus on the next frame.
    const frame = window.requestAnimationFrame(focus);

    return () => window.cancelAnimationFrame(frame);
  }, [newThreadFocusTick, showingNewThread, draftKey]);

  // A notification the user clicked opens its thread in front of whatever page was showing.
  useEffect(
    () => host.onShowThread(() => dispatch({type: 'leave'})),
    [dispatch],
  );

  /** Runs a command in a new terminal tab of the checkout in view, and brings the tab to the front. */
  const runInTerminal = useCallback(
    async (command: string, split?: Edge) => {
      if (!place || !shells || !explorerKey) return;

      try {
        const tab = await shells.openTerminalTab(place, explorerKey);
        telemetry.track('terminal_opened', {
          kind: place.placement === 'cloud' ? 'cloud' : 'local',
          source: 'user',
        });

        if (split) openInSplit(tab.id, split);
        else selectTab(tab.id);
        // The shell starts once its tab is drawn; what's written before then is typed when it does.
        await shells.terminalWrite(tab.terminalId, `${command}\r`);
      } catch (err) {
        console.error(err);
      }
    },
    [place, shells, explorerKey, openInSplit, selectTab],
  );

  const panelBadges = useMemo<Partial<Record<PanelTab, number>>>(
    () => ({changes: changes.length}),
    [changes.length],
  );

  // Along the axis the panel resizes on: its width on the right, its height (as drawn) at the bottom.
  const panelAxis = panelDrawnDock === 'bottom' ? panelHeight : panelWidth;
  const panelAxisSize =
    panelDrawnDock === 'bottom' ? panelDrawnHeight : panelDrawnWidth;

  const panelSize = useMemo(
    () => ({
      width: panelAxisSize,
      resizing: panelAxis.resizing,
      setResizing: panelAxis.setResizing,
      setWidth: panelAxis.setWidth,
    }),
    [
      panelAxisSize,
      panelAxis.resizing,
      panelAxis.setResizing,
      panelAxis.setWidth,
    ],
  );

  const onAskedNewFile = useCallback(() => setAskNewFile(false), []);

  // A sidebar-opened file tab is dirty (and must not be replaced by the next click) if it has unsaved file edits,
  // or (for a diff tab) any pending review comment or non-empty comment draft on that diff.
  const isFileTabDirty = useCallback(
    (tab: FileTab): boolean => {
      if (!tab.diff)
        return Boolean(explorerKey && getDraft(explorerKey, tab.path));

      const hasComment = reviewState.comments.some(
        c =>
          c.path === tab.path &&
          ((!c.stage && tab.diff !== 'branch') ||
            (c.stage === tab.diff && c.base === tab.base)),
      );

      if (hasComment) return true;

      return getReviewDrafts(reviewState.threadId).some(
        d =>
          d.path === tab.path &&
          d.stage === tab.diff &&
          d.base === tab.base &&
          d.text.trim() !== '',
      );
    },
    [explorerKey, reviewState.comments, reviewState.threadId],
  );

  const onSelectTreeFile = useCallback(
    (path: string, newTab?: boolean, split?: Edge) => {
      const id = openFileTab(
        path,
        newTab || split ? undefined : {from: 'tree', keep: isFileTabDirty},
      );

      if (split) openInSplit(id, split);
      else setActiveTabId(id);
    },
    [setActiveTabId, openFileTab, openInSplit, isFileTabDirty],
  );

  const onRunCommandInTerminal = useCallback(
    (command: string, split?: Edge) => {
      void runInTerminal(command, split);
    },
    [runInTerminal],
  );

  const {focus: focusedPane, putIn} = panes;
  const onOpenDiffFile = useCallback(
    (
      path: string,
      stage: ChangeStage,
      base?: string,
      newTab?: boolean,
      split?: Edge,
      targetPane?: string,
    ) => {
      const pane = targetPane ?? focusedPane;
      const id = openFileTab(path, {
        from: newTab || split ? undefined : 'tree',
        keep: isFileTabDirty,
        inPane: tab => paneOfTab.current(tab.id)?.id === pane,
        diff: stage,
        base,
      });

      if (split) openInSplit(id, split, pane);
      else {
        // A click activates an existing diff where it lives. Only a drop moves it.
        if (
          explorerKey &&
          (targetPane !== undefined || !paneOfTab.current(id))
        ) {
          putIn(id, {key: explorerKey, pane});
        }

        setActiveTabId(id);
      }
    },
    [
      focusedPane,
      setActiveTabId,
      openFileTab,
      openInSplit,
      isFileTabDirty,
      paneOfTab,
      explorerKey,
      putIn,
    ],
  );

  const onViewAllChanges = useCallback(() => {
    setSavedChangesScope('uncommitted');
    openPage({kind: 'changes', all: true});
  }, [openPage, setSavedChangesScope]);

  const onReviewBranch = useStableCallback((base: string | null) => {
    // Null too: saving what "Automatic" resolved to would hold every other branch and project to this one's base.
    setChangesCompareBase(base);
    setSavedChangesScope('branch');

    if (!session?.threadId && currentProject) {
      const label = branchLog?.branch
        ? `Review ${branchLog.branch}`
        : 'Code review';

      void host
        .createReviewThread(
          currentProject.id,
          placeWorktreeId ?? undefined,
          label,
        )
        .then(id => {
          openReviews.current.set(id, {mode: 'files', behind: false});
          openPage({kind: 'changes'});
          showPanelForReview();
        });

      return;
    }

    openPage({kind: 'changes'});
    showPanelForReview();
  });

  const onAskAgentText = useCallback(
    (text: string) => {
      void askAgent(text);
    },
    [askAgent],
  );

  const onOpenPortUrl = useCallback(
    (url: string, split?: Edge) => {
      void openInBrowserTab(url, false, split);
    },
    [openInBrowserTab],
  );

  const [pinnedModRail, setPinnedModRail] = useState<{
    modId: string;
    pageId: string;
    threadId: string;
  } | null>(null);

  const modRailOpenSeqRef = useRef(0);
  const modRailNavRef = useRef({view, threadId});
  modRailNavRef.current = {view, threadId};

  const activeModCover = front?.kind === 'mod' ? front : null;
  const activeModRailPage = activeModCover
    ? (workspaceModRailPages.find(
        p => p.modId === activeModCover.modId && p.id === activeModCover.pageId,
      ) ?? null)
    : null;

  const showingModPage = activeModRailPage !== null;

  // Pop a mod rail cover if the mods flag was turned off or the mod was disabled, paused, or removed while viewing its page.
  useEffect(() => {
    if ((!modsOn || modUi.loaded) && activeModCover && !activeModRailPage) {
      dispatch({type: 'uncover', kind: 'mod'});
    }
  }, [modsOn, modUi.loaded, activeModCover, activeModRailPage, dispatch]);

  const revealForExplorer =
    tabs.reveal?.key === explorerKey ? tabs.reveal : null;

  const active = tabs.tabOf(activeTabId);
  const selectedTreePath =
    showingThreadArea && active.file ? active.file.path : null;

  const localTerminalRunner =
    local && !cloudHere ? onRunCommandInTerminal : undefined;

  const localPlace = cloudHere || !where.validWorktree ? null : place;
  const projectWorktrees = currentProject?.worktrees ?? EMPTY_WORKTREES;
  // With one identity, or the panel's memoized contents would be made again on every render; it calls the function
  // this render defines further down.
  const onOpenConflicts = useStableCallback((target: Place) =>
    openConflicts(target),
  );

  const {panelContents, rightPanelHeader, rightPanelTabs} = useRightPanel({
    workspace,
    explorerKey,
    isMobile,
    mobileToolsOpen,
    activePanelTab,
    setPanelTab,
    shownPanelTabs,
    panelBadges,
    barPosition,
    setBarPosition,
    panelDock: canMovePanel ? panelDock : undefined,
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
    localPlace,
    changes,
    diffs,
    statuses,
    review,
    viewed,
    git,
    running: transcript.running,
    cloudHere,
    projectWorktrees,
    onOpenDiffFile,
    onViewAllChanges,
    onReviewBranch,
    onAskAgentText,
    onOpenConflicts,
    prTabSignal,
    onOpenPortUrl,
    scheduleThreadId: scheduleThread?.id ?? null,
    scheduleThreadStatus: scheduleThread?.status,
    scheduleThreadArchived: Boolean(
      scheduleThread?.archivedAt &&
      workspace?.activeThreadId === scheduleThread.id,
    ),
    issueThread,
    modPanels: workspaceModPanels,
    modContext: {
      threadId: threadId ?? undefined,
      workspaceId: currentProject?.id,
      projectId: currentProject?.id,
      workspacePath:
        currentProject?.sources[0]?.kind === 'folder'
          ? currentProject.sources[0].path
          : undefined,
      branch: checkoutGit?.git ? (checkoutGit.branch ?? undefined) : undefined,
    },
  });

  const voice = useVoiceControl(voiceControlOn, {
    modelId: settings?.voiceModelId,
    voiceName: settings?.voiceName,
    spokenReplies: settings?.voiceSpokenReplies,
    inputMode: settings?.voiceInputMode,
    credentials: settings?.credentials,
    availableProviders: settings?.voiceAvailableProviders,
    onPrefsChange: patch => {
      void host
        .updateSettings({
          ...(patch.inputMode !== undefined
            ? {voiceInputMode: patch.inputMode}
            : {}),
          ...(patch.spokenReplies !== undefined
            ? {voiceSpokenReplies: patch.spokenReplies}
            : {}),
        })
        .then(setSettings)
        .catch(() => {});
    },
  });

  const voicePendingApprovalsRef = useRef(
    new Map<
      string,
      Extract<(typeof transcript.items)[number], {kind: 'approval'}>
    >(),
  );

  if (!settings || !workspace || !session)
    return (
      <AppLoading
        error={loadError}
        onRetry={retryLoad}
        onSkip={settings && workspace && !session ? skipLoad : undefined}
      />
    );
  if (onboarding)
    return (
      <Onboarding
        settings={settings}
        onSettings={setSettings}
        onDone={() => setOnboarding(false)}
      />
    );

  const editingProject: Workspace | null | undefined = !editor
    ? undefined
    : editor.workspaceId === null
      ? null
      : workspace.workspaces.find(p => p.id === editor.workspaceId);

  const projectTab = editor?.tab ?? 'general';

  const project = currentProject;
  const ready = Boolean(project && !session.error);
  // Usage, like settings, overlays the current view, so closing it returns to where the user was.
  const showingUsage = usageInFront;
  // The Bots pages cover the thread the same way.
  const hubPage = front?.kind === 'hub' ? front.hub : null;

  const listedWorkspace = listed ?? workspace;
  const activeIsBot = Boolean(
    workspace.activeWorkspaceId &&
    botProjectIds.has(workspace.activeWorkspaceId),
  );

  const sidebarWorkspace =
    (hubPage ||
    showingUsage ||
    showingThreads ||
    editingProject === null ||
    activeIsBot
      ? listedCovered
      : listed) ?? workspace;

  // The conflicts page belongs to one checkout, and shows while that checkout is in view.
  const conflictsOpen =
    showingThreadArea && pageOf('conflicts')?.place === where.key;

  const newArtifactOpen = showingThreadArea && Boolean(pageOf('new-artifact'));

  const contextPageOpen =
    showingThreadArea && showContext && Boolean(session.threadId);

  const changesOpen =
    showingThreadArea &&
    showChanges &&
    (pageChanges.length > 0 ||
      branchChanges.length > 0 ||
      (effectiveChangesScope === 'branch' && branchLog === null)) &&
    (Boolean(session.threadId) ||
      (effectiveChangesScope === 'branch' && Boolean(gitAt)));

  // An open page shows when it's the one in front and the chat wasn't brought in front of it; it stays a tab either way.
  const showingConflicts = conflictsOpen && pageInFront('conflicts');
  const showingNewArtifact = newArtifactOpen && pageInFront('new-artifact');
  const showingContextPage = contextPageOpen && pageInFront('context');
  const showingChanges = changesOpen && pageInFront('changes');

  const showingTool = showingThreadArea && Boolean(active.tool);
  const showingArtifact =
    showingThreadArea &&
    Boolean(active.artifact || active.file || active.command || active.browser);

  // A tab other than the conversation is in front of the pane with the focus.
  const showingTab = showingTool || showingArtifact;
  // The thread area is split: the chat and the tabs share it, a pane each.
  const split = panes.panes.length > 1;
  // When + was pressed in a non-chat pane, New artefact opens inside that pane rather than covering Chat.
  const newArtifactPane =
    panes.openingIn && panes.panes.find(p => p.id === panes.openingIn?.pane);

  const newArtifactInOtherPane = Boolean(
    newArtifactOpen && newArtifactPane && newArtifactPane.id !== panes.chatPane,
  );

  const showingNewArtifactInOtherPane = Boolean(
    newArtifactInOtherPane &&
    (showingNewArtifact || newArtifactPane?.front === NEW_ARTIFACT_TAB),
  );

  // A tab is in front of the conversation in its own pane, covering it. With the area split that's not the same as a
  // tab having the focus: the conversation can be in view beside it.
  const chatCovered = showingThreadArea && panes.paneOf(CHAT)?.front !== CHAT;
  const showingProjectPage =
    Boolean(front) ||
    overviewOpen ||
    boardOpen ||
    showingConflicts ||
    (showingNewArtifact && !newArtifactInOtherPane) ||
    showingContextPage ||
    showingChanges;

  // Main pushes the workspace (marking the archived thread and switching activeThreadId) before the replacement
  // session finishes loading. While session still points at the outgoing thread, don't flash archived chrome for it.
  const archivedAt =
    thread && workspace.activeThreadId === thread.id
      ? (thread.archivedAt ?? null)
      : null;

  const isArchived = archivedAt !== null;
  const canAttach = ready && !showingProjectPage && !chatCovered && !isArchived;
  const hasItems = transcript.items.length > 0;
  const finishedTurns = isArchived
    ? countFinishedTurns(transcript.items, session.omittedFinishedTurns)
    : 0;

  const mainKind = ((): MainPageKind => {
    if (showingTodos) return 'todos';
    if (showingBots) return 'bots';
    if (showingMemory) return 'memory';
    if (showingScratchpad) return 'scratchpad';
    if (showingThreads) return 'threads';
    if (showingModPage) return 'mod';
    if (showSettings) return 'settings';
    if (editingProject !== undefined) return 'project';
    if (showingUsage) return 'usage';
    if (hubPage) return 'hub';
    if (showingConflicts) return 'conflicts';
    if (showingNewArtifact && !newArtifactInOtherPane) return 'new-artifact';
    if (showingChanges) return 'changes';
    if (showingContextPage) return 'context';
    if (!project) return 'welcome';
    if (overviewOpen && !opening) return 'overview';
    if (boardOpen && !opening) return 'board';
    // A thread being opened is a conversation whose turns are on their way, not a new thread's page.
    if (opening) return 'transcript';
    if (session.error && !hasItems) return 'start-error';

    if (
      !hasItems &&
      !session.threadId &&
      placement === 'cloud' &&
      !project.cloud
    )
      return 'cloud-setup';

    return hasItems ? 'transcript' : 'new-thread';
  })();

  const {threadsByProject, botThreads} = threadLists;

  const restoreArchivedThread =
    isArchived && thread
      ? () => {
          void archiveThreads([thread.id], false);
          showNotice({
            tone: 'done',
            title: 'Thread restored',
            lines: [
              thread.title,
              ...(thread.formerBranch
                ? [
                    `Its worktree (${thread.formerBranch}) was removed, so it works in Local now.`,
                  ]
                : []),
            ],
          });
        }
      : undefined;

  const forkArchivedThread =
    isArchived && thread && !openBotOf && !readOnlyLocal && finishedTurns > 0
      ? () => {
          void fork(finishedTurns);
        }
      : undefined;

  const deleteArchivedThread =
    isArchived && thread && !openBotOf
      ? () => {
          void host.deleteThread(thread.id);
          showNotice({
            tone: 'done',
            title: 'Thread deleted',
            lines: [thread.title],
          });
        }
      : undefined;

  // A bot's conversation is a chat, not a project: no file tree of its hidden folder, no changes, no panel to open.
  // A full-page mod rail view gets a right sidebar whenever it registers panels scoped to that rail page.
  const modRailHasRightPanels =
    showingModPage && Boolean(activeModRailPage) && shownPanelTabs.length > 0;

  const panelAllowed =
    ((showingThreadArea || (mainKind === 'overview' && Boolean(details))) &&
      !openBotOf) ||
    modRailHasRightPanels;

  // Its panel lists the requests it handed other bots instead.
  const requestsAllowed = showingThreadArea && Boolean(openBotOf);
  const botRequests = openBotOf
    ? botsView?.requests?.[openBotOf.id]
    : undefined;

  const botPanelHeader = (
    <BotPanelTabs
      tab={activeBotPanelTab}
      onTab={setBotPanelTab}
      tabs={shownBotPanelTabs}
      modPanels={workspaceModPanels}
    />
  );

  const botPanelContents: Partial<Record<PanelTab | BotPanelTab, ReactNode>> =
    openBotOf && workspace
      ? {
          ...panelContents,
          requests: (
            <BotRequestsScope
              bot={openBotOf}
              view={botsView}
              threads={workspace.threads}
            >
              <RequestsPanel requests={botRequests} />
            </BotRequestsScope>
          ),
          folders: (
            <FoldersPanel bot={openBotOf} sources={project?.sources ?? []} />
          ),
        }
      : {};

  const selectedTodo =
    showingTodos && todos.selectedId
      ? (todos.snapshot?.tasks.find(t => t.id === todos.selectedId) ?? null)
      : null;

  const todoPanelAllowed = showingTodos && Boolean(selectedTodo);

  const selectedMod =
    showingMods && mods.selectedId
      ? (mods.view?.mods.find(m => m.id === mods.selectedId) ?? null)
      : null;

  const modPanelAllowed = showingMods && Boolean(selectedMod);

  function askLoopAboutMod(prompt: string) {
    const targetProjectId =
      (project && !botProjectIds.has(project.id) ? project.id : undefined) ??
      listedWorkspace.workspaces[0]?.id;

    if (!targetProjectId) return;
    dispatch({type: 'uncover', kind: 'rail'});
    void host
      .newThread(targetProjectId)
      .then(() => host.sendMessage({text: prompt, attachments: []}))
      .catch(err =>
        showNotice({
          tone: 'error',
          title: "Couldn't start the thread",
          lines: [ipcErrorMessage(err)],
        }),
      );
  }

  const rightOpen =
    (panelOpen && panelAllowed) ||
    (requestsOpen && requestsAllowed) ||
    (todos.inspectorOpen && todoPanelAllowed) ||
    (mods.inspectorOpen && modPanelAllowed);

  // A thread a bot started works in the bot's place, whose own folder is named by the bot's id on disk: it reads as the
  // bot's name instead. Folders the bot was given to work in keep theirs.
  const placeBot =
    project && botProjectIds.has(project.id)
      ? botsView?.bots.find(b => b.workspaceId === project.id)
      : undefined;

  const sourceNames =
    placeBot && project
      ? new Map(
          project.sources.flatMap(s =>
            s.kind === 'folder' && !placeBot.folders?.includes(s.path)
              ? [[s.id, placeBot.name] as const]
              : [],
          ),
        )
      : undefined;

  const columnShown = isSidebarOpen('main');

  const toggleSidebar = () => toggleSidebarIn('main');

  // The bot currently open in the main pane (its conversation or settings), highlighted in the Bots section.
  const pickedBot =
    showingBots ||
    showingTodos ||
    showingMemory ||
    showSettings ||
    showingUsage ||
    editingProject !== undefined
      ? undefined
      : hubPage?.page === 'bot'
        ? hubPage.id
          ? botsView?.bots.find(b => b.id === hubPage.id)
          : undefined
        : hubPage
          ? undefined
          : openBotOf;

  const openModRail = (modId: string, pageId: string) => {
    const page = workspaceModRailPages.find(
      p => p.modId === modId && p.id === pageId,
    );

    if (!page) return;
    const seq = ++modRailOpenSeqRef.current;

    setPinnedModRail(null);
    dispatch({type: 'cover', cover: {kind: 'mod', modId, pageId}});

    const tid = page?.activeThread?.threadId;

    if (tid) {
      void host
        .openThread(tid)
        .then(() => {
          const cur = frontCover(modRailNavRef.current.view);

          if (
            modRailOpenSeqRef.current !== seq ||
            (cur != null &&
              (cur.kind !== 'mod' ||
                cur.modId !== modId ||
                cur.pageId !== pageId))
          ) {
            return;
          }

          setPinnedModRail({modId, pageId, threadId: tid});
          dispatch({type: 'leave'});
        })
        .catch(() => {});
    }
  };

  const openModPanel = (modId: string, panelId: string) => {
    toThread();
    showModPanel(modId, panelId);
  };

  // What the rail marks: the page in front, else what the workspace column lists.
  const railView: RailView = activeModRailPage
    ? {
        kind: 'mod',
        modId: activeModRailPage.modId,
        pageId: activeModRailPage.id,
      }
    : rail
      ? {
          // The Overview of every thread belongs to Recent, under the Threads button.
          kind:
            rail.page === 'threads'
              ? 'home'
              : rail.page === 'todos' && !todosOn
                ? 'settings'
                : rail.page,
        }
      : showingUsage || editingProject !== undefined
        ? {kind: 'none'}
        : column.bots
          ? {kind: 'bots'}
          : column.section.kind === 'home'
            ? {kind: 'home'}
            : {kind: 'workspace', workspaceId: column.section.workspaceId};

  const openHub = (next: HubView) => {
    dispatch({type: 'cover', cover: {kind: 'hub', hub: next}});
  };

  // A thread opened from a page over the thread view, e.g. Bots or Usage.
  const openFromPage = (id: string) => {
    // Opening another thread leaves the page on its own. Leaving it first would add the old thread to history between
    // the page and the thread, so Back would land there instead of on the page.
    if (id === session?.threadId) {
      dispatch({type: 'leave'});
    }

    void host.openThread(id);
  };

  // Opens a bot's conversation in the main pane while keeping the unified sidebar in place.
  const openBot = (bot: Bot) => {
    rememberBot(bot.id);

    if (bot.threadId === session?.threadId) {
      dispatch({type: 'leave'});
    }

    void host.openThread(bot.threadId);
  };

  const openBotsOverview = () => {
    column.openBots();
    dispatch({type: 'cover', cover: {kind: 'rail', page: 'bots'}});
  };

  // Bots opens on its overview.
  const openBots = openBotsOverview;

  // Recent's Overview: every thread, across workspaces.
  const openThreadsOverview = () => {
    column.openHome();
    dispatch({type: 'cover', cover: {kind: 'rail', page: 'threads'}});
  };

  const openBotFromRail = (bot: Bot) => {
    column.openBots();
    // Only uncover synchronously when already on that thread; otherwise thread-shown clears covers cleanly for history.
    if (bot.threadId === session?.threadId)
      dispatch({type: 'uncover', kind: 'rail'});
    openBot(bot);
  };

  const openNewBotFromRail = (draft?: BotInput) => {
    column.openBots();
    dispatch({type: 'uncover', kind: 'rail'});
    openHub({page: 'bot', id: null, draft});
  };

  const openEditBotFromRail = (bot: Bot) => {
    column.openBots();
    dispatch({type: 'uncover', kind: 'rail'});
    openHub({page: 'bot', id: bot.id});
  };

  const toggleBotMute = (bot: Bot) => {
    void host
      .muteBot(bot.id, !bot.muted)
      .catch((err: unknown) => console.error(err));
  };

  const deleteBot = (bot: Bot) => {
    confirmDeleteBot(bot, () => {
      if (bot.id === pickedBot?.id) leaveBotPage(bot.id);
    });
  };

  // Leaving a bot's settings, or a new bot's, lands on a conversation; with no bot left, on the Bots overview or what was under the page.
  const leaveBotPage = (gone?: string) => {
    const bot =
      openBotOf && openBotOf.id !== gone ? openBotOf : lastBot(botsView, gone);

    if (bot) openBot(bot);
    else if (column.bots) openBotsOverview();
    else dispatch({type: 'uncover', kind: 'hub'});
  };

  // Opens on what needs the user, if anything does.
  const openTodos = () => {
    if (!todosOn) return;
    dispatch({type: 'cover', cover: {kind: 'rail', page: 'todos'}});
  };

  const todosLabel =
    todos.view === 'today'
      ? 'Today'
      : todos.view === 'tomorrow'
        ? 'Tomorrow'
        : todos.view === 'week'
          ? 'This week'
          : todos.view === 'last-week'
            ? 'Last week'
            : todos.view === 'nodate'
              ? 'No date'
              : todos.view === 'all'
                ? 'All tasks'
                : (todos.snapshot?.sources.find(
                    s => `source:${s.id}` === todos.view,
                  )?.label ?? 'Tasks');

  const openMemory = (scope?: MemoryView) => {
    if (scope !== undefined) {
      setMemoryView(scope);
    } else if (!showingMemory) {
      setMemoryView(memory.pending.length ? 'pending' : memoryView);
    }

    dispatch({type: 'cover', cover: {kind: 'rail', page: 'memory'}});
  };

  const openScratchpad = () => {
    dispatch({type: 'cover', cover: {kind: 'rail', page: 'scratchpad'}});
  };

  const memoryLabel =
    memoryView === 'pending'
      ? 'Overview'
      : (memory.places.find(p => `scope:${p.key}` === memoryView)?.name ??
        'You');

  const botsRailNeed = (() => {
    const bots = botsView?.bots ?? [];
    const byId = new Map(botThreads.map(th => [th.id, th]));
    let waiting = 0;
    let working = 0;
    let failed = 0;
    let interrupted = 0;
    let unread = 0;

    for (const b of bots) {
      const w = botWaitingMap.get(b.id);
      const t = byId.get(b.threadId);
      if (w?.directWaiting || t?.status === 'waiting') waiting++;
      else if (t?.status === 'running') working++;
      else if (t?.failed || botWork.get(b.id)?.stuck.length) failed++;
      else if (t?.interrupted) interrupted++;
      // A muted bot's new message still shows in the Bots list, but doesn't light the rail's dot.
      else if (t?.unread && !b.muted) unread++;
    }

    if (waiting > 0)
      return {
        dot: NEED_DOT.waiting,
        text: `${waiting} need${waiting === 1 ? 's' : ''} input`,
      };
    if (working > 0)
      return {
        dot: NEED_DOT.running,
        text: `${working} working`,
      };
    if (failed > 0)
      return {
        dot: NEED_DOT.failed,
        text: `${failed} failed`,
      };
    if (interrupted > 0)
      return {
        dot: NEED_DOT.interrupted,
        text: `${interrupted} interrupted`,
      };
    if (unread > 0)
      return {
        dot: NEED_DOT.unread,
        text: `${unread} unread`,
      };

    return null;
  })();

  const inBotsSection =
    showingBots ||
    (editingProject === undefined && !showingUsage && !rail && column.bots);

  const railNav = inBotsSection
    ? {
        title: 'Bots',
        icon: <BotIcon size={15} strokeWidth={1.9} />,
        pages: (
          <BotsOverviewPages active={showingBots} onSelect={openBotsOverview} />
        ),
        label: showingBots ? 'Overview' : (pickedBot?.name ?? 'Bots'),
        back: false,
        showUsage: true,
        content: (
          <BotsOverviewNav
            botsView={botsView}
            threads={botThreads}
            maxDepth={settings.botTeamMaxDepth}
            waitingMap={botWaitingMap}
            selectedBotId={showingBots ? null : (pickedBot?.id ?? null)}
            onSelectBot={openBotFromRail}
            onNewBot={openNewBotFromRail}
            onBotSettings={openEditBotFromRail}
            onToggleBotMute={toggleBotMute}
            onDeleteBot={deleteBot}
            onRunBotRoutine={runRoutineNow}
          />
        ),
      }
    : showingScratchpad
      ? {
          title: 'Scratchpad',
          label: scratchpad.selectedPad.title,
          content: <ScratchpadNav data={scratchpad} />,
        }
      : showingMemory
        ? {
            title: 'Memory',
            label: memoryLabel,
            content: (
              <MemoryNav
                data={memory}
                view={memoryView}
                onView={setMemoryView}
              />
            ),
          }
        : (() => {
            const sidebarPage =
              (showingModPage ? activeModRailPage : null) ??
              (pinnedModRail &&
              showingThreadArea &&
              threadId === pinnedModRail.threadId
                ? (workspaceModRailPages.find(
                    p =>
                      p.modId === pinnedModRail.modId &&
                      p.id === pinnedModRail.pageId,
                  ) ?? null)
                : null);

            if (!sidebarPage?.leftSidebar) return null;

            return {
              title:
                sidebarPage.leftSidebar.mode === 'nav'
                  ? (sidebarPage.leftSidebar.nav.title ?? sidebarPage.title)
                  : (sidebarPage.leftSidebar.title ?? sidebarPage.title),
              label: sidebarPage.title,
              back: false,
              content: (
                <ModRailSidebar
                  page={sidebarPage}
                  context={{
                    threadId: threadId ?? undefined,
                    workspaceId: workspaceId ?? undefined,
                    projectId: workspaceId ?? undefined,
                    workspacePath:
                      currentProject?.sources[0]?.kind === 'folder'
                        ? currentProject.sources[0].path
                        : undefined,
                    branch: checkoutGit?.git
                      ? (checkoutGit.branch ?? undefined)
                      : undefined,
                  }}
                />
              ),
            };
          })();

  // Tests and saves a replacement key in place; only once it works is the user's last message sent again.
  const threadModel = settings?.models.find(m => m.id === session.modelId);
  const threadCredential = threadModel?.credentialId
    ? settings?.credentials.find(c => c.id === threadModel.credentialId)
    : undefined;

  const threadSubProvider =
    threadCredential && isSubscriptionCredential(threadCredential)
      ? subscriptionProviderFor(threadCredential)
      : null;

  const threadSubLabel =
    threadCredential && threadSubProvider
      ? (subscriptionLabel(threadCredential) ?? undefined)
      : undefined;

  /** Whether Reconnect signs in from here (a pasted callback URL signs in from Settings instead). */
  const canReconnect =
    threadSubProvider !== null &&
    subscriptionSignIn(threadSubProvider) === 'host';

  const keyFix = threadModel
    ? {
        provider: threadModel.providerName,
        subscriptionLabel: threadSubLabel,
        reconnectSubscription:
          threadSubProvider && threadCredential && canReconnect
            ? async () => {
                setSettings(
                  await host.signInSubscription(
                    threadSubProvider,
                    threadCredential.id,
                  ),
                );

                const last = transcript.items.findLast(
                  item => item.kind === 'user',
                );

                if (last?.kind === 'user') void send(last.text, []);
              }
            : undefined,
        cancelSubscriptionReconnect:
          threadSubProvider && canReconnect
            ? () => host.cancelSubscriptionSignIn(threadSubProvider)
            : undefined,
        openSettings: () => {
          setSettingsTab('models');
          openSettings();
        },
        openCloudSettings: () => openSettings('cloud'),
        save: async (apiKey: string) => {
          setSettings(await host.testModelKey(threadModel.id, apiKey));
          const last = transcript.items.findLast(item => item.kind === 'user');

          if (last?.kind === 'user') void send(last.text, []);
        },
      }
    : undefined;

  // For an error that stopped the session, saving a key only fixes the session: there's no failed message to resend.
  const sessionKeyFix = keyFix && {
    ...keyFix,
    reconnectSubscription:
      threadSubProvider && threadCredential && canReconnect
        ? async () => {
            setSettings(
              await host.signInSubscription(
                threadSubProvider,
                threadCredential.id,
              ),
            );
          }
        : undefined,
    save: async (apiKey: string) =>
      setSettings(await host.testModelKey(threadModel!.id, apiKey)),
  };

  const sessionWorktreeId = thread
    ? thread.worktreeId
    : workspace.activeWorktreeId;

  const brokenWorktree =
    session.errorSource === 'workspace' && sessionWorktreeId
      ? project?.worktrees.find(w => w.id === sessionWorktreeId && w.problem)
      : undefined;

  const worktreeCard = project && brokenWorktree && (
    <WorktreeErrorCard
      workspaceId={project.id}
      worktree={brokenWorktree}
      layout={thread ? 'banner' : 'page'}
      threads={
        workspace.threads.filter(
          t => t.worktreeId === brokenWorktree.id && t.archivedAt === null,
        ).length
      }
    />
  );

  /** The named project the open place is in: its worktree's, or the blank page's own. */
  const placeGroupId = !projectsOn
    ? undefined
    : placeWorktreeId
      ? project?.groups?.find(
          g => g.id !== 'default' && g.worktreeIds?.includes(placeWorktreeId),
        )?.id
      : session.threadId
        ? undefined
        : workspace.activeDraftGroupId;

  /** `here` keeps the open worktree, whatever Settings › Agent › "Start new threads in" says. */
  const startThread = (targetProjectId?: string, here = false) => {
    const target =
      typeof targetProjectId === 'string'
        ? listedWorkspace.workspaces.find(p => p.id === targetProjectId)
        : project && !botProjectIds.has(project.id)
          ? project
          : listedWorkspace.workspaces[0];

    if (!target) return;
    const nextPlacement = workspace.local === false ? 'cloud' : placement;

    // The main checkout belongs to the Default project: with another one selected, the thread starts in its worktrees.
    const group = projectsOn ? selectedGroup(target) : defaultGroup;

    // Already on a named project's blank page, which is no worktree's.
    if (here && placeGroupId && !placeWorktreeId) {
      dispatch({type: 'to-thread'});
      void host.newThread(target.id, null, nextPlacement, null, placeGroupId);

      return;
    }

    // Set to start in a new worktree, it leaves the open one for the main checkout's blank page, which makes it.
    const fresh = !here && settings?.startThreadsIn === 'worktree';

    const nextWorktree =
      target.id === project?.id && !fresh
        ? (placeWorktreeId ?? undefined)
        : undefined;

    // A place picked on that page before and never sent from doesn't outlive leaving it.
    const groupId = group.id === 'default' ? undefined : group.id;
    if (
      fresh &&
      (session.threadId || placeWorktreeId || placeGroupId !== groupId)
    )
      clearFreshWorktree(target.id, nextPlacement, groupId);

    if (!nextWorktree && group.id !== 'default') {
      if (
        newGroupThread(
          target,
          group,
          workspace.threads,
          nextPlacement,
          workspace.placements,
          usesWorkspaceThreads(target) &&
            (target.id !== project?.id || checkoutGit?.git !== true),
        )
      )
        dispatch({type: 'to-thread'});

      return;
    }

    dispatch({type: 'to-thread'});
    void host.newThread(target.id, nextWorktree, nextPlacement).catch(err =>
      showNotice({
        tone: 'error',
        title: "Couldn't open the thread",
        lines: [ipcErrorMessage(err)],
      }),
    );
  };

  const newThread = (targetProjectId?: string) => startThread(targetProjectId);

  /**
   * Changes where the blank thread on screen starts: a worktree, or the main checkout for null, `fresh` when that page
   * is to make it a new worktree. False when it stays where it is.
   */
  const placeThread = (id: string | null, fresh = false): boolean => {
    if (!project) return false;

    if (id !== null) {
      void host.newThread(project.id, id, placement).catch(err =>
        showNotice({
          tone: 'error',
          title: "Couldn't switch place",
          lines: [ipcErrorMessage(err)],
        }),
      );

      return true;
    }

    // Picking a new worktree is about this thread, so what's typed for it comes along to the page that makes it.
    if (
      placeWorktreeId &&
      fresh &&
      !attachments.moveDraft(
        newThreadKey(project.id, null, placement, null, placeGroupId),
      )
    ) {
      showNotice({
        id: 'draft-files',
        tone: 'warning',
        title: 'Too many files to move this draft',
        lines: [
          `Another unsent draft there has files too, and a message takes up to ${MAX_ATTACHMENTS}. Remove some from either draft and try again.`,
        ],
      });

      return false;
    }

    void host
      .newThread(project.id, null, placement, null, placeGroupId)
      .catch(err =>
        showNotice({
          tone: 'error',
          title: "Couldn't switch place",
          lines: [ipcErrorMessage(err)],
        }),
      );

    return true;
  };

  // The path's place step, for a git checkout only: a project without git never reads of branches.
  const placeWorktree = placeWorktreeId
    ? project?.worktrees.find(w => w.id === placeWorktreeId)
    : undefined;

  const placeStep = !place
    ? null
    : placeWorktree
      ? {kind: 'worktree' as const, label: placeWorktree.name}
      : placement === 'cloud'
        ? {kind: 'cloud' as const, label: checkoutGit?.branch ?? 'Cloud'}
        : checkoutGit?.git && checkoutGit.branch
          ? {kind: 'branch' as const, label: checkoutGit.branch}
          : null;

  const openProject = (next: Workspace | null, tab: ProjectTabId = 'general') =>
    dispatch({
      type: 'cover',
      cover: {kind: 'workspace', editor: {workspaceId: next?.id ?? null, tab}},
    });

  const closeProject = () => dispatch({type: 'uncover', kind: 'workspace'});
  const closeRail = () => dispatch({type: 'uncover', kind: 'rail'});

  // Matches the takeover sidebars that render a SidebarBackFooter, so pressing Escape closes the active takeover.
  const sidebarBackAction =
    showingChanges && reviewMode === 'guide' && reviewState.guide
      ? () => closePage('changes')
      : showingContextPage
        ? () => closePage('context')
        : showingTodos
          ? closeRail
          : railNav
            ? railNav.back === false
              ? null
              : closeRail
            : railView.kind === 'settings'
              ? closeRail
              : editingProject
                ? closeProject
                : null;

  /** Opens a worktree's PR in the Code Review artefact (branch scope) with Source Control on the PR tab. */
  const openPr = async (target: {
    place: Place;
    pr: BranchPr;
    branch: string;
  }) => {
    const needsThread = target.place.placement === 'cloud';
    dispatch({type: 'to-thread'});
    setSavedChangesScope('branch');
    setChangesCompareBase(null);
    openPage({kind: 'changes'});
    showPanelForReview();
    setPrTabSignal(n => n + 1);

    if (place && samePlace(place, target.place) && (!needsThread || threadId))
      return;

    prReviewAfterSwitch.current = target.place.workspaceId;

    try {
      await (needsThread
        ? openPlace(workspace.threads, target.place)
        : returnToPlace(workspace.threads, target.place));
    } catch (err) {
      console.error(err);
    } finally {
      if (prReviewAfterSwitch.current === target.place.workspaceId)
        prReviewAfterSwitch.current = null;
    }
  };

  /** Opens the conflicts page for a checkout, going to it first (as it was left) if it isn't in view. */
  const openConflicts = (target: Place) => {
    dispatch({type: 'to-thread'});
    openPage({
      kind: 'conflicts',
      place: placeKey(target.workspaceId, target.worktreeId),
    });

    if (place && samePlace(place, target)) {
      void conflicts.reload();

      return;
    }

    void returnToPlace(workspace.threads, target);
  };

  const selectWorkspaceTab = (tab: ProjectTabId) => {
    if (editor)
      dispatch({
        type: 'cover',
        cover: {kind: 'workspace', editor: {...editor, tab}},
      });
  };

  const editProject = () => project && openProject(project);

  /** Where the user is, as a mod's command, panel or page is told. */
  const modContext: ModRenderContext = {
    threadId: session.threadId ?? undefined,
    workspaceId: project?.id,
    projectId: project?.id,
    workspacePath:
      project?.sources[0]?.kind === 'folder'
        ? project.sources[0].path
        : undefined,
    branch: checkoutGit?.git ? (checkoutGit.branch ?? undefined) : undefined,
  };

  /** What the palette, shortcuts, Vim-style keys and voice share; each says whether it can run now (`whyNot`). */
  const actions = appActions(
    () => ({
      hasWorkspaces: listedWorkspace.workspaces.length > 0,
      hasProject: Boolean(project),
      git: checkoutGit?.git,
      thread,
      inBotChat: Boolean(openBotOf),
      inBotWorkspace: Boolean(thread && botProjectIds.has(thread.workspaceId)),
      covered: Boolean(front),
      onOverview: overviewOpen || boardOpen,
      hasNeedyThread: Boolean(needy.next),
      canNewWorktree: Boolean(project && canNewWorktree(project.id)),
      canManageWorktrees: Boolean(project && canManageWorktrees(project.id)),
      hasTerminals: Boolean(shells),
      showsTabs: showingStrip,
      tabCount: everyStop.length,
      isMobile,
    }),
    {
      // In the open thread's project, from wherever the user is: on its branch or worktree, or in a new worktree when
      // Settings says so.
      'new-thread': () => newThread(),
      'new-sub-thread': () => {
        if (!thread) return;
        dispatch({type: 'to-thread'});
        void host
          .newThread(
            thread.workspaceId,
            thread.worktreeId,
            thread.placement ?? 'local',
            thread.id,
          )
          .catch(err =>
            showNotice({
              tone: 'error',
              title: "Couldn't open the sub-thread",
              lines: [ipcErrorMessage(err)],
            }),
          );
      },
      // With an Undo toast.
      'archive-thread': () => {
        if (thread) void archiveThreads([thread.id]);
      },
      'next-needy': openNextNeedy,
      'new-worktree': () => {
        if (!project) return;
        dispatch({type: 'to-thread'});
        requestNewWorktree(project.id);
      },
      'manage-worktrees': () => {
        if (!project) return;
        dispatch({type: 'to-thread'});
        requestManageWorktrees(project.id);
      },
      'next-tab': () => stepTab(1),
      'prev-tab': () => stepTab(-1),
      // Flips between the conversation and a terminal; from a page in front of them, such as Settings, to the terminal.
      'toggle-terminal': () =>
        dispatch({type: 'leave'}, () => {
          if (showingTool) selectTab(null);
          else tabs.showTerminal();
        }),
      'split-right': () => splitNewArtifact('right'),
      'split-down': () => splitNewArtifact('bottom'),
    },
  );

  keys.current = {
    modContext: () => modContext,
    newWorktree: actions['new-worktree'].run,
    manageWorktrees: actions['manage-worktrees'].run,
    workspaceSettings: () => {
      if (project && !botProjectIds.has(project.id)) openProject(project);
    },
    escape: () => {
      if (onboarding || voice.status !== 'idle' || !sidebarBackAction) {
        return false;
      }

      sidebarBackAction();

      return true;
    },
    toggleTerminal: actions['toggle-terminal'].run,
    // As in a browser, Cmd+W closes the tab in front (except pinned tabs, which are unpinned first or closed from
    // their menu). With a thread's chat in front in a single pane it goes to a new thread in the project; in a split
    // workspace or on a new thread's page it does nothing so it can't wipe out open panes or quit the window.
    close: () => {
      if (showingTab && activeTabId) {
        if (!isPinned(activeTabId)) closeStripTab(activeTabId);
      } else if (shownPage) shownPage.close();
      else if (
        !split &&
        showingStrip &&
        session.threadId &&
        project &&
        !botProjectIds.has(project.id)
      )
        newThread();
    },
    newThread: actions['new-thread'].run,
    newSubThread: actions['new-sub-thread'].run,
    archiveThread: actions['archive-thread'].run,
    // Cmd+T opens the New artefact tab in the focused pane.
    newTab: () => {
      if (!showingStrip) return;
      newArtifactIn(
        showingNewArtifactInOtherPane && !showingTab && newArtifactPane
          ? newArtifactPane.id
          : panes.focus,
      );
    },
    // Cmd+Shift+B opens a new built-in browser tab in the focused pane.
    newBrowser: () => {
      if (!showingStrip || !local || !session.threadId) return;
      const targetPane =
        showingNewArtifactInOtherPane && !showingTab && newArtifactPane
          ? newArtifactPane.id
          : panes.focus;

      const target =
        panes.openingIn?.pane === targetPane
          ? panes.openingIn
          : panes.key
            ? {key: panes.key, pane: targetPane}
            : null;

      if (showingNewArtifact) closePage('new-artifact');
      void tabs.browserTabs
        .open()
        .then(id => {
          if (!id) return;
          if (target) panes.putIn(id, target);
          setActiveTabId(id);
        })
        .catch((err: unknown) => console.error(err));
    },
    // Cmd+D (right) and Cmd+Shift+D (down) split the focused pane and open the new-artefact page in it.
    split: edge =>
      actions[edge === 'right' ? 'split-right' : 'split-down'].run(),
    // Cmd+, opens Settings on the tab it was last left on, from wherever the user is.
    settings: () => openSettings(),
    cycleTab: step => actions[step === 1 ? 'next-tab' : 'prev-tab'].run(),
    nextNeedy: actions['next-needy'].run,
    pickWorkspace: n => {
      const ordered = orderProjectsWithPins(
        listedWorkspace.workspaces,
        getPinnedWorkspaces(),
      ).ordered;

      const target = ordered[n - 1];
      if (!target) return;
      column.openProject(target.id);
      dispatch({type: 'leave'});
    },
    panel: action => {
      // Not in a bot's conversation, which has no files panel.
      if (!panelAllowed) return false;
      if (
        action !== 'toggle' &&
        action !== 'search' &&
        !shownPanelTabs.includes(action)
      )
        return false;

      if (action === 'toggle') setPanelOpen(open => !open);
      // A tab's shortcut closes the panel when that tab is already in front, as in an editor.
      else if (action !== 'search' && panelOpen && activePanelTab === action)
        setPanelOpen(false);
      else {
        setPanelOpen(true);
        setPanelTab(action === 'search' ? 'files' : action);
        if (action === 'search') setFileSearch(n => n + 1);
      }

      return true;
    },
  };

  /**
   * From the sidebar: goes to a checkout (as it was left) and opens the artefacts page there.
   */
  const openArtifactsAt = async (target: Place) => {
    if (!local && target.placement !== 'cloud') return;
    dispatch({type: 'to-thread'});

    try {
      openPage({kind: 'new-artifact'});
      if (place && samePlace(place, target)) return;
      artifactsAfterSwitch.current = target.workspaceId;
      await returnToPlace(workspace.threads, target);
    } catch (err) {
      artifactsAfterSwitch.current = null;
      console.error(err);
    }
  };

  /** What the box sends: with comments waiting, all of them as one message, what was typed as their note. */
  const withComments = (text: string) => {
    if (!threadComments || pendingComments === 0) return text;
    const message = commentsMessage(threadComments, text);
    threadComments.clearAll();

    return message;
  };

  const workspaceLine =
    project && !openBotOf ? (
      <WorkspaceLine
        project={project}
        sourceNames={sourceNames}
        worktreeId={placeWorktreeId}
        placement={placement}
        // Only a blank thread can still change where it runs.
        placements={session.threadId ? undefined : workspace.placements}
        onPlacement={p =>
          void host
            .newThread(
              project.id,
              undefined,
              p,
              null,
              projectsOn &&
                !session.threadId &&
                workspace.activeWorkspaceId === project.id
                ? workspace.activeDraftGroupId
                : undefined,
            )
            .catch(err =>
              showNotice({
                tone: 'error',
                title: "Couldn't switch place",
                lines: [ipcErrorMessage(err)],
              }),
            )
        }
        onPlace={session.threadId ? undefined : placeThread}
        groupId={placeGroupId}
        onNewWorktree={
          canNewWorktree(project.id)
            ? () => requestNewWorktree(project.id)
            : undefined
        }
        onGoToWorktree={id =>
          void returnToPlace(workspace.threads, {
            workspaceId: project.id,
            worktreeId: id,
            placement,
          })
        }
        onOpenTerminal={shells ? tabs.showTerminal : undefined}
        // The thread's own calls from the usage ledger: the figure the usage page shows, whatever model it runs on
        // now. A fork's copied turns are its source's spend, not this thread's.
        cost={threadCost(session.spend)}
        indicator={vimMode ? <VimModeSlot /> : undefined}
        planCost={session.spend?.planCost}
        onShowCost={() => {
          threadContext.selectFromEnd(0);
          openPage({kind: 'context'});
        }}
      />
    ) : null;

  const conflictBlocked = Boolean(
    !readOnlyLocal &&
    !openBotOf &&
    conflicts.active &&
    conflicts.state &&
    place,
  );

  // True when this thread's active turn was kicked off specifically to resolve conflicts.
  const resolvingConflicts =
    (transcript.running || sending) &&
    (() => {
      for (let i = transcript.items.length - 1; i >= 0; i--) {
        const item = transcript.items[i];

        if (item?.kind === 'user' && !item.steered) {
          return item.intent?.kind === 'resolve';
        }
      }

      return false;
    })();

  const askAgentToResolveConflicts = () => {
    telemetry.track('conflict_resolved', {resolution: 'agent'});
    const checkouts = conflicts.state?.checkouts ?? [];
    const paths = checkouts.flatMap(c => c.files.map(f => f.path));
    const operation = checkouts.find(c => c.operation)?.operation ?? undefined;

    const req = resolveConflictsRequest(paths, operation);
    void askAgent(req.text, req.intent);
  };

  const composer = (docked: boolean) =>
    conflictBlocked && conflicts.state && place ? (
      <ConflictGate
        state={conflicts.state}
        count={conflicts.count}
        running={transcript.running || sending}
        resolving={resolvingConflicts}
        otherThread={where.activeOtherThread}
        disabled={!ready}
        docked={docked}
        above={
          <>
            <JobBar items={transcript.items} />
            <CloudProgressBar progress={cloudProgress} />
            <GitQueueBar
              jobs={where.gitJobs}
              threads={where.gitThreads}
              threadId={session.threadId}
              onAction={(id, action) =>
                void host
                  .gitJob(id, action)
                  .catch((err: unknown) => console.error(err))
              }
            />
            <QueueBar
              queued={queued}
              botQueuePaused={botQueueState.paused}
              botQueuePauseReason={botQueueState.reason}
              running={transcript.running}
              held={where.gitJobs.length > 0}
              threads={workspace.threads}
              projects={workspace.workspaces}
              onAction={(id, action) => void actOnQueued(id, action)}
              onSetBotQueuePaused={paused => void setBotQueuePaused(paused)}
            />
          </>
        }
        below={workspaceLine}
        onResolve={() => openConflicts(place)}
        onAskAgent={askAgentToResolveConflicts}
        onStop={stop}
        onOpenOtherThread={id => void host.openThread(id)}
      />
    ) : (
      <Composer
        draftKey={draftKey}
        docked={docked}
        focusOnMount={!session?.threadId}
        skills={skillsView?.skills}
        mentions={{
          chat: openBotOf ? 'bot' : 'project',
          workspaceId: session.workspaceId,
          threadId: session.threadId,
        }}
        placeholder={openBotOf ? `Message ${openBotOf.name}…` : undefined}
        // A bot's conversation is a chat: the box only says who it goes to. Its model and policy are in its settings.
        sameHint={Boolean(openBotOf)}
        bot={Boolean(openBotOf)}
        disabled={!ready}
        running={transcript.running}
        awaiting={awaitingUser(transcript.items)}
        whileRunning={settings?.messageWhileRunning}
        sending={sending}
        suggestion={
          settings?.promptSuggestions === false
            ? null
            : session.promptSuggestion
        }
        restored={restored}
        onRestored={clearRestored}
        onComposingChange={openBotOf ? undefined : setThreadComposing}
        attachments={attachments}
        onSend={(text, files, typed) => {
          const base = withComments(text);

          if (pinnedTask && !session.threadId) {
            const outgoing = formatPinnedTaskMessage(pinnedTask, base);

            if (blankKey) {
              pendingTaskLinkRef.current = {key: blankKey, task: pinnedTask};
            }

            clearPinnedTask(draftKey);
            void send(outgoing, files, undefined, undefined, typed);

            return;
          }

          void send(base, files, undefined, undefined, typed);
        }}
        // A blank thread has no turn to wait for, so only a real one queues.
        onQueue={
          session.threadId
            ? (text, files, typed) =>
                void queue(
                  withComments(text),
                  files,
                  undefined,
                  undefined,
                  undefined,
                  typed,
                )
            : undefined
        }
        onBtw={session.threadId ? askBtw : undefined}
        tray={
          (pinnedTask || threadComments) && (
            <>
              {pinnedTask && !session.threadId && (
                <TaskDraftPin
                  task={pinnedTask}
                  onRemove={() => clearPinnedTask(draftKey)}
                />
              )}
              {threadComments && (
                <ThreadCommentsContext.Provider value={threadComments}>
                  <CommentsTray />
                </ThreadCommentsContext.Provider>
              )}
            </>
          )
        }
        comments={pendingComments}
        pinned={Boolean(pinnedTask && !session.threadId)}
        onStop={stop}
        left={
          openBotOf ? undefined : (
            <ComposerControls
              settings={settings}
              session={session}
              onSettings={setSettings}
              openModelSignal={modelPickerTick}
              onAddModel={() => {
                setSettingsTab('models');
                openSettings();
              }}
            />
          )
        }
        above={
          <>
            {openBotOf ? (
              // Only what the user still has to act on: messages waiting for the bot to finish. Ones handed to it already
              // show in the conversation, as sent.
              <>
                <BtwCard btw={btw} onDismiss={dismissBtw} />
                <BotRequestsScope
                  bot={openBotOf}
                  view={botsView}
                  threads={workspace.threads}
                >
                  <RequestsLine
                    requests={botRequests}
                    open={requestsOpen && activeBotPanelTab === 'requests'}
                    onOpen={() => {
                      const showing =
                        requestsOpen && activeBotPanelTab === 'requests';

                      setBotPanelTab('requests');
                      setRequestsOpen(!showing);
                    }}
                  />
                </BotRequestsScope>
                <QueueBar
                  queued={queued.filter(m => !m.steering)}
                  running={transcript.running}
                  held={false}
                  threads={workspace.threads}
                  projects={workspace.workspaces}
                  onAction={(id, action) => void actOnQueued(id, action)}
                />
              </>
            ) : (
              <>
                <BtwCard btw={btw} onDismiss={dismissBtw} />
                {/* First, so the commands stack above the queue and changes like the other tabs. */}
                <JobBar items={transcript.items} />
                <CloudProgressBar progress={cloudProgress} />
                <GitQueueBar
                  jobs={where.gitJobs}
                  threads={where.gitThreads}
                  threadId={session.threadId}
                  onAction={(id, action) =>
                    void host
                      .gitJob(id, action)
                      .catch((err: unknown) => console.error(err))
                  }
                />
                <QueueBar
                  queued={queued}
                  botQueuePaused={botQueueState.paused}
                  botQueuePauseReason={botQueueState.reason}
                  running={transcript.running}
                  held={where.gitJobs.length > 0}
                  threads={workspace.threads}
                  projects={workspace.workspaces}
                  onAction={(id, action) => void actOnQueued(id, action)}
                  onSetBotQueuePaused={paused => void setBotQueuePaused(paused)}
                />
                {placeWorktreeId === null &&
                  !readOnlyLocal &&
                  currentProject && (
                    <StaleBranchTab
                      workspaceId={currentProject.id}
                      placement={placement}
                      status={checkoutGit}
                      busy={where.gitThreads.some(t => t.status !== 'idle')}
                      pullQueued={where.gitJobs.some(j => j.kind === 'pull')}
                      integration={
                        conflicts.state?.checkouts.find(c => c.operation)
                          ?.operation ?? null
                      }
                      autoPull={settings.autoPullDefaultBranch}
                      onAutoPull={async on => {
                        setSettings(
                          await host.updateSettings({
                            autoPullDefaultBranch: on,
                          }),
                        );
                      }}
                      onRefresh={checkoutGit?.reload}
                    />
                  )}
                <ChangesBar
                  // A commit queued behind one thread's run mustn't go off in another thread.
                  key={session.threadId ?? 'new'}
                  changes={changes}
                  diffs={diffs}
                  git={git}
                  running={transcript.running}
                  onOpen={openChanges}
                  // Staging comes first, so another thread may be open by the time the request goes: it's this one's.
                  onAskAgent={({text, intent}) => void askAgent(text, intent)}
                  agentCommitAsked={
                    agentCommitAsked !== null &&
                    agentCommitAsked === session.threadId
                  }
                  onAgentCommitSeen={() => setAgentCommitAsked(null)}
                  onCommitted={() => closePage('changes')}
                  threadId={session.threadId}
                />
                {/* Last, so the app's own bars stay stacked together above it. */}
                <ModComposerBanner
                  threadId={session.threadId}
                  workspaceId={session.workspaceId}
                />
              </>
            )}
            {contextOpen && session.contextWindow ? (
              <ContextPanel
                contextTokens={transcript.contextTokens}
                contextWindow={session.contextWindow}
                breakdown={transcript.contextBreakdown}
                onNewChat={openBotOf ? undefined : newThread}
                onShowDetails={() => {
                  setContextOpen(false);
                  openPage({kind: 'context'});
                }}
              />
            ) : null}
          </>
        }
        right={
          <>
            {session.contextWindow ? (
              <ContextToggle
                contextTokens={transcript.contextTokens}
                contextWindow={session.contextWindow}
                open={contextOpen}
                onToggle={() => setContextOpen(open => !open)}
              />
            ) : null}
          </>
        }
        below={workspaceLine}
      />
    );

  /** Opens the right panel (or mobile tools sheet) on the file tree, with the folder ("folder-name/rest") shown when given. */
  const showFiles = (dir?: string) => {
    if (isMobile) setMobileToolsOpen(true);
    else setPanelOpen(true);
    setPanelTab('files');
    if (dir) tabs.revealPath(dir, true);
  };

  // Leaves overlays and pages so whatever the palette opens is what's in front.
  const toThread = () => dispatch({type: 'to-thread'});

  const openThreadId = session.threadId;

  const paletteCommands = () =>
    appCommands({
      ...(voiceControlOn
        ? {voiceActive: voice.active, toggleVoice: voice.toggle}
        : {}),
      actions,
      settings,
      availableSettingsTabs,
      modelId: session.modelId,
      threadEffort: openThreadId ? session.threadEffort : null,
      threads: workspace?.threads ?? [],
      currentThreadId: session.threadId ?? null,
      ...paletteNames(workspace.workspaces),
      projects: orderProjectsWithPins(
        workspace?.workspaces.filter(p => !botProjectIds.has(p.id)) ?? [],
        getPinnedWorkspaces(),
      ).ordered,
      currentProjectId: project?.id ?? null,
      switchProject: id => {
        if (botProjectIds.has(id)) return;
        toThread();
        void host.newThread(id).catch((err: unknown) => console.error(err));
      },
      files: explorerKey
        ? {
            open: path => {
              toThread();
              setActiveTabId(openProjectFile(path));
            },
            show: dir => {
              toThread();
              showFiles(dir);
            },
            create: () => {
              toThread();
              showFiles();
              setAskNewFile(true);
            },
          }
        : undefined,
      openChanges:
        session.threadId && (changes.length > 0 || branchChanges.length > 0)
          ? () => {
              toThread();
              openChanges();
            }
          : undefined,
      openBots,
      modCommands: workspaceModCommands,
      modPanels: openableModPanels,
      modRailPages: workspaceModRailPages,
      modContext,
      openModPanel,
      openModRail,
      openThread: id => {
        toThread();
        void host.openThread(id);
      },
      toggleSidebar,
      // The mobile layout has no docked panel to move.
      panelDock:
        !isMobile && canMovePanel && (panelAllowed || requestsAllowed)
          ? panelDock
          : undefined,
      setPanelDock: dock => {
        setPanelDock(dock);
        // Moving it shows it, so the user sees where it went.
        if (panelAllowed) setPanelOpen(true);
        else if (requestsAllowed) setRequestsOpen(true);
      },
      openTodos: todosOn ? openTodos : undefined,
      openMemory,
      openScratchpad,
      openSettings,
      threadSubagentModelId: session.threadSubagentModelId,
      selectModel: id => void host.selectModel(id).then(setSettings),
      // In a thread, that thread's effort alone; otherwise the model's, which new threads start with.
      setEffort: (id, effort) =>
        void (
          openThreadId
            ? host.settings({
                type: 'settings.setThreadAccess',
                threadId: openThreadId,
                effort,
              })
            : host.updateModel(id, {effort})
        ).then(setSettings),
      setSubagentModel: openThreadId
        ? modelId =>
            void host
              .settings({
                type: 'settings.setThreadSubagentModel',
                threadId: openThreadId,
                modelId,
              })
              .then(setSettings)
        : undefined,
      threadSubagentEffort: session.threadSubagentEffort,
      setSubagentEffort: openThreadId
        ? effort =>
            void host
              .settings({
                type: 'settings.setThreadSubagentEffort',
                threadId: openThreadId,
                effort,
              })
              .then(setSettings)
        : undefined,
      reportProblem:
        thread && canExport() ? () => openExport(thread.id) : undefined,
      importThread: canExport() ? () => void openImport() : undefined,
    });

  const scrollToFile = (path: string) =>
    document.getElementById(anchor(path))?.scrollIntoView({block: 'start'});

  /** The chat to the front; an open page stays open behind it, as a tab. */
  const toChat = () => dispatch({type: 'chat'});
  const reviewMenu = {
    review: reviewState,
    running: transcript.running || sending,
    onSelect: ({path, stage, base}: (typeof reviewState.comments)[number]) =>
      onOpenDiffFile(path, stage ?? 'unstaged', base),
    onSend: (summary: string) => {
      const message = pendingComments
        ? commentsMessage(reviewState, summary)
        : formatReview([], summary);

      void send(message, [], undefined, reviewState.threadId);
      reviewState.clearAll();
      closePage('changes');
      toChat();
    },
  };

  // A page of the conversation (Context, Code Review, …), a tab of its own until it's closed.
  const pageTab = (
    label: string,
    icon: ReactNode,
    kind: ThreadPage['kind'],
    shown: boolean,
  ): StripPage => ({
    id: `page:${kind}`,
    label,
    icon: <span className="contents [&_svg]:shrink-0">{icon}</span>,
    shown:
      kind === 'new-artifact' && newArtifactInOtherPane
        ? shown
        : shown && !chatCovered,
    show: () => dispatch({type: 'show-page', kind}),
    close: () => {
      const returnTo =
        kind === 'new-artifact' &&
        newArtifactInOtherPane &&
        newArtifactPane &&
        newArtifactPane.front !== CHAT
          ? newArtifactPane.front
          : undefined;

      closeStop(`page:${kind}`, () => closePage(kind));
      if (returnTo) selectTab(returnTo);
    },
  });

  // Code review first: it stays open while another page opens and closes beside it.
  const threadPages: StripPage[] = [
    ...(changesOpen
      ? [
          pageTab(
            'Code Review',
            <FileDiffIcon size={14} />,
            'changes',
            showingChanges,
          ),
        ]
      : []),
    ...(conflictsOpen
      ? [
          pageTab(
            'Conflicts',
            <GitMergeIcon size={14} />,
            'conflicts',
            showingConflicts,
          ),
        ]
      : newArtifactOpen
        ? [
            pageTab(
              'New artefact',
              <LayersIcon size={14} />,
              'new-artifact',
              showingNewArtifact,
            ),
          ]
        : contextPageOpen
          ? [
              pageTab(
                'Context',
                <GaugeIcon size={14} />,
                'context',
                showingContextPage,
              ),
            ]
          : []),
  ];

  const shownPage = threadPages.find(p => p.shown);

  const localFiles = !cloudThread && placement !== 'cloud';

  // What the thread has open besides the conversation, listed in the order it was opened.
  const openItems = buildStripItems({
    tabs,
    artifacts,
    threadId,
    cloudThread,
    localFiles,
    unsavedPaths,
    createdPaths,
    terminalCwds,
  });

  // A file with unsaved edits comes to the front and asks whether to save them first.
  const closeStripTab = (id: string) => {
    const file = fileTabs.tabs.find(t => t.id === id);

    if (file && !file.pick && unsavedPaths.has(file.path)) {
      selectTab(id);
      setAskingClose(id);

      return;
    }

    closeTabNow(id);
  };

  // Closing the stop in front goes back to the one it was switched to from, wherever it sits in the strip, as a
  // browser does; only once, so closing on from there takes neighbours. Closing one behind leaves the front as it is.
  const closeStop = (stop: string, close: () => void) => {
    const inFront = stop === frontStop;
    const next = inFront ? recentStops.before(stop, stops) : undefined;

    if (inFront) recentStops.closing(stop);
    close();
    if (next) goToStop(next);
  };

  const closeTabNow = (id: string) =>
    closeStop(id, () => {
      // Its pane says what comes to the front in its place.
      panes.close([id]);
      marks.forget([id]);
      closeTab(id);
    });

  // Route agent close commands through closeStripTab so unsaved file edits prompt the user.
  closeTabNowRef.current = closeStripTab;
  const isPinned = isPinnedTab;

  /** A pane's tabs but the chat, as its strip lists them: the pinned ones first. */
  const tabsOf = (pane: ShownPane) =>
    pinnedFirst(
      pane.tabs.filter(id => id !== CHAT),
      isPinned,
    );

  /** Whether a tab's menu may close it along with others: not a pinned tab, nor the page the agent still works in. */
  const closesWithOthers = (id: string) =>
    !isPinned(id) && id !== tabs.agentBrowser?.id;

  /** What Close others closes: every closable tab in the pane except `keep`, the tab that was right-clicked. */
  const othersOf = (pane: ShownPane, keep: string) =>
    tabsOf(pane).filter(id => id !== keep && closesWithOthers(id));

  /**
   * What Close to the right closes: the closable tabs to the right of `from`, the tab that was right-clicked. When
   * that's the chat, which comes first, it's all of them.
   */
  const rightOf = (pane: ShownPane, from: string) => {
    const strip = tabsOf(pane);

    return strip.slice(strip.indexOf(from) + 1).filter(closesWithOthers);
  };

  /**
   * Closes many of a pane's tabs at once, then brings `front` to the front when given. Files with unsaved edits
   * stay. The first unsaved file comes to the front with a prompt asking whether to save them.
   */
  const closeMany = (ids: string[], front?: string) => {
    const unsaved = ids.filter(id => {
      const file = fileTabs.tabs.find(t => t.id === id);

      return file && !file.pick && unsavedPaths.has(file.path);
    });

    const closing = ids.filter(id => !unsaved.includes(id));
    panes.close(closing, unsaved[0] ?? front);
    marks.forget(closing);
    for (const id of closing) closeTab(id);
    if (unsaved[0]) setAskingClose(unsaved[0]);
  };

  /** Close others: closes a pane's tabs but one, the chat and the pinned ones, and brings the one kept to the front. */
  const closeOthers = (pane: ShownPane, keep: string) =>
    closeMany(othersOf(pane, keep), keep);

  /**
   * Close to the right: closes the tabs to the right of `from`, the tab that was right-clicked, except the pinned
   * ones. The tab in front stays there, unless it was one of them; then `from` comes to the front.
   */
  const closeToRight = (pane: ShownPane, from: string) => {
    const right = rightOf(pane, from);
    closeMany(right, right.includes(pane.front) ? from : undefined);
  };

  const pagesOf = (pane: ShownPane) => {
    const hasChat = pane.tabs.includes(CHAT);

    return threadPages.filter(p =>
      p.id === 'page:new-artifact' && newArtifactInOtherPane && newArtifactPane
        ? pane.id === newArtifactPane.id
        : hasChat,
    );
  };

  /** A pane's strip from left to right: the chat where it has it, its tabs, then its open pages. */
  const stopsOf = (pane: ShownPane | undefined) =>
    pane
      ? [
          ...(pane.tabs.includes(CHAT) ? [CHAT] : []),
          ...tabsOf(pane),
          ...pagesOf(pane).map(p => p.id),
        ]
      : [CHAT];

  // The strip of the pane with the focus: closing its stop in front goes back to one of these.
  const stops = stopsOf(panes.panes.find(p => p.id === panes.focus));
  // Every pane's strip, one after another as the panes are laid out, for the keys that step along the tabs
  // (Ctrl+Tab / Cmd+Shift+[ / ] continue from a pane's last tab to the next pane's first).
  const everyStop = panes.panes.flatMap(stopsOf);

  const frontStop =
    showingTab && activeTabId ? activeTabId : (shownPage?.id ?? CHAT);

  /** Opens the new-artefact page; what's picked there opens in the pane it was asked for from. */
  const newArtifactIn = (pane: string) => {
    panes.openNextIn(pane);
    openPage({kind: 'new-artifact'});
  };

  /** Splits `paneId` (or the focused pane) on `edge` and opens the new-artefact page inside the new pane. */
  const splitNewArtifact = (edge: Edge, paneId?: string) => {
    if (!showingStrip || isMobile) return;
    const beside =
      paneId ??
      (showingNewArtifactInOtherPane && !showingTab && newArtifactPane
        ? newArtifactPane.id
        : panes.focus);

    const created = panes.openInSplit(NEW_ARTIFACT_TAB, edge, beside, {
      focus: false,
    });

    if (!created) return;
    setNewArtifactSplit(true);
    panes.openNextIn(created, {beside, edge});
    openPage({kind: 'new-artifact'});
  };

  const goToStop = (stop: string) => {
    const page = threadPages.find(p => p.id === stop);

    if (
      (stop === CHAT || page) &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest('.xterm')
    ) {
      document.activeElement.blur();
    }

    if (stop === CHAT) toChat();
    else if (page) page.show();
    else selectTab(stop);
  };

  /** Brings the tab beside the one in front to the front, going round at either end. */
  const stepTab = (step: 1 | -1) => {
    const at = Math.max(0, everyStop.indexOf(frontStop));
    goToStop(everyStop[(at + step + everyStop.length) % everyStop.length]!);
  };

  // The strip shows in every thread, with just Chat and + until something else opens. A bot's conversation is a chat
  // and only gets it once something (a page it showed, a file) opens beside it.
  const showingStrip =
    Boolean(place) &&
    showingThreadArea &&
    !showSettings &&
    editingProject === undefined &&
    (!openBotOf || openItems.length + threadPages.length > 0);

  const stripItems = new Map(openItems.map(i => [i.id, i]));

  let cachedVoiceSnapshot: VoiceAppSnapshot | null = null;

  const getVoiceSnapshot = (): VoiceAppSnapshot => {
    if (cachedVoiceSnapshot) return cachedVoiceSnapshot;
    const projectMap = new Map(workspace.workspaces.map(p => [p.id, p.name]));
    const pendingItem = [...transcript.items]
      .reverse()
      .find(
        (
          item,
        ): item is Extract<
          (typeof transcript.items)[number],
          {kind: 'approval'}
        > => item.kind === 'approval' && item.status === 'pending',
      );

    let pendingApproval: VoicePendingApproval | null = null;

    if (pendingItem) {
      voicePendingApprovalsRef.current.set(pendingItem.id, pendingItem);
      const action = pendingItem.action;

      if (action.kind === 'question') {
        pendingApproval = {
          id: pendingItem.id,
          kind: 'question',
          summary: action.questions.map(q => q.prompt).join(' | '),
          questions: action.questions.map(q => ({
            prompt: q.prompt,
            type: q.type,
            options:
              q.type === 'choice' ? q.options?.map(o => o.label) : undefined,
            multiple: q.type === 'choice' ? q.multiple : undefined,
          })),
        };
      } else if (action.kind === 'app') {
        pendingApproval = {
          id: pendingItem.id,
          kind: 'app',
          summary: `App proposal (${action.proposal.domain})`,
        };
      } else {
        pendingApproval = {
          id: pendingItem.id,
          kind: 'tool',
          summary:
            'command' in action && typeof action.command === 'string'
              ? `Run command: ${action.command}`
              : `Tool approval: ${action.kind}`,
        };
      }
    }

    const activeModel = settings?.models.find(m => m.id === session.modelId);
    const activeViewName =
      mainKind === 'settings'
        ? `settings:${settingsTab}`
        : mainKind === 'project'
          ? `project:${projectTab}`
          : mainKind === 'hub' && hubPage
            ? `hub:${hubPage}`
            : mainKind === 'transcript'
              ? 'conversation'
              : mainKind;

    const activeSettingsProviderName =
      mainKind === 'settings' && settingsTab === 'models' && settingsProvider
        ? (settings?.credentials.find(c => c.id === settingsProvider)?.name ??
          settingsProvider)
        : null;

    const activeViewDetail = activeSettingsProviderName
      ? `provider: ${activeSettingsProviderName}`
      : mainKind === 'memory'
        ? memoryView === 'pending'
          ? 'pending proposals'
          : memoryView.replace(/^scope:/, '')
        : showingScratchpad
          ? scratchpad.selectedPad.title
          : showingTodos && selectedTodo
            ? `selected task: "${selectedTodo.title}"`
            : showingConflicts
              ? `${conflicts.count} unresolved conflict${conflicts.count === 1 ? '' : 's'}`
              : showingModPage && activeModRailPage
                ? activeModRailPage.title
                : editingProject
                  ? editingProject.name
                  : editingProject === null
                    ? 'new workspace'
                    : showingChanges
                      ? `${changes.length + branchChanges.length} files`
                      : openBotOf
                        ? `bot: ${openBotOf.name}`
                        : rightOpen &&
                            panelTab === 'issue' &&
                            (issueThread?.issue?.id ||
                              issueThread?.links?.find(l => !l.unlinked))
                          ? `task: ${issueThread.issue?.id ?? issueThread.links?.find(l => !l.unlinked)?.key ?? issueThread.links?.find(l => !l.unlinked)?.id}`
                          : null;

    const clip = (s: string, max = 220) => {
      const clean = s.replace(/\s+/g, ' ').trim();

      return clean.length > max ? `${clean.slice(0, max)}...` : clean;
    };

    const lastUser = transcript.items.findLast(
      (i): i is Extract<(typeof transcript.items)[number], {kind: 'user'}> =>
        i.kind === 'user',
    );

    const lastAssistant = transcript.items.findLast(
      (
        i,
      ): i is Extract<(typeof transcript.items)[number], {kind: 'assistant'}> =>
        i.kind === 'assistant' && Boolean(i.text.trim()),
    );

    const runningTool = transcript.items.findLast(
      (i): i is Extract<(typeof transcript.items)[number], {kind: 'tool'}> =>
        i.kind === 'tool' && i.status === 'running',
    );

    const lastErrorNotice = transcript.items.findLast(
      (i): i is Extract<(typeof transcript.items)[number], {kind: 'notice'}> =>
        i.kind === 'notice' && i.tone === 'error',
    );

    const lastErrorTool = transcript.items.findLast(
      (i): i is Extract<(typeof transcript.items)[number], {kind: 'tool'}> =>
        i.kind === 'tool' && i.status === 'error',
    );

    const changesTotal = changes.length + branchChanges.length;
    const totalTurns = countFinishedTurns(
      transcript.items,
      session.omittedFinishedTurns,
    );

    const tabDetailById = new Map<string, string>();

    for (const f of tabs.fileTabs.tabs) {
      if (!f.pick && f.path) tabDetailById.set(f.id, f.path);
    }

    for (const b of tabs.browserTabs.tabs) {
      if (b.url) tabDetailById.set(b.id, b.url);
    }

    for (const t of tabs.toolTabs) {
      const cwd = terminalCwds?.get(t.terminalId);
      if (cwd) tabDetailById.set(t.id, cwd);
    }

    for (const t of tabs.artifactTabs.tabs) {
      const a = artifacts.byGroup.get(t.group);
      if (!a) continue;
      const v = versionAt(a, t.n);

      if (v.kind === 'page' && v.pages.length > 1) {
        const sub = v.pages[Math.min(t.page, v.pages.length - 1)];
        if (sub?.label) tabDetailById.set(t.id, `page: ${sub.label}`);
      } else if (v.kind === 'code-guide') {
        tabDetailById.set(t.id, 'code guide');
      }
    }

    const openTabs: NonNullable<VoiceAppSnapshot['openTabs']> = [
      ...openItems.map(item => ({
        id: item.id,
        title: item.title,
        kind: item.kind,
        active: showingThreadArea && frontStop === item.id,
        detail: tabDetailById.get(item.id) ?? item.hint,
        unsaved: item.unsaved,
      })),
      ...threadPages.map(page => ({
        id: page.id,
        title: page.label,
        kind: 'page',
        active: showingThreadArea && frontStop === page.id,
      })),
    ];

    const activeTab: VoiceAppSnapshot['activeTab'] = showingThreadArea
      ? (openTabs.find(t => t.active) ?? {
          id: CHAT,
          title: 'Chat',
          kind: 'chat',
          active: true,
        })
      : null;

    const visibleTabs:
      | NonNullable<VoiceAppSnapshot['visibleTabs']>
      | undefined =
      showingThreadArea && split
        ? panes.panes.map(p => {
            const focused = p.front === frontStop;

            if (p.front === CHAT) {
              return {
                id: CHAT,
                title: 'Chat',
                kind: 'chat',
                active: focused,
              };
            }

            const found = openTabs.find(t => t.id === p.front);

            return found
              ? {...found, active: focused}
              : {
                  id: p.front,
                  title: p.front,
                  kind: 'tab',
                  active: focused,
                };
          })
        : undefined;

    const draftSegments = hasComposerDraft
      ? keptDrafts.get(draftKey)
      : undefined;

    const draftText = draftSegments ? segmentsToText(draftSegments).trim() : '';
    const composerState: VoiceAppSnapshot['composerState'] =
      draftText || attachments.items.length > 0 || pendingComments > 0
        ? {
            hasDraft: Boolean(draftText),
            draftPreview: draftText ? clip(draftText, 100) : undefined,
            attachmentCount: attachments.items.length,
            pendingCommentsCount: pendingComments,
          }
        : null;

    const matchingSelection =
      activeEditorSelection &&
      (showingChanges ||
        (showingThreadArea &&
          (activeTab?.detail === activeEditorSelection.path ||
            visibleTabs?.some(t => t.detail === activeEditorSelection.path))))
        ? {
            path: activeEditorSelection.path,
            startLine: activeEditorSelection.startLine,
            endLine: activeEditorSelection.endLine,
            preview: clip(activeEditorSelection.text, 140),
            diff: activeEditorSelection.diff,
          }
        : null;

    const snapshot: VoiceAppSnapshot = {
      activeWorkspaceId: project?.id ?? null,
      activeProjectName: project?.name ?? null,
      activeCheckoutKey: explorerKey ?? null,
      activeThreadId: session.threadId ?? null,
      activeThreadTitle: thread?.title ?? null,
      activeThreadRunning: transcript.running || sending,
      activeView: activeViewName,
      activeViewDetail,
      activeTab,
      visibleTabs,
      composerState,
      activeSelection: matchingSelection,
      activeBot: openBotOf ? {id: openBotOf.id, name: openBotOf.name} : null,
      sidebarOpen: columnShown,
      panelOpen: rightOpen,
      panelTab: isModPanelTab(activePanelTab) ? 'changes' : activePanelTab,
      panelDock: panelDrawnDock,
      modelId: session.modelId ?? null,
      modelName: activeModel?.name ?? activeModel?.modelId ?? null,
      effort:
        (openThreadId ? session.threadEffort : activeModel?.effort) ?? null,
      policy:
        (openThreadId ? session.threadPolicy : null) ??
        settings?.policy ??
        null,
      network:
        (openThreadId ? session.threadNetwork : null) ??
        settings?.network ??
        null,
      changesCount: changesTotal,
      openTabs,
      activeThreadContext: session.threadId
        ? {
            lastUserMessage: lastUser ? clip(lastUser.text, 160) : undefined,
            lastAssistantMessage: lastAssistant
              ? clip(lastAssistant.text, 220)
              : undefined,
            runningTool: runningTool
              ? runningTool.summary || runningTool.tool
              : undefined,
            lastError: lastErrorNotice
              ? clip(lastErrorNotice.text, 180)
              : lastErrorTool
                ? clip(
                    `${lastErrorTool.tool}: ${lastErrorTool.output || 'failed'}`,
                    180,
                  )
                : undefined,
            changesCount: changesTotal,
            messageCount: transcript.items.filter(
              i => i.kind === 'user' || i.kind === 'assistant',
            ).length,
          }
        : null,
      availableSettingsTabs: availableSettingsTabs.map(t => t.id),
      capabilities: {
        canNewWorktree: Boolean(project && canNewWorktree(project.id)),
        canManageWorktrees: Boolean(project && canManageWorktrees(project.id)),
        canOpenChanges: Boolean(session.threadId && changesTotal > 0),
        canOpenConflicts: Boolean(conflicts.active),
        canOpenTodos: Boolean(todosOn),
        canOpenMods: Boolean(modsOn),
        canOpenTerminal: Boolean(project && shells && explorerKey),
        canExport: Boolean(thread && canExport()),
        canFork: Boolean(
          thread && !openBotOf && !readOnlyLocal && totalTurns > 0,
        ),
        hasActiveThread: Boolean(session.threadId),
        isArchived,
        hasOverlay: view.covers.length > 0,
        canGoBack: Boolean(navHistoryRef.current?.canGoBack),
        canGoForward: Boolean(navHistoryRef.current?.canGoForward),
      },
      pendingApproval,
      projects: workspace.workspaces
        .filter(p => !botProjectIds.has(p.id))
        .map(p => ({id: p.id, name: p.name})),
      threads: workspace.threads
        .filter(t => !t.archivedAt && !botProjectIds.has(t.workspaceId))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 30)
        .map(t => ({
          id: t.id,
          title: t.title || 'New thread',
          workspaceId: t.workspaceId,
          projectName: projectMap.get(t.workspaceId) ?? 'Workspace',
          status: t.status,
          unread: Boolean(t.unread),
          failed: Boolean(t.failed),
          updatedAt: t.updatedAt,
        })),
      bots: (botsView?.bots ?? []).map(b => {
        const bt = workspace.threads.find(t => t.id === b.threadId);

        return {
          id: b.id,
          name: b.name,
          threadId: b.threadId,
          status: bt?.status ?? 'idle',
        };
      }),
      models: (settings?.models ?? []).map(m => ({
        id: m.id,
        name: m.name || m.modelId,
        efforts: m.reasoning?.levels,
      })),
    };

    cachedVoiceSnapshot = snapshot;

    return snapshot;
  };

  /** Runs an action voice asked for; when it can't run, `failed` and the action's own reason are the answer. */
  const runForVoice = (id: AppActionId, failed: string) => {
    const detail = actions[id].unavailable();
    if (detail) return {ok: false, summary: failed, detail};

    if (!actions[id].run())
      return {
        ok: false,
        summary: failed,
        detail:
          'The open page asks about its unsaved changes first, or is still working.',
      };
  };

  const voiceBridge: VoiceAppBridge = {
    getSnapshot: getVoiceSnapshot,
    openThread: async id => {
      toThread();
      await host.openThread(id);
    },
    searchThreads: async query => {
      const projectMap = new Map(workspace.workspaces.map(p => [p.id, p.name]));
      const found = await host.searchThreads(query, {limit: 20});

      return found
        .filter(t => !t.archivedAt && !botProjectIds.has(t.workspaceId))
        .map(t => ({
          id: t.id,
          title: t.title || 'New thread',
          workspaceId: t.workspaceId,
          projectName: projectMap.get(t.workspaceId) ?? 'Workspace',
          status: t.status,
          unread: Boolean(t.unread),
          failed: Boolean(t.failed),
          updatedAt: t.updatedAt,
        }));
    },
    newThread: async ({workspaceId, freshWorktree, prompt}) => {
      if (freshWorktree && !prompt) {
        throw new Error(
          'A prompt is required to start a fresh worktree thread. Tell me what you want to work on.',
        );
      }

      toThread();
      const targetId =
        workspaceId ??
        (project && !botProjectIds.has(project.id)
          ? project.id
          : listedWorkspace.workspaces[0]?.id);

      if (targetId && botProjectIds.has(targetId)) {
        throw new Error('A bot has just the one conversation.');
      }

      if (targetId) {
        await host.newThread(targetId);
      } else {
        newThread();
      }

      if (prompt) {
        if (freshWorktree) {
          await host.sendMessage({
            text: prompt,
            attachments: [],
            freshWorktree: true,
          });
        } else {
          await send(prompt, []);
        }
      }
    },
    manageThread: async ({action, threadId: targetId, title}) => {
      switch (action) {
        case 'rename':
          if (!targetId || !title) {
            return {ok: false, summary: 'Missing thread or new title'};
          }

          await host.renameThread(targetId, title);

          return {ok: true, summary: `Renamed thread to "${title}"`};

        case 'archive':
          if (!targetId) return {ok: false, summary: 'No thread to archive'};
          await archiveThreads([targetId], true);

          return {ok: true, summary: 'Archived thread'};

        case 'unarchive': {
          if (!targetId) return {ok: false, summary: 'No thread to restore'};
          const archived = workspace.threads.filter(
            t => Boolean(t.archivedAt) && !botProjectIds.has(t.workspaceId),
          );

          const q = targetId.toLowerCase();
          const match =
            archived.find(t => t.id === targetId) ??
            archived.find(t => (t.title || '').toLowerCase() === q) ??
            archived.find(t => (t.title || '').toLowerCase().includes(q));

          if (!match) {
            return {
              ok: false,
              summary: `Archived thread not found: ${targetId}`,
              detail: archived.length
                ? `Archived threads: ${archived
                    .slice(0, 3)
                    .map(t => t.title || 'New thread')
                    .join(', ')}`
                : 'There are no archived threads.',
            };
          }

          await archiveThreads([match.id], false);

          return {
            ok: true,
            summary: `Restored "${match.title || 'New thread'}"`,
          };
        }

        case 'delete':
          if (!targetId) return {ok: false, summary: 'No thread to delete'};
          await host.deleteThread(targetId);

          return {ok: true, summary: 'Deleted thread'};

        case 'fork': {
          if (targetId && targetId !== session.threadId) {
            return {
              ok: false,
              summary: 'Switch to that thread before forking',
              detail:
                'Forking only works on the currently open thread. Switch to it first, then ask me to fork it.',
            };
          }

          const turns = countFinishedTurns(
            transcript.items,
            session.omittedFinishedTurns,
          );

          if (!thread || openBotOf || readOnlyLocal || turns === 0) {
            return {
              ok: false,
              summary: 'Cannot fork this thread',
              detail:
                turns === 0
                  ? 'Wait until at least one turn finishes before forking.'
                  : 'Forking is only available on regular local threads.',
            };
          }

          const forked = await fork(turns);

          if (!forked) {
            return {
              ok: false,
              summary: `Could not fork "${thread.title}"`,
              detail: 'The host failed to fork this thread.',
            };
          }

          return {ok: true, summary: `Forked "${thread.title}"`};
        }

        case 'export':
          if (!targetId || !canExport()) {
            return {
              ok: false,
              summary: 'Export unavailable',
              detail: 'Open a thread on desktop to export a problem report.',
            };
          }

          openExport(targetId);

          return {ok: true, summary: 'Opened thread export'};

        case 'import':
          if (!canExport()) {
            return {
              ok: false,
              summary: 'Import unavailable',
              detail: 'Thread import is not available in this environment.',
            };
          }

          await openImport();

          return {ok: true, summary: 'Opened thread import'};
      }
    },
    newWorktree: workspaceId => {
      const targetId = workspaceId ?? project?.id;

      if (!targetId) {
        throw new Error('No workspace is selected.');
      }

      if (!canNewWorktree(targetId)) {
        throw new Error('This workspace is not a git repository.');
      }

      toThread();
      requestNewWorktree(targetId);
    },
    manageWorktrees: workspaceId => {
      const targetId = workspaceId ?? project?.id;

      if (!targetId) {
        throw new Error('No workspace is selected.');
      }

      if (!canManageWorktrees(targetId)) {
        throw new Error('This workspace has no git worktrees to manage.');
      }

      toThread();
      requestManageWorktrees(targetId);
    },
    switchProject: async workspaceId => {
      if (botProjectIds.has(workspaceId)) {
        throw new Error('A bot has just the one conversation.');
      }

      toThread();
      await host.newThread(workspaceId);
    },
    sendMessage: async ({
      text,
      threadId,
      mode,
      includePendingComments,
      includeDraft,
    }) => {
      if (threadId && threadId !== session.threadId) {
        const target = workspace.threads.find(t => t.id === threadId);

        if (target?.status === 'running' || mode === 'queue') {
          await queue(
            text,
            [],
            undefined,
            mode === 'steer' ? 'steer' : 'queue',
            threadId,
          );
        } else {
          await send(text, [], undefined, threadId);
        }

        return;
      }

      let outgoing = text;

      if (includeDraft) {
        const segs = keptDrafts.get(draftKey);
        const draftBody = segs ? segmentsToText(segs).trim() : '';

        if (draftBody) {
          outgoing = outgoing ? `${draftBody}\n\n${outgoing}` : draftBody;
          resetNewThread(draftKey);
        }
      }

      if (includePendingComments && pendingComments > 0) {
        outgoing = withComments(outgoing);
      }

      if (transcript.running || sending) {
        await queue(
          outgoing,
          [],
          undefined,
          mode === 'steer' ? 'steer' : 'queue',
        );
      } else {
        await send(outgoing, []);
      }
    },
    stopTurn: threadId => {
      if (threadId && threadId !== session.threadId) {
        void host.sendToThread(threadId, {type: 'session.cancel'});

        return;
      }

      stop();
    },
    readThread: async opts => {
      const limit = typeof opts === 'number' ? opts : (opts?.limit ?? 6);
      const targetThreadId =
        typeof opts === 'object' ? opts?.threadId : undefined;

      const clipText = (s: string, max = 320) => {
        const clean = s.replace(/\s+/g, ' ').trim();

        return clean.length > max ? `${clean.slice(0, max)}...` : clean;
      };

      if (targetThreadId && targetThreadId !== session.threadId) {
        const targetMeta = workspace.threads.find(t => t.id === targetThreadId);
        const ctx = await host.getThreadContext(targetThreadId);
        const msgs: Array<{
          role: 'user' | 'assistant' | 'error' | 'tool';
          text: string;
        }> = [];

        for (const m of ctx.messages) {
          if (m.role !== 'user' && m.role !== 'assistant') continue;
          const rawText =
            typeof m.content === 'string'
              ? m.content
              : m.content
                  .map(part => (typeof part.text === 'string' ? part.text : ''))
                  .filter(Boolean)
                  .join(' ');

          if (!rawText.trim()) continue;
          msgs.push({role: m.role, text: clipText(rawText)});
        }

        return {
          threadId: targetThreadId,
          title: targetMeta?.title ?? null,
          running: targetMeta?.status === 'running',
          status: targetMeta?.status ?? 'idle',
          messages: msgs.slice(-limit),
          pendingApproval: null,
          changesCount: 0,
        };
      }

      const msgs: Array<{
        role: 'user' | 'assistant' | 'error' | 'tool';
        text: string;
      }> = [];

      for (const item of transcript.items) {
        if (item.kind === 'user') {
          msgs.push({role: 'user', text: clipText(item.text)});
        } else if (item.kind === 'assistant' && item.text.trim()) {
          msgs.push({role: 'assistant', text: clipText(item.text)});
        } else if (item.kind === 'notice' && item.tone === 'error') {
          msgs.push({role: 'error', text: clipText(item.text)});
        } else if (
          item.kind === 'tool' &&
          (item.status === 'running' || item.status === 'error')
        ) {
          msgs.push({
            role: item.status === 'error' ? 'error' : 'tool',
            text: clipText(
              item.status === 'error'
                ? `${item.tool} failed: ${item.output || item.summary || 'unknown error'}`
                : `Running ${item.summary || item.tool}`,
            ),
          });
        }
      }

      return {
        threadId: session.threadId ?? null,
        title: thread?.title ?? null,
        running: transcript.running || sending,
        status: thread?.status ?? (transcript.running ? 'running' : 'idle'),
        messages: msgs.slice(-limit),
        pendingApproval: getVoiceSnapshot().pendingApproval,
        changesCount: changes.length + branchChanges.length,
      };
    },
    readActiveTab: async opts => {
      const stripAnsi = (s: string) =>
        s.replace(
          new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g'),
          '',
        );

      const candidates = [
        ...(getVoiceSnapshot().visibleTabs ?? []),
        ...(getVoiceSnapshot().openTabs ?? []),
      ];

      const targetTab = opts?.tab
        ? findBestByName(
            candidates,
            opts.tab,
            t => t.id,
            t => `${t.title} ${t.kind} ${t.detail ?? ''}`,
          )
        : getVoiceSnapshot().activeTab;

      if (!targetTab) {
        if (showingChanges) {
          const allChanges = [...changes, ...branchChanges];

          return {
            ok: true,
            summary: `Code Review (${allChanges.length} files)`,
            data: {
              view: 'changes',
              files: allChanges.slice(0, 20).map(c => c.path),
              totalFiles: allChanges.length,
              activeSelection: getVoiceSnapshot().activeSelection ?? null,
            },
          };
        }

        if (showingConflicts) {
          return {
            ok: true,
            summary: `Conflicts (${conflicts.count} remaining)`,
            data: {
              view: 'conflicts',
              count: conflicts.count,
            },
          };
        }

        return {
          ok: true,
          summary: `Currently on ${getVoiceSnapshot().activeView}`,
          data: {
            activeView: getVoiceSnapshot().activeView,
            activeViewDetail: getVoiceSnapshot().activeViewDetail ?? null,
          },
        };
      }

      if (targetTab.kind === 'chat') {
        return {
          ok: true,
          summary: `Active tab is Chat (${thread?.title ?? 'new thread'})`,
          data: {
            kind: 'chat',
            threadId: session.threadId ?? null,
            title: thread?.title ?? null,
            activeThreadContext: getVoiceSnapshot().activeThreadContext ?? null,
            composerState: getVoiceSnapshot().composerState ?? null,
          },
        };
      }

      if (targetTab.kind === 'file') {
        const ft = fileTabs.tabs.find(t => t.id === targetTab.id);

        if (!ft || ft.pick) {
          return {
            ok: true,
            summary: `File picker tab: ${targetTab.title}`,
            data: {kind: 'file', title: targetTab.title},
          };
        }

        const selection =
          activeEditorSelection && activeEditorSelection.path === ft.path
            ? activeEditorSelection
            : null;

        if (ft.diff) {
          const d = diffs.get(ft.path);
          const loaded = d && !('error' in d) ? d : null;

          return {
            ok: true,
            summary: `Diff of ${ft.path}`,
            data: {
              kind: 'diff',
              path: ft.path,
              diffScope: ft.diff,
              additions: loaded?.additions ?? 0,
              deletions: loaded?.deletions ?? 0,
              selection,
              modifiedExcerpt: loaded?.modified?.slice(0, 2200) ?? '',
            },
          };
        }

        const file = await host.readFile(ft.path).catch(() => null);

        if (!file) {
          return {
            ok: false,
            summary: `Could not read ${ft.path}`,
          };
        }

        const content =
          file.type === 'text' ? file.text.slice(0, 2400) : `[${file.type}]`;

        return {
          ok: true,
          summary: `Read ${ft.path}`,
          data: {
            kind: 'file',
            path: ft.path,
            unsaved: unsavedPaths.has(ft.path),
            selection,
            excerpt: content,
          },
        };
      }

      if (targetTab.kind === 'terminal') {
        const term = tabs.toolTabs.find(t => t.id === targetTab.id);

        if (!term) {
          return {
            ok: false,
            summary: `Terminal tab not found: ${targetTab.title}`,
          };
        }

        const snap = shells
          ? await shells.terminalSnapshot(term.terminalId).catch(() => null)
          : null;

        const clean = snap ? stripAnsi(snap.data).trimEnd() : '';
        const tail = clean.length > 2400 ? clean.slice(-2400) : clean;

        return {
          ok: true,
          summary: `Read terminal "${term.title}"`,
          data: {
            kind: 'terminal',
            title: term.title,
            cwd: terminalCwds?.get(term.terminalId) ?? term.folder.path,
            exited: term.exited,
            outputTail: tail || '(no output yet)',
          },
        };
      }

      if (targetTab.kind === 'browser') {
        const b = tabs.browserTabs.tabs.find(t => t.id === targetTab.id);

        if (!b) {
          return {
            ok: false,
            summary: `Browser tab not found: ${targetTab.title}`,
          };
        }

        return {
          ok: true,
          summary: `Browser tab: ${b.title || b.url || 'New tab'}`,
          data: {
            kind: 'browser',
            title: b.title,
            url: b.url,
            loading: b.loading,
            canGoBack: b.canGoBack,
            canGoForward: b.canGoForward,
          },
        };
      }

      const artTab = tabs.artifactTabs.tabs.find(t => t.id === targetTab.id);

      if (artTab) {
        const a = artifacts.byGroup.get(artTab.group);
        const v = a ? versionAt(a, artTab.n) : null;

        if (v?.kind === 'code-guide' && session.threadId) {
          const guide = await host
            .getCodeGuide(session.threadId, v.callId)
            .catch(() => null);

          return {
            ok: true,
            summary: `Code guide: ${v.title}`,
            data: {
              kind: 'code-guide',
              title: v.title,
              summary: guide?.summary ?? null,
              references:
                guide?.references?.slice(0, 12).map(r => ({
                  title: r.title,
                  path: guide.files[r.file]?.path ?? '',
                  lines: `${r.startLine}-${r.endLine}`,
                })) ?? [],
            },
          };
        }

        if (v?.kind === 'page') {
          const sub = v.pages[Math.min(artTab.page, v.pages.length - 1)];

          return {
            ok: true,
            summary: `Artifact page: ${v.title}`,
            data: {
              kind: 'page',
              title: v.title,
              activeSubPage: sub?.label ?? null,
              pages: v.pages.map(p => p.label),
            },
          };
        }
      }

      if (targetTab.id === 'page:changes') {
        const allChanges = [...changes, ...branchChanges];

        return {
          ok: true,
          summary: `Code Review (${allChanges.length} files)`,
          data: {
            kind: 'changes',
            files: allChanges.slice(0, 20).map(c => c.path),
            totalFiles: allChanges.length,
          },
        };
      }

      if (targetTab.id === 'page:conflicts') {
        return {
          ok: true,
          summary: `Conflicts (${conflicts.count} remaining)`,
          data: {kind: 'conflicts', count: conflicts.count},
        };
      }

      return {
        ok: true,
        summary: `Active tab: ${targetTab.title}`,
        data: {
          id: targetTab.id,
          title: targetTab.title,
          kind: targetTab.kind,
          detail: targetTab.detail ?? null,
        },
      };
    },
    readCurrentView: async () => {
      const snap = getVoiceSnapshot();
      const openDialog = document.querySelector(
        '[role="dialog"], [role="alertdialog"], [data-slot="dialog-content"]',
      );

      const modalTitle =
        openDialog
          ?.querySelector('h1, h2, h3, [data-slot="dialog-title"]')
          ?.textContent?.trim() ?? null;

      if (snap.activeView === 'changes') {
        const allDiffChanges = [...changes, ...branchChanges];

        return {
          ok: true,
          summary: `Changes view (${allDiffChanges.length} files)`,
          data: {
            view: 'changes',
            totalFiles: allDiffChanges.length,
            files: allDiffChanges.slice(0, 25).map(c => c.path),
            modalTitle,
          },
        };
      }

      if (snap.activeView === 'conflicts') {
        return {
          ok: true,
          summary: `Merge conflicts (${conflicts.count} remaining)`,
          data: {
            view: 'conflicts',
            count: conflicts.count,
            modalTitle,
          },
        };
      }

      if (snap.activeView.startsWith('settings:')) {
        const tabMeta = availableSettingsTabs.find(t => t.id === settingsTab);
        const sections = Array.from(
          document.querySelectorAll<HTMLElement>('[data-settings-section]'),
        )
          .map(el => el.dataset.settingsSection)
          .filter((s): s is string => Boolean(s));

        const activeCred = settingsProvider
          ? settings.credentials.find(c => c.id === settingsProvider)
          : undefined;

        const tabData: Record<string, unknown> = {};

        if (settingsTab === 'models') {
          tabData.activeModel = snap.modelName ?? snap.modelId;
          tabData.voiceInputMode = settings.voiceInputMode ?? 'live';
          tabData.voiceSpokenReplies = Boolean(settings.voiceSpokenReplies);
          tabData.voiceModelId = settings.voiceModelId ?? null;
          tabData.voiceName = settings.voiceName ?? null;
          tabData.providers = settings.credentials.map(c => ({
            name: c.name,
            provider: c.providerName,
            connected: c.status === 'connected',
          }));
        } else if (settingsTab === 'agent') {
          tabData.policy = settings.policy;
          tabData.network = settings.network;
        } else if (settingsTab === 'flags') {
          const flagEntries = Object.entries(FEATURE_FLAGS) as Array<
            [
              keyof typeof FEATURE_FLAGS,
              (typeof FEATURE_FLAGS)[keyof typeof FEATURE_FLAGS],
            ]
          >;

          tabData.flags = flagEntries.map(([id, meta]) => ({
            id,
            label: meta.label,
            enabled: Boolean(settings.featureFlags?.[id]),
          }));
        }

        return {
          ok: true,
          summary: activeCred
            ? `Settings · ${tabMeta?.label ?? settingsTab} · ${activeCred.name}`
            : `Settings · ${tabMeta?.label ?? settingsTab}`,
          data: {
            view: snap.activeView,
            tab: settingsTab,
            tabLabel: tabMeta?.label ?? settingsTab,
            provider: activeCred?.name ?? null,
            availableTabs: availableSettingsTabs.map(t => t.id),
            sections,
            ...tabData,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'bots') {
        return {
          ok: true,
          summary: `Bots (${snap.bots.length})`,
          data: {
            view: 'bots',
            bots: snap.bots.map(b => ({name: b.name, status: b.status})),
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'todos') {
        return {
          ok: true,
          summary: selectedTodo ? `Tasks · ${selectedTodo.title}` : 'Tasks',
          data: {
            view: 'todos',
            selectedTask: selectedTodo?.title ?? null,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'memory') {
        return {
          ok: true,
          summary: `Memory (${snap.activeViewDetail ?? memoryView})`,
          data: {
            view: 'memory',
            scope: memoryView,
            scopes: [
              'pending',
              ...memory.places.map(p => ({key: p.key, name: p.name})),
            ],
            pendingCount: memory.pending.length,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'scratchpad') {
        return {
          ok: true,
          summary: `Scratchpad · ${scratchpad.selectedPad.title}`,
          data: {
            view: 'scratchpad',
            selectedPad: {
              id: scratchpad.selectedPad.id,
              title: scratchpad.selectedPad.title,
              kind: scratchpad.selectedPad.kind,
            },
            pads: [...scratchpad.wellKnownPads, ...scratchpad.customPads].map(
              p => ({
                id: p.id,
                title: p.title,
                kind: p.kind,
              }),
            ),
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'usage') {
        return {
          ok: true,
          summary: 'Usage',
          data: {
            view: 'usage',
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView === 'context') {
        return {
          ok: true,
          summary: snap.activeThreadTitle
            ? `Context · ${snap.activeThreadTitle}`
            : 'Context',
          data: {
            view: 'context',
            threadTitle: snap.activeThreadTitle,
            model: snap.modelName ?? snap.modelId,
            effort: snap.effort,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeView.startsWith('project:')) {
        return {
          ok: true,
          summary: editingProject
            ? `Workspace settings · ${editingProject.name}`
            : 'New workspace',
          data: {
            view: snap.activeView,
            tab: projectTab,
            project: editingProject
              ? {id: editingProject.id, name: editingProject.name}
              : null,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (
        snap.activeView === 'board' ||
        snap.activeView === 'overview' ||
        snap.activeView.startsWith('hub:')
      ) {
        return {
          ok: true,
          summary: project
            ? `${snap.activeView} · ${project.name}`
            : snap.activeView,
          data: {
            view: snap.activeView,
            project: project ? {id: project.id, name: project.name} : null,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      if (snap.activeTab && voiceBridge.readActiveTab) {
        const tabRes = await voiceBridge.readActiveTab({});

        return {
          ...tabRes,
          data: {
            view: snap.activeView,
            ...tabRes.data,
            ...(modalTitle ? {modalTitle} : {}),
          },
        };
      }

      return {
        ok: true,
        summary: `Active view: ${snap.activeView}${snap.activeViewDetail ? ` (${snap.activeViewDetail})` : ''}`,
        data: {
          view: snap.activeView,
          detail: snap.activeViewDetail ?? null,
          panelOpen: snap.panelOpen,
          panelTab: snap.panelTab,
          modalTitle,
        },
      };
    },
    setComposerDraft: ({text, mode = 'replace'}) => {
      if (mode === 'clear' || !text.trim()) {
        replaceDraft(draftKey, '');

        return {ok: true, summary: 'Cleared composer draft'};
      }

      if (mode === 'append') {
        fillDraft(draftKey, text);

        return {ok: true, summary: 'Appended to composer draft', data: {text}};
      }

      replaceDraft(draftKey, text);

      return {ok: true, summary: 'Updated composer draft', data: {text}};
    },
    gitAction: async ({action, message}) => {
      if (!git.state) {
        return {
          ok: false,
          summary: 'No git repository for the active thread',
        };
      }

      if (action === 'status') {
        return {
          ok: true,
          summary: `${git.state.uncommitted} uncommitted, ${git.state.unpushed} unpushed`,
          data: {
            uncommitted: git.state.uncommitted,
            uncommittedPaths: git.state.uncommittedPaths.slice(0, 25),
            unpushed: git.state.unpushed,
            canPush: git.state.canPush,
            hasRemote: git.state.hasRemote,
          },
        };
      }

      if (action === 'stage_all') {
        const paths = git.state.uncommittedPaths;

        if (paths.length === 0) {
          return {ok: true, summary: 'Nothing to stage'};
        }

        await git.stage(paths);

        return {
          ok: true,
          summary: `Staged ${paths.length} file${paths.length === 1 ? '' : 's'}`,
          data: {staged: paths.length},
        };
      }

      if (action === 'commit') {
        const msg = message?.trim();

        if (!msg) {
          return {
            ok: false,
            summary: 'Missing commit message',
          };
        }

        await git.commitStaged(msg);

        return {ok: true, summary: `Committed: ${msg}`};
      }

      if (action === 'push') {
        await git.push();

        return {ok: true, summary: 'Pushed commits'};
      }

      if (action === 'pull') {
        await git.pull();

        return {ok: true, summary: 'Pulled latest changes'};
      }

      return {ok: false, summary: `Unsupported git action: ${String(action)}`};
    },
    respondToApproval: ({requestId, approved, note, remember, threadId}) => {
      const pending =
        transcript.items.find(
          (
            it,
          ): it is Extract<
            (typeof transcript.items)[number],
            {kind: 'approval'}
          > => it.kind === 'approval' && it.id === requestId,
        ) ?? voicePendingApprovalsRef.current.get(requestId);

      const rules =
        remember && pending?.suggest?.length ? pending.suggest : undefined;

      if (threadId && threadId !== session.threadId) {
        void host.sendToThread(threadId, {
          type: 'approval.respond',
          requestId,
          decision: approved ? 'approve' : 'reject',
          note,
          ...(approved && rules?.length ? {remember: rules} : {}),
        });

        return;
      }

      answer(requestId, approved, note, undefined, rules);
    },
    answerQuestion: ({requestId, answers, skipped, threadId}) => {
      const item =
        transcript.items.find(
          (
            it,
          ): it is Extract<
            (typeof transcript.items)[number],
            {kind: 'approval'}
          > => it.kind === 'approval' && it.id === requestId,
        ) ?? voicePendingApprovalsRef.current.get(requestId);

      if (!item || item.action.kind !== 'question') return;

      const sendRevised = (revised: {
        kind: 'question';
        questions: typeof item.action.questions;
        skipped?: boolean;
        answers?: never[];
      }) => {
        if (threadId && threadId !== session.threadId) {
          void host.sendToThread(threadId, {
            type: 'approval.respond',
            requestId,
            decision: 'approve',
            revised,
          });

          return;
        }

        answer(requestId, true, undefined, revised);
      };

      if (skipped) {
        sendRevised({
          kind: 'question',
          questions: item.action.questions,
          skipped: true,
        });

        return;
      }

      const raw = answers ?? [];
      const normalized = item.action.questions.map((q, idx) => {
        const val = raw[idx];
        if (val === undefined || val === null) return null;

        if (typeof val === 'object' && !Array.isArray(val)) {
          return val;
        }

        if (q.type === 'confirm') {
          return parseConfirmAnswer(q, String(val));
        }

        if (q.type === 'text') {
          return {text: String(val)};
        }

        const opts = q.options ?? [];

        const pickOne = (entry: string): string | undefined => {
          const matched = findBestByName(
            opts,
            entry,
            o => o.label,
            o => o.label,
          );

          return matched?.label;
        };

        const rawList = Array.isArray(val) ? val.map(String) : [String(val)];
        const list = q.multiple
          ? rawList.flatMap(entry =>
              opts.some(
                o => o.label.toLowerCase() === entry.trim().toLowerCase(),
              )
                ? [entry]
                : entry
                    .split(',')
                    .map(part => part.trim())
                    .filter(Boolean),
            )
          : rawList;

        const matchedChoices: string[] = [];
        const freeText: string[] = [];

        for (const entry of list) {
          const m = pickOne(entry);
          if (m) matchedChoices.push(m);
          else if (entry.trim()) freeText.push(entry.trim());
        }

        return {
          ...(matchedChoices.length ? {choices: matchedChoices} : {}),
          ...(freeText.length ? {text: freeText.join(', ')} : {}),
        };
      });

      sendRevised({
        kind: 'question',
        questions: item.action.questions,
        answers: normalized as never[],
      });
    },
    navigateView: async ({
      view: targetView,
      settingsTab: sTab,
      provider: providerQuery,
      section: sectionQuery,
      workspaceId,
    }) => {
      switch (targetView) {
        case 'conversation':
          toThread();
          toChat();
          break;
        case 'changes':
          toThread();
          openChanges();
          break;
        case 'conflicts':
          if (!conflicts.active || !place) {
            return {
              ok: false,
              summary: 'No merge conflicts',
              detail: 'There are no unresolved merge conflicts right now.',
            };
          }

          openConflicts(place);
          break;
        case 'context':
          toThread();
          openPage({kind: 'context'});
          break;
        case 'new_artifact':
          toThread();
          openPage({kind: 'new-artifact'});
          break;

        case 'board': {
          const pid = workspaceId ?? project?.id;

          if (!pid) throw new Error('No workspace is selected.');
          toThread();
          await host.openBoard(pid);
          break;
        }

        case 'overview': {
          const pid = workspaceId ?? project?.id;

          if (!pid) throw new Error('No workspace is selected.');
          toThread();
          await host.openOverview(pid);
          break;
        }

        case 'bots':
          if (!openBots) throw new Error('Bots is not enabled.');
          openBots();
          break;
        case 'todos':
          if (!todosOn)
            throw new Error('Tasks is not enabled in Feature flags.');
          openTodos();
          break;

        case 'memory': {
          let requestedScope: MemoryView | undefined;

          if (sectionQuery) {
            const q = sectionQuery.trim().toLowerCase();

            if (q === 'pending' || q === 'proposals' || q === 'review') {
              requestedScope = 'pending';
            } else {
              const matchedPlace = findBestByName(
                memory.places,
                sectionQuery,
                p => p.key,
                p => `${p.name} ${p.key}`,
              );

              if (matchedPlace) {
                requestedScope = `scope:${matchedPlace.key}`;
              }
            }
          }

          openMemory(requestedScope);
          break;
        }

        case 'scratchpad':
          openScratchpad();
          break;

        case 'settings': {
          const targetTab = sTab as SettingsTabId | undefined;
          let matchedProviderId: string | null = null;

          if (providerQuery) {
            const matched = findBestByName(
              settings.credentials,
              providerQuery,
              c => c.id,
              c => `${c.name} ${c.providerName} ${c.providerId}`,
            );

            if (!matched) {
              const available = settings.credentials.map(c => c.name);

              return {
                ok: false,
                summary: `Provider not found: ${providerQuery}`,
                detail: available.length
                  ? `Configured providers: ${available.join(', ')}`
                  : 'No model providers are configured yet.',
                data: {available},
              };
            }

            matchedProviderId = matched.id;
          }

          openSettings(
            targetTab ?? (matchedProviderId ? 'models' : undefined),
            {
              provider: matchedProviderId,
              section: sectionQuery ?? null,
            },
          );

          break;
        }

        case 'project': {
          const targetProject = workspaceId
            ? workspace.workspaces.find(p => p.id === workspaceId)
            : project;

          if (!targetProject) {
            return {
              ok: false,
              summary: 'No workspace selected',
              detail: 'Select a workspace first to open its settings.',
            };
          }

          openProject(targetProject, 'general');
          break;
        }

        case 'usage':
          dispatch({type: 'cover', cover: {kind: 'usage'}});
          break;
      }
    },
    controlUi: async ({action, url, path, tab, panelTab: nextPanelTab}) => {
      switch (action) {
        case 'toggle_sidebar':
          toggleSidebar();
          break;
        case 'open_sidebar':
          if (!columnShown) toggleSidebar();
          break;
        case 'close_sidebar':
          if (columnShown) toggleSidebar();
          break;
        case 'toggle_terminal':
          return runForVoice('toggle-terminal', 'Terminal unavailable');
        case 'open_terminal':
          if (!place || !shells || !explorerKey) {
            return {
              ok: false,
              summary: 'Terminal unavailable',
              detail: 'Open a local project thread to start a terminal.',
            };
          }

          {
            const opened = await shells.openTerminalTab(place, explorerKey);
            selectTab(opened.id);
          }

          break;
        case 'open_browser':
          if (url) {
            const fullUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;

            await openInBrowserTab(fullUrl);
          } else {
            const id = await openBrowserTab();
            if (id) selectTab(id);
          }

          break;
        case 'next_tab':
          return runForVoice('next-tab', 'No other tabs open');
        case 'previous_tab':
          return runForVoice('prev-tab', 'No other tabs open');

        case 'switch_tab': {
          if (!tab) return {ok: false, summary: 'No tab specified'};

          if (/^(chat|conversation)$/i.test(tab.trim())) {
            toThread();
            toChat();

            return {ok: true, summary: 'Switched to Chat'};
          }

          const switchableTabs = [
            ...openItems.map(i => ({id: i.id, title: i.title, kind: i.kind})),
            ...threadPages.map(p => ({id: p.id, title: p.label, kind: 'page'})),
          ];

          const matched = findBestByName(
            switchableTabs,
            tab,
            i => i.id,
            i => `${i.title} ${i.kind}`,
          );

          if (!matched) {
            return {
              ok: false,
              summary: `Tab not found: ${tab}`,
              detail: switchableTabs.length
                ? `Open tabs: Chat, ${switchableTabs.map(i => i.title).join(', ')}`
                : 'Only Chat is open.',
            };
          }

          toThread();
          goToStop(matched.id);

          return {ok: true, summary: `Switched to ${matched.title}`};
        }

        case 'close_tab': {
          const isDirtyFileTab = (tabId: string) => {
            const file = fileTabs.tabs.find(t => t.id === tabId);

            return Boolean(file && !file.pick && unsavedPaths.has(file.path));
          };

          if (tab) {
            const lower = tab.trim().toLowerCase();
            const matchedPage =
              threadPages.find(p => p.label.trim().toLowerCase() === lower) ??
              findBestByName(
                threadPages,
                tab,
                p => p.id,
                p => `${p.label} page`,
              );

            const matched =
              openItems.find(i => i.title.trim().toLowerCase() === lower) ??
              findBestByName(
                openItems,
                tab,
                i => i.id,
                i => i.title,
              ) ??
              findBestByName(
                openItems,
                tab,
                i => i.id,
                i => `${i.title} ${i.kind}`,
              );

            if (matched) {
              const dirty = isDirtyFileTab(matched.id);
              closeStripTab(matched.id);

              return dirty
                ? {
                    ok: true,
                    summary: `Opened save prompt for ${matched.title}`,
                    detail:
                      'That file has unsaved changes. Choose Save or Discard in the prompt.',
                  }
                : {ok: true, summary: `Closed ${matched.title}`};
            }

            if (matchedPage) {
              matchedPage.close();

              return {ok: true, summary: `Closed ${matchedPage.label}`};
            }

            return {
              ok: false,
              summary: `Tab not found: ${tab}`,
              detail: 'That tab is not open.',
            };
          }

          if (!showingThreadArea) {
            return {
              ok: false,
              summary: 'No tab to close',
              detail: `You are currently on ${getVoiceSnapshot().activeView}, not a thread tab.`,
            };
          }

          const focusedTabId = showingTab ? activeTabId : view.tab;

          if (focusedTabId) {
            const dirty = isDirtyFileTab(focusedTabId);
            const activeTitle =
              openItems.find(i => i.id === focusedTabId)?.title ?? 'tab';

            closeStripTab(focusedTabId);

            if (dirty) {
              return {
                ok: true,
                summary: `Opened save prompt for ${activeTitle}`,
                detail:
                  'That file has unsaved changes. Choose Save or Discard in the prompt.',
              };
            }

            return {ok: true, summary: `Closed ${activeTitle}`};
          }

          if (shownPage) {
            const title = shownPage.label;
            shownPage.close();

            return {ok: true, summary: `Closed ${title}`};
          }

          return {
            ok: false,
            summary: 'No tab to close',
            detail: 'You are on the main Chat view.',
          };
        }

        case 'split_right':
          return runForVoice('split-right', 'Cannot split pane here');
        case 'split_down':
          return runForVoice('split-down', 'Cannot split pane here');

        case 'focus_other_pane': {
          if (!showingThreadArea || panes.panes.length < 2) {
            return {
              ok: false,
              summary: 'No split pane open',
              detail: 'Only one pane is currently open.',
            };
          }

          const curIdx = panes.panes.findIndex(p => p.front === frontStop);
          const nextPane = panes.panes[(curIdx + 1) % panes.panes.length];

          if (nextPane) {
            panes.focusOn(nextPane.front);
            const label =
              nextPane.front === CHAT
                ? 'Chat'
                : (openItems.find(i => i.id === nextPane.front)?.title ??
                  'other pane');

            return {ok: true, summary: `Focused ${label}`};
          }

          break;
        }

        case 'go_back': {
          if (!navHistoryRef.current?.canGoBack) {
            return {
              ok: false,
              summary: 'Nothing to go back to',
              detail: 'You are at the start of navigation history.',
            };
          }

          navHistoryRef.current.back();

          return {ok: true, summary: 'Went back'};
        }

        case 'go_forward': {
          if (!navHistoryRef.current?.canGoForward) {
            return {
              ok: false,
              summary: 'Nothing to go forward to',
              detail: 'You are at the latest page in navigation history.',
            };
          }

          navHistoryRef.current.forward();

          return {ok: true, summary: 'Went forward'};
        }

        case 'toggle_panel':
          setFrontPanelOpen(open => !open);
          break;
        case 'open_panel':
          setFrontPanelOpen(true);
          break;
        case 'close_panel':
          setFrontPanelOpen(false);
          break;
        case 'set_panel_tab':
          if (nextPanelTab) {
            setPanelTab(nextPanelTab);
            setPanelOpen(true);
          }

          break;
        case 'dock_panel_right':
          setPanelDock('right');
          if (panelAllowed) setPanelOpen(true);
          else if (requestsAllowed) setRequestsOpen(true);
          break;
        case 'dock_panel_bottom':
          setPanelDock('bottom');
          if (panelAllowed) setPanelOpen(true);
          else if (requestsAllowed) setRequestsOpen(true);
          break;

        case 'open_file': {
          if (!path) return {ok: false, summary: 'No file path given'};

          if (!explorerKey) {
            return {
              ok: false,
              summary: 'No workspace open',
              detail: 'Open a workspace thread before opening files.',
            };
          }

          toThread();
          const found = await host.findFile(path).catch(() => null);

          if (found?.dir) {
            const dir = `${found.folder}/${found.relative}`;
            setPanelOpen(true);
            setPanelTab('files');
            revealPath(dir, true);

            return {ok: true, summary: `Revealed folder ${found.relative}`};
          }

          if (found) {
            const full = `${found.folder}/${found.relative}`;
            setActiveTabId(openProjectFile(full));

            return {ok: true, summary: `Opened ${found.relative}`};
          }

          return {
            ok: false,
            summary: `File not found: ${path}`,
            detail: 'Check the file name or path and try again.',
          };
        }

        case 'create_file':
          if (!explorerKey) {
            return {
              ok: false,
              summary: 'No workspace open',
              detail: 'Open a workspace thread to create a file.',
            };
          }

          toThread();
          showFiles();
          setAskNewFile(true);
          break;
        case 'search_files':
          if (!panelAllowed) {
            return {
              ok: false,
              summary: 'File search unavailable here',
              detail: 'Open a workspace thread to search files.',
            };
          }

          keys.current.panel('search');
          break;
        case 'open_command_palette':
          palette.current?.open();
          break;

        case 'close_overlay': {
          const topCover = view.covers.at(-1);

          if (!topCover) {
            return {
              ok: false,
              summary: 'No overlay is open',
              detail: 'You are already on the main view.',
            };
          }

          dispatch({type: 'uncover', kind: topCover.kind});

          return {ok: true, summary: 'Closed overlay'};
        }
      }
    },
    openBot: async (botId, message) => {
      const bot = botsView?.bots.find(b => b.id === botId);
      if (!bot) throw new Error('Bot not found.');
      openBot(bot);

      if (message) {
        await send(message, [], undefined, bot.threadId);
      }
    },
    setModel: async ({
      modelId: nextModelId,
      effort,
      subagentModelId,
      subagentEffort,
    }) => {
      if (
        (subagentModelId !== undefined || subagentEffort !== undefined) &&
        !openThreadId
      ) {
        throw new Error(
          'Open a thread first to change its subagent model or reasoning effort.',
        );
      }

      const resolvedModelId = nextModelId ?? session.modelId;

      if (nextModelId) {
        const updated = await host.selectModel(nextModelId);
        setSettings(updated);
      }

      if (effort && resolvedModelId) {
        const updated = openThreadId
          ? await host.settings({
              type: 'settings.setThreadAccess',
              threadId: openThreadId,
              effort,
            })
          : await host.updateModel(resolvedModelId, {effort});

        setSettings(updated);
      }

      if (subagentModelId !== undefined && openThreadId) {
        const updated = await host.settings({
          type: 'settings.setThreadSubagentModel',
          threadId: openThreadId,
          modelId: subagentModelId,
        });

        setSettings(updated);
      }

      if (subagentEffort !== undefined && openThreadId) {
        const updated = await host.settings({
          type: 'settings.setThreadSubagentEffort',
          threadId: openThreadId,
          effort: subagentEffort,
        });

        setSettings(updated);
      }
    },
    updateSettings: async ({
      policy,
      network,
      theme,
      voiceInputMode,
      voiceSpokenReplies,
      featureFlag,
    }) => {
      // Validate all requested settings up front so a failed request never leaves partial writes behind.
      if (network && !openThreadId) {
        throw new Error('Open a thread to change its network access.');
      }

      type FlagId = keyof typeof FEATURE_FLAGS;
      let matchedFlagId: FlagId | undefined;

      if (featureFlag) {
        const normalizeFlagKey = (s: string) =>
          s
            .trim()
            .toLowerCase()
            .replace(/[\s_-]+/g, '');

        const queryKey = normalizeFlagKey(featureFlag.id);
        const flagList = (
          Object.entries(FEATURE_FLAGS) as Array<
            [FlagId, (typeof FEATURE_FLAGS)[FlagId]]
          >
        ).map(([id, meta]) => ({id, label: meta.label}));

        const matched = flagList.find(
          f =>
            normalizeFlagKey(f.id) === queryKey ||
            normalizeFlagKey(f.label) === queryKey,
        );

        if (!matched) {
          const available = flagList.map(f => f.label);

          return {
            ok: false,
            summary: `Unknown feature flag: ${featureFlag.id}`,
            detail: `Available flags: ${available.join(', ')}`,
            data: {available},
          };
        }

        matchedFlagId = matched.id;
      }

      if (policy) {
        const updated = openThreadId
          ? await host.settings({
              type: 'settings.setThreadAccess',
              threadId: openThreadId,
              policy,
            })
          : await host.settings({type: 'settings.setPolicy', policy});

        setSettings(updated);
      }

      if (network && openThreadId) {
        const updated = await host.settings({
          type: 'settings.setThreadAccess',
          threadId: openThreadId,
          network,
        });

        setSettings(updated);
      }

      if (theme) {
        setThemePreference(theme);
      }

      if (
        voiceInputMode !== undefined ||
        voiceSpokenReplies !== undefined ||
        matchedFlagId
      ) {
        const updated = await host.updateSettings({
          ...(voiceInputMode !== undefined ? {voiceInputMode} : {}),
          ...(voiceSpokenReplies !== undefined ? {voiceSpokenReplies} : {}),
          ...(matchedFlagId && featureFlag
            ? {featureFlags: {[matchedFlagId]: featureFlag.enabled}}
            : {}),
        });

        setSettings(updated);
      }
    },
    runTerminalCommand: async ({
      command,
      submit,
      tab,
      newTab,
      workspaceId: targetProjectId,
      threadId: targetThreadId,
      checkoutKey: targetCheckoutKey,
    }) => {
      if (!place || !shells || !explorerKey) {
        return {
          ok: false,
          summary: 'Terminal unavailable',
          detail: 'Open a local project thread to use the terminal.',
        };
      }

      if (
        (targetCheckoutKey && explorerKey !== targetCheckoutKey) ||
        (targetProjectId && project?.id !== targetProjectId) ||
        (targetThreadId && session.threadId !== targetThreadId)
      ) {
        return {
          ok: false,
          summary: 'Active checkout changed before terminal command ran',
          detail:
            'Switch back to the original thread or checkout and repeat the terminal command.',
        };
      }

      let target = undefined as (typeof tabs.toolTabs)[number] | undefined;

      if (newTab) {
        target = await shells.openTerminalTab(place, explorerKey);
      } else if (tab) {
        const q = tab.trim().toLowerCase();
        const exactMatches = tabs.toolTabs.filter(
          t => t.id.toLowerCase() === q || t.title.trim().toLowerCase() === q,
        );

        if (exactMatches.length === 1) {
          target = exactMatches[0];
        } else if (exactMatches.length > 1) {
          const liveExact = exactMatches.filter(t => !t.exited);

          if (liveExact.length === 1) {
            target = liveExact[0];
          } else {
            return {
              ok: false,
              summary: `Multiple terminals named "${tab}"`,
              detail: 'Focus the exact terminal tab you want to use.',
            };
          }
        } else {
          const partialMatches = tabs.toolTabs.filter(t =>
            t.title.trim().toLowerCase().includes(q),
          );

          if (partialMatches.length === 1) {
            target = partialMatches[0];
          } else if (partialMatches.length > 1) {
            return {
              ok: false,
              summary: `Ambiguous terminal name: ${tab}`,
              detail: `Matching terminals: ${partialMatches.map(t => t.title).join(', ')}`,
            };
          }
        }

        if (!target) {
          const names = tabs.toolTabs.map(t => t.title);

          return {
            ok: false,
            summary: `Terminal not found: ${tab}`,
            detail: names.length
              ? `Open terminals: ${names.join(', ')}`
              : 'No terminal tabs are open.',
          };
        }

        if (target.exited) {
          return {
            ok: false,
            summary: `Terminal "${target.title}" has exited`,
            detail: 'Open a new terminal tab to run commands.',
          };
        }
      } else {
        target =
          tabs.toolTabs.find(t => t.id === activeTabId && !t.exited) ??
          [...tabs.toolTabs].reverse().find(t => !t.exited);

        if (!target) {
          target = await shells.openTerminalTab(place, explorerKey);
        }
      }

      toThread();
      selectTab(target.id);
      await shells.terminalWrite(
        target.terminalId,
        submit ? `${command}\r` : command,
      );

      const preview =
        command.length > 42 ? `${command.slice(0, 42)}...` : command;

      return {
        ok: true,
        summary: submit
          ? `Ran in ${target.title}: "${preview}"`
          : `Typed in ${target.title}: "${preview}"`,
        data: {
          tabId: target.id,
          title: target.title,
          command,
          submitted: submit,
        },
      };
    },
    endVoiceSession: () => {
      // Handled inside useVoiceControl wrapper.
    },
  };

  /**
   * Move tab to split: the sides of its pane a tab can split off on, then the other panes it can join, each named
   * by what it shows. Nothing where there's no room to split.
   */
  const movesOf = (pane: ShownPane, id: string): PaneAction[][] => {
    if (isMobile) return [];

    const side = (
      label: string,
      edge: 'right' | 'left' | 'bottom' | 'top',
      icon: ReactNode,
    ): PaneAction => ({
      label,
      icon,
      run: () => panes.splitOff(id, pane.id, edge),
    });

    const others = panes.panes.filter(p => p.id !== pane.id);

    const titles = others.map(p =>
      p.front === CHAT ? 'Chat' : (stripItems.get(p.front)?.title ?? 'its tab'),
    );

    return [
      panes.canSplit(id, pane.id)
        ? [
            side('Right', 'right', <PanelRightIcon />),
            side('Left', 'left', <PanelLeftIcon />),
            side('Down', 'bottom', <PanelBottomIcon />),
            side('Up', 'top', <PanelTopIcon />),
          ]
        : [],
      others.map((p, i) => {
        const title = titles[i]!;
        // Panes that show tabs of one title are told apart by where they come, left to right and top to bottom.
        const alike = titles.filter(t => t === title).length > 1;
        const nth = titles.slice(0, i + 1).filter(t => t === title).length;

        return {
          id: p.id,
          label: `To pane with ${title}${alike ? ` (${nth})` : ''}`,
          run: () => panes.moveTo(id, p.id),
        };
      }),
    ];
  };

  /** What a tab's right-click menu offers, and the pin and colour set on it. */
  const tabActionsOf =
    (pane: ShownPane) =>
    (id: string): TabActions => {
      const mark = marks.of(id);
      const file = fileTabs.tabs.find(t => t.id === id);

      return {
        moves: movesOf(pane, id),
        pinned: Boolean(mark?.pinned),
        // Not the chat, which is first already, nor the tab that waits for a file to be picked.
        onPin:
          id === CHAT || file?.pick
            ? undefined
            : pinned => {
                // The file tree replaces the tab it opened last: a pinned one is kept.
                if (pinned && file?.fromTree)
                  openFileTab(file.path, {diff: file.diff, base: file.base});
                marks.set(id, {pinned});
              },
        color: mark?.color,
        onColor: color => marks.set(id, {color}),
        onCloseOthers:
          othersOf(pane, id).length > 0
            ? () => closeOthers(pane, id)
            : undefined,
        onCloseToRight:
          rightOf(pane, id).length > 0
            ? () => closeToRight(pane, id)
            : undefined,
      };
    };

  /** Options for a pane's + dropdown: new tabs, split pane, open tabs/artefacts, and mod views. */
  const newTabMenuOf = (pane: ShownPane): NewTabMenuProps => {
    const {artifactTabs, fileTabs, commandTabs, browserTabs, toolTabs} = tabs;
    const target =
      panes.openingIn?.pane === pane.id
        ? panes.openingIn
        : panes.key
          ? {key: panes.key, pane: pane.id}
          : null;

    const showInPane = (id: string) => {
      if (showingNewArtifact) closePage('new-artifact');
      if (target) panes.putIn(id, target);
      setActiveTabId(id);
    };

    const open = new Map<string, OpenTabChoice>();
    for (const t of browserTabs.tabs)
      open.set(t.id, {id: t.id, title: browserTitle(t), kind: 'browser'});
    for (const t of fileTabs.tabs)
      open.set(t.id, {
        id: t.id,
        title: t.pick
          ? t.title
          : (t.path.split('/').filter(Boolean).at(-1) ?? t.title),
        kind: t.pick ? 'explorer' : 'file',
      });
    for (const t of commandTabs.tabs)
      open.set(t.id, {id: t.id, title: t.title, kind: 'command'});
    for (const t of toolTabs)
      open.set(t.id, {id: t.id, title: t.title, kind: 'terminal'});
    const openTabs = tabs.order.flatMap(id => {
      const t = open.get(id);

      return t ? [t] : [];
    });

    const hasShell = Boolean(local || where.placement === 'cloud');
    const folders =
      project?.sources
        .filter(a => a.kind === 'folder' || where.placement === 'cloud')
        .map(a => a.name) ?? [];

    const availableModArtifacts = (modUi.snapshot.artifacts ?? []).filter(a => {
      if (a.when === 'git') return workspaceHasGit;
      if (a.when === 'thread') return scheduleThread !== undefined;

      return true;
    });

    return {
      onNewThread:
        listedWorkspace.workspaces.length > 0
          ? () => {
              if (showingNewArtifact) closePage('new-artifact');
              newThread();
            }
          : undefined,
      folders,
      onNewTerminal: hasShell
        ? (i?: number) => {
            if (showingNewArtifact) closePage('new-artifact');
            void tabs.openTerminalTab(i).then(id => {
              if (id && target) panes.putIn(id, target);
            });
          }
        : undefined,
      onNewBrowser:
        local && session.threadId
          ? () => {
              if (showingNewArtifact) closePage('new-artifact');
              void browserTabs
                .open()
                .then(id => id && showInPane(id))
                .catch((err: unknown) => console.error(err));
            }
          : undefined,
      onOpenExplorer: () => {
        showInPane(fileTabs.openPicker());
        showFiles();
      },
      onOpenNewArtifact: () => newArtifactIn(pane.id),
      onSplit: isMobile ? undefined : edge => splitNewArtifact(edge, pane.id),
      openTabs,
      onOpenTab: showInPane,
      artifacts: [...artifacts.byGroup.values()].map(a => {
        const v = versionAt(a, null);

        return {
          group: a.group,
          title: v.title,
          kind: v.kind,
          versions: a.versions.length,
        };
      }),
      onOpenArtifact: group => {
        if (showingNewArtifact) closePage('new-artifact');
        const existing = artifactTabs.tabs.find(t => t.group === group);
        if (existing) setActiveTabId(existing.id);
        else showInPane(artifactTabs.open({group, n: null, page: 0}));
      },
      modArtifacts: availableModArtifacts.map(a => {
        const Icon = modIcon(a.icon);

        return {
          id: `${a.modId}:${a.id}`,
          title: a.title,
          modName: a.modName,
          icon: <Icon size={14} />,
        };
      }),
      onOpenModArtifact: id => {
        if (showingNewArtifact) closePage('new-artifact');
        const artifact = availableModArtifacts.find(
          a => `${a.modId}:${a.id}` === id,
        );

        if (artifact) {
          showInPane(
            tabs.modArtifactTabs.open({
              modId: artifact.modId,
              artifactId: artifact.id,
              title: artifact.title,
              icon: artifact.icon,
            }),
          );
        }
      },
      modPanels: openableModPanels.map(p => {
        const Icon = modIcon(p.icon);

        return {
          id: `${p.modId}:${p.id}`,
          title: p.title,
          modName: p.modName,
          icon: <Icon size={14} />,
        };
      }),
      onOpenModPanel: id => {
        if (showingNewArtifact) closePage('new-artifact');
        const panel = openableModPanels.find(p => `${p.modId}:${p.id}` === id);
        if (panel) openModPanel(panel.modId, panel.id);
      },
    };
  };

  /** A pane's tab strip: its tabs, and the chat and the chat's pages in the pane that has them. */
  const paneStrip = (pane: ShownPane, drag: TabDrag | undefined) => {
    const hasChat = pane.tabs.includes(CHAT);
    const paneHasNewArtifact =
      showingNewArtifactInOtherPane && pane.id === newArtifactPane?.id;

    return (
      place && (
        <TabStrip
          items={tabsOf(pane).flatMap(id => stripItems.get(id) ?? [])}
          activeId={
            paneHasNewArtifact || pane.front === CHAT ? null : pane.front
          }
          pages={pagesOf(pane)}
          chat={hasChat}
          focused={
            split
              ? showingNewArtifact && newArtifactInOtherPane && !showingTab
                ? pane.id === newArtifactPane?.id
                : pane.id === panes.focus
              : undefined
          }
          drag={isMobile ? undefined : drag}
          actionsOf={tabActionsOf(pane)}
          newTabMenu={newTabMenuOf(pane)}
          onChat={toChat}
          onSelect={selectTab}
          onNewArtifact={() => newArtifactIn(pane.id)}
          onRename={(id, title) =>
            void shells
              ?.renameTab(place, id, title)
              .catch((err: unknown) => console.error(err))
          }
          onClose={closeStripTab}
        />
      )
    );
  };

  const stripsShown = showingStrip && Boolean(place);
  const focusChat = stripsShown
    ? () => {
        if (activeTabId !== null) chatDirectFocus.current = true;
        panes.focusOn(CHAT);
      }
    : undefined;

  // The chat's box: its pane's, or the whole area while a page covers the thread (Settings, Bots, …).
  const chatBoxStyle = paneBodyStyle(
    (stripsShown && panes.paneOf(CHAT)?.rect) || {x: 0, y: 0, w: 1, h: 1},
  );

  /** Where a tab is drawn: its pane's box, when it's in front there. */
  const slotOf = (id: string): TabSlot => {
    const pane = panes.paneOf(id);
    const coveredByNewArtifact =
      showingNewArtifactInOtherPane && pane?.id === newArtifactPane?.id;

    const front = pane?.front === id;
    const shown = showingThreadArea && front && !coveredByNewArtifact;

    return {
      style: pane && paneBodyStyle(pane.rect),
      front,
      shown,
      // Not while it stands in for the view's tab, which is on its way (a terminal after a reload): taking the
      // keyboard would make this one the tab the thread was left on.
      focused:
        shown &&
        activeTabId === id &&
        !panes.awaiting &&
        panes.refocusing !== id,
    };
  };

  const mainNav = {
    openHub,
    leaveBotPage,
    openThread: openFromPage,
    openBot,
    openSettings,
    openProject,
    closeProject,
    editProject,
    uncover: (kind: 'workspace' | 'usage' | 'hub' | 'rail') =>
      dispatch({type: 'uncover', kind}),
    openPage,
    closePage,
    newThread: listedWorkspace.workspaces.length > 0 ? newThread : undefined,
    placeThread,
    showFiles: () => showFiles(),
    openModPanel,
    showTab: setActiveTabId,
    // The pane as this render has it: by the time a terminal or a browser page is there, the page
    // that opened it has closed, and the pane is asked for nothing more.
    placeNew: (id: string) => {
      if (panes.openingIn) panes.putIn(id, panes.openingIn);
    },
    onAgentCommitAsked: setAgentCommitAsked,
  };

  const mainColumn = (
    <main
      id="main-content"
      onBlur={event => {
        if (event.target === event.currentTarget)
          event.currentTarget.removeAttribute('tabindex');
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* Over every pane, whichever tab is in front: it's about the thread, not the conversation's box. */}
      {isArchived &&
        thread &&
        archivedAt !== null &&
        showingThreadArea &&
        !showingProjectPage &&
        !showSettings &&
        editingProject === undefined &&
        restoreArchivedThread &&
        deleteArchivedThread && (
          <ArchivedThreadBar
            key={thread.id}
            archivedAt={archivedAt}
            retentionDays={settings.archiveRetentionDays}
            formerBranch={thread.formerBranch}
            onRestore={restoreArchivedThread}
            onFork={forkArchivedThread}
            onDelete={deleteArchivedThread}
          />
        )}
      <div
        className="relative min-h-0 min-w-0 flex-1"
        // The strip's height (h-9), which every pane's contents sit below.
        style={
          {'--pane-strip': stripsShown ? '2.25rem' : '0px'} as CSSProperties
        }
      >
        {/* First, so the keyboard reaches each pane's tabs before what the panes show; drawn over it all the same. */}
        {stripsShown && <PaneFrames layout={panes} strip={paneStrip} />}
        {/* The conversation stays laid out under a tool tab, so it comes back exactly where it was. Like the tabs it's
            drawn in its pane's box, so it stays as it is when it moves to another pane. */}
        <div
          ref={chatBox}
          // What its pane shows, like each tab's box (lib/focus).
          data-pane-content={CHAT}
          style={chatBoxStyle}
          className={cn(
            'absolute isolate flex min-h-0 min-w-0 flex-col',
            chatCovered && 'invisible',
          )}
          inert={chatCovered}
          // Pressed or given the keyboard, its pane has the focus.
          onPointerDownCapture={focusChat}
          onFocusCapture={focusChat}
        >
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              ref={setBackdropHost}
              aria-hidden
              className="pointer-events-none absolute inset-0"
            />
            <BackdropHostContext.Provider value={backdropHost}>
              {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- Delegated anchor clicks include keyboard activation; The page itself is not interactive. */}
              <div
                role="region"
                aria-label={
                  mainKind === 'transcript' ? 'Conversation' : 'Page content'
                }
                ref={pageRef}
                onClick={event => {
                  if (mainKind !== 'transcript' || !local) return;
                  const url = transcriptLink(event);
                  if (!url) return;
                  event.preventDefault();
                  openWebLink(url);
                }}
                style={
                  projectsOn && mainKind === 'overview' ? undefined : pageFade
                }
                // Where Vim-style navigation's normal mode puts the keyboard, which only then can be put here: it scrolls
                // from here, and its indicator says so.
                {...TRANSCRIPT_TARGET}
                tabIndex={vimMode ? -1 : undefined}
                className={cn(
                  'min-h-0 flex-1 outline-none',
                  mainKind === 'mod'
                    ? 'overflow-hidden'
                    : 'overflow-x-hidden overflow-y-auto md:[scrollbar-gutter:stable_both-edges]',
                )}
              >
                <MainPage
                  kind={mainKind}
                  scroller={pageEl}
                  workspace={workspace}
                  listedWorkspace={listedWorkspace}
                  settings={settings}
                  setSettings={setSettings}
                  session={session}
                  project={project}
                  placeGroupId={placeGroupId}
                  thread={thread}
                  editingProject={editingProject}
                  projectTab={projectTab}
                  settingsTab={settingsTab}
                  settingsProvider={settingsProvider}
                  settingsSection={settingsSection}
                  settingsSearch={settingsSearch}
                  updatesSource={updatesSource}
                  onSettingsSectionScrolled={() => setSettingsSection(null)}
                  onSettingsProvider={setSettingsProvider}
                  todos={todos}
                  todoProjects={listedWorkspace.workspaces}
                  onStartTaskDraftThread={async (task, targetProjectId) => {
                    const nextPlacement =
                      workspace.local === false ? 'cloud' : placement;

                    const targetDraftKey = newThreadKey(
                      targetProjectId,
                      null,
                      nextPlacement,
                      null,
                      undefined,
                    );

                    setPinnedTask(targetDraftKey, task);
                    dispatch({type: 'to-thread'});
                    await host.newThread(targetProjectId, null, nextPlacement);
                  }}
                  mods={mods}
                  onAskLoopMod={askLoopAboutMod}
                  modPage={
                    activeModRailPage
                      ? {
                          modId: activeModRailPage.modId,
                          pageId: activeModRailPage.id,
                          title: activeModRailPage.title,
                        }
                      : null
                  }
                  modContext={modContext}
                  scratchpad={scratchpad}
                  memory={memory}
                  memoryView={memoryView}
                  onMemoryView={setMemoryView}
                  usage={usage}
                  bots={botsView}
                  botThreads={botThreads}
                  botWaitingMap={botWaitingMap}
                  onSelectBot={openBotFromRail}
                  onNewBot={openNewBotFromRail}
                  onEditBot={openEditBotFromRail}
                  onToggleBotMute={toggleBotMute}
                  onDeleteBot={deleteBot}
                  onRunBotRoutine={runRoutineNow}
                  queued={queued}
                  hub={hubPage}
                  mcpIcons={mcpIcons}
                  place={where}
                  tabs={tabs}
                  artifacts={artifacts}
                  review={{
                    diffs,
                    changes: activeReviewChanges,
                    menu: reviewMenu,
                    git,
                    mode: reviewMode,
                    onMode: setReviewMode,
                    scope: {
                      mode: effectiveChangesScope,
                      onMode: setSavedChangesScope,
                      uncommittedCount: pageChanges.length,
                      branchCount: branchChanges.length,
                      baseLabel: branchLog?.base ?? undefined,
                      basePicker:
                        place && branchLog ? (
                          <CompareBase
                            workspaceId={place.workspaceId}
                            placement={cloudHere ? 'cloud' : 'local'}
                            log={branchLog}
                            value={changesCompareBase}
                            onChange={setChangesCompareBase}
                          />
                        ) : undefined,
                      pr: branchPr,
                      headSha: branchLog?.head ?? null,
                      onPostPrReview:
                        session.threadId && !readOnlyLocal
                          ? input => host.postPrReview(session.threadId!, input)
                          : undefined,
                      onStartThread:
                        !session.threadId && currentProject && !readOnlyLocal
                          ? async () => {
                              const label = branchPr
                                ? `PR #${branchPr.number}: ${branchPr.title}`.slice(
                                    0,
                                    200,
                                  )
                                : branchLog?.branch
                                  ? `Review ${branchLog.branch}`
                                  : 'Code review';

                              const id = await host.createReviewThread(
                                currentProject.id,
                                placeWorktreeId ?? undefined,
                                label,
                              );

                              openReviews.current.set(id, {
                                mode: reviewMode,
                                behind: false,
                              });

                              setSavedChangesScope('branch');
                              openPage({kind: 'changes'});
                              showPanelForReview();
                            }
                          : undefined,
                    },
                  }}
                  threadContext={threadContext}
                  running={transcript.running}
                  resolvingConflicts={resolvingConflicts}
                  opening={opening}
                  hasEarlierEvents={hasEarlierEvents}
                  loadingEarlierEvents={loadingEarlierEvents}
                  onLoadEarlierEvents={loadEarlierEvents}
                  readOnly={readOnlyLocal}
                  transcriptStore={transcriptStore}
                  hasItems={hasItems}
                  keyFix={keyFix}
                  onSwitchModel={() => setModelPickerTick(n => n + 1)}
                  sessionKeyFix={sessionKeyFix}
                  worktreeCard={worktreeCard || undefined}
                  composer={mainKind === 'new-thread' && composer(true)}
                  local={Boolean(local)}
                  send={send}
                  askAgent={askAgent}
                  answer={answer}
                  fork={fork}
                  rewind={rewind}
                  modPanels={openableModPanels}
                  modArtifacts={workspaceModArtifacts.filter(a => {
                    if (a.when === 'git') return workspaceHasGit;
                    if (a.when === 'thread')
                      return scheduleThread !== undefined;

                    return true;
                  })}
                  nav={mainNav}
                />
              </div>
            </BackdropHostContext.Provider>
          </div>

          {!showingProjectPage && project && local && (
            <ComposerDock bot={Boolean(openBotOf)} className="pb-2">
              <WorktreeSetupBanner
                workspaceId={project.id}
                worktreeId={placeWorktreeId ?? null}
                local={Boolean(local)}
              />
            </ComposerDock>
          )}

          {!showingProjectPage && project && session.error && hasItems && (
            <ComposerDock bot={Boolean(openBotOf)} className="pb-10">
              {worktreeCard ||
                (session.errorSource === 'settings' &&
                isAuthError(session.error) ? (
                  <KeyFixContext.Provider value={sessionKeyFix}>
                    <KeyErrorCard text={session.error} offer resends={false} />
                  </KeyFixContext.Provider>
                ) : (
                  <Alert variant="destructive">
                    <CircleAlertIcon />
                    <AlertDescription className="flex min-w-0 items-start gap-3">
                      <span className="min-w-0 flex-1 wrap-anywhere">
                        {session.error}
                      </span>
                      {session.errorSource === 'workspace' && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-ink"
                          onClick={editProject}
                        >
                          Workspace settings
                        </Button>
                      )}
                    </AlertDescription>
                  </Alert>
                ))}
            </ComposerDock>
          )}

          {!showingProjectPage &&
            project &&
            !session.error &&
            !isArchived &&
            (hasItems || opening) &&
            (readOnlyLocal ? (
              <ComposerDock bot={false} className="pb-4 max-md:pb-3">
                <div className="flex items-center gap-2.5 rounded-xl border border-hairline-soft bg-surface-soft/70 px-3.5 py-2.5 text-muted-ink">
                  <LaptopIcon className="size-4 shrink-0 text-muted-soft" />
                  <div className="min-w-0 flex-1">
                    <p className="type-caption font-medium text-ink">
                      Local thread · Read-only on web
                    </p>
                    <p className="type-micro text-muted-soft">
                      Open Boxy on your Mac to continue this conversation.
                    </p>
                  </div>
                </div>
              </ComposerDock>
            ) : (
              composer(true)
            ))}
        </div>

        <ThreadTabDeck
          hasProject={Boolean(project)}
          place={place}
          tabs={tabs}
          artifacts={artifacts}
          modContext={modContext}
          slotOf={slotOf}
          onFocusTab={panes.focusOn}
          // An artifact's panel takes the app's sidebar while its tab is the only thing in view; with the area split
          // it stays in its own pane.
          artifactSidebarHost={
            !isMobile && columnShown && !split ? artifactSidebarHost : null
          }
          gitAt={gitAt}
          gitVersion={git.version + git.indexVersion}
          explorerKey={explorerKey}
          reviewMenu={typeof gitAt === 'string' ? reviewMenu : undefined}
          filePulse={filePulse}
          askingClose={askingClose}
          setAskingClose={setAskingClose}
          chatCovered={chatCovered || showingProjectPage}
          relayedAskCount={countRelayedAsks(
            (botRequests ?? [])
              .filter(r => r.state === 'needs-you')
              .map(r => r.toId),
            openBotOf
              ? (botWaitingMap.get(openBotOf.id)?.delegatedWaiting ?? [])
              : [],
          )}
          hiddenAskIds={hiddenAskIds}
          onDismissAsk={dismissAsk}
          answer={answer}
          onOpenArtifactTab={openArtifactTab}
          onToChat={toChat}
          onCloseTabNow={closeTabNow}
          onRestartToolTab={id =>
            void (
              place &&
              shells
                ?.restartTab(place, id)
                .catch((err: unknown) => console.error(err))
            )
          }
          onFileCreated={path => {
            setFilesAdded(n => n + 1);
            tabs.revealPath(path);
          }}
          onShowFolder={dir => showFiles(dir)}
        />
        {showingNewArtifactInOtherPane && newArtifactPane && (
          <div
            style={paneBodyStyle(newArtifactPane.rect)}
            className="absolute isolate flex min-h-0 min-w-0 flex-col overflow-x-hidden overflow-y-auto bg-surface"
          >
            <NewArtifact
              tabs={tabs}
              project={project}
              artifacts={artifacts}
              session={session}
              place={where}
              local={Boolean(local)}
              modPanels={openableModPanels}
              modArtifacts={workspaceModArtifacts.filter(a => {
                if (a.when === 'git') return workspaceHasGit;
                if (a.when === 'thread') return scheduleThread !== undefined;

                return true;
              })}
              nav={mainNav}
            />
          </div>
        )}
      </div>
    </main>
  );

  // On a phone the threads Overview is a page of its own, as Bots is.
  const hubTitle = showingThreads
    ? 'Threads'
    : hubPage
      ? hubPage.page === 'bot'
        ? hubPage.id
          ? (botsView?.bots.find(b => b.id === hubPage.id)?.name ?? 'Bot')
          : 'New bot'
        : 'Bots'
      : null;

  const totalSpend = (usage.entries ?? []).reduce(
    (sum, e) =>
      sum + (typeof e.cost === 'number' ? e.cost : (e.cost?.total ?? 0)),
    0,
  );

  const usageTotalLabel =
    totalSpend > 0 ? `$${totalSpend.toFixed(totalSpend >= 10 ? 0 : 2)}` : null;

  const shell = (
    // Artifacts show as cards in the transcript and in their own tabs, so the whole shell sees them.
    <ArtifactsContext.Provider value={artifactsContext}>
      <BotsProvider peers={allBotPeers} owners={botOwners} work={botWork}>
        <OpenMcpSettingsContext.Provider value={openMcpSettings}>
          <MentionDirectoryContext.Provider value={mentionDirectory}>
            {/* Quote and Comment on a selection anywhere in the thread; the composer's tray shows what's pending. */}
            <ThreadCommentsContext.Provider value={threadComments}>
              {!isMobile && !isArchived && <QuoteCapture />}
              <AppContextMenu />
            </ThreadCommentsContext.Provider>
            {isMobile ? (
              <div className="flex h-full flex-col overflow-hidden">
                <DesktopDragBar />
                <div className="min-h-0 flex-1 overflow-hidden">
                  <MobileShell
                    workspace={workspace}
                    listedWorkspace={listedWorkspace}
                    threadsByProject={threadsByProject}
                    project={project}
                    thread={thread}
                    place={place}
                    placeLabel={placeStep?.label ?? null}
                    botsView={botsView}
                    botThreads={botThreads}
                    openBotOf={openBotOf}
                    memoryPendingCount={memory.pending.length}
                    usageTotalLabel={usageTotalLabel}
                    showSettings={showSettings && !railNav && !showingThreads}
                    settingsTab={settingsTab}
                    onSettingsTab={selectSettingsTab}
                    railNav={rail ? railNav : null}
                    showingUsage={showingUsage}
                    editingProject={editingProject}
                    projectTab={projectTab}
                    onProjectTab={selectWorkspaceTab}
                    hubTitle={hubTitle}
                    showingChanges={showingChanges}
                    showingConflicts={showingConflicts}
                    showingContext={showingContextPage}
                    showingNewArtifact={showingNewArtifact}
                    onNewThread={newThread}
                    onOpenThread={() => dispatch({type: 'to-thread'})}
                    readOnly={readOnlyLocal}
                    hasGit={workspaceHasGit}
                    onNewProject={() => openProject(null)}
                    onEditProject={openProject}
                    onOpenBot={openBot}
                    onNewBot={() => openHub({page: 'bot', id: null})}
                    onBotSettings={bot => openHub({page: 'bot', id: bot.id})}
                    onOpenMemory={openMemory}
                    onOpenScratchpad={openScratchpad}
                    onOpenSettings={openSettings}
                    onOpenUsage={() =>
                      dispatch({type: 'cover', cover: {kind: 'usage'}})
                    }
                    onOpenPalette={() => palette.current?.open()}
                    onLeaveCovers={() => {
                      dispatch({type: 'leave'});
                      if (showingChanges) closePage('changes');
                      if (showingConflicts) closePage('conflicts');
                      if (showingContextPage) closePage('context');
                      if (showingNewArtifact) closePage('new-artifact');
                    }}
                    onOpenConflicts={openConflicts}
                    onOpenTerminal={target => void openArtifactsAt(target)}
                    onReviewAll={() => openPage({kind: 'changes', all: true})}
                    onOpenContext={() => openPage({kind: 'context'})}
                    artifacts={artifacts}
                    onOpenArtifact={at => setActiveTabId(openArtifactTab(at))}
                    changesCount={readOnlyLocal ? 0 : changes.length}
                    conflictsCount={
                      readOnlyLocal ? 0 : conflicts.active ? conflicts.count : 0
                    }
                    panelAllowed={panelAllowed && !readOnlyLocal}
                    shownPanelTabs={shownPanelTabs}
                    activePanelTab={activePanelTab}
                    onPanelTab={setPanelTab}
                    panels={panelContents}
                    sourceControl={panelContents.changes}
                    toolsSheetOpen={mobileToolsOpen}
                    onToolsSheetOpenChange={setMobileToolsOpen}
                    botPanelAllowed={requestsAllowed && Boolean(openBotOf)}
                    botPanelHeader={botPanelHeader}
                    botPanelBody={botPanelContents[activeBotPanelTab]}
                    botSheetOpen={mobileBotSheetOpen}
                    onBotSheetOpenChange={setMobileBotSheetOpen}
                    mainContent={mainColumn}
                  />
                </div>
              </div>
            ) : (
              <div
                data-sidebar={columnShown ? 'open' : 'hidden'}
                data-resizing={sidebarWidth.resizing || undefined}
                className={cn(
                  'group/app flex h-full flex-col',
                  sidebarWidth.resizing && 'cursor-col-resize select-none',
                )}
                style={
                  {
                    '--sidebar-width': `${sidebarDrawnWidth}px`,
                    '--rail-width': `${railWidth}px`,
                  } as CSSProperties
                }
              >
                <button
                  type="button"
                  className="sr-only focus:fixed focus:top-2 focus:left-1/2 focus:z-50 focus:m-0 focus:h-auto focus:w-auto focus:overflow-visible focus:rounded-md bg-surface focus:px-4 focus:py-2 focus:text-ink focus:[clip:auto] focus:[clip-path:none] [-webkit-app-region:no-drag]"
                  onClick={() => {
                    const main = document.getElementById('main-content');
                    if (!main) return;
                    main.tabIndex = -1;
                    main.focus();
                  }}
                >
                  Skip to main content
                </button>
                <WindowBar
                  updateLabel={updateBadge?.label}
                  onUpdate={() => {
                    if (updateBadge) {
                      telemetry.track('update_button_clicked', {
                        version: updateBadge.version,
                        ...(updateBadge.releasesBehind !== undefined
                          ? {
                              releases_behind: updateBadge.releasesBehind,
                              releases_behind_capped:
                                updateBadge.releasesBehindCapped,
                            }
                          : {}),
                      });
                    }

                    openSettings('updates', {updatesSource: 'navbar'});
                  }}
                  sidebarOpen={columnShown}
                  onToggleSidebar={toggleSidebar}
                  panelOpen={rightOpen}
                  panelDock={panelDrawnDock}
                  voiceActive={voiceControlOn ? voice.active : undefined}
                  onToggleVoice={voiceControlOn ? voice.toggle : undefined}
                  onTogglePanel={
                    panelAllowed
                      ? () => setPanelOpen(open => !open)
                      : requestsAllowed
                        ? () => setRequestsOpen(open => !open)
                        : todoPanelAllowed
                          ? () => todos.setInspectorOpen(open => !open)
                          : modPanelAllowed
                            ? () => mods.setInspectorOpen(open => !open)
                            : undefined
                  }
                >
                  <Titlebar
                    settingsTab={
                      railView.kind === 'settings' ? settingsTab : null
                    }
                    settingsSearching={
                      railView.kind === 'settings' &&
                      settingsSearch.query.trim().length > 0
                    }
                    settingsPage={
                      settingsTab === 'models'
                        ? settings?.credentials.find(
                            c => c.id === settingsProvider,
                          )?.name
                        : undefined
                    }
                    onSettingsTab={selectSettingsTab}
                    todos={showingTodos ? todosLabel : null}
                    bots={showingBots ? 'Overview' : null}
                    threads={showingThreads}
                    memory={showingMemory ? memoryLabel : null}
                    scratchpad={
                      showingScratchpad ? scratchpad.selectedPad.title : null
                    }
                    modPage={
                      activeModRailPage
                        ? {
                            modId: activeModRailPage.modId,
                            modName: activeModRailPage.modName,
                            title: activeModRailPage.title,
                            icon: activeModRailPage.icon,
                            headerActions: activeModRailPage.headerActions,
                          }
                        : null
                    }
                    hub={
                      hubPage &&
                      (() => {
                        const editing =
                          hubPage.page === 'bot' && hubPage.id
                            ? botsView?.bots.find(b => b.id === hubPage.id)
                            : undefined;

                        return {
                          // A bot's settings read Bots / its name / Settings, its name leading back to its chat.
                          page:
                            hubPage.page !== 'bot'
                              ? undefined
                              : hubPage.id
                                ? editing && 'Settings'
                                : 'New bot',
                          bot: editing && {
                            name: editing.name,
                            onOpen: () => openBot(editing),
                          },
                          onSection: () =>
                            column.bots ? openBotsOverview() : leaveBotPage(),
                        };
                      })()
                    }
                    // A bot's conversation names Bots rather than its hidden place.
                    bot={Boolean(openBotOf)}
                    onBotsOverview={openBotsOverview}
                    projectTab={editingProject ? projectTab : null}
                    creatingProject={editingProject === null}
                    overview={overviewOpen && !front}
                    board={boardOpen && !front}
                    projectSettings={editingProject ?? undefined}
                    project={project}
                    place={
                      placeStep && {
                        ...placeStep,
                        onNewThread: () => startThread(undefined, true),
                      }
                    }
                    tabs={
                      place && (
                        <TabPath
                          threadId={thread?.id}
                          threadTitle={(() => {
                            // An untitled thread is stored as 'New thread'; the path reads it as just 'New'.
                            const title = thread?.title;

                            return title && title !== 'New thread'
                              ? title
                              : 'New';
                          })()}
                          covered={chatCovered || threadPages.length > 0}
                          onConversation={toChat}
                          // A bot keeps its one conversation: no new thread beside it, and it can't be archived.
                          onNewThread={openBotOf ? undefined : newThread}
                          boardStages={
                            !boardOn || openBotOf || !project
                              ? undefined
                              : workspaceBoardStages(project.board)
                          }
                          archivable={!openBotOf}
                          archivedAt={archivedAt}
                          // A bot's reminders are its routines, shown with the bot.
                          schedules={
                            openBotOf ? null : {status: thread?.status}
                          }
                          onViewArchived={
                            project
                              ? () => void host.openOverview(project.id)
                              : undefined
                          }
                          onRestore={restoreArchivedThread}
                          onFork={forkArchivedThread}
                          onDelete={deleteArchivedThread}
                          conflicts={
                            conflicts.active && !showingConflicts
                              ? {
                                  count: conflicts.count,
                                  open: () => openConflicts(place),
                                }
                              : null
                          }
                        />
                      )
                    }
                    showingUsage={showingUsage}
                    onNewThread={newThread}
                  />
                </WindowBar>
                {/* Sidebar and page are one card on the floor: rounded on the outside, split only by the sidebar's hairline. Each
        half has the card's edge shadow, clipped off on the side where they meet so the seam doesn't stack three lines. */}
                <div className="flex min-h-0 flex-1 [background:var(--color-floor)]">
                  <AppRail
                    view={railView}
                    projects={listedWorkspace.workspaces}
                    allProjects={workspace.workspaces}
                    threadsByProject={threadsByProject}
                    threadsTruncated={workspace.threadsTruncated}
                    botsNeed={botsRailNeed}
                    todosPending={todos.needsCount}
                    memorySuggestions={memory.pending.length}
                    creatingProject={editingProject === null}
                    onBots={openBotsOverview}
                    onHome={() => {
                      column.openHome();
                      dispatch({type: 'leave'});
                    }}
                    onProject={id => {
                      column.openProject(id);
                      dispatch({type: 'leave'});
                    }}
                    onNewProject={() => openProject(null)}
                    onNewThreadInProject={p => {
                      column.openProject(p.id);
                      dispatch({type: 'leave'});
                      newThread(p.id);
                    }}
                    onOpenProjectOverview={p => {
                      column.openProject(p.id);
                      dispatch({type: 'leave'});
                      void host.openOverview(p.id);
                    }}
                    onOpenWorkspaceBoard={p => {
                      column.openProject(p.id);
                      dispatch({type: 'leave'});
                      void host.openBoard(p.id);
                    }}
                    onEditProject={openProject}
                    // A rail button closes its page when the rail marks it as the page in front.
                    onTodos={() =>
                      railView.kind === 'todos' ? closeRail() : openTodos()
                    }
                    onMemory={() =>
                      railView.kind === 'memory' ? closeRail() : openMemory()
                    }
                    onScratchpad={() =>
                      railView.kind === 'scratchpad'
                        ? closeRail()
                        : openScratchpad()
                    }
                    onSettings={() =>
                      railView.kind === 'settings'
                        ? closeRail()
                        : openSettings()
                    }
                    onAccountSettings={() => openSettings('cloud')}
                    onOpenModRail={openModRail}
                  />
                  {/* Stays mounted so state like scroll position is kept; hidden snaps immediately without animating width,
          avoiding per-frame layout reflows across the main pane and its ResizeObservers. */}
                  <aside
                    aria-label="Sidebar"
                    className="relative mb-2 w-(--sidebar-width) shrink-0 overflow-hidden rounded-l-(--radius-frame) shadow-(--shadow-card-edge) [clip-path:inset(-4px_0_-4px_-4px)] group-data-[sidebar=hidden]/app:hidden"
                    inert={!columnShown}
                  >
                    <SidebarResizeHandle
                      width={sidebarDrawnWidth}
                      onWidth={sidebarWidth.setWidth}
                      onResizing={sidebarWidth.setResizing}
                    />
                    <Sidebar
                      workspace={sidebarWorkspace}
                      section={column.section}
                      currentProjectId={workspace.activeWorkspaceId}
                      onNewThread={newThread}
                      onEditProject={openProject}
                      onOpenCloudSettings={() => openSettings('cloud')}
                      settingsTab={
                        railView.kind === 'settings' ? settingsTab : null
                      }
                      onSettingsTab={selectSettingsTab}
                      settingsSearch={settingsSearch}
                      botsSection={
                        <BotsSection
                          bots={sidebarBots}
                          allBots={botsView?.bots ?? []}
                          threads={botThreads}
                          maxDepth={settings.botTeamMaxDepth}
                          waitingMap={botWaitingMap}
                          activeBotId={pickedBot?.id ?? null}
                          onSelectBot={openBot}
                          onNewBot={draft =>
                            openHub({page: 'bot', id: null, draft})
                          }
                          onBotSettings={bot =>
                            openHub({page: 'bot', id: bot.id})
                          }
                          onToggleBotMute={toggleBotMute}
                          onDeleteBot={deleteBot}
                          onRunBotRoutine={runRoutineNow}
                        />
                      }
                      todosNav={
                        showingTodos ? <TodosNav todos={todos} /> : null
                      }
                      railNav={railNav}
                      onCloseRail={closeRail}
                      projectTab={editingProject ? projectTab : null}
                      workspaceName={editingProject?.name ?? ''}
                      projectIcon={editingProject?.icon}
                      onProjectTab={selectWorkspaceTab}
                      onCloseProject={closeProject}
                      usage={
                        <UsageCard
                          entries={usage.entries}
                          active={showingUsage}
                          // The card toggles: open the page, or fold it back to where the user was.
                          onOpen={() =>
                            dispatch(
                              showingUsage
                                ? {type: 'uncover', kind: 'usage'}
                                : {type: 'cover', cover: {kind: 'usage'}},
                            )
                          }
                        />
                      }
                      onOpenThread={() => {
                        // This also clears a rail cover preserved underneath Usage.
                        dispatch({type: 'leave'});
                      }}
                      threadsOverview={{
                        active: showingThreads,
                        onOpen: openThreadsOverview,
                      }}
                      onOpenConflicts={openConflicts}
                      onOpenPr={target => void openPr(target)}
                      onOpenTerminal={target => void openArtifactsAt(target)}
                      changesView={
                        // The files are in the right panel; the guide's steps or the review's findings take the sidebar.
                        showingChanges &&
                        reviewMode === 'guide' &&
                        reviewState.guide
                          ? {
                              files: (
                                <GuideNav
                                  review={reviewState}
                                  changes={activeReviewChanges}
                                  diffs={diffs}
                                  onSelect={scrollToFile}
                                />
                              ),
                              onClose: () => closePage('changes'),
                            }
                          : null
                      }
                      contextView={
                        showingContextPage
                          ? {
                              turns: threadContext.turns.map((t, i, all) => ({
                                text: threadContext.context?.messages[t.user]
                                  ? textOf(
                                      threadContext.context.messages[t.user]!,
                                    )
                                  : '',
                                window: windowAt(
                                  threadContext.context,
                                  i +
                                    (threadContext.context?.usage.length ?? 0) -
                                    all.length,
                                ),
                                observations: observationsAt(
                                  threadContext.context,
                                  t.user,
                                  all[i + 1]?.user ??
                                    threadContext.context?.messages.length ??
                                    0,
                                ),
                              })),
                              selected: threadContext.selected,
                              onSelect: threadContext.setSelected,
                              onClose: () => closePage('context'),
                            }
                          : null
                      }
                    />
                    {/* An artifact's tab puts its versions and controls here, over the sidebar. */}
                    <div
                      ref={setArtifactSidebarHost}
                      className="absolute inset-0 z-10 empty:hidden"
                    />
                  </aside>

                  {/* The background shorthand also overrides any image layers a theme gives [data-chrome]. With the
          sidebar hidden the page is the whole card, so its left corners round too. */}
                  <div
                    data-chrome="main"
                    // With the panel docked at the bottom, the page and the panel stack instead of sitting side by side.
                    className={cn(
                      'relative mr-2 mb-2 flex min-w-0 flex-1 overflow-hidden rounded-r-(--radius-frame) shadow-(--shadow-card-edge) [clip-path:inset(-4px_-4px_-4px_0)] [background:var(--color-surface)] group-data-[sidebar=hidden]/app:rounded-l-(--radius-frame) group-data-[sidebar=hidden]/app:[clip-path:none]',
                      panelDrawnDock === 'bottom' && 'flex-col',
                    )}
                    {...(canAttach ? drop.handlers : {})}
                  >
                    {canAttach && drop.dragging && (
                      <div className="pointer-events-none absolute inset-0 z-50 flex animate-in items-center justify-center bg-surface-soft/50 duration-150 fade-in-0 supports-backdrop-filter:backdrop-blur-[1.5px]">
                        <div className="flex animate-in items-center gap-2 rounded-full bg-surface py-2 pr-4 pl-3 type-small text-ink shadow-(--shadow-md) ring-1 ring-hairline duration-200 ease-out zoom-in-95 slide-in-from-bottom-1">
                          <PaperclipIcon size={14} className="text-muted-ink" />
                          Drop to attach
                        </div>
                      </div>
                    )}

                    {mainColumn}
                    {requestsOpen && requestsAllowed && openBotOf && (
                      <RightPanel
                        tab={activeBotPanelTab}
                        shown={shownBotPanelTabs}
                        dock={panelDrawnDock}
                        size={panelSize}
                        header={botPanelHeader}
                        panels={{
                          ...botPanelContents,
                          requests: (
                            <div className="flex min-h-0 flex-1 flex-col pt-3">
                              {botPanelContents.requests}
                            </div>
                          ),
                          folders: (
                            <div className="flex min-h-0 flex-1 flex-col pt-3">
                              {botPanelContents.folders}
                            </div>
                          ),
                        }}
                      />
                    )}
                    {todos.inspectorOpen &&
                      todoPanelAllowed &&
                      selectedTodo && (
                        <PanelAside
                          dock={panelDrawnDock}
                          size={
                            panelDrawnDock === 'bottom'
                              ? panelSize
                              : {...panelSize, width: todoPanelDrawnWidth}
                          }
                        >
                          <TodoRightSidebar
                            task={selectedTodo}
                            capabilities={selectedTodo.capabilities}
                            projects={listedWorkspace.workspaces}
                            onUpdate={async patch => {
                              await todos.update({
                                id: selectedTodo.id,
                                ...patch,
                              });
                            }}
                            onDelete={async () => {
                              await todos.remove(selectedTodo.id);
                              todos.selectTask(null, false);
                            }}
                            onRunInLoop={async workspaceId => {
                              const nextPlacement =
                                workspace.local === false ? 'cloud' : placement;

                              const targetDraftKey = newThreadKey(
                                workspaceId,
                                null,
                                nextPlacement,
                                null,
                                undefined,
                              );

                              setPinnedTask(targetDraftKey, selectedTodo);
                              dispatch({type: 'to-thread'});
                              await host.newThread(
                                workspaceId,
                                null,
                                nextPlacement,
                              );
                            }}
                            onMoveThread={async workspaceId => {
                              await todos.moveThread(
                                selectedTodo.id,
                                workspaceId,
                              );
                            }}
                            onOpenThread={openFromPage}
                          />
                        </PanelAside>
                      )}
                    {mods.inspectorOpen && modPanelAllowed && selectedMod && (
                      <PanelAside
                        dock={panelDrawnDock}
                        size={
                          panelDrawnDock === 'bottom'
                            ? panelSize
                            : {...panelSize, width: modPanelDrawnWidth}
                        }
                      >
                        <ModRightSidebar
                          mod={selectedMod}
                          groups={mods.view?.groups ?? []}
                          workspaces={mods.view?.workspaces ?? []}
                          paused={mods.view?.paused ?? false}
                          onToggle={enabled =>
                            mods.setEnabled(selectedMod.id, enabled)
                          }
                          onChangeWorkspaces={workspaceIds =>
                            mods.setWorkspaces(selectedMod.id, workspaceIds)
                          }
                          onRetry={() => mods.retry(selectedMod.id)}
                          onApprove={() => mods.approve(selectedMod.id, true)}
                          onChangeGroup={groupId =>
                            mods.setGroup(selectedMod.id, groupId)
                          }
                          onSaveSecrets={secrets =>
                            mods.setSecrets(selectedMod.id, secrets)
                          }
                          onSaveSettings={(nextSettings, workspaceId) =>
                            mods.setSettings(
                              selectedMod.id,
                              nextSettings,
                              workspaceId,
                            )
                          }
                          onOpenFolder={() => mods.openFolder(selectedMod.id)}
                          onExport={async () => {
                            const res = await mods.exportMods(
                              [selectedMod.id],
                              false,
                            );

                            return res.ok
                              ? {ok: true as const}
                              : {ok: false as const, error: res.error};
                          }}
                          onRemove={async () => {
                            await mods.remove(selectedMod.id);
                            mods.selectMod(null, false);
                          }}
                          onAskLoop={askLoopAboutMod}
                        />
                      </PanelAside>
                    )}
                    {panelOpen && panelAllowed && (
                      <RightPanel
                        tab={activePanelTab}
                        shown={shownPanelTabs}
                        dock={panelDrawnDock}
                        size={panelSize}
                        header={rightPanelHeader}
                        tabs={rightPanelTabs}
                        panels={panelContents}
                      />
                    )}
                  </div>
                </div>
              </div>
            )}
            <CommandPalette
              ref={palette}
              commands={paletteCommands}
              search={
                workspace.threadsTruncated
                  ? async q => {
                      const localIds = workspace.threads.map(t => t.id);
                      const found = await host.searchThreads(q, {
                        limit: 50,
                        excludeIds: localIds,
                      });

                      const names = paletteNames(workspace.workspaces);

                      return found.map(t =>
                        threadSearchCommand(t, {
                          ...names,
                          openThread: id => {
                            toThread();
                            void host.openThread(id);
                          },
                        }),
                      );
                    }
                  : undefined
              }
            />
            <ModPromptDialog request={modPrompt} onRespond={respondModPrompt} />
            {vimMode && <VimIndicator />}
            {voiceControlOn && (
              <VoiceHud
                voice={voice}
                bridge={voiceBridge}
                snapshot={getVoiceSnapshot()}
                onOpenModelsSettings={() => openSettings('models')}
              />
            )}
            <QuickOpen
              open={quickOpen && canQuickOpen}
              onOpenChange={setQuickOpen}
              recent={fileTabs.tabs.flatMap(t => (t.pick ? [] : [t.path]))}
              projects={listedWorkspace.workspaces}
              currentProjectId={project?.id ?? null}
              onSwitchProject={id => {
                if (botProjectIds.has(id)) return;
                toThread();
                void host
                  .newThread(id)
                  .catch((err: unknown) => console.error(err));
              }}
              places={
                project && !botProjectIds.has(project.id)
                  ? quickOpenPlaces(
                      project.worktrees,
                      checkoutGit?.git ? checkoutGit.branch : null,
                    )
                  : []
              }
              currentWorktreeId={placeWorktreeId}
              onSwitchPlace={worktreeId => {
                if (!project || botProjectIds.has(project.id)) return;
                toThread();
                void returnToPlace(workspace.threads, {
                  workspaceId: project.id,
                  worktreeId,
                  placement: 'local',
                }).catch((err: unknown) => console.error(err));
              }}
              onOpen={path => {
                toThread();
                setActiveTabId(openProjectFile(path));
              }}
            />
            {!local && <WebFindBar view={findView} />}
            <ExportDialog />
            <ImportDialog projects={workspace.workspaces} settings={settings} />
            <UnexpectedSignOutDialog />
          </MentionDirectoryContext.Provider>
        </OpenMcpSettingsContext.Provider>
      </BotsProvider>
    </ArtifactsContext.Provider>
  );

  return (
    <ModUiContext.Provider value={modUiValue}>
      <WebLinkContext.Provider value={openWebLink}>
        <McpIconsContext.Provider value={mcpIcons}>
          <Navigation params={navigation} historyRef={navHistoryRef}>
            <PaneDragProvider enabled={stripsShown && !isMobile}>
              {shell}
            </PaneDragProvider>
          </Navigation>
        </McpIconsContext.Provider>
      </WebLinkContext.Provider>
    </ModUiContext.Provider>
  );
}
