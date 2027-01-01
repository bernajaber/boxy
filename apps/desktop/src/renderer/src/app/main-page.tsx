import type {MessageIntent} from '@n8n-werk/protocol';
import {RESUME_MESSAGE} from '@n8n-werk/protocol/constants';
import type {
  Bot,
  BotInput,
  BotRoutine,
  BotsView,
} from '@n8n-werk/protocol/host-api/bots';
import type {UpdateInstallSource} from '@n8n-werk/protocol/host-api/ipc';
import type {
  ModArtifactContribution,
  ModPanelContribution,
} from '@n8n-werk/protocol/host-api/mods';
import type {TodoItem} from '@n8n-werk/protocol/host-api/todos';
import type {
  AppSettings,
  Workspace,
  QueuedMessage,
  SessionInfo,
  ThreadSummary,
  AppState,
} from '@n8n-werk/protocol/host-api/types';
import {
  type ComponentProps,
  type ReactNode,
  useLayoutEffect,
  useState,
} from 'react';

import {type Artifacts, versionAt} from '@/features/artifacts';
import {BotHeader, BotHello} from '@/features/bots/bot-hello';
import {botLook} from '@/features/bots/bot-look';
import {collectBotProjectIds} from '@/features/bots/bot-project-ids';
import type {BotWaitingSummary} from '@/features/bots/bot-tree';
import {BotsOverviewPage} from '@/features/bots/bots-overview-page';
import {routineBusyReason, runRoutineNow} from '@/features/bots/run-routine';
import {browserTitle} from '@/features/browser/browser-tabs';
import {ChangesPage, type ReviewMode} from '@/features/changes';
import type {ReviewMenuProps} from '@/features/changes/changes-page';
import {ConflictsPage} from '@/features/conflicts';
import {ContextPage, type useThreadContext} from '@/features/context-meter';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  CloudSetup,
  InlineModelConnect,
  NewThread,
  StartError,
  Welcome,
} from '@/features/home';
import {HubPages, type HubView} from '@/features/hub';
import {McpIconsContext} from '@/features/mcp';
import {MemoryPage, type MemoryView, type useMemory} from '@/features/memory';
import {modIcon, ModSlotRenderer, type ModsState} from '@/features/mods';
import {ScratchpadPage, type ScratchpadState} from '@/features/scratchpad';
import {
  SettingsPage,
  type SettingsSearchState,
  type SettingsTabId,
} from '@/features/settings';
import {canNewWorktree, requestNewWorktree} from '@/features/sidebar';
import {NewArtifactPage, type OpenTabChoice} from '@/features/tabs';
import {ImportedBanner} from '@/features/thread-bundle';
import {StartedByThread} from '@/features/threads/started-by-thread';
import {ThreadsProvider} from '@/features/threads/threads-provider';
import {TodosPage, type TodosState} from '@/features/todos';
import type {Answer} from '@/features/transcript';
import {KeyErrorCard} from '@/features/transcript/key-error-card';
import {type KeyFix, KeyFixContext} from '@/features/transcript/key-fix';
import {StartedThreadsWaiting} from '@/features/transcript/started-waiting';
import {isAuthError} from '@/features/transcript/transcript-reducer';
import {UsagePage, type useUsage} from '@/features/usage';
import {GroupPage} from '@/features/workspace-groups/page';
import {useGroupPage} from '@/features/workspace-groups/state';
import {
  AllThreadsOverview,
  OverviewPage,
  ProjectPage,
  type ProjectTabId,
} from '@/features/workspaces';
import {deferred} from '@/lib/deferred';
import {host} from '@/lib/host';
import {resolveConflictsRequest} from '@/lib/places';
import {telemetry} from '@/lib/telemetry';

import {LiveTranscriptView} from './live-transcript-view';
import type {TranscriptStore} from './transcript-store';
import type {usePlace} from './use-place';
import type {ThreadTabs} from './use-thread-tabs';
import type {Cover, ThreadPage} from './use-view';

const BoardPage = deferred(() =>
  import('@/features/board/board-page').then(m => m.BoardPage),
);

/** What the page under the window bar shows, from the view and what the open thread has. */
export type MainPageKind =
  | 'bots'
  | 'todos'
  | 'memory'
  | 'scratchpad'
  | 'mod'
  | 'settings'
  | 'usage'
  | 'hub'
  | 'conflicts'
  | 'new-artifact'
  | 'changes'
  | 'context'
  | 'project'
  | 'overview'
  | 'threads'
  | 'board'
  | 'welcome'
  | 'start-error'
  | 'cloud-setup'
  | 'new-thread'
  | 'transcript';

/** What the model is told when the user continues a turn that filled the context window. */
const CONDENSE_MESSAGE =
  'Your previous turn stopped because the conversation outgrew the context window. Continue the task from where you left off, keeping what you read focused (fs.search, fs.read with offset and limit inside run_script, no large outputs).';

/** What the model is told when the user continues a turn they stopped; the transcript shows a divider instead. */
const CONTINUE_MESSAGE =
  'I stopped your previous turn and now want you to carry on with it. Pick up exactly where you stopped, without repeating or summarizing what you already did: if you were mid-sentence, continue from the next word. Calls that were cut off say so in their results: check the current state of anything that was in progress before redoing it.';

/** What the model is told when the user continues a turn that failed in the model call; the card above shows it continued. */
const RETRY_MESSAGE =
  'Your previous turn failed partway because of an error calling the model, not because of anything you did. Continue the task from where you left off. Calls that were cut off say so in their results: check the current state of anything that was in progress before redoing it.';

type Send = (
  text: string,
  files: [],
  intent?: MessageIntent,
  /** The thread it's for, when another may have been opened since it was asked for. */
  threadId?: string | null,
) => Promise<unknown>;

interface Props {
  kind: MainPageKind;
  /** The element the page scrolls in, shared by every kind. */
  scroller: HTMLElement | null;
  workspace: AppState;
  /** The workspace as its lists show it: bots' places and conversations, which live under Bots, left out. */
  listedWorkspace: AppState;
  settings: AppSettings;
  setSettings(settings: AppSettings): void;
  session: SessionInfo;
  project: Workspace | undefined;
  thread: ThreadSummary | undefined;
  /** The project page's project: null while creating one. */
  editingProject: Workspace | null | undefined;
  projectTab: ProjectTabId;
  settingsTab: SettingsTabId;
  settingsProvider: string | null;
  settingsSection: string | null;
  settingsSearch?: SettingsSearchState;
  updatesSource?: UpdateInstallSource;
  onSettingsSectionScrolled(): void;
  onSettingsProvider(id: string | null): void;
  todos: TodosState;
  todoProjects: Workspace[];
  onStartTaskDraftThread(task: TodoItem, workspaceId: string): Promise<void>;
  mods: ModsState;
  onAskLoopMod(prompt: string): void;
  modPage?: {modId: string; pageId: string; title: string} | null;
  /** The mod panels that can be opened now. */
  modPanels: readonly ModPanelContribution[];
  modArtifacts?: readonly ModArtifactContribution[];
  modContext?: {
    threadId?: string;
    workspaceId?: string;
    workspacePath?: string;
    branch?: string;
  };
  memory: ReturnType<typeof useMemory>;
  memoryView: MemoryView;
  onMemoryView(view: MemoryView): void;
  scratchpad: ScratchpadState;
  usage: ReturnType<typeof useUsage>;
  bots: BotsView | null;
  botThreads: readonly ThreadSummary[];
  botWaitingMap: ReadonlyMap<string, BotWaitingSummary>;
  onSelectBot: (bot: Bot) => void;
  onNewBot: (draft?: BotInput) => void;
  onEditBot: (bot: Bot) => void;
  onToggleBotMute: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
  /** Messages the open thread's running turn hasn't taken yet. */
  queued: QueuedMessage[];
  hub: HubView | null;
  mcpIcons: Record<string, string>;
  place: ReturnType<typeof usePlace>;
  tabs: ThreadTabs;
  artifacts: Artifacts;
  review: {
    diffs: ComponentProps<typeof ChangesPage>['diffs'];
    changes: ComponentProps<typeof ChangesPage>['changes'];
    menu: ReviewMenuProps;
    git: ComponentProps<typeof ChangesPage>['git'];
    mode: ReviewMode;
    onMode(mode: ReviewMode): void;
    scope?: ComponentProps<typeof ChangesPage>['scope'];
  };
  threadContext: ReturnType<typeof useThreadContext>;
  running: boolean;
  resolvingConflicts?: boolean;
  /** True while an uncached thread's events are still arriving from the host. */
  opening?: boolean;
  /** True when the host only sent the latest tail of a huge thread. */
  hasEarlierEvents?: boolean;
  /** True while an earlier page of events is being fetched. */
  loadingEarlierEvents?: boolean;
  /** Loads the next earlier page of events for the open thread. */
  onLoadEarlierEvents?: () => void | Promise<boolean>;
  /** True for a synced local thread viewed on a cloud-only host (no edits or sends). */
  readOnly?: boolean;
  transcriptStore: TranscriptStore;
  hasItems: boolean;
  /** The key fix for an error that stopped the session: saving the key only fixes the session. */
  sessionKeyFix: KeyFix | undefined;
  /** The way out for a thread whose worktree can't be used, e.g. its folder was deleted. */
  worktreeCard?: ReactNode;
  keyFix: KeyFix | undefined;
  onSwitchModel?: () => void;
  composer: ReactNode;
  local: boolean;
  send: Send;
  askAgent: (text: string, intent?: MessageIntent) => Promise<void>;
  answer: Answer;
  /** The named project the open place is in; absent in none. */
  placeGroupId?: string;
  fork(turns: number): Promise<unknown>;
  rewind(turns: number, text: string): Promise<unknown>;
  nav: {
    openHub(hub: HubView): void;
    /** Leaves a Bots page for a bot's conversation, never the one `gone` names (just deleted). */
    leaveBotPage(gone?: string): void;
    /** Opens a thread from a page over the thread view, e.g. Bots. */
    openThread(id: string): void;
    openBot(bot: Bot): void;
    openSettings(tab?: SettingsTabId): void;
    openProject(project: Workspace | null): void;
    closeProject(): void;
    editProject(): void;
    uncover(kind: Cover['kind']): void;
    openPage(page: ThreadPage): void;
    closePage(kind: ThreadPage['kind']): void;
    /** Starts a new thread where the open one works; absent without a project. */
    newThread?: () => void;
    /** Changes where the blank thread on screen starts: a worktree, or the main checkout for null. Returns false when it can't. `fresh` is for a new worktree of its own. */
    placeThread(worktreeId: string | null, fresh?: boolean): boolean;
    showFiles(): void;
    /** Opens a mod's panel beside the conversation. */
    openModPanel(modId: string, panelId: string): void;
    /** Brings a tab to the front without making it the one Ctrl+` returns to. */
    showTab(id: string): void;
    /** Puts a tab the new-artefact page just opened in the pane whose + opened the page. */
    placeNew(id: string): void;
    /** An agent commit was asked for from the review page, in this thread. */
    onAgentCommitAsked(threadId: string): void;
  };
}

/** The page in the main card: a page over the thread, one of the thread's pages, or the conversation itself. */
export function MainPage(props: Props): ReactNode {
  const {kind, workspace, settings, setSettings, session, nav, project} = props;
  const projectsOn = useFeatureFlag('projects');
  const rawGroupPage = useGroupPage(project?.id);
  const groupPage = projectsOn ? rawGroupPage : null;
  const error = session.error;
  const {scroller} = props;

  // Every kind scrolls in the same element, so a page opened over the transcript would start wherever the transcript
  // was scrolled to. Each page, and the same page in another thread, starts at its top; the transcript puts itself
  // at its end.
  useLayoutEffect(() => {
    if (scroller && kind !== 'transcript') scroller.scrollTo({top: 0});
  }, [scroller, kind, session.threadId]);

  const save = async (update: Parameters<typeof host.updateSettings>[0]) => {
    setSettings(await host.updateSettings(update));
  };

  // Saving a key adds models before it's checked, which would swap the connect screen for the composer mid-check;
  // once a connection starts, the screen stays until one works.
  const [holdConnect, setHoldConnect] = useState(false);
  const modelConnect = (
    <InlineModelConnect
      settings={settings}
      onSettings={setSettings}
      onOpenSettings={() => nav.openSettings('models')}
      onStart={() => setHoldConnect(true)}
      onConnected={() => setHoldConnect(false)}
    />
  );

  if (holdConnect && (kind === 'new-thread' || kind === 'start-error'))
    return modelConnect;

  switch (kind) {
    case 'todos':
      return (
        <McpIconsContext.Provider value={props.mcpIcons}>
          <TodosPage
            todos={props.todos}
            projects={props.todoProjects}
            defaultProjectId={
              props.project?.id ?? props.todoProjects[0]?.id ?? null
            }
            onStartDraftThread={props.onStartTaskDraftThread}
            onOpenThread={nav.openThread}
            onOpenMcpSettings={() => nav.openSettings('mcp')}
          />
        </McpIconsContext.Provider>
      );

    case 'bots':
      return (
        <BotsOverviewPage
          botsView={props.bots}
          threads={props.botThreads}
          maxDepth={settings.botTeamMaxDepth}
          waitingMap={props.botWaitingMap}
          onSelectBot={props.onSelectBot}
          onNewBot={props.onNewBot}
          onEditBot={props.onEditBot}
          onToggleBotMute={props.onToggleBotMute}
          onDeleteBot={props.onDeleteBot}
          onRunBotRoutine={props.onRunBotRoutine}
        />
      );

    case 'memory':
      return (
        <MemoryPage
          data={props.memory}
          view={props.memoryView}
          threads={workspace.threads}
          settings={settings}
          onSave={save}
          onOpenThread={nav.openThread}
        />
      );

    case 'scratchpad':
      return (
        <ScratchpadPage
          key={props.scratchpad.selectedPad.id}
          data={props.scratchpad}
        />
      );

    case 'mod':
      return props.modPage ? (
        <ModSlotRenderer
          key={`${props.modPage.modId}:${props.modPage.pageId}`}
          modId={props.modPage.modId}
          kind="rail"
          slotId={props.modPage.pageId}
          title={props.modPage.title}
          context={props.modContext}
        />
      ) : null;

    case 'settings':
      return (
        <SettingsPage
          settings={settings}
          tab={props.settingsTab}
          provider={props.settingsProvider}
          section={props.settingsSection}
          updatesSource={props.updatesSource}
          onSectionScrolled={props.onSettingsSectionScrolled}
          onProvider={props.onSettingsProvider}
          onClose={() => nav.uncover('rail')}
          onSave={save}
          mods={props.mods}
          onAskLoopMod={props.onAskLoopMod}
          search={props.settingsSearch}
          onCredentials={{
            add: async input =>
              void setSettings(await host.addCredential(input)),
            update: async (id, update) =>
              void setSettings(await host.updateCredential(id, update)),
            remove: async id =>
              void setSettings(await host.removeCredential(id)),
            test: async id => void setSettings(await host.testCredential(id)),
            signInSubscription: async (provider, credentialId) => {
              setSettings(
                await host.signInSubscription(provider, credentialId),
              );
            },
            cancelSignIn: async provider => {
              await host.cancelSubscriptionSignIn(provider);
            },
            applySettings: next => setSettings(next),
          }}
          onModels={{
            add: async inputs => void setSettings(await host.addModels(inputs)),
            update: async (id, update) =>
              void setSettings(await host.updateModel(id, update)),
            remove: async id => void setSettings(await host.removeModel(id)),
          }}
        />
      );

    case 'usage':
      return (
        <UsagePage
          entries={props.usage.entries}
          hourlyEntries={props.usage.hourlyEntries}
          error={props.usage.error}
          hourlyError={props.usage.hourlyError}
          workspace={workspace}
          bots={props.bots?.bots ?? []}
          settings={settings}
          onClose={() => nav.uncover('usage')}
          onOpenThread={nav.openThread}
        />
      );

    case 'hub':
      return (
        props.hub && (
          <McpIconsContext.Provider value={props.mcpIcons}>
            <HubPages
              hub={props.hub}
              onLeave={nav.leaveBotPage}
              bots={props.bots}
              threads={workspace.threads}
              onOpenBot={nav.openBot}
            />
          </McpIconsContext.Provider>
        )
      );

    case 'conflicts':
      return (
        <ConflictsPage
          conflicts={props.place.conflicts}
          running={props.running}
          resolving={props.resolvingConflicts}
          otherThread={props.place.activeOtherThread}
          onOpenOtherThread={nav.openThread}
          onAskAgent={() => {
            telemetry.track('conflict_resolved', {resolution: 'agent'});
            const checkouts = props.place.conflicts.state?.checkouts ?? [];
            const paths = checkouts.flatMap(c => c.files.map(f => f.path));
            const operation =
              checkouts.find(c => c.operation)?.operation ?? undefined;

            const req = resolveConflictsRequest(paths, operation);
            void props.askAgent(req.text, req.intent);
            nav.closePage('conflicts');
          }}
          onClose={() => nav.closePage('conflicts')}
        />
      );

    case 'new-artifact':
      return <NewArtifact {...props} />;

    case 'changes': {
      const {review} = props;

      return (
        <ChangesPage
          diffs={review.diffs}
          changes={review.changes}
          {...review.menu}
          mode={review.mode}
          onMode={review.onMode}
          git={review.git}
          scope={review.scope}
          onCommitted={() => nav.closePage('changes')}
          onAskAgent={({text, intent}) => {
            // Staging comes first, so another thread may be open by the time the request goes: it's this one's.
            const threadId = props.session.threadId;
            void props.askAgent(text, intent);
            if (intent?.kind === 'commit' && threadId)
              nav.onAgentCommitAsked(threadId);
            nav.closePage('changes');
          }}
        />
      );
    }

    case 'context': {
      const {threadContext} = props;

      return (
        <ContextPage
          context={threadContext.context}
          error={threadContext.error}
          turn={threadContext.turns[threadContext.selected]}
          usageIndex={
            // Usage is recorded per started turn; align from the end in case early turns predate it.
            threadContext.selected +
            ((threadContext.context?.usage.length ?? 0) -
              threadContext.turns.length)
          }
          transcriptItems={props.transcriptStore.get().items}
        />
      );
    }

    case 'project': {
      const {editingProject} = props;

      return (
        <ProjectPage
          key={editingProject?.id ?? 'new'}
          project={editingProject ?? undefined}
          tab={props.projectTab}
          onClose={nav.closeProject}
        />
      );
    }

    case 'overview':
      if (project && groupPage)
        return (
          <GroupPage
            todos={props.todos}
            key={project.id}
            project={project}
            workspace={workspace}
            create={groupPage.create}
          />
        );

      return (
        project && (
          <OverviewPage
            key={project.id}
            project={project}
            onEditProject={() => nav.openProject(project)}
            onOpenThread={nav.openThread}
            // Runs of the old automations are listed with the bot that took each over.
            threads={workspace.threads.filter(
              t =>
                t.workspaceId === project.id &&
                !t.automationId &&
                !t.reviewOf &&
                !t.privateTo,
            )}
          />
        )
      );

    case 'threads':
      return (
        <AllThreadsOverview
          onOpenThread={nav.openThread}
          truncated={Boolean(props.listedWorkspace.threadsTruncated)}
          projects={props.listedWorkspace.workspaces}
          newThreadIn={props.listedWorkspace.workspaces.find(
            p => p.id === project?.id,
          )}
          // As Recent lists them: a review, a bot's own thread and an old automation's run each open from elsewhere.
          threads={props.listedWorkspace.threads.filter(
            t => !t.automationId && !t.reviewOf && !t.privateTo,
          )}
        />
      );

    case 'board':
      return (
        project && (
          <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
            <BoardPage
              key={project.id}
              project={project}
              threads={workspace.threads.filter(
                t =>
                  t.workspaceId === project.id &&
                  !t.automationId &&
                  !t.reviewOf &&
                  !t.privateTo,
              )}
              allThreads={workspace.threads.filter(
                t => !t.automationId && !t.reviewOf && !t.privateTo,
              )}
              runningThreadIds={
                new Set(
                  workspace.threads
                    .filter(t => t.status === 'running')
                    .map(t => t.id),
                )
              }
              onOpenModelSettings={() => nav.openSettings('models')}
              onOpenThread={id => void host.openThread(id)}
            />
          </div>
        )
      );

    case 'welcome':
      return (
        <Welcome
          onCreateProject={() => nav.openProject(null)}
          onCreateBot={draft => nav.openHub({page: 'bot', id: null, draft})}
        />
      );

    case 'start-error':
      if (
        error &&
        session.errorSource === 'settings' &&
        !props.worktreeCard &&
        (settings.models.length === 0 || /no models are enabled/i.test(error))
      ) {
        return modelConnect;
      }

      return (
        error && (
          <StartError
            error={error}
            source={session.errorSource}
            standalone={Boolean(props.worktreeCard)}
            card={
              props.worktreeCard ??
              (session.errorSource === 'settings' && isAuthError(error) ? (
                <KeyFixContext.Provider value={props.sessionKeyFix}>
                  <KeyErrorCard text={error} offer resends={false} />
                </KeyFixContext.Provider>
              ) : undefined)
            }
            onOpenSettings={() =>
              nav.openSettings(
                session.errorSource === 'cloud' ? 'cloud' : 'models',
              )
            }
            onEditProject={nav.editProject}
            onRetry={
              session.threadId
                ? () => {
                    void host.openThread(session.threadId!).catch(() => {});
                  }
                : undefined
            }
            onNewThread={nav.newThread}
          />
        )
      );

    case 'cloud-setup':
      return (
        project && (
          <CloudSetup
            key={project.id}
            project={project}
            connected={workspace.placements.includes('cloud')}
            onOpenSettings={() => nav.openSettings('cloud')}
          />
        )
      );

    case 'new-thread': {
      if (!project) return null;
      const {worktreeId, placement} = props.place;
      const bot = props.bots?.bots.find(b => b.workspaceId === project.id);

      // A bot's place has its one conversation, so an empty one greets you as the bot instead of offering projects.
      if (bot)
        return (
          <BotHello
            bot={bot}
            waiting={
              <ThreadsProvider
                threads={workspace.threads}
                projects={workspace.workspaces}
                shown={null}
              >
                <StartedThreadsWaiting
                  sources={props.botWaitingMap.get(bot.id)?.delegatedWaiting}
                />
              </ThreadsProvider>
            }
            composer={props.composer}
            onSettings={() => nav.openHub({page: 'bot', id: bot.id})}
            onRunRoutine={r =>
              void host
                .runBotRoutine(bot.id, r.id)
                .catch((err: unknown) => console.error(err))
            }
          />
        );

      const botProjectIds = collectBotProjectIds(
        props.bots,
        workspace.workspaces,
      );

      return (
        <McpIconsContext.Provider value={props.mcpIcons}>
          <NewThread
            project={project}
            projects={workspace.workspaces.filter(
              p => !botProjectIds.has(p.id),
            )}
            onProject={id => {
              if (id !== project.id && !botProjectIds.has(id)) {
                void host
                  .newThread(id)
                  .catch((err: unknown) => console.error(err));
              }
            }}
            onNewProject={() => nav.openProject(null)}
            worktreeId={worktreeId}
            placement={placement}
            // Also for a project's thread still empty, like the one a new project starts with.
            groupName={
              project.groups?.find(
                g =>
                  g.id ===
                  (props.thread && !props.thread.worktreeId
                    ? props.thread.workspaceGroupId
                    : workspace.activeDraftGroupId),
              )?.name
            }
            groupId={props.placeGroupId}
            onPlace={(id, fresh) =>
              botProjectIds.has(project.id) ? false : nav.placeThread(id, fresh)
            }
            onNewWorktree={
              canNewWorktree(project.id)
                ? () => requestNewWorktree(project.id)
                : undefined
            }
            composer={props.composer}
            // Only the place the new thread starts in: its worktree, or the main checkout here or in the cloud.
            threads={workspace.threads.filter(t =>
              worktreeId
                ? t.worktreeId === worktreeId
                : !t.worktreeId && (t.placement ?? 'local') === placement,
            )}
            onOpenThread={id => void host.openThread(id)}
            onOpenMcpSettings={() => nav.openSettings('mcp')}
          />
        </McpIconsContext.Provider>
      );
    }

    case 'transcript':
      return <Transcript {...props} />;
  }
}

export function NewArtifact({
  tabs,
  project,
  artifacts,
  session,
  place,
  local,
  nav,
  modPanels,
  modArtifacts = [],
}: Pick<
  Props,
  | 'tabs'
  | 'project'
  | 'artifacts'
  | 'session'
  | 'place'
  | 'local'
  | 'nav'
  | 'modPanels'
  | 'modArtifacts'
>) {
  const threadId = session.threadId ?? null;
  const {artifactTabs, fileTabs, commandTabs, browserTabs, toolTabs} = tabs;
  const showTab = nav.showTab;

  /** Brings a tab this page just opened to the front, in the pane whose + opened the page. */
  const showNew = (id: string) => {
    nav.placeNew(id);
    showTab(id);
  };

  // Every tab open in the thread, as the tab strip lists them; artifacts are listed below, open or not.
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

  // Leaves the page for what it opened.
  const leaving =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) => {
      nav.closePage('new-artifact');
      fn(...args);
    };

  const hasShell = Boolean(local || place.placement === 'cloud');
  const folders =
    project?.sources
      .filter(a => a.kind === 'folder' || place.placement === 'cloud')
      .map(a => a.name) ?? [];

  return (
    <NewArtifactPage
      openTabs={openTabs}
      onOpenTab={leaving(showNew)}
      onNewThread={nav.newThread && leaving(nav.newThread)}
      folders={folders}
      artifacts={[...artifacts.byGroup.values()].map(a => {
        const v = versionAt(a, null);

        return {
          group: a.group,
          title: v.title,
          kind: v.kind,
          versions: a.versions.length,
        };
      })}
      onNewTerminal={
        hasShell
          ? leaving(
              (i?: number) =>
                void tabs.openTerminalTab(i).then(id => id && nav.placeNew(id)),
            )
          : undefined
      }
      onNewBrowser={
        local && threadId
          ? leaving(
              () =>
                void browserTabs
                  .open()
                  .then(id => id && showNew(id))
                  .catch((err: unknown) => console.error(err)),
            )
          : undefined
      }
      // Files open on a new thread's page too, and go with the thread when it starts.
      onOpenExplorer={leaving(() => {
        // A tab that says to pick a file opens in front; the file picked takes its place.
        showNew(fileTabs.openPicker());
        nav.showFiles();
      })}
      onOpenArtifact={leaving((group: string) => {
        // An open tab comes to the front as it was; otherwise it opens on the newest version.
        const open = artifactTabs.tabs.find(t => t.group === group);
        if (open) showTab(open.id);
        else showNew(artifactTabs.open({group, n: null, page: 0}));
      })}
      modArtifacts={modArtifacts.map(a => {
        const Icon = modIcon(a.icon);

        return {
          id: `${a.modId}:${a.id}`,
          title: a.title,
          modName: a.modName,
          icon: <Icon size={16} />,
        };
      })}
      onOpenModArtifact={leaving((id: string) => {
        const artifact = modArtifacts.find(a => `${a.modId}:${a.id}` === id);

        if (artifact) {
          showNew(
            tabs.modArtifactTabs.open({
              modId: artifact.modId,
              artifactId: artifact.id,
              title: artifact.title,
              icon: artifact.icon,
            }),
          );
        }
      })}
      modPanels={modPanels.map(p => {
        const Icon = modIcon(p.icon);

        return {
          id: `${p.modId}:${p.id}`,
          title: p.title,
          modName: p.modName,
          icon: <Icon size={16} />,
        };
      })}
      onOpenModPanel={leaving((id: string) => {
        const panel = modPanels.find(p => `${p.modId}:${p.id}` === id);
        if (panel) nav.openModPanel(panel.modId, panel.id);
      })}
    />
  );
}

function Transcript({
  session,
  thread,
  workspace,
  settings,
  transcriptStore,
  threadContext,
  keyFix,
  onSwitchModel,
  send,
  answer,
  fork,
  rewind,
  mcpIcons,
  nav,
  bots,
  queued,
  place,
  botWaitingMap,
  opening,
  hasEarlierEvents,
  loadingEarlierEvents,
  onLoadEarlierEvents,
  readOnly,
}: Props) {
  const bot = thread && bots?.bots.find(b => b.threadId === thread.id);
  const archived = Boolean(
    thread?.archivedAt && workspace.activeThreadId === thread.id,
  );

  const frozen = Boolean(readOnly || archived);
  const cantSend = Boolean(frozen || (!bot && place.conflicts.active));
  const selectedModel = settings.models.find(m => m.id === session.modelId);
  const currentModel = selectedModel
    ? {id: selectedModel.id, name: selectedModel.name}
    : undefined;

  return (
    <McpIconsContext.Provider value={mcpIcons}>
      <ThreadsProvider
        threads={workspace.threads}
        projects={workspace.workspaces}
        shown={session.threadId}
      >
        <LiveTranscriptView
          store={transcriptStore}
          threadId={session.threadId}
          topics={thread?.topics}
          loading={opening}
          hasEarlierEvents={hasEarlierEvents}
          loadingEarlierEvents={loadingEarlierEvents}
          omittedFinishedTurns={session?.omittedFinishedTurns ?? 0}
          onLoadEarlierEvents={onLoadEarlierEvents}
          pricing={session.pricing}
          onShowCost={turnsAfter => {
            threadContext.selectFromEnd(turnsAfter);
            nav.openPage({kind: 'context'});
          }}
          // A bot keeps one conversation, so it can't be forked into a second; read-only local threads can't mutate.
          onFork={
            session.threadId && !bot && !readOnly
              ? turns => void fork(turns)
              : undefined
          }
          onRewind={
            session.threadId && !cantSend
              ? (turns, text) => void rewind(turns, text)
              : undefined
          }
          onResume={
            cantSend
              ? undefined
              : () => void send(RESUME_MESSAGE, [], {kind: 'resume'})
          }
          onContinue={
            cantSend
              ? undefined
              : () =>
                  void send(CONTINUE_MESSAGE, [], {
                    kind: 'resume',
                    after: 'stopped',
                  })
          }
          onRetry={
            cantSend
              ? undefined
              : () =>
                  void send(RETRY_MESSAGE, [], {
                    kind: 'resume',
                    after: 'failed',
                  })
          }
          onCondense={
            cantSend
              ? undefined
              : () =>
                  void send(CONDENSE_MESSAGE, [], {
                    kind: 'resume',
                    after: 'context-full',
                  })
          }
          onSwitchModel={frozen || bot ? undefined : onSwitchModel}
          currentModel={currentModel}
          onRetryMemory={
            session.threadId && !frozen
              ? () => void host.send({type: 'memory.retry'})
              : undefined
          }
          keyFix={frozen ? undefined : keyFix}
          onEditWorkingWords={() => nav.openSettings('accessibility')}
          onAnswer={frozen ? async () => {} : answer}
          bot={
            bot
              ? botLook(
                  bot,
                  bots,
                  queued,
                  frozen ? undefined : botWaitingMap.get(bot.id),
                )
              : undefined
          }
          footer={
            archived ? (
              <div className="mt-6 flex items-center justify-center gap-3 type-caption text-muted-soft select-none">
                <span className="h-px flex-1 bg-hairline-soft" />
                <span>Read-only archived thread</span>
                <span className="h-px flex-1 bg-hairline-soft" />
              </div>
            ) : undefined
          }
          pinned={
            bot && (
              <BotHeader
                bot={bot}
                onSettings={() => nav.openHub({page: 'bot', id: bot.id})}
                onRunRoutine={r => runRoutineNow(bot, r)}
                busyReason={routineBusyReason(bot, thread)}
              />
            )
          }
          header={
            bot ? undefined : session.threadId && thread?.reviewOf ? (
              <StartedByThread
                parentId={thread.reviewOf}
                threads={workspace.threads}
                verb="Review of"
                onOpen={id => void host.openThread(id)}
              />
            ) : session.threadId && thread?.imported ? (
              <ImportedBanner
                key={session.threadId}
                threadId={session.threadId}
                imported={thread.imported}
                settings={settings}
                modelId={session.modelId}
              />
            ) : undefined
          }
          startedByHeader={
            bot ||
            !session.threadId ||
            thread?.reviewOf ||
            !thread?.startedBy ? undefined : (() => {
                const parent = workspace.threads.find(
                  t => t.id === thread.startedBy,
                );

                if (!parent) return true;
                // A bot's thread opens with the bot's own message, which says who started it and opens its chat.
                if (bots?.bots.some(b => b.threadId === parent.id))
                  return false;
                if (
                  !parent.privateTo &&
                  (parent.board || thread.board?.originThreadId)
                )
                  return true;

                return (
                  parent.workspaceId === thread.workspaceId &&
                  (parent.worktreeId ?? null) === (thread.worktreeId ?? null) &&
                  (parent.placement ?? 'local') ===
                    (thread.placement ?? 'local')
                );
              })() ? (
              <StartedByThread
                parentId={thread.startedBy}
                threads={workspace.threads}
                onOpen={id => void host.openThread(id)}
              />
            ) : undefined
          }
        />
      </ThreadsProvider>
    </McpIconsContext.Provider>
  );
}
