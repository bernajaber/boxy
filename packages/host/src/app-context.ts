import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';

import {
  type Catalog,
  CommitAttributionTracker,
  effectiveContextWindow,
  formatAttributionLabel,
  loadCatalog,
  type SettingsHost,
  snapshotCatalog,
  suggestNextPrompt,
  withUsage,
} from '@n8n-werk/core';
import {
  CURATED_MCP_SERVERS,
  DocumentMcpConfig,
  emptyMcpRuntime,
  globalMcpFile,
  type McpConfigStore,
  type McpDocument,
  type McpWorkspace,
  McpRegistry,
  type McpRuntime,
  McpService,
  parseMcpFile,
} from '@n8n-werk/mcp';
import {workspaceBoardStages} from '@n8n-werk/protocol/host-api/board';
import type {
  PaneCommand,
  PaneCommandAck,
  ThreadUiLayout,
} from '@n8n-werk/protocol/host-api/panes';
import type {QueuedMessage} from '@n8n-werk/protocol/host-api/types';
import type {
  ModelPricing,
  Placement,
  SessionInfo,
  AppState,
} from '@n8n-werk/protocol/host-api/types';
import {
  classifyApprovalTarget,
  classifyScriptCatalogCall,
  classifyTelemetryTool,
  noopTelemetry,
  type TelemetryClient,
} from '@n8n-werk/telemetry';

import {AppStateFeed} from './app-state-feed';
import {autoGate} from './auto-gate';
import {boardService} from './board/board-service';
import type {BotEvents} from './bots/bot-events';
import {botGate} from './bots/bot-gate';
import {isOpenRequest} from './bots/bot-handoff';
import type {Bots} from './bots/bots';
import {
  BotNotices,
  startedByRoutine,
  unansweredAfterMs,
} from './bots/unattended';
import {ThemeChoices} from './canvas/canvas-theme';
import {PreviewStage, stagedDir} from './canvas/preview';
import {CloudThreads} from './cloud/cloud';
import {
  botFolder,
  botForThread,
  botQuickReply,
  composeBots,
  moveOldAutomations,
} from './composition/bots';
import {composeMemory, type HostMemoryStore} from './composition/memory';
import {composeMods} from './composition/mods';
import {composeThreadRoutines} from './composition/thread-routines';
import {sessionTools} from './composition/tools';
import {composeUsage, createTelemetryAiObserver} from './composition/usage';
import {fileStorage} from './data/file-storage';
import {PgOrgEventStore} from './data/pg/pg-org-events';
import {isPgStorage} from './data/pg/pg-storage';
import {pickupMs} from './data/runs/run-rules';
import type {InboxItem} from './data/runs/thread-runs';
import {DocumentScratchpadStorage} from './data/scratchpad-storage';
import type {Storage} from './data/storage';
import {watchThreadAt} from './dir-watch';
import {WorktreeNotFoundError} from './dispatcher';
import type {HostEnv} from './env';
import type {HostEvents} from './events';
import {CheckoutWatch, FileWatch} from './file-watch';
import {fullAccessGate} from './full-access-gate';
import {GitLocks} from './git/git-locks';
import {GitQueue, type GitPlace} from './git/git-queue';
import {localThreadRepos} from './git/thread-repos';
import {prFooter} from './handlers/checks-gh';
import {readThemes, themesDir} from './handlers/theme-handlers';
import {refreshLinearAfterProgress} from './issues/linear-cache';
import {createLinearTriggers} from './issues/linear-triggers';
import {projectsEnabled} from './issues/projects-flag';
import {createThreadOutcomes} from './issues/thread-outcomes';
import type {MemoryWatch} from './memory-watch';
import type {MemoryCallLog} from './memory-watch/call-log';
import type {Dreamer} from './memory/dreaming';
import {
  longTermForObserver,
  memoryOn,
  projectMemoryScopes,
  threadMemoryScopes,
} from './memory/long-term-memory';
import type {SkillWatch} from './memory/skill-watch';
import {modelPrice} from './model-price';
import type {ModManager} from './mods/mod-manager';
import {privatePaths} from './private-paths';
import {resolveRuntime} from './runtime';
import {threadEffort} from './runtime';
import {ScriptRunner} from './scripts/script-runner';
import {applySettings} from './settings-apply';
import {SkillSourcesService} from './skills/skill-sources';
import {sandboxMounts, type StoredWorktree} from './sources';
import {ScratchpadStore} from './stores/scratchpad-store';
import {isPlanModelId, type SettingsStore} from './stores/settings-store';
import type {SkillStores} from './stores/skill-store';
import type {WorkspaceStore} from './stores/workspace-store';
import {HostTerminals} from './terminals/host-terminals';
import {smallThreadModel} from './thread-model';
import {AgentReviews} from './threads/agent-review';
import {
  type ControlMessage,
  messageItem,
  messageOf,
} from './threads/inbox-items';
import {
  MessageQueue,
  type MessageDelivery,
  type MessageSource,
  type OutgoingMessage,
} from './threads/message-queue';
import {
  buildMessageSentEvent,
  resolveMessageSource,
  resolveThreadType,
} from './threads/message-telemetry';
import type {ProcessSocket} from './threads/process-socket';
import {PromptSuggestions} from './threads/prompt-suggestions';
import {ThreadAttention} from './threads/thread-attention';
import type {ThreadFollows} from './threads/thread-follows';
import {ThreadRegistry} from './threads/thread-registry';
import type {ThreadRoutines} from './threads/thread-routines';
import {ThreadSnapshots} from './threads/thread-snapshots';
import type {LiveRepo} from './threads/turn-history';
import {UserEdits} from './threads/user-edits';
import {TodoService} from './todos/todo-service';
import {
  GitCommitWatcher,
  attributeCommitThread,
} from './triggers/git-commit-watch';
import {LoopTriggerSource} from './triggers/loop-source';
import {ModTriggerSource} from './triggers/mod-source';
import {TriggerHub} from './triggers/trigger-hub';
import type {UsageLedger} from './usage-ledger';
import {
  modelPricing,
  placements,
  sessionView,
  threadPricing,
  botsQueued,
  threadsWaiting,
  workspaceView,
} from './views/workspace';
import {WorkspaceFileIndex} from './workspace/file-index';
import {awaitWorktreeReady} from './worktrees/worktree-service';

/** A checkout: a project's main one (`worktreeId` null) or one of its worktrees. */
export interface Place {
  workspaceId: string;
  worktreeId: string | null;
  /** This computer's checkout (absent or `local`) or the project's cloud machine. */
  placement?: Placement;
}

/**
 * What lives beside a checkout only on the computer running the host (terminal tabs and their shells on desktop). The
 * host tells it when a checkout goes away; a headless host has none.
 */
export interface LocalPlaces {
  closePlace(place: Place): void;
  closeWorkspace(workspaceId: string): void;
}

/** Everything host handlers work with: the stores, live threads, and the views pushed to clients. */
/** Classifies a failed tool summary for telemetry without treating routine fs/network errors as app exceptions. */
export function classifyToolError(
  summary: string,
): 'tool_error' | 'parse_error' | 'unknown_tool' | 'exception' {
  if (/unknown tool/i.test(summary)) return 'unknown_tool';
  if (/invalid|parse|schema/i.test(summary)) return 'parse_error';
  if (/exception|uncaught|crash/i.test(summary)) return 'exception';

  return 'tool_error';
}

export class AppContext {
  /** The bundled catalog until models.dev has been fetched or read from cache. */
  catalog: Catalog = snapshotCatalog();
  /** In-flight catalog refresh, shared by concurrent callers. */
  private catalogRefresh: Promise<Catalog> | null = null;
  /** Whether this host refreshes models.dev in the background, on-demand for unpriced models, or never. */
  catalogPolicy: 'background' | 'on-demand' | 'offline' = 'background';
  /** Tracks whether an on-demand catalog lookup has already run in this host. */
  private catalogOnDemandDone = false;
  readonly threads: ThreadRegistry;
  /** A workspace push for a status change is already on its way. */
  private statusPushPending = false;
  /** What the desktop was last told about agents working (`DesktopShell.agentsWorking`). */
  private agentsWorking = false;
  /** Messages sent while a thread's agent was working. */
  readonly queue: MessageQueue;
  /** Per-thread commit attribution: which models' subagents assisted work not yet committed. */
  private readonly commitTrackers = new Map<string, CommitAttributionTracker>();
  private readonly ensuredDirs = new Set<string>();
  /** Git changes waiting for their places' threads to finish their turns. */
  readonly gitQueue: GitQueue;
  /** The one lock over git work, so a worktree operation and a commit never run on a checkout at once. */
  readonly gitLocks = new GitLocks();
  /** Session and lifecycle MCP runtime: either the managed `McpService`, an injected runtime, or an empty runtime. */
  readonly mcp: McpRuntime;
  /** Managed MCP service for desktop/host config mutations; absent when `env.mcp` overrides MCP. */
  readonly mcpService?: McpService;
  follows?: ThreadFollows;
  botEvents?: BotEvents;
  /** The folders the open file tree shows, watched for changes. */
  readonly fileWatch: FileWatch;
  /** Bounded in-memory filename index shared across workspace file searches. */
  readonly fileIndex = new WorkspaceFileIndex();
  /** The checkout Source Control shows, watched so it refreshes when anything git status shows changes. */
  readonly checkoutWatch: CheckoutWatch;
  /** Local-only things kept per checkout, e.g. desktop's terminal tabs; set by the app that runs the host. */
  places: LocalPlaces | undefined;
  /** Durable threads only: a Git ref and turn history would outlive an ephemeral host. */
  readonly snapshots?: ThreadSnapshots;
  /** Long-term memory: facts every thread of every project can use, kept by the host. */
  readonly memory!: HostMemoryStore;
  /** Tidies long-term memory once a day, as proposals the user approves. */
  readonly dreamer!: Dreamer;
  /** Skills the agent learned for each project, kept in the data folder rather than the repository. */
  readonly learnedSkills!: SkillStores;
  /** External skill sources (git repositories and local folders) configured by the user. */
  readonly skillSources: SkillSourcesService;
  /** Records how each use of a skill went, for the daily pass. */
  readonly skillWatch!: SkillWatch;
  /** The single gate for background memory writes, and the triggers that feed it. */
  readonly memoryWatch!: MemoryWatch;
  /** Every model call memory makes, for what it costs and how it fails. */
  readonly memoryCalls!: MemoryCallLog;
  /** Shared scratchpad / ledger store backed by `storage.scratchpad`. */
  readonly scratchpad: ScratchpadStore;
  /** Every model call the app makes, priced when it ends; the usage page and threads' spend read from here. */
  readonly usage: UsageLedger;
  /** Provider-agnostic product analytics and error tracking client. */
  readonly telemetry: TelemetryClient;
  /** Cloud threads' sandboxes, one box each. */
  readonly cloud: CloudThreads;
  /** Terminal tabs on projects' cloud machines, and their shells; every client sees the same ones. */
  readonly terminals: HostTerminals;
  /** Project scripts and lifecycle hooks running in local checkouts. */
  readonly scripts: ScriptRunner;
  /** Named agents, each with one ongoing conversation in a place of its own, and the routines that post into it. */
  readonly bots!: Bots;
  /** Threads' own schedules: reminders and recurring asks that post into the thread itself. */
  readonly threadRoutines!: ThreadRoutines;
  /** Unified Tasks across Loop Local and connected apps. */
  readonly todos!: TodoService;
  /** User and workspace host mods. */
  readonly mods!: ModManager;
  /** Where the events bots' triggers wait for come from; they go to the bots. */
  readonly triggers: TriggerHub = new TriggerHub(event =>
    this.bots.onTrigger(event),
  );

  /** Boxy's own happenings, fed as they happen, for bots' triggers. */
  readonly loopEvents: LoopTriggerSource;
  /** Events emitted by active host mods for bots' triggers. */
  readonly modEvents: ModTriggerSource = new ModTriggerSource();
  /** Watches local project git repositories for new commits when any bot has a `git.committed` trigger. */
  readonly commitWatch: GitCommitWatcher;
  /** The canvas style the user named for each project. */
  readonly themeChoices: ThemeChoices;
  /** Which threads have news the user hasn't seen. */
  readonly attention: ThreadAttention;
  readonly linearTriggers = createLinearTriggers(
    this,
    refreshLinearAfterProgress,
  );
  readonly requestThreadOutcome = createThreadOutcomes(this);
  /** The agent's guess at each thread's next message, offered in the empty composer. */
  readonly promptSuggestions: PromptSuggestions;
  /** Notifications for what bots need or did while the user wasn't looking. */
  readonly botNotices: BotNotices;
  /** Threads currently in `startTurn` async pre-flight, guarded synchronously against concurrent starts. */
  private readonly startingTurns = new Map<string, Promise<void>>();
  /** Threads an edit holds, whose queues wait for it. */
  private readonly editing = new Set<string>();
  /** Threads that got something while a turn was starting in them. */
  private readonly againAfter = new Set<string>();
  /** Monotonic token for active turn cleanup. */
  private nextTurnToken = 0;
  /** Turn start timestamps, TTFT, cost, and tool-call counts keyed by thread id, for duration & usage telemetry. */
  private readonly activeTurns = new Map<
    string,
    {
      turnToken: number;
      startedAt: number;
      firstTokenAt?: number;
      toolCalls: number;
      costUsd: number;
      modelId?: string;
      isBot: boolean;
    }
  >();
  /** Pending turn token seeded right before `session.handle` so `turn.started` pairs with `finally`. */
  private readonly pendingTurnTokens = new Map<string, number>();
  /** Explicit telemetry source for the turn about to start on `threadId`, consumed on `turn.started`. */
  private readonly pendingTurnSources = new Map<string, MessageSource>();
  /** In-flight tool call metadata keyed by `callId`, for usage, approval, and failure telemetry. */
  private readonly activeToolCalls = new Map<
    string,
    {
      tool: string;
      via?: string;
      startedAt?: number;
      turnToken?: number;
      isBot: boolean;
    }
  >();
  /** In-flight subagent tool call metadata keyed by `${agentId}:${toolCallId}`, for usage telemetry. */
  private readonly activeSubagentToolCalls = new Map<
    string,
    {startedAt: number; via?: string; turnToken?: number; isBot: boolean}
  >();
  /** Pending approval metadata keyed by `requestId`, for `approval_responded` and denial filtering. */
  private readonly pendingApprovals = new Map<
    string,
    {toolName: string; callId?: string}
  >();
  /** Tool `callId`s whose approval was rejected, so they aren't counted as `tool_failed`. */

  /** The commit-attribution tracker for a thread, created on first use. */
  commitAttributionFor(threadId: string): CommitAttributionTracker {
    let tracker = this.commitTrackers.get(threadId);

    if (!tracker) {
      tracker = new CommitAttributionTracker({
        enabled: () => this.settings.commitAttribution,
        selfLabel: () => {
          const thread = this.store.thread(threadId);
          const model = this.settings.modelFor(thread?.modelId);
          if (!model) return null;

          return formatAttributionLabel(
            model.name,
            threadEffort(model, thread?.effort),
          );
        },
      });

      this.commitTrackers.set(threadId, tracker);
    }

    return tracker;
  }

  /** The footer for a pull request made from a thread, naming the model the thread is on now. */
  prFooterFor(threadId?: string): string {
    const thread = threadId ? this.store.thread(threadId) : undefined;

    return prFooter(thread && this.settings.modelFor(thread.modelId));
  }

  /** Resolves a privacy-safe tool or action name for a pending approval request, for telemetry. */
  approvalToolName(requestId: string): string {
    const raw = this.pendingApprovals.get(requestId)?.toolName ?? 'unknown';

    return classifyApprovalTarget(raw, {
      curatedMcpServers: CURATED_MCP_SERVERS,
    });
  }
  /** Pages and files shown before they're part of a thread, served on the preview scheme. */
  readonly previewStage: PreviewStage;
  /** The workspace as windows were last told it: pushes carry only what changed since. */
  readonly appStateFeed: AppStateFeed;
  /** Monotonic sequence for `broadcastSession` so a slower earlier read never overwrites a newer switch. */
  private sessionPushSeq = 0;
  /** Files the user saved in a file tab, which each thread's agent is told about. */
  readonly userEdits = new UserEdits();
  /** Agent reviews of threads' changes, each run in a hidden thread of its own. */
  readonly agentReviews: AgentReviews = new AgentReviews(this);
  /** Settings as the agent's tool sees and changes them: through the same handler as the settings page. */
  readonly settingsHost: SettingsHost = {
    view: () => this.settings.toPublic(this.catalog),
    modelFor: threadId =>
      this.settings.modelFor(
        threadId ? this.store.thread(threadId)?.modelId : undefined,
      )?.id ?? null,
    policyFor: threadId =>
      (threadId ? this.store.thread(threadId)?.policy : undefined) ??
      this.settings.policy,
    threadSettingsFor: threadId => {
      const t = threadId ? this.store.thread(threadId) : undefined;
      if (!t) return null;

      return {
        network: t.network ?? 'full',
        ...(t.effort !== undefined && {effort: t.effort}),
        contextLimit: t.contextLimit ?? null,
        subagentModelId: t.subagentModelId ?? null,
        subagentEffort: t.subagentEffort ?? null,
      };
    },
    catalog: () => this.catalog,
    themes: () =>
      readThemes(themesDir(this.env)).map(({id, name}) => ({id, name})),
    handle: req => applySettings(this, req, 'agent'),
  };

  /** Everything host handlers work with: the stores, live threads, and the views pushed to clients. */
  private constructor(
    readonly settings: SettingsStore,
    readonly store: WorkspaceStore,
    /** Where the host runs: its data folder, secrets, and the desktop when there is one. */
    readonly env: HostEnv,
    /** Pushes to every connected client: the window, and later remote ones. */
    readonly events: HostEvents,
    /** Where everything the host saves is kept, apart from blobs. */
    readonly storage: Storage,
    mcpStore: McpConfigStore | undefined,
    private readonly processSocket?: ProcessSocket,
    private readonly refreshMcpConfig?: () => Promise<boolean>,
  ) {
    settings.setCatalog(this.catalog);
    const push = events.push.bind(events);
    this.telemetry = env.telemetry ?? noopTelemetry;
    this.telemetry.setEnabled(settings.telemetryEnabled);
    this.telemetry.setSuperProperties({feature_flags: settings.featureFlags});
    // First, so every model call from here on is recorded.
    this.usage = composeUsage(this, () => this);
    this.scratchpad = new ScratchpadStore(
      storage.scratchpad ?? new DocumentScratchpadStorage(storage.documents),
      padId => push('scratchpadChanged', padId ? {padId} : {}),
    );

    this.themeChoices = new ThemeChoices(
      join(env.dataDir, 'canvas-themes.json'),
    );

    const linuxSkills =
      process.platform === 'linux' &&
      env.globalSkills !== false &&
      !env.cloudOnly;

    this.skillSources = new SkillSourcesService(
      env.dataDir,
      env.homeDir,
      linuxSkills ? () => this.threads.invalidateAll() : undefined,
    );

    this.attention = new ThreadAttention(
      store,
      () => this.focused,
      () => this.threadCovered,
    );

    this.promptSuggestions = new PromptSuggestions({
      enabled: () => this.settings.promptSuggestions,
      // Open in the window and not under a page: the window may be in the back, the guess is waiting when it returns.
      viewing: threadId =>
        this.store.activeThreadId === threadId && !this.threadCovered,
      generate: async (threadId, signal) => {
        const small = smallThreadModel(this, threadId);
        if (!small) return null;
        const history = await this.threads.peekHistory(threadId);

        return suggestNextPrompt({
          model: small.model,
          providerOptions: small.providerOptions,
          history,
          abortSignal: signal,
        });
      },
      changed: threadId => {
        if (this.store.activeThreadId === threadId)
          void this.broadcastSession(false);
      },
    });

    const runs = {
      events: (threadId: string) => this.threads.cachedEvents(threadId),
      bots: () => this.bots.all(),
    };

    this.botNotices = new BotNotices({
      ...runs,
      watching: threadId => this.attention.isWatching(threadId),
      waitingOnOthers: async bot =>
        ((await this.bots.view()).requests?.[bot.id] ?? []).some(isOpenRequest),
      ...(env.desktop?.notify && {
        notify: note => env.desktop?.notify?.(note),
      }),
    });

    this.previewStage = new PreviewStage(stagedDir(env.dataDir));

    this.loopEvents = new LoopTriggerSource({
      thread: id => store.thread(id),
      workspaceName: id => store.workspace(id)?.name,
      stageName: (workspaceId, stageId) =>
        workspaceBoardStages(store.workspace(workspaceId)?.board).find(
          s => s.id === stageId,
        )?.name,
      ofBot: id => {
        const t = store.thread(id);

        return !!t && !!this.bots.ofWorkspace(t.workspaceId);
      },
      events: id => this.threads.cachedEvents(id),
      boardEnabled: () => settings.featureFlag('board'),
    });

    this.appStateFeed = new AppStateFeed(
      () => this.appState(),
      update => this.events.push('appStateChanged', update),
      store.epoch,
    );

    this.triggers.add(this.loopEvents);
    this.triggers.add(this.modEvents);

    // A deleted thread's schedules go with it, however it was deleted.
    store.onDeleted = id => {
      this.threadRoutines?.removeThread(id);
      this.follows?.removeThread(id);
      this.commitTrackers.delete(id);
    };

    store.onCreated = (thread, source) =>
      this.telemetry.track('thread_created', {
        source,
        has_worktree: Boolean(thread.worktreeId),
        is_cloud_sandbox: thread.placement === 'cloud',
      });

    store.onWorktreeAdded = (worktree, source) =>
      this.telemetry.track('worktree_created', {
        kind: worktree.placement === 'cloud' ? 'cloud' : 'local',
        source,
      });

    store.onArchived = ids => {
      this.loopEvents.archived(ids);

      for (const id of ids) {
        const meta = store.thread(id);

        if (
          meta &&
          !meta.reviewOf &&
          meta.placement === 'local' &&
          !this.bots.ofWorkspace(meta.workspaceId)
        ) {
          const place = {
            workspaceId: meta.workspaceId,
            worktreeId: meta.worktreeId,
            placement: 'local' as const,
          };

          const mountPath = store.checkoutMounts(place)[0]?.path;
          const effectivePlace =
            meta.worktreeId && (!mountPath || !existsSync(mountPath))
              ? {...place, worktreeId: null}
              : place;

          void this.scripts.runHooksForTrigger(
            effectivePlace,
            'thread:archive',
            {WERK_THREAD_ID: id, LOOP_THREAD_ID: id},
          );
        }
      }
    };

    this.commitWatch = new GitCommitWatcher({
      // Both run on every workspace broadcast, and each read of the bots copies them all: one read each, not one per
      // project.
      active: () => {
        const bots = this.bots.all();

        if (
          bots.some(b =>
            b.triggers?.some(
              t =>
                t.enabled &&
                t.when.source === 'loop' &&
                t.when.event === 'git.committed',
            ),
          )
        )
          return true;

        const botProjects = new Set(bots.map(b => b.workspaceId));

        return store.workspaces.some(
          p =>
            !botProjects.has(p.id) &&
            p.hooks?.some(h => h.enabled && h.trigger === 'git:commit'),
        );
      },
      listRepos: () => {
        if (env.cloudOnly) return [];
        const botProjects = new Set(this.bots.all().map(b => b.workspaceId));

        return store.workspaces.flatMap(p =>
          botProjects.has(p.id)
            ? []
            : p.sources.flatMap(s =>
                s.kind === 'folder'
                  ? [{workspaceId: p.id, folderPath: s.path}]
                  : [],
              ),
        );
      },
      onCommit: info => {
        const project = store.workspace(info.workspaceId);
        const threadId = attributeCommitThread({
          branch: info.branch,
          worktrees: (project?.worktrees ?? []).map(w => ({
            id: w.id,
            placement: w.placement,
            branches: w.repos.map(r => r.branch),
          })),
          threads: store.threads.filter(
            t => t.workspaceId === info.workspaceId,
          ),
          running: id => this.threads.busy(id),
          activeThreadId: store.activeThreadId,
        });

        this.loopEvents.committed({...info, ...(threadId && {threadId})});

        if (project && !this.bots.ofWorkspace(info.workspaceId)) {
          const matchingWorktree = (project.worktrees ?? []).find(
            w =>
              w.placement !== 'cloud' &&
              w.repos.some(r => r.branch === info.branch),
          );

          void this.scripts.runHooksForTrigger(
            {
              workspaceId: info.workspaceId,
              worktreeId: matchingWorktree?.id ?? null,
              placement: 'local',
            },
            'git:commit',
            {
              WERK_COMMIT_HASH: info.hash,
              WERK_COMMIT_BRANCH: info.branch,
              WERK_COMMIT_SUBJECT: info.subject,
              LOOP_COMMIT_HASH: info.hash,
              LOOP_COMMIT_BRANCH: info.branch,
              LOOP_COMMIT_SUBJECT: info.subject,
              ...(threadId && {
                WERK_THREAD_ID: threadId,
                LOOP_THREAD_ID: threadId,
              }),
            },
          );
        }
      },
    });

    this.cloud = new CloudThreads(settings, store, env, event =>
      push('cloudProgress', event),
    );

    this.terminals = new HostTerminals({
      onData: (id, data, end) => push('terminalData', {id, data, end}),
      onExit: (id, exitCode) => push('terminalExit', {id, exitCode}),
      onTabs: tabs => push('tabsChanged', tabs),
    });

    this.scripts = new ScriptRunner(store, workspaceId =>
      push('scriptsChanged', {workspaceId}),
    );

    if (mcpStore) {
      this.mcpService = new McpService({
        config: mcpStore,
        secrets: settings.mcpSecrets,
        auth: settings.mcpAuth,
        localAuth: settings.localMcpAuth,
        oauthCallback: env.mcpOAuthCallback,
        allowLocal: !env.cloudOnly,
        openUrl: env.desktop
          ? url => void env.desktop?.openExternal(url)
          : undefined,
        autoStart: true,
        findIcons: true,
        registry: new McpRegistry(),
        events: env.mcpEvents,
        onChange: () => {
          push('mcpChanged', null);
          this.follows?.sync();
          this.botEvents?.sync();
          this.mods?.onMcpChanged();
        },
      });

      this.mcp = this.mcpService;
    } else {
      this.mcp =
        env.mcp && env.mcp !== 'disabled' ? env.mcp : emptyMcpRuntime();
    }

    if (env.watchThread) watchThreadAt(env.watchThread);

    this.fileWatch = new FileWatch(
      dirs => push('filesChanged', {dirs}),
      () => push('filesChanged', {failed: true}),
    );

    this.checkoutWatch = new CheckoutWatch(() => push('checkoutChanged', null));

    if (!env.ephemeral) {
      this.snapshots = new ThreadSnapshots(store, settings, threadId =>
        this.threadRepos(threadId),
      );
    }

    this.threads = new ThreadRegistry({
      settings,
      ephemeral: this.env.ephemeral,
      reviewProfile: this.env.reviewProfile,
      store,
      place: this.place,
      ...(processSocket && {process: processSocket.id}),
      ...(this.env.runTiming && {timing: this.env.runTiming}),
      onWaiting: threadId => this.goOn(threadId),
      onTaken: (threadId, messageId) => this.queue.taken(threadId, messageId),
      onUntaken: (threadId, messages) => {
        this.queue.putBack(
          threadId,
          messages.map(({id, message: {firstTurn: _, ...message}}) => ({
            ...message,
            id,
            steering: false,
            queuedAt: Date.now(),
          })),
        );

        return this.queue.flush(threadId);
      },
      runtime: (workspaceId, threadId, skillDirs, toolOutputFiles) =>
        this.runtime(workspaceId, threadId, skillDirs, toolOutputFiles),
      globalSkillDirs: linuxSkills
        ? threadId =>
            this.settings.sandbox && !this.isCloudThread(threadId)
              ? this.skillSources.globalSkillDirs()
              : undefined
        : undefined,
      images: this.env.images,
      longTerm: {
        render: async (workspaceId, threadId) =>
          !memoryOn(store, workspaceId)
            ? ''
            : longTermForObserver(
                this.memory,
                threadMemoryScopes(
                  store,
                  workspaceId,
                  threadId,
                  projectsEnabled(this),
                ),
              ),
        durable: () => {},
        sessionSummary: (workspaceId, threadId, title, observations) => {
          if (!memoryOn(store, workspaceId) || !isPgStorage(this.storage))
            return;
          const summaryBody = observations.trim();
          if (!summaryBody) return;
          const eventStore = new PgOrgEventStore(
            this.storage.sql,
            this.storage.accountId,
          );

          void eventStore
            .upsert({
              id: `session_summary:${threadId}`,
              sourceType: 'session_summary',
              externalId: threadId,
              title: title || 'Untitled session',
              body: summaryBody,
              visibility: 'private',
              occurredAt: Date.now(),
              metadata: {workspaceId},
            })
            .catch(err => {
              console.warn(
                `[memory] failed to persist session summary for ${threadId}:`,
                err,
              );
            });
        },
      },
      extraTools: sessionTools(this),
      ownRules: (workspaceId, threadId) => {
        const bot = botForThread(this, workspaceId, threadId);
        if (!bot) return null;

        return {
          rules: () => bot.rules ?? [],
          remember: rules => this.bots.remember(bot.id, rules),
        };
      },
      middleware: (workspaceId, threadId) => {
        const owner = () => botForThread(this, workspaceId, threadId);
        const list = [
          autoGate(this, workspaceId, threadId),
          fullAccessGate(this, threadId),
        ];

        if (owner()) {
          list.push(botGate(this, owner));
          if (this.botEvents) list.push(this.botEvents.guard(threadId));
        } else if (this.follows) list.push(this.follows.replyGate(threadId));

        return list;
      },
      quickReply: threadId => botQuickReply(this, threadId),
      // Cards in a run nobody watches (a bot's routine, `loop -p`) are skipped after a while, so the run can end and say so.
      approvalTimeout: threadId => intent =>
        startedByRoutine(threadId, intent, runs) ||
        store.thread(threadId)?.unattended
          ? unansweredAfterMs()
          : undefined,
      onEvent: event => {
        push('event', event);
        this.queue.onEvent(event);
        if (event.type === 'turn.finished')
          setImmediate(() => {
            this.follows?.idle(event.sessionId);
            this.botEvents?.idle(event.sessionId);
          });
      },
      onThreadEvent: (threadId, event) => {
        // A reviewer's work is followed by its review, and isn't the user's to remember.
        if (store.thread(threadId)?.reviewOf) {
          this.agentReviews.onThreadEvent(threadId, event);

          return;
        }

        if (event.type === 'turn.finished' && !event.withdrawn)
          this.requestThreadOutcome(
            threadId,
            this.threads.cachedEvents(threadId),
          );

        this.skillWatch.onEvent(threadId, event);
        this.bots.onThreadEvent(threadId, event);
        if (this.settings.featureFlag('mods'))
          this.mods?.onThreadEvent(threadId, event);
        this.botNotices.onThreadEvent(threadId, event);
        this.loopEvents.threadEvent(threadId, event);

        if (event.type === 'assistant.delta') {
          const active = this.activeTurns.get(threadId);

          if (active && active.firstTokenAt === undefined) {
            active.firstTokenAt = Date.now();
          }
        }

        if (event.type === 'context.updated') {
          const active = this.activeTurns.get(threadId);

          if (active && typeof event.step?.cost === 'number') {
            active.costUsd += event.step.cost;
          }
        }

        if (event.type === 'tool.started') {
          const active = this.activeTurns.get(threadId);
          const existing = this.activeToolCalls.get(event.callId);

          if (!existing) {
            if (active) active.toolCalls += 1;
          }

          const via =
            event.via ??
            existing?.via ??
            (existing?.tool === 'call_tool' && event.tool !== 'call_tool'
              ? 'call_tool'
              : undefined);

          this.activeToolCalls.set(event.callId, {
            tool: event.tool,
            ...(via ? {via} : {}),
            startedAt: event.at ?? existing?.startedAt ?? Date.now(),
            turnToken: active?.turnToken ?? existing?.turnToken,
            isBot: existing?.isBot ?? this.isBotThread(threadId, active),
          });
        }

        if (event.type === 'approval.request') {
          const toolName =
            (event.callId
              ? this.activeToolCalls.get(event.callId)?.tool
              : undefined) ?? event.action.kind;

          this.pendingApprovals.set(event.requestId, {
            toolName,
            callId: event.callId,
          });
        }

        if (event.type === 'approval.resolved') {
          this.pendingApprovals.delete(event.requestId);
        }

        if (event.type === 'tool.finished') {
          const active = this.activeTurns.get(threadId);
          const toolEntry = this.activeToolCalls.get(event.callId);
          const toolName = toolEntry?.tool ?? 'unknown';
          this.activeToolCalls.delete(event.callId);
          const classified = classifyTelemetryTool(toolName, {
            via: toolEntry?.via,
            curatedMcpServers: CURATED_MCP_SERVERS,
          });

          const outcome: 'ok' | 'error' | 'denied' = event.denied
            ? 'denied'
            : event.ok
              ? 'ok'
              : 'error';

          const errorType =
            outcome === 'error' ? classifyToolError(event.summary) : undefined;

          const durationMs =
            event.startedAt !== undefined && event.finishedAt !== undefined
              ? Math.max(0, event.finishedAt - event.startedAt)
              : outcome !== 'denied' && toolEntry?.startedAt !== undefined
                ? Math.max(0, Date.now() - toolEntry.startedAt)
                : undefined;

          const {provider, model} = this.resolveTelemetryModel(
            threadId,
            active?.modelId,
          );

          const isBot = toolEntry?.isBot ?? this.isBotThread(threadId, active);
          const isRunScript = classified.tool_name === 'run_script';
          const scriptCatalogCalls = isRunScript
            ? (event.scriptTelemetry?.catalogCalls ??
              event.scriptSteps
                ?.filter(step => step.tool === 'call_tool')
                .map(step => ({
                  target: step.subject,
                  status:
                    step.status === 'denied'
                      ? ('denied' as const)
                      : step.status === 'ok'
                        ? ('ok' as const)
                        : ('error' as const),
                })) ??
              [])
            : [];

          const scriptStepCount = isRunScript
            ? (event.scriptTelemetry?.stepCount ??
              event.scriptSteps?.length ??
              0)
            : 0;

          const scriptCallToolCount = scriptCatalogCalls.length;

          this.telemetry.track('tool_called', {
            tool_name: classified.tool_name,
            tool_category: classified.tool_category,
            invocation: classified.invocation,
            ...(classified.mcp_server
              ? {mcp_server: classified.mcp_server}
              : {}),
            outcome,
            ...(errorType ? {error_type: errorType} : {}),
            ...(durationMs !== undefined ? {duration_ms: durationMs} : {}),
            provider,
            model,
            is_bot: isBot,
            is_subagent: false,
            ...(scriptStepCount > 0
              ? {script_step_count: scriptStepCount}
              : {}),
            ...(scriptCallToolCount > 0
              ? {script_call_tool_count: scriptCallToolCount}
              : {}),
          });

          for (const call of scriptCatalogCalls) {
            const inner = classifyScriptCatalogCall(call.target, {
              curatedMcpServers: CURATED_MCP_SERVERS,
            });

            this.telemetry.track('tool_called', {
              tool_name: inner.tool_name,
              tool_category: inner.tool_category,
              invocation: inner.invocation,
              ...(inner.mcp_server ? {mcp_server: inner.mcp_server} : {}),
              outcome: call.status,
              provider,
              model,
              is_bot: isBot,
              is_subagent: false,
            });
          }

          if (errorType) {
            this.telemetry.track('tool_failed', {
              tool_name: classified.tool_name,
              tool_category: classified.tool_category,
              invocation: classified.invocation,
              ...(classified.mcp_server
                ? {mcp_server: classified.mcp_server}
                : {}),
              provider,
              model,
              error_type: errorType,
            });

            if (errorType === 'exception') {
              this.telemetry.captureError(new Error(event.summary), {
                error_source: 'tool_execution',
                handled: true,
                tool_name: classified.tool_name,
              });
            }
          }
        }

        if (event.type === 'agent.tool') {
          const active = this.activeTurns.get(threadId);
          const subagentKey = `${event.agentId}:${event.toolCallId}`;

          if (event.status === 'running') {
            this.activeSubagentToolCalls.set(subagentKey, {
              startedAt: Date.now(),
              ...(event.via ? {via: event.via} : {}),
              turnToken: active?.turnToken,
              isBot: this.isBotThread(threadId, active),
            });
          } else {
            const entry = this.activeSubagentToolCalls.get(subagentKey);
            this.activeSubagentToolCalls.delete(subagentKey);
            const classified = classifyTelemetryTool(event.tool, {
              via: event.via ?? entry?.via,
              curatedMcpServers: CURATED_MCP_SERVERS,
            });

            const outcome: 'ok' | 'error' | 'denied' = event.denied
              ? 'denied'
              : event.status === 'ok'
                ? 'ok'
                : 'error';

            const errorType =
              outcome === 'error'
                ? classifyToolError(event.summary ?? '')
                : undefined;

            const durationMs =
              event.startedAt !== undefined && event.finishedAt !== undefined
                ? Math.max(0, event.finishedAt - event.startedAt)
                : undefined;

            const isBot = entry?.isBot ?? this.isBotThread(threadId, active);
            const isRunScript = classified.tool_name === 'run_script';
            const scriptCatalogCalls = isRunScript
              ? (event.scriptTelemetry?.catalogCalls ?? [])
              : [];

            const scriptStepCount = isRunScript
              ? (event.scriptTelemetry?.stepCount ?? 0)
              : 0;

            const scriptCallToolCount = scriptCatalogCalls.length;

            // Subagents may run on a different model than the parent thread, so
            // omit provider/model here rather than attributing to the parent model.
            this.telemetry.track('tool_called', {
              tool_name: classified.tool_name,
              tool_category: classified.tool_category,
              invocation: classified.invocation,
              ...(classified.mcp_server
                ? {mcp_server: classified.mcp_server}
                : {}),
              outcome,
              ...(errorType ? {error_type: errorType} : {}),
              ...(durationMs !== undefined ? {duration_ms: durationMs} : {}),
              is_bot: isBot,
              is_subagent: true,
              ...(scriptStepCount > 0
                ? {script_step_count: scriptStepCount}
                : {}),
              ...(scriptCallToolCount > 0
                ? {script_call_tool_count: scriptCallToolCount}
                : {}),
            });

            for (const call of scriptCatalogCalls) {
              const inner = classifyScriptCatalogCall(call.target, {
                curatedMcpServers: CURATED_MCP_SERVERS,
              });

              this.telemetry.track('tool_called', {
                tool_name: inner.tool_name,
                tool_category: inner.tool_category,
                invocation: inner.invocation,
                ...(inner.mcp_server ? {mcp_server: inner.mcp_server} : {}),
                outcome: call.status,
                is_bot: isBot,
                is_subagent: true,
              });
            }
          }
        }

        if (event.type === 'turn.steered') {
          this.telemetry.track('turn_steered', {mode: 'steer'});
        }

        if (event.type === 'turn.finished') {
          const activeTurn = this.activeTurns.get(threadId);

          if (activeTurn) {
            this.activeTurns.delete(threadId);
            this.cleanupTurnToolCalls(activeTurn.turnToken);
            const meta = store.thread(threadId);
            const modelCfg = settings.modelFor(
              activeTurn.modelId ?? meta?.modelId,
            );

            const outcome: 'completed' | 'cancelled' | 'error' =
              event.status === 'failed'
                ? 'error'
                : event.status === 'cancelled' || event.status === 'interrupted'
                  ? 'cancelled'
                  : 'completed';

            const durationMs = Math.max(0, Date.now() - activeTurn.startedAt);
            this.telemetry.track('turn_completed', {
              provider: modelCfg?.providerId ?? 'unknown',
              model: modelCfg?.modelId ?? modelCfg?.id ?? 'unknown',
              outcome,
              duration_ms: durationMs,
              ...(activeTurn.firstTokenAt !== undefined
                ? {
                    time_to_first_token_ms: Math.max(
                      0,
                      activeTurn.firstTokenAt - activeTurn.startedAt,
                    ),
                  }
                : {}),
              tool_call_count: activeTurn.toolCalls,
              ...(event.usage
                ? {
                    input_tokens: event.usage.inputTokens,
                    output_tokens: event.usage.outputTokens,
                  }
                : {}),
              ...(activeTurn.costUsd > 0
                ? {cost_usd: Number(activeTurn.costUsd.toFixed(6))}
                : {}),
              // The model the turn started on: `modelFor` falls back to another model once a plan is signed out.
              billing: isPlanModelId(activeTurn.modelId ?? modelCfg?.id)
                ? 'plan'
                : 'api',
              is_bot: activeTurn.isBot,
            });
          }
        }

        if (event.type === 'turn.started') {
          this.promptSuggestions.clear(threadId);
          void this.linearTriggers.turnStarted(threadId);
          const meta = store.thread(threadId);
          const isBot = Boolean(
            meta && this.bots.ofWorkspace(meta.workspaceId),
          );

          const modelCfg = settings.modelFor(meta?.modelId);
          const turnToken =
            this.pendingTurnTokens.get(threadId) ?? ++this.nextTurnToken;

          this.pendingTurnTokens.delete(threadId);
          this.activeTurns.set(threadId, {
            turnToken,
            startedAt: Date.now(),
            toolCalls: 0,
            costUsd: 0,
            modelId: modelCfg?.id ?? meta?.modelId,
            isBot,
          });

          const explicitSource = this.pendingTurnSources.get(threadId);
          this.pendingTurnSources.delete(threadId);
          const turnSource = resolveMessageSource({
            intent: event.intent,
            external: event.external,
            explicit: explicitSource,
          });

          this.telemetry.track('turn_started', {
            provider: modelCfg?.providerId ?? 'unknown',
            model: modelCfg?.modelId ?? modelCfg?.id ?? 'unknown',
            ...(meta?.effort ? {effort: meta.effort} : {}),
            ...(modelCfg
              ? {
                  context_limit: effectiveContextWindow(
                    modelCfg,
                    meta?.contextLimit,
                  ),
                  context_window: modelCfg.contextWindow,
                }
              : {}),
            has_attachments: (event.attachments?.length ?? 0) > 0,
            is_bot: isBot,
            thread_type: resolveThreadType(meta, isBot),
            source: turnSource,
          });

          if (
            meta &&
            !meta.reviewOf &&
            meta.placement === 'local' &&
            !this.bots.ofWorkspace(meta.workspaceId)
          ) {
            const place = {
              workspaceId: meta.workspaceId,
              worktreeId: meta.worktreeId,
              placement: 'local' as const,
            };

            const turns = this.threads
              .cachedEvents(threadId)
              .filter(e => e.type === 'turn.started').length;

            if (turns <= 1) {
              void this.scripts.runHooksForTrigger(place, 'thread:create', {
                WERK_THREAD_ID: threadId,
                LOOP_THREAD_ID: threadId,
              });
            }

            void this.scripts.runHooksForTrigger(place, 'agent:start', {
              WERK_THREAD_ID: threadId,
              LOOP_THREAD_ID: threadId,
            });
          }
        }
      },
      onTurnFinished: threadId => {
        const meta = store.thread(threadId);
        if (meta) void this.snapshots?.request(threadId);
        // The setup thread's first turn getting to the end means the machine is ready for every later cloud thread.
        const cloud = meta && store.workspace(meta.workspaceId)?.cloud;
        if (
          meta &&
          cloud?.state === 'setting-up' &&
          cloud.setupThreadId === threadId
        )
          store.updateCloud(meta.workspaceId, {state: 'ready'});
        // The status change that follows pushes the workspace. A review's news shows in its thread's Files view.
        if (!meta?.reviewOf)
          this.attention.markUnread(
            threadId,
            this.threads.lastTurnStatus(threadId) === 'failed',
          );
        // A bot that finished work another bot handed it sends the answer back.
        void this.bots.onTurnFinished(threadId);
        if (this.settings.featureFlag('mods'))
          this.mods?.onTurnFinished(threadId);
        void this.botNotices.onTurnFinished(threadId);
        this.loopEvents.turnFinished(threadId);
        void boardService(this)
          .onTurnFinished(threadId)
          .catch(err => console.error('Board turnFinished error:', err));

        this.todos?.onThreadChanged(threadId);
        this.promptSuggestions.turnFinished(
          threadId,
          this.threads.lastTurnStatus(threadId) === 'completed',
        );

        if (
          meta &&
          !meta.reviewOf &&
          meta.placement === 'local' &&
          !this.bots.ofWorkspace(meta.workspaceId)
        ) {
          void this.scripts.runHooksForTrigger(
            {
              workspaceId: meta.workspaceId,
              worktreeId: meta.worktreeId,
              placement: 'local',
            },
            'agent:finished',
            {WERK_THREAD_ID: threadId, LOOP_THREAD_ID: threadId},
          );
        }
      },
      onTurnStopped: threadId => {
        // A queued message interrupting the turn to send now is a continuation, not a stop.
        if (this.queue.list(threadId).some(m => m.interrupting)) return;
        this.loopEvents.turnFinished(threadId);
      },
      onTurnCancelled: threadId => {
        // Only release pending board stage-bot reviews on Stop; general thread.finished observers stay untouched.
        if (this.bots.ofThread(threadId)) {
          void boardService(this)
            .onTurnFinished(threadId)
            .catch(err => console.error('Board turnCancelled error:', err));
        }
      },
      onAttention: threadId => {
        if (store.thread(threadId)?.reviewOf) return;
        if (this.attention.markUnread(threadId)) this.broadcastWorkspace();
      },
      // Several threads changing at once (or a turn ending, then being marked unread) go out as one workspace push.
      onStatusChanged: () => {
        if (this.statusPushPending) return;
        this.statusPushPending = true;
        setImmediate(() => {
          this.statusPushPending = false;
          this.reportAgentsWorking();
          // A thread going quiet may be the last one a git change waits for.
          this.gitQueue.check();
          this.broadcastWorkspace();
        });
      },
      onThreadChanged: threadId => {
        if (store.activeThreadId === threadId) this.broadcastSession();
      },
      onTurnWithdrawn: (threadId, empty) => {
        if (!empty) return;
        // A thread whose only message was taken back was never really started: go back to a blank one. After the
        // session has finished winding down the turn.
        setImmediate(() => {
          const meta = store.thread(threadId);
          if (!meta || this.threads.running(threadId)) return;
          const wasActive = store.activeThreadId === threadId;
          this.threads.discard(threadId);
          this.queue.clear(threadId);
          // If the withdrawn thread was this project's cloud setup thread, don't leave cloud stuck in 'setting-up'.
          const cloud = store.workspace(meta.workspaceId)?.cloud;
          if (cloud?.state === 'setting-up' && cloud.setupThreadId === threadId)
            store.updateCloud(
              meta.workspaceId,
              cloud.boxId ? {state: 'ready', setupThreadId: undefined} : null,
            );
          void store.deleteThread(threadId);
          // Back to a blank thread in the same place, cloud included.
          if (wasActive)
            this.activate(
              meta.workspaceId,
              null,
              meta.worktreeId,
              meta.placement,
            );
          else this.broadcastWorkspace();
        });
      },
    });

    this.gitQueue = new GitQueue({
      busy: place =>
        this.threadsIn(place).filter(id => this.threads.status(id) !== 'idle'),
      placeOf: threadId => {
        const t = store.thread(threadId);
        if (!t) return undefined;
        const {worktreeId} = t;
        const w = store.workspaceRepo.worktree(t.workspaceId, worktreeId);

        return {
          workspaceId: t.workspaceId,
          worktreeId,
          placement: w ? (w.placement ?? 'local') : t.placement,
        };
      },
      cancel: threadId => this.stop(threadId),
      onChanged: () => this.broadcastWorkspace(),
      onFinished: outcome => {
        push('gitJobFinished', outcome);
        this.loopEvents.gitFinished(outcome);
      },
      onReleased: place => {
        for (const id of this.threadsIn(place)) this.queue.resume(id);
      },
    });

    const waitingFrom = new Map<string, string>();
    this.queue = new MessageQueue({
      running: threadId => this.threads.busy(threadId),
      held: threadId =>
        this.editing.has(threadId) || this.gitQueue.holds(threadId),
      starting: threadId => this.startingTurns.has(threadId),
      botHeld: threadId =>
        this.store.thread(threadId)?.board?.botReview?.phase === 'waiting',
      contextFull: threadId =>
        this.threads.lastTurnStatus(threadId) === 'context-full',
      archived: threadId => {
        const meta = this.store.thread(threadId);

        return !meta || Boolean(meta.archivedAt);
      },
      start: async (threadId, message, opts) => {
        await this.startTurn(threadId, message);
        // One that waited was counted when it was queued.
        if (opts?.fromQueue !== false) return;
        this.trackMessageSent(threadId, {
          delivery: 'send',
          intent: message.intent,
          external: message.external,
          typed: message.typed,
          edited: message.edited,
          explicitSource: message.telemetrySource,
          isNewThread: message.telemetryIsNewThread,
          hasAttachments: message.attachments.length > 0,
        });
      },
      keep: async (threadId, message) => {
        await this.store.runs.put(
          threadId,
          {messageId: message.id, body: {queued: message}, held: true},
          this.place,
        );
      },
      drop: async (threadId, id) => {
        await this.store.runs.withdraw(threadId, id);
      },
      steer: (threadId, message) =>
        this.send(threadId, messageItem(plain(message))),
      unsteer: (threadId, id) => this.threads.unsteer(threadId, id),
      cancel: threadId => this.stop(threadId),
      onChanged: (threadId, queued, botQueue) => {
        if (!queued.length) setImmediate(() => this.botEvents?.idle(threadId));
        push('queueChanged', {
          threadId,
          queued,
          ...(botQueue?.paused ? {botQueuePaused: true} : {}),
          ...(botQueue?.paused && botQueue.reason
            ? {botQueuePauseReason: botQueue.reason}
            : {}),
        });

        // A request waiting in a bot's queue shows in the asking bot's list.
        if (this.bots.ofThread(threadId)) this.events.push('botsChanged', null);
        // A message from another thread waiting here shows as queued on the card that sent it.
        const waiting = [
          ...threadsWaiting(queued),
          ...botsQueued(queued).map(b => `bot:${b.botId}`),
        ].join(' ');

        if (waiting !== (waitingFrom.get(threadId) ?? '')) {
          if (waiting) waitingFrom.set(threadId, waiting);
          else waitingFrom.delete(threadId);
          this.broadcastWorkspace();
        }
      },
    });
  }

  /** Opens an `AppContext`, loading its async stores (memory, bots, MCP config) before returning. */
  static async open(
    settings: SettingsStore,
    store: WorkspaceStore,
    env: HostEnv,
    events: HostEvents,
    storage: Storage = fileStorage(env.dataDir),
    processSocket?: ProcessSocket,
  ): Promise<AppContext> {
    // Empty storage normally triggers legacy file migration. Hosts that override MCP never open or migrate it.
    const mcpOpened = env.mcp
      ? undefined
      : await openMcpConfig(storage, Boolean(env.cloudOnly));

    const ctx = new AppContext(
      settings,
      store,
      env,
      events,
      storage,
      mcpOpened?.store,
      processSocket,
      mcpOpened?.refresh,
    );

    // Warm the active thread's tail in parallel with subsystem opens so the first sessionView() is instant.
    if (store.activeThreadId) {
      ctx.threads.prefetch(store.activeThreadId);
    }

    const todos = new TodoService(ctx);
    const wantsMcpEvents = Boolean(
      env.mcpEvents && ctx.mcpService && !env.ephemeral && !env.reviewProfile,
    );

    const [mem, bots, mods, , threadRoutines, follows] = await Promise.all([
      composeMemory({
        env,
        storage,
        settings,
        store,
        events,
        memoryModel: (workspaceId, threadId) =>
          ctx.runtime(workspaceId, threadId).memoryModel,
        skillDirs: workspaceId => ctx.mcpProject(workspaceId)?.dirs ?? [],
        extraSkillRoots: () => ctx.skillSources.extraRoots(),
        learnedFor: workspaceId => ctx.learnedFor(workspaceId),
        telemetry: ctx.telemetry,
      }),
      composeBots(ctx),
      composeMods(ctx),
      todos.open(),
      composeThreadRoutines(ctx),
      wantsMcpEvents && ctx.mcpService
        ? import('./threads/thread-follows').then(({ThreadFollows}) =>
            ThreadFollows.open(ctx, ctx.mcpService!, {sync: false}),
          )
        : Promise.resolve(undefined),
    ]);

    (ctx as {memory: HostMemoryStore}).memory = mem.memory;
    (ctx as {memoryCalls: MemoryCallLog}).memoryCalls = mem.memoryCalls;
    (ctx as {learnedSkills: SkillStores}).learnedSkills = mem.learnedSkills;
    (ctx as {skillWatch: SkillWatch}).skillWatch = mem.skillWatch;
    (ctx as {dreamer: Dreamer}).dreamer = mem.dreamer;
    (ctx as {memoryWatch: MemoryWatch}).memoryWatch = mem.memoryWatch;

    (ctx as {bots: Bots}).bots = bots;
    (ctx as {mods: ModManager}).mods = mods;
    (ctx as {todos: TodoService}).todos = todos;
    todos.onChanged(() => mods.notifyTasksChanged());
    moveOldAutomations(ctx);
    ctx.bots.start();
    (ctx as {threadRoutines: ThreadRoutines}).threadRoutines = threadRoutines;

    if (wantsMcpEvents && ctx.mcpService) {
      ctx.follows = follows;
      ctx.follows?.sync();
      const {BotEvents} = await import('./bots/bot-events');
      ctx.botEvents = await BotEvents.open(ctx, ctx.mcpService);

      store.onThreadAccessChanged = () => {
        ctx.follows?.sync();
        ctx.botEvents?.sync();
      };
    }

    ctx.threadRoutines.start();
    ctx.todos.start();

    if (ctx.settings.featureFlag('mods')) {
      void ctx.mods.start().catch(err => {
        console.error('[mods] failed to start during boot:', err);
      });
    }

    ctx.triggers.start();
    ctx.commitWatch.start();
    ctx.scratchpad.start();

    return ctx;
  }

  /** The ids of a project's threads working in a place: a worktree, or a machine's main checkout. */
  threadsIn(place: GitPlace): string[] {
    return this.store.threads
      .filter(
        t =>
          t.workspaceId === place.workspaceId &&
          t.worktreeId === place.worktreeId &&
          (place.worktreeId !== null || t.placement === place.placement),
      )
      .map(t => t.id);
  }

  /** Where a thread or place runs on this host: a cloud-only host runs every thread in the cloud. */
  effectivePlacement(placement: Placement): Placement {
    return this.env.cloudOnly ? 'cloud' : placement;
  }

  /** Whether a thread runs in the cloud on this host (always true on a cloud-only server). */
  isCloudThread(threadId: string | null): boolean {
    return (
      Boolean(this.env.cloudOnly) || this.store.placement(threadId) === 'cloud'
    );
  }

  /** The repositories a thread works in, wherever it runs. */
  threadRepos(threadId: string): Promise<LiveRepo[]> {
    const meta = this.store.thread(threadId);
    if (!meta) return Promise.resolve([]);
    if (this.isCloudThread(threadId))
      return this.cloud.repos(meta.workspaceId, threadId).catch(() => []);

    return localThreadRepos(this.store, threadId);
  }

  /** Whether a turn is currently in async pre-flight for `threadId`, or a queued message is on its way to one. */
  isStartingTurn(threadId: string): boolean {
    return this.queue.starting(threadId);
  }

  /** Emits a holistic `message_sent` telemetry event for any message accepted into a thread. */
  trackMessageSent(
    threadId: string,
    opts: {
      delivery: MessageDelivery;
      intent?: OutgoingMessage['intent'];
      external?: OutgoingMessage['external'];
      typed?: boolean;
      edited?: boolean;
      explicitSource?: MessageSource;
      isNewThread?: boolean;
      hasAttachments?: boolean;
    },
  ): void {
    const meta = this.store.thread(threadId);
    const isBot = Boolean(meta && this.bots.ofWorkspace(meta.workspaceId));

    this.telemetry.track(
      'message_sent',
      buildMessageSentEvent({
        meta,
        isBot,
        delivery: opts.delivery,
        intent: opts.intent,
        external: opts.external,
        typed: opts.typed,
        edited: opts.edited,
        explicitSource: opts.explicitSource,
        isNewThread: Boolean(opts.isNewThread),
        hasAttachments: Boolean(opts.hasAttachments),
      }),
    );
  }

  /** Whether a turn is currently in async preflight/startup for `threadId`. */
  isThreadStarting(threadId: string): boolean {
    return this.startingTurns.has(threadId);
  }

  /**
   * Starts a turn in the thread with a message whose attachments are already saved with it. When another device runs
   * the thread, the message waits in its inbox for that device to take in.
   */
  async startTurn(
    threadId: string,
    message: OutgoingMessage,
    canStart?: () => boolean,
  ): Promise<void> {
    await this.run(threadId, outgoingItem(message), canStart);
  }

  /** Gives an answer or a stop to the turn it's for, wherever that runs. */
  async tell(threadId: string, control: ControlMessage): Promise<void> {
    const elsewhere =
      !this.threads.busy(threadId) &&
      (await this.store.runsElsewhere(threadId));

    const session = this.threads.liveSession(threadId);

    // Only answers and stops are part of the conversation; the rest is for whoever has the session.
    if (
      !elsewhere &&
      control.type !== 'approval.respond' &&
      control.type !== 'session.cancel'
    )
      return (await this.threads.session(threadId)).handle(control);
    // At once: saving it is for when the app closes before the turn has stopped.
    if (control.type === 'session.cancel') session?.cancel();
    await this.send(threadId, {
      messageId: randomUUID(),
      body: {control},
      stops: true,
    });
  }

  /** Stops the thread's turn, wherever it runs or waits. */
  stop(threadId: string): void {
    void this.tell(threadId, {type: 'session.cancel'}).catch(err =>
      console.error("Couldn't stop a turn:", err),
    );
  }

  /** Leaves an item for the thread's turn, and has it taken in when that's here. */
  private async send(threadId: string, item: InboxItem): Promise<void> {
    if (!(await this.threads.runs.put(threadId, item))) return;
    if (
      this.threads.running(threadId) ||
      this.threads.runs.owner(threadId) !== undefined
    )
      await this.threads.receive(threadId);
    else this.goOn(threadId);
  }

  /** Goes on with a thread something waits for, or that was cut off. */
  private goOn(threadId: string): void {
    if (this.threads.running(threadId)) return;

    // It may have looked already: once more when it's done.
    if (this.startingTurns.has(threadId)) {
      this.againAfter.add(threadId);

      return;
    }

    void this.run(threadId).catch(err =>
      console.error(`Couldn't go on with thread ${threadId}:`, err),
    );
  }

  /** Puts back the messages that were queued when the app closed. */
  async restoreThreads(): Promise<void> {
    const {runs} = this.store;

    for (const id of await runs.heldIds(this.place)) {
      if (!this.store.thread(id)) continue;
      const queued = (await runs.inbox(id)).flatMap(i =>
        i.held ? [(i.body as {queued: QueuedMessage}).queued] : [],
      );

      this.queue.restore(id, queued);
    }
  }

  /** Sends the first of the messages put back in each thread, unless its last turn left them waiting for the user. */
  async sendRestored(): Promise<void> {
    for (const id of this.queue.threadIds()) {
      const last = await this.threads.lastEnded(id);
      if (!last || last === 'completed') this.queue.resume(id);
    }
  }

  /** Frees the threads of a process that died on this computer, which otherwise look taken until their time runs out. */
  async releaseDead(): Promise<void> {
    await this.processSocket?.releaseDead(id =>
      this.store.runs.disown(`${this.store.hostId}/${id}`),
    );
  }

  /** Goes on with what was cut off, or waits in an inbox, where this host's threads run. */
  async pickUp(): Promise<void> {
    if (this.env.ephemeral) return;
    await this.releaseDead();
    await this.threads.noteOpen(await this.store.runs.open());

    const ids = await this.store.runs.work(this.place, pickupMs(this.place));

    if (ids.some(id => !this.store.thread(id)))
      await this.store.refreshAsync().catch(() => {});

    for (const id of ids) {
      const thread = this.store.thread(id);
      if (!thread || thread.archivedAt || this.cloudHidden(thread)) continue;
      if (this.startingTurns.has(id) || this.threads.running(id)) continue;
      await this.run(id).catch(err =>
        console.error(`Couldn't pick up thread ${id}:`, err),
      );
    }
  }

  /** Where this host's threads run: any server can go on with a cloud thread, only this computer with its own. */
  get place(): string {
    return this.env.cloudOnly ? 'cloud' : this.store.hostId;
  }

  /**
   * Goes on with the thread after leaving `item` in its inbox: with its open turn, which takes in what waits, or else
   * with the first message waiting.
   */
  private async run(
    threadId: string,
    item?: InboxItem,
    canStart?: () => boolean,
  ): Promise<void> {
    // What starts may only be tidying up after a stop, which is no reason to refuse a message.
    while (item && this.startingTurns.has(threadId))
      await this.startingTurns.get(threadId);

    if (this.startingTurns.has(threadId) || this.threads.running(threadId))
      throw new Error('The agent is still working.');

    await this.whileStarting(threadId, () =>
      this.begin(threadId, item, canStart),
    );
  }

  /**
   * Keeps the thread to an edit from here until the edit's own turn has started or the edit has failed. Messages sent
   * meanwhile wait: the edit cuts the conversation, so a turn starting in between would leave neither. The caller
   * checks that nothing runs or starts in the thread, in the same tick.
   */
  async holdForEdit(
    threadId: string,
    edit: (start: (message: OutgoingMessage) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    this.editing.add(threadId);

    try {
      await this.whileStarting(threadId, async () => {
        const thread = this.store.thread(threadId);

        if (thread?.worktreeId) {
          await awaitWorktreeReady(this, thread.workspaceId, thread.worktreeId);
        }

        await edit(message => this.begin(threadId, outgoingItem(message)));
      });
    } finally {
      this.editing.delete(threadId);
      this.queue.resume(threadId);
    }
  }

  /** Runs `work` as the one start under way in the thread. */
  private async whileStarting(
    threadId: string,
    work: () => Promise<void>,
  ): Promise<void> {
    let started!: () => void;
    this.startingTurns.set(
      threadId,
      new Promise(resolve => {
        started = resolve;
      }),
    );

    try {
      await work();
    } finally {
      this.startingTurns.delete(threadId);
      started();
      if (this.againAfter.delete(threadId)) this.goOn(threadId);
      this.queue.release(threadId);
    }
  }

  /** Takes the thread and drives its next turn; only within `whileStarting`. */
  private async begin(
    threadId: string,
    item?: InboxItem,
    canStart?: () => boolean,
  ): Promise<void> {
    const initialThread = this.store.thread(threadId);

    if (initialThread?.worktreeId) {
      await awaitWorktreeReady(
        this,
        initialThread.workspaceId,
        initialThread.worktreeId,
      );
    }

    const waiting = await this.threads.begin(threadId, item);
    if (!waiting) return;

    try {
      const liveThread = this.store.thread(threadId);

      if (liveThread?.worktreeId) {
        await awaitWorktreeReady(
          this,
          liveThread.workspaceId,
          liveThread.worktreeId,
        );
      }

      const open = this.threads.openTurn(threadId);
      const next = waiting.find(i => !i.held && messageOf(i));

      if (!open) {
        const before = next ? waiting.slice(0, waiting.indexOf(next)) : waiting;

        await this.threads.receive(threadId, before);
      }

      if (!open && !next) {
        // Answers and stops for a turn that is over have nothing left to do.
        this.threads.takeIn(threadId, waiting);

        return await this.threads.settle(threadId);
      }

      await this.ensureCatalogForModel(this.store.thread(threadId)?.modelId);
      const session = await this.threads.session(threadId);
      if (canStart && !canStart())
        throw new Error('This delivery is no longer ready.');

      // Picking an archived thread back up brings it back.
      const archived = next && this.store.thread(threadId)?.archivedAt;
      if (archived) this.store.updateThread(threadId, {archivedAt: undefined});
      if (this.store.claimThreadOwnership(threadId) || archived)
        this.broadcastWorkspace();

      if (open) {
        this.drive(threadId, () => session.resume(open.options));

        return;
      }

      this.threads.takeIn(threadId, waiting, next);
      const {firstTurn, telemetrySource, ...message} = messageOf(next!)!;
      this.drive(
        threadId,
        () => session.handle({type: 'session.message', ...message}, firstTurn),
        telemetrySource,
      );
    } catch (err) {
      await this.threads.abandon(threadId, item?.messageId);
      throw err;
    }
  }

  /** Turns can run for minutes, so callers don't wait for them; progress arrives as events. */
  private drive(
    threadId: string,
    turn: () => Promise<void>,
    source?: MessageSource,
  ): void {
    const owner = this.threads.runs.owner(threadId);
    const turnToken = ++this.nextTurnToken;
    this.pendingTurnTokens.set(threadId, turnToken);
    if (source) this.pendingTurnSources.set(threadId, source);
    else this.pendingTurnSources.delete(threadId);

    void withUsage(
      {threadId, observer: createTelemetryAiObserver(this.telemetry)},
      turn,
    )
      .catch((err: Error) => {
        console.error('Session error:', err);
        this.telemetry.captureError(err, {
          error_source: 'session_turn',
          handled: true,
        });
      })
      .finally(async () => {
        this.pendingTurnTokens.delete(threadId);

        if (this.activeTurns.get(threadId)?.turnToken === turnToken)
          this.activeTurns.delete(threadId);

        this.cleanupTurnToolCalls(turnToken);
        await this.threads.ended(threadId, owner);
      });
  }

  /** Resolves public provider/model identifiers for thread telemetry. */
  private resolveTelemetryModel(
    threadId: string,
    activeModelId?: string,
  ): {provider: string; model: string} {
    const meta = this.store.thread(threadId);
    const modelCfg = this.settings.modelFor(activeModelId ?? meta?.modelId);

    return {
      provider: modelCfg?.providerId ?? 'unknown',
      model: modelCfg?.modelId ?? modelCfg?.id ?? 'unknown',
    };
  }

  /** Whether a thread belongs to a bot, preferring the active turn snapshot. */
  private isBotThread(threadId: string, active?: {isBot: boolean}): boolean {
    if (active) return active.isBot;
    const meta = this.store.thread(threadId);

    return Boolean(meta && botForThread(this, meta.workspaceId, threadId));
  }

  private cleanupTurnToolCalls(turnToken: number): void {
    for (const [callId, entry] of this.activeToolCalls) {
      if (entry.turnToken === turnToken) {
        this.activeToolCalls.delete(callId);
      }
    }

    for (const [key, entry] of this.activeSubagentToolCalls) {
      if (entry.turnToken === turnToken) {
        this.activeSubagentToolCalls.delete(key);
      }
    }
  }

  /**
   * Tells the desktop when agents start or stop working, so it can keep the computer awake meanwhile. Also called as
   * the host stops, when nothing is working any more.
   */
  reportAgentsWorking(): void {
    const working = this.threads.working();
    if (working === this.agentsWorking) return;
    this.agentsWorking = working;
    this.env.desktop?.agentsWorking?.(working);
  }

  runtime(
    workspaceId: string,
    threadId: string | null,
    skillDirs: readonly string[] = [],
    toolOutputFiles?: Set<string>,
    placementOverride?: 'local' | 'cloud',
  ) {
    const learned = this.learnedFor(workspaceId);
    let writable: string[] = [];
    const readOnly = [...skillDirs];

    // Opened when the sandbox is made, not when a skill is loaded: a sandbox made again later must still reach it.
    if (learned) {
      readOnly.push(learned.dir);

      try {
        if (!this.ensuredDirs.has(learned.stateRoot)) {
          mkdirSync(learned.stateRoot, {recursive: true});
          this.ensuredDirs.add(learned.stateRoot);
        }

        writable = [learned.stateRoot];
      } catch {
        // Scripts can't keep state; skills still load.
      }
    }

    const bot = this.bots.ofWorkspace(workspaceId);
    const botRules = bot?.rules ?? [];
    let botDir: string | undefined;

    if (bot) {
      botDir = botFolder(this.env.dataDir, bot.id);

      if (!this.ensuredDirs.has(botDir)) {
        mkdirSync(botDir, {recursive: true});
        this.ensuredDirs.add(botDir);
      }
    }

    const runtime = resolveRuntime(
      this.settings,
      this.store,
      this.catalog,
      request =>
        this.env.sandboxes({
          ...request,
          toolOutputFiles,
          privatePaths: privatePaths(this.env.dataDir),
        }),
      workspaceId,
      threadId,
      this.cloud,
      writable,
      botRules,
      botDir,
      readOnly,
      placementOverride,
    );

    return {
      ...runtime,
      memoryModel:
        runtime.memoryModel && this.memoryCalls.tracking(runtime.memoryModel),
    };
  }

  /** The project's learned skills; none while its memory is off. */
  learnedFor(workspaceId: string) {
    if (
      !this.store.workspace(workspaceId) ||
      !memoryOn(this.store, workspaceId)
    )
      return undefined;

    return this.learnedSkills.for(
      projectMemoryScopes(this.store, workspaceId).project,
    );
  }

  /** The project's folders, where skills and `.mcp.json` live; in a thread's worktree when given one. */
  mcpProject(workspaceId: string, threadId?: string): McpWorkspace | undefined {
    const worktree = threadId
      ? this.store.worktreeOf(workspaceId, threadId)
      : undefined;

    return this.projectIn(workspaceId, worktree);
  }

  /** The project's folders as seen from one of its worktrees, by id; its main checkout without one. */
  projectAt(
    workspaceId: string,
    worktreeId?: string,
  ): McpWorkspace | undefined {
    return this.projectIn(
      workspaceId,
      this.store.workspaceRepo.worktree(workspaceId, worktreeId ?? null),
    );
  }

  private projectIn(
    workspaceId: string,
    worktree: StoredWorktree | undefined,
  ): McpWorkspace | undefined {
    const project = this.store.workspace(workspaceId);

    return (
      project && {
        id: project.id,
        ...(worktree && {worktreeId: worktree.id}),
        dirs: sandboxMounts(project.sources, worktree)
          .map(m => m.path)
          .filter(Boolean),
      }
    );
  }

  /** Picks up what another running copy of the app saved, e.g. a stable build beside the dev server. */
  async syncFromDisk(): Promise<void> {
    await this.store.refreshAsync();
    this.threads.runs.checkAll();
    if (await this.settings.refresh()) this.threads.invalidateAll();

    if (await this.refreshMcpConfig?.()) {
      void this.mcpService?.start().catch(() => {});
    }

    this.follows?.sync();
    this.botEvents?.sync();
  }

  private get catalogFile(): string {
    return join(this.env.dataDir, 'models-catalog.json');
  }

  /** When the cached catalog was last downloaded; 0 without one. A failed download leaves it as it was. */
  async catalogDownloadedAt(): Promise<number> {
    return stat(this.catalogFile).then(
      s => s.mtimeMs,
      () => 0,
    );
  }

  /** Loads an existing on-disk catalog cache (with its usual expiry) without fetching when absent. */
  async loadCachedCatalog(): Promise<void> {
    if (!existsSync(this.catalogFile)) return;
    await this.refreshCatalog({onDemand: true});
  }

  /** In `on-demand` mode, fetches the catalog once if the model has no price in the snapshot or loaded cache. */
  async ensureCatalogForModel(modelId?: string): Promise<void> {
    if (
      this.catalogPolicy !== 'on-demand' ||
      this.catalogOnDemandDone ||
      !modelId
    )
      return;

    const configured = this.settings.model(modelId);
    const [providerId = '', ...parts] = modelId.split('/');
    const target = configured ?? {
      source: 'catalog' as const,
      providerId,
      modelId: parts.join('/'),
    };

    if (modelPrice(this.catalog, target)) return;
    this.catalogOnDemandDone = true;
    await this.refreshCatalog({onDemand: true});
  }

  /**
   * Loads the models.dev catalog from cache or network and updates `this.catalog`.
   * With `force: true`, bypasses a fresh on-disk cache. Concurrent calls share one request.
   */
  refreshCatalog(
    opts: {force?: boolean; onDemand?: boolean} = {},
  ): Promise<Catalog> {
    if (
      this.catalogPolicy === 'offline' ||
      (this.catalogPolicy === 'on-demand' && !opts.force && !opts.onDemand)
    )
      return Promise.resolve(this.catalog);
    if (this.catalogRefresh && !opts.force) return this.catalogRefresh;

    const run = loadCatalog({
      cacheFile: this.catalogFile,
      force: opts.force,
    }).then(c => {
      this.catalog = c;
      this.settings.setCatalog(c);
      if (opts.force) this.broadcastSettings();

      return c;
    });

    const tracked = run.finally(() => {
      if (this.catalogRefresh === tracked) this.catalogRefresh = null;
    });

    this.catalogRefresh = tracked;

    return tracked;
  }

  appState(): AppState {
    return workspaceView(this);
  }

  /** Where new threads can run on this host now. */
  placements(): ('local' | 'cloud')[] {
    return placements(this);
  }

  /** The open session; `withEvents: false` leaves out the thread's events (see `SessionInfo.eventsOmitted`). */
  sessionInfo(withEvents = true): Promise<SessionInfo> {
    return sessionView(this, withEvents);
  }

  /** The prices of the model a thread runs on, or of the default model when there's no thread yet. */
  pricing(threadId: string | null): ModelPricing | null {
    return threadPricing(this, threadId);
  }

  /** The prices of a model by its id, as the user added it or straight from the catalog. */
  modelPricing(id: string): ModelPricing | null {
    return modelPricing(this, id);
  }

  broadcastWorkspace(): void {
    this.appStateFeed.changed();
    void this.commitWatch.refresh();
  }

  /**
   * Pushes the open session to the windows. `withEvents: false` when only its settings changed (model, policy, a
   * project's options): the thread's whole event log needn't go to the window again and be replayed there.
   */
  broadcastSession(withEvents = true): Promise<void> {
    const seq = ++this.sessionPushSeq;

    return this.sessionInfo(withEvents).then(
      info => {
        if (seq !== this.sessionPushSeq) return;
        this.events.push('sessionChanged', info);
      },
      err => console.error("Couldn't build session view:", err),
    );
  }

  broadcastSettings(): void {
    this.follows?.sync();
    this.botEvents?.sync();
    this.events.push('settingsChanged', this.settings.toPublic(this.catalog));
  }

  /**
   * Default placement for a new thread in `projectId`: `'cloud'` on a cloud-only host, or on a server with a folder
   * root when the workspace has only repositories (so there is no local folder here to work in) and cloud placement is
   * available.
   */
  defaultPlacementFor(projectId: string | null): 'local' | 'cloud' {
    if (this.env.cloudOnly) return 'cloud';

    if (
      this.env.foldersRoot &&
      projectId &&
      this.placements().includes('cloud')
    ) {
      const p = this.store.workspace(projectId);
      if (
        p &&
        p.sources.length > 0 &&
        !p.sources.some(s => s.kind === 'folder')
      )
        return 'cloud';
    }

    return 'local';
  }

  /**
   * Opens a project, and a thread in it or a blank one, which will work in `worktreeId` (default: Local), as a
   * sub-thread of `parentId` when given.
   */
  activate(
    workspaceId: string | null,
    threadId: string | null,
    worktreeId: string | null = null,
    placement: 'local' | 'cloud' = this.env.cloudOnly ? 'cloud' : 'local',
    parentId: string | null = null,
    groupId?: string,
  ): void {
    if (placement === 'local' && !worktreeId && workspaceId) {
      placement = this.defaultPlacementFor(workspaceId);
    }

    // Coalesce selection + unread into one DB write, and let the session's event read run ahead of it.
    let release!: () => void;
    const sessionReady = new Promise<void>(resolve => {
      release = resolve;
    });

    this.store.batch(
      () => {
        this.store.setActive(
          workspaceId,
          threadId,
          worktreeId,
          placement,
          parentId,
          groupId,
        );

        this.attention.seen(threadId);
        this.promptSuggestions.viewed(threadId);
      },
      {after: () => sessionReady},
    );

    this.broadcastWorkspace();
    void this.broadcastSession().finally(release);
  }

  /**
   * Whether a thread or worktree is out of sight because it's in Cloud and the `cloud` flag is off. Its data stays, and
   * it comes back when the flag does. A disconnected Cloud hides nothing: its threads show, with the error, until the
   * user reconnects.
   */
  cloudHidden(item: {placement?: 'local' | 'cloud'}): boolean {
    return item.placement === 'cloud' && !this.cloud.enabled;
  }

  /**
   * Brings the app in line with whether Cloud can run threads now, after settings change and at startup.
   *
   * - A blank thread being started in Cloud (its main checkout or a cloud worktree) moves back to this computer when
   *   Cloud is turned off or disconnected; otherwise its first message would make a thread there.
   * - With the flag off, Cloud goes away entirely: an open cloud thread gives way to a blank one on this computer, cloud
   *   turns and their commands stop, and the project machines are stopped rather than left running until they idle out.
   *
   * Returns whether the open thread changed, so the caller sends the session again.
   */
  cloudChanged(): boolean {
    const {store} = this;
    let moved = false;

    if (!this.cloud.enabled) {
      for (const t of store.threads.filter(x => x.placement === 'cloud')) {
        if (this.threads.busy(t.id)) this.stop(t.id);
        this.threads.stopJobs(t.id);
      }

      void this.cloud.stopAll();
      const open = store.thread(store.activeThreadId);

      if (open && this.cloudHidden(open)) {
        store.setActive(
          open.workspaceId,
          null,
          null,
          this.env.cloudOnly ? 'cloud' : 'local',
        );

        moved = true;
      }
    }

    if (this.env.cloudOnly) {
      if (
        !store.activeThreadId &&
        !store.overview &&
        !store.board &&
        store.draftPlacement !== 'cloud'
      ) {
        store.setActive(
          store.activeWorkspaceId,
          null,
          store.draftWorktreeId,
          'cloud',
          null,
          store.draftGroupId,
        );

        return true;
      }

      return moved;
    }

    if (store.activeThreadId || this.placements().includes('cloud'))
      return moved;
    const worktree = store
      .workspace(store.activeWorkspaceId)
      ?.worktrees?.find(w => w.id === store.draftWorktreeId);

    if (store.draftPlacement !== 'cloud' && worktree?.placement !== 'cloud')
      return moved;
    store.setActive(
      store.activeWorkspaceId,
      null,
      null,
      'local',
      null,
      store.draftGroupId,
    );

    return true;
  }

  /** Looks for new models if the last look was too long ago; set by a host that refreshes them in the background. */
  refreshModelsIfDue?: () => void;

  /** The computer woke up: timers stood still while it slept. */
  resume(): void {
    this.follows?.resume();
    this.botEvents?.resume();
    this.refreshModelsIfDue?.();
  }

  /** Whether the app's window is focused, as the app last said with `windowFocus`; false until it says. */
  focused = false;

  /**
   * The app's window came to the front or went to the back. Pushed by the app rather than asked for, so the host can
   * run in another process. Coming to the front makes the open thread's finished turn seen.
   */
  windowFocus(focused: boolean): void {
    this.focused = focused;
    if (focused) this.refreshModelsIfDue?.();
    if (focused && this.attention.seen(this.store.activeThreadId))
      this.broadcastWorkspace();
  }

  /** Latest pane & sidebar UI layout reported by the renderer, keyed by thread ID. */
  private readonly threadLayouts = new Map<string, ThreadUiLayout>();

  /** Last timestamp (ms) the agent issued a layout/browser command for a thread. */
  private readonly agentLayoutActionAt = new Map<string, number>();

  /** Latest active thread (or null when none is selected) reported by each connected renderer client, used to assign pane commands to one client. */
  private readonly paneClients = new Map<
    string,
    {threadId: string | null; canOpenBrowser: boolean; seenAt: number}
  >();

  /** Pending renderer acknowledgments for host-issued PaneCommands. */
  private readonly pendingPaneAcks = new Map<
    string,
    {
      resolve: (ack: {ok: boolean; error?: string}) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private paneReqSeq = 0;

  /** Picks one client for a PaneCommand: prefers a client showing the target thread, otherwise one background client (desktop first). */
  private selectPaneClient(
    threadId: string,
  ): {clientId: string; background: boolean} | null {
    const staleBefore = Date.now() - 60_000;

    let active: {
      clientId: string;
      canOpenBrowser: boolean;
      seenAt: number;
    } | null = null;

    let bg: {clientId: string; canOpenBrowser: boolean; seenAt: number} | null =
      null;

    for (const [clientId, info] of this.paneClients) {
      if (info.seenAt < staleBefore) {
        this.paneClients.delete(clientId);
        continue;
      }

      if (info.threadId === threadId) {
        if (
          !active ||
          (info.canOpenBrowser && !active.canOpenBrowser) ||
          (info.canOpenBrowser === active.canOpenBrowser &&
            info.seenAt > active.seenAt)
        ) {
          active = {clientId, ...info};
        }
      } else if (
        !bg ||
        (info.canOpenBrowser && !bg.canOpenBrowser) ||
        (info.canOpenBrowser === bg.canOpenBrowser && info.seenAt > bg.seenAt)
      ) {
        bg = {clientId, ...info};
      }
    }

    if (active) return {clientId: active.clientId, background: false};
    if (bg) return {clientId: bg.clientId, background: true};

    return null;
  }

  /** Dispatches a PaneCommand to one assigned renderer client and waits for its acknowledgment. */
  dispatchPaneCommand(
    command: PaneCommand,
  ): Promise<{ok: boolean; error?: string}> {
    this.paneReqSeq += 1;
    const requestId = `pane-${Date.now()}-${this.paneReqSeq}`;

    // Browser opens wait for navigation (up to 30s); other pane commands complete quickly.
    const timeoutMs =
      command.action === 'open' && command.target.kind === 'browser'
        ? 35_000
        : 5_000;

    const assigned = this.selectPaneClient(command.threadId);

    const dispatchedEntry = assigned
      ? this.paneClients.get(assigned.clientId)
      : undefined;

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (
          assigned &&
          this.paneClients.get(assigned.clientId) === dispatchedEntry
        ) {
          this.paneClients.delete(assigned.clientId);
        }

        this.pendingPaneAcks.delete(requestId);
        resolve({
          ok: false,
          error:
            'Renderer did not acknowledge the pane command (the thread may not be active in the UI).',
        });
      }, timeoutMs);

      this.pendingPaneAcks.set(requestId, {resolve, timer});
      this.events.push('paneCommand', {
        ...command,
        requestId,
        background: assigned?.background ?? false,
        ...(assigned ? {targetClientId: assigned.clientId} : {}),
      });
    });
  }

  ackPaneCommand(ack: PaneCommandAck): void {
    const pending = this.pendingPaneAcks.get(ack.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPaneAcks.delete(ack.requestId);
    pending.resolve({ok: ack.ok, ...(ack.error ? {error: ack.error} : {})});
  }

  setThreadLayout(threadId: string | null, layout: ThreadUiLayout): void {
    if (layout.clientId) {
      this.paneClients.delete(layout.clientId);

      if (!layout.disconnected) {
        this.paneClients.set(layout.clientId, {
          threadId,
          canOpenBrowser: Boolean(layout.canOpenBrowser),
          seenAt: Date.now(),
        });

        if (this.paneClients.size > 32) {
          const oldest = this.paneClients.keys().next().value;
          if (oldest) this.paneClients.delete(oldest);
        }
      }
    }

    if (!threadId || layout.disconnected) return;

    // Refresh insertion order for true LRU eviction.
    this.threadLayouts.delete(threadId);
    this.threadLayouts.set(threadId, layout);

    if (this.threadLayouts.size > 200) {
      const oldest = this.threadLayouts.keys().next().value;
      if (oldest && oldest !== threadId) this.threadLayouts.delete(oldest);
    }
  }

  threadLayout(threadId: string): ThreadUiLayout | undefined {
    return this.threadLayouts.get(threadId);
  }

  clearThreadLayout(threadId: string): void {
    this.threadLayouts.delete(threadId);
    this.agentLayoutActionAt.delete(threadId);
  }

  markAgentLayoutAction(threadId: string): void {
    this.agentLayoutActionAt.delete(threadId);
    this.agentLayoutActionAt.set(threadId, Date.now());

    if (this.agentLayoutActionAt.size > 200) {
      const oldest = this.agentLayoutActionAt.keys().next().value;
      if (oldest && oldest !== threadId)
        this.agentLayoutActionAt.delete(oldest);
    }
  }

  agentLayoutActionTime(threadId: string): number {
    return this.agentLayoutActionAt.get(threadId) ?? 0;
  }

  /** A page covers the open thread (settings, usage, the Bots list), as the app last said with `coverThread`. */
  threadCovered = false;

  /**
   * A page came over the open thread, or went: while one does, the user isn't looking at the thread, so its finished
   * turn turns unread. The page going makes the open thread's finished turn seen, as the window coming to the front does.
   */
  coverThread(covered: boolean): void {
    this.threadCovered = covered;
    if (!covered) this.promptSuggestions.viewed(this.store.activeThreadId);
    if (
      !covered &&
      this.focused &&
      this.attention.seen(this.store.activeThreadId)
    )
      this.broadcastWorkspace();
  }

  /** The user clicked a notification about a thread: open it. */
  notificationClicked(threadId: string): void {
    const meta = this.store.thread(threadId);
    if (!meta) return;
    this.activate(meta.workspaceId, threadId);
    // In front of any page, e.g. a bot's card the user was told about while in settings.
    this.events.push('showThread', {threadId});
  }

  /** How many workspaces the user has; a bot's own folder isn't one. */
  projectCount(): number {
    return this.store.workspaces.filter(p => !this.bots.ofWorkspace(p.id))
      .length;
  }

  /** A checkout's folders, for a terminal opened in it: a worktree's copies of git folders, if it is one. */
  placeFolders(place: Place): {name: string; path: string}[] {
    const project = this.store.workspace(place.workspaceId);
    if (!project) throw new Error('Project not found.');
    const worktree = place.worktreeId
      ? project.worktrees?.find(w => w.id === place.worktreeId)
      : undefined;

    if (place.worktreeId && !worktree) throw new WorktreeNotFoundError();

    return sandboxMounts(project.sources, worktree);
  }
}

/**
 * Single source of truth for MCP server configs: `mcp/servers.json` in `storage.documents` (cloud Postgres when signed in,
 * local Postgres when offline). On a local host, if the database has no document yet and a legacy `~/.n8n-loop/mcp.json`
 * exists on disk, its servers are imported once into the database and the file is never read or written again.
 */
async function openMcpConfig(
  storage: Storage,
  cloudOnly: boolean,
): Promise<{store: McpConfigStore; refresh: () => Promise<boolean>}> {
  const name = 'mcp/servers.json';
  let cached = await storage.documents.read(name);

  if (cached === undefined && !cloudOnly) {
    const legacyFile = globalMcpFile();

    if (existsSync(legacyFile)) {
      try {
        const parsed = parseMcpFile(
          legacyFile,
          readFileSync(legacyFile, 'utf8'),
        );

        if (parsed.error) {
          console.warn(
            `Skipped migrating legacy ${legacyFile}: ${parsed.error}`,
          );
        } else if (Object.keys(parsed.servers).length > 0) {
          const migrated = `${JSON.stringify({mcpServers: parsed.servers}, null, 2)}\n`;
          await storage.documents.write(name, migrated);
          cached = migrated;
        }
      } catch (err) {
        console.warn(`Couldn't migrate legacy ${legacyFile}:`, err);
      }
    }
  }

  const doc: McpDocument = {
    read: () => cached,
    write: async (text: string) => {
      await storage.documents.write(name, text);
      cached = text;
    },
  };

  return {
    store: new DocumentMcpConfig(doc, name, {allowLocal: !cloudOnly}),
    refresh: async () => {
      const next = await storage.documents.read(name);
      if (next === cached) return false;
      cached = next;

      return true;
    },
  };
}

/** A message without what only the queue keeps of it. */
const plain = ({
  id,
  text,
  attachments,
  intent,
  external,
  edited,
  typed,
  firstTurn,
  telemetrySource,
}: OutgoingMessage & {id: string}): OutgoingMessage & {id: string} => ({
  id,
  text,
  attachments,
  ...(intent && {intent}),
  ...(external && {external}),
  ...(edited && {edited}),
  ...(typed && {typed}),
  ...(firstTurn && {firstTurn}),
  ...(telemetrySource && {telemetrySource}),
});

/** The inbox item for a message, which gets an id when it has none yet. */
const outgoingItem = (message: OutgoingMessage): InboxItem =>
  messageItem(plain({...message, id: message.id ?? randomUUID()}));
