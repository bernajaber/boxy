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
  DocumentMcpConfig,
  emptyMcpRuntime,
  globalMcpFile,
  type McpConfigStore,
  type McpDocument,
  type McpProject,
  McpRegistry,
  type McpRuntime,
  McpService,
  parseMcpFile,
} from '@n8n-werk/mcp';
import {projectBoardStages} from '@n8n-werk/protocol/host-api/board';
import type {
  ModelPricing,
  Placement,
  SessionInfo,
  Workspace,
} from '@n8n-werk/protocol/host-api/types';
import {noopTelemetry, type TelemetryClient} from '@n8n-werk/telemetry';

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
import {FileDocuments, fileStorage} from './data/file-storage';
import {PgOrgEventStore} from './data/pg/pg-org-events';
import {isPgStorage} from './data/pg/pg-storage';
import {DocumentScratchpadStorage} from './data/scratchpad-storage';
import type {Storage} from './data/storage';
import {watchThreadAt} from './dir-watch';
import type {HostEnv} from './env';
import type {HostEvents} from './events';
import {CheckoutWatch, FileWatch} from './file-watch';
import {fullAccessGate} from './full-access-gate';
import {GitLocks} from './git/git-locks';
import {GitQueue, type GitPlace} from './git/git-queue';
import {localThreadRepos} from './git/thread-repos';
import {createGithubWriteGate} from './github-write-gate';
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
import {MessageQueue, type OutgoingMessage} from './threads/message-queue';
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
import {WorkspaceFeed} from './workspace-feed';
import {WorkspaceFileIndex} from './workspace/file-index';

/** A checkout: a project's main one (`worktreeId` null) or one of its worktrees. */
export interface Place {
  projectId: string;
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
  closeProject(projectId: string): void;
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

  /** n8n Werk's own happenings, fed as they happen, for bots' triggers. */
  readonly loopEvents: LoopTriggerSource;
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
  /** Includes startup and final lease release, even when the session isn't running yet or anymore. */
  /** Active turn write-lease heartbeat timers keyed by thread id. */
  private readonly turnLeases = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  /** Threads currently in `startTurn` async pre-flight, guarded synchronously against concurrent starts. */
  private readonly startingTurns = new Set<string>();
  /** Aborted by the next Stop in each thread; under null, by one for a message whose thread is still to be made. */
  private readonly stops = new Map<string | null, AbortController>();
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
  /** In-flight tool call metadata keyed by `callId`, for approval and failure telemetry. */
  private readonly activeToolCalls = new Map<
    string,
    {tool: string; turnToken?: number}
  >();
  /** Pending approval metadata keyed by `requestId`, for `approval_responded` and denial filtering. */
  private readonly pendingApprovals = new Map<
    string,
    {toolName: string; callId?: string}
  >();
  /** Tool `callId`s whose approval was rejected, so they aren't counted as `tool_failed`. */
  private readonly deniedToolCalls = new Set<string>();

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

  /** Resolves the tool or action name for a pending approval request, for telemetry. */
  approvalToolName(requestId: string): string {
    return this.pendingApprovals.get(requestId)?.toolName ?? 'unknown';
  }
  /** Pages and files shown before they're part of a thread, served on the preview scheme. */
  readonly previewStage: PreviewStage;
  /** The workspace as windows were last told it: pushes carry only what changed since. */
  readonly workspaceFeed: WorkspaceFeed;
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
      projectName: id => store.project(id)?.name,
      stageName: (projectId, stageId) =>
        projectBoardStages(store.project(projectId)?.board).find(
          s => s.id === stageId,
        )?.name,
      ofBot: id => {
        const t = store.thread(id);

        return !!t && !!this.bots.ofProject(t.projectId);
      },
      events: id => this.threads.cachedEvents(id),
      boardEnabled: () => settings.featureFlag('board'),
    });

    this.workspaceFeed = new WorkspaceFeed(
      () => this.workspace(),
      update => this.events.push('workspaceChanged', update),
      store.epoch,
    );

    this.triggers.add(this.loopEvents);

    // A deleted thread's schedules and waiting messages go with it, however it was deleted.
    store.onDeleted = id => {
      this.queue.clear(id);
      this.threadRoutines?.removeThread(id);
      this.follows?.removeThread(id);
      this.commitTrackers.delete(id);
      this.stopTurn(id);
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
          !this.bots.ofProject(meta.projectId)
        ) {
          const place = {
            projectId: meta.projectId,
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

        const botProjects = new Set(bots.map(b => b.projectId));

        return store.projects.some(
          p =>
            !botProjects.has(p.id) &&
            p.hooks?.some(h => h.enabled && h.trigger === 'git:commit'),
        );
      },
      listRepos: () => {
        if (env.cloudOnly) return [];
        const botProjects = new Set(this.bots.all().map(b => b.projectId));

        return store.projects.flatMap(p =>
          botProjects.has(p.id)
            ? []
            : p.sources.flatMap(s =>
                s.kind === 'folder'
                  ? [{projectId: p.id, folderPath: s.path}]
                  : [],
              ),
        );
      },
      onCommit: info => {
        const project = store.project(info.projectId);
        const threadId = attributeCommitThread({
          branch: info.branch,
          worktrees: (project?.worktrees ?? []).map(w => ({
            id: w.id,
            placement: w.placement,
            branches: w.repos.map(r => r.branch),
          })),
          threads: store.threads.filter(t => t.projectId === info.projectId),
          running: id => this.threads.running(id),
          activeThreadId: store.activeThreadId,
        });

        this.loopEvents.committed({...info, ...(threadId && {threadId})});

        if (project && !this.bots.ofProject(info.projectId)) {
          const matchingWorktree = (project.worktrees ?? []).find(
            w =>
              w.placement !== 'cloud' &&
              w.repos.some(r => r.branch === info.branch),
          );

          void this.scripts.runHooksForTrigger(
            {
              projectId: info.projectId,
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

    this.scripts = new ScriptRunner(store, projectId =>
      push('scriptsChanged', {projectId}),
    );

    if (mcpStore) {
      this.mcpService = new McpService({
        config: mcpStore,
        secrets: settings.mcpSecrets,
        auth: settings.mcpAuth,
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
      runtime: (projectId, threadId, skillDirs, toolOutputFiles) =>
        this.runtime(projectId, threadId, skillDirs, toolOutputFiles),
      globalSkillDirs: linuxSkills
        ? threadId =>
            this.settings.sandbox && !this.isCloudThread(threadId)
              ? this.skillSources.globalSkillDirs()
              : undefined
        : undefined,
      images: this.env.images,
      longTerm: {
        render: async (projectId, threadId) =>
          !memoryOn(store, projectId)
            ? ''
            : longTermForObserver(
                this.memory,
                threadMemoryScopes(
                  store,
                  projectId,
                  threadId,
                  projectsEnabled(this),
                ),
              ),
        durable: () => {},
        sessionSummary: (projectId, threadId, title, observations) => {
          if (!memoryOn(store, projectId) || !isPgStorage(this.storage)) return;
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
              metadata: {projectId},
            })
            .then(() => {
              // Deleted meanwhile, when this summary wasn't there to delete yet.
              if (!store.thread(threadId))
                return eventStore.removeSummary(threadId);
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
      ownRules: (projectId, threadId) => {
        const bot = botForThread(this, projectId, threadId);
        if (!bot) return null;

        return {
          rules: () => bot.rules ?? [],
          remember: rules => this.bots.remember(bot.id, rules),
        };
      },
      middleware: (projectId, threadId) => {
        const owner = () => botForThread(this, projectId, threadId);
        const list = [
          autoGate(this, projectId, threadId),
          fullAccessGate(this, threadId),
          createGithubWriteGate({
            isBot: () => Boolean(owner()),
            isGithub: (server, client) =>
              client === 'github' ||
              this.mcpService?.signInClientOf(
                server,
                this.isCloudThread(threadId)
                  ? null
                  : (this.mcpProject(projectId, threadId) ?? null),
              ) === 'github',
          }),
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

          if (!this.activeToolCalls.has(event.callId)) {
            if (active) active.toolCalls += 1;
          }

          this.activeToolCalls.set(event.callId, {
            tool: event.tool,
            turnToken: active?.turnToken,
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
          const pending = this.pendingApprovals.get(event.requestId);
          this.pendingApprovals.delete(event.requestId);

          if (!event.approved && pending?.callId) {
            this.deniedToolCalls.add(pending.callId);
          }
        }

        if (event.type === 'tool.finished') {
          const toolEntry = this.activeToolCalls.get(event.callId);
          const toolName = toolEntry?.tool ?? 'unknown';
          this.activeToolCalls.delete(event.callId);
          const wasDenied = this.deniedToolCalls.delete(event.callId);

          if (!event.ok && !wasDenied) {
            const parts = toolName.startsWith('mcp__')
              ? toolName.split('__')
              : undefined;

            const mcpServer = parts && parts.length >= 3 ? parts[1] : undefined;
            const errorType = classifyToolError(event.summary);

            this.telemetry.track('tool_failed', {
              tool_name: toolName,
              ...(mcpServer ? {mcp_server: mcpServer} : {}),
              error_type: errorType,
            });

            if (errorType === 'exception') {
              this.telemetry.captureError(new Error(event.summary), {
                error_source: 'tool_execution',
                handled: true,
                tool_name: toolName,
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
          const isBot = Boolean(meta && this.bots.ofProject(meta.projectId));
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
            source: isBot ? 'bot' : 'user',
          });

          if (
            meta &&
            !meta.reviewOf &&
            meta.placement === 'local' &&
            !this.bots.ofProject(meta.projectId)
          ) {
            const place = {
              projectId: meta.projectId,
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
        const cloud = meta && store.project(meta.projectId)?.cloud;
        if (
          meta &&
          cloud?.state === 'setting-up' &&
          cloud.setupThreadId === threadId
        )
          store.updateCloud(meta.projectId, {state: 'ready'});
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
          !this.bots.ofProject(meta.projectId)
        ) {
          void this.scripts.runHooksForTrigger(
            {
              projectId: meta.projectId,
              worktreeId: meta.worktreeId,
              placement: 'local',
            },
            'agent:finished',
            {WERK_THREAD_ID: threadId, LOOP_THREAD_ID: threadId},
          );
        }
      },
      onTurnStopped: (threadId, withdrawn) => {
        this.todos?.onThreadChanged(threadId);
        if (withdrawn) return;
        void this.snapshots?.request(threadId);
        // Stopped to send it a message right away, it carries on with that: not an ending anyone waits for.
        if (!this.queue.list(threadId).some(m => m.interrupting))
          this.loopEvents.turnFinished(threadId);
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
          if (!meta) return;
          const wasActive = store.activeThreadId === threadId;

          // It's there for more than that message.
          if (
            meta.pinned ||
            meta.archivedAt ||
            this.bots.ofThread(threadId) ||
            this.isStartingTurn(threadId) ||
            this.threads.running(threadId) ||
            this.queue.list(threadId).length
          ) {
            // The window puts the message back in the box once the thread is shown without it.
            if (wasActive) void this.broadcastSession();

            return;
          }

          this.threads.discard(threadId);
          this.queue.clear(threadId);
          // If the withdrawn thread was this project's cloud setup thread, don't leave cloud stuck in 'setting-up'.
          const cloud = store.project(meta.projectId)?.cloud;
          if (cloud?.state === 'setting-up' && cloud.setupThreadId === threadId)
            store.updateCloud(
              meta.projectId,
              cloud.boxId ? {state: 'ready', setupThreadId: undefined} : null,
            );
          void store.deleteThread(threadId);
          // Back to a blank thread in the same place, cloud included.
          if (wasActive)
            this.activate(
              meta.projectId,
              null,
              meta.worktreeId,
              meta.placement,
              meta.startedBy,
              meta.workspaceGroupId,
            );
          else this.broadcastWorkspace();
        });
      },
    });

    this.gitQueue = new GitQueue({
      busy: place => this.busyIn(place),
      placeOf: threadId => {
        const t = store.thread(threadId);
        if (!t) return undefined;
        const {worktreeId} = t;
        const w = store.projectRepo.worktree(t.projectId, worktreeId);

        return {
          projectId: t.projectId,
          worktreeId,
          placement: w ? (w.placement ?? 'local') : t.placement,
        };
      },
      cancel: threadId => this.stopTurn(threadId),
      onChanged: () => this.broadcastWorkspace(),
      onFinished: outcome => {
        push('gitJobFinished', outcome);
        this.loopEvents.gitFinished(outcome);
      },
      onFree: threadId => this.queue.resume(threadId),
    });

    const waitingFrom = new Map<string, string>();
    this.queue = new MessageQueue({
      running: threadId => this.threads.running(threadId),
      starting: threadId => this.isStartingTurn(threadId),
      held: threadId => this.gitQueue.holds(threadId),
      botHeld: threadId =>
        this.store.thread(threadId)?.board?.botReview?.phase === 'waiting',
      contextFull: threadId =>
        this.threads.lastTurnStatus(threadId) === 'context-full',
      archived: threadId => {
        const meta = this.store.thread(threadId);

        return !meta || Boolean(meta.archivedAt);
      },
      start: (threadId, message) => this.startTurn(threadId, message),
      steer: (threadId, {text, attachments, intent}) =>
        this.threads.liveSession(threadId)?.steer(text, attachments, intent) ??
        false,
      unsteer: (threadId, index) =>
        this.threads.liveSession(threadId)?.unsteer(index) ?? false,
      cancel: threadId => void this.threads.liveSession(threadId)?.cancel(),
      // In the data folder even with a shared database: only this host can send them.
      ...(!env.ephemeral && {documents: new FileDocuments(env.dataDir)}),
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
  ): Promise<AppContext> {
    // Empty storage normally triggers legacy file migration. Hosts that override MCP never open or migrate it.
    const mcpStore = env.mcp
      ? undefined
      : await openMcpConfig(storage, Boolean(env.cloudOnly));

    const ctx = new AppContext(settings, store, env, events, storage, mcpStore);

    const mem = await composeMemory({
      env,
      storage,
      settings,
      store,
      events,
      memoryModel: (projectId, threadId) =>
        ctx.runtime(projectId, threadId).memoryModel,
      skillDirs: projectId => ctx.mcpProject(projectId)?.dirs ?? [],
      extraSkillRoots: () => ctx.skillSources.extraRoots(),
      learnedFor: projectId => ctx.learnedFor(projectId),
      telemetry: ctx.telemetry,
    });

    (ctx as {memory: HostMemoryStore}).memory = mem.memory;
    (ctx as {memoryCalls: MemoryCallLog}).memoryCalls = mem.memoryCalls;
    (ctx as {learnedSkills: SkillStores}).learnedSkills = mem.learnedSkills;
    (ctx as {skillWatch: SkillWatch}).skillWatch = mem.skillWatch;
    (ctx as {dreamer: Dreamer}).dreamer = mem.dreamer;
    (ctx as {memoryWatch: MemoryWatch}).memoryWatch = mem.memoryWatch;

    (ctx as {bots: Bots}).bots = await composeBots(ctx);
    (ctx as {mods: ModManager}).mods = await composeMods(ctx);
    const todos = new TodoService(ctx);
    await todos.open();
    (ctx as {todos: TodoService}).todos = todos;
    moveOldAutomations(ctx);
    (ctx as {threadRoutines: ThreadRoutines}).threadRoutines =
      await composeThreadRoutines(ctx);

    // Before anything can add to it.
    await ctx.queue.restore();
    ctx.bots.start();

    if (
      env.mcpEvents &&
      ctx.mcpService &&
      !env.ephemeral &&
      !env.reviewProfile
    ) {
      const {ThreadFollows} = await import('./threads/thread-follows');
      ctx.follows = await ThreadFollows.open(ctx, ctx.mcpService);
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
          t.projectId === place.projectId &&
          t.worktreeId === place.worktreeId &&
          (place.worktreeId !== null || t.placement === place.placement),
      )
      .map(t => t.id);
  }

  /** Those of them with a turn running, or about to: preparing one takes a moment before its status says so. */
  busyIn(place: GitPlace): string[] {
    return this.threadsIn(place).filter(
      id => this.threads.status(id) !== 'idle' || this.isStartingTurn(id),
    );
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
      return this.cloud.repos(meta.projectId, threadId).catch(() => []);

    return localThreadRepos(this.store, threadId);
  }

  /** Whether `startTurn` is currently in async pre-flight for `threadId`. */
  isStartingTurn(threadId: string): boolean {
    return this.startingTurns.has(threadId);
  }

  /** Aborts at the next Stop in the thread, for a message on its way there: it has no turn to cancel yet. */
  stopSignal(threadId: string | null): AbortSignal {
    let stop = this.stops.get(threadId);

    if (!stop) {
      stop = new AbortController();
      this.stops.set(threadId, stop);
    }

    return stop.signal;
  }

  /** Stops the thread's turn, also one that is still starting; with null, messages whose thread is still to be made. */
  stopTurn(threadId: string | null): void {
    this.stops.get(threadId)?.abort();
    this.stops.delete(threadId);
    if (threadId) this.threads.liveSession(threadId)?.cancel();
  }

  /** The turn runs now, or couldn't start: then no end of it sets off a git change that waited for it. */
  private doneStarting(threadId: string): void {
    this.startingTurns.delete(threadId);
    this.gitQueue.check();
  }

  /** Starts a turn in the thread with a message whose attachments are already saved with it. */
  async startTurn(
    threadId: string,
    {
      text,
      attachments,
      intent,
      external,
      edited,
      typed,
      firstTurn,
    }: OutgoingMessage,
    canStart?: () => boolean,
    stop = this.stopSignal(threadId),
  ): Promise<void> {
    if (this.startingTurns.has(threadId) || this.threads.running(threadId)) {
      throw new Error('The agent is still working.');
    }

    this.startingTurns.add(threadId);

    const TURN_LEASE_TTL_MS = 45_000;
    const TURN_LEASE_RENEW_MS = 15_000;
    let leaseAcquired = false;
    let session;

    try {
      // The import reads threads' logs, which mustn't have this turn's calls yet: those are recorded as they end.
      await this.usage.ensureImported().catch(err => {
        console.warn("Couldn't import usage from before the ledger:", err);
      });

      const acquired = await this.store.acquireThreadLease(
        threadId,
        TURN_LEASE_TTL_MS,
      );

      if (!acquired) {
        throw new Error('This thread is currently running on another device.');
      }

      leaseAcquired = true;

      await this.threads.recoverTurn(threadId);
      await this.ensureCatalogForModel(this.store.thread(threadId)?.modelId);
      session = await this.threads.session(threadId);

      if (session.running) {
        leaseAcquired = false;
        throw new Error('The agent is still working.');
      }

      const meta = this.store.thread(threadId);

      if (canStart && !canStart())
        throw new Error('This delivery is no longer ready.');

      // Picking an archived thread back up brings it back.
      if (meta?.archivedAt && !stop.aborted) {
        this.store.updateThread(threadId, {archivedAt: undefined});
        this.broadcastWorkspace();
      }
    } catch (err) {
      if (leaseAcquired) {
        await this.store.releaseThreadLease(threadId).catch(() => {});
      }

      // Not before: this would release the lease of a turn started meanwhile.
      this.doneStarting(threadId);
      throw err;
    }

    const existingTimer = this.turnLeases.get(threadId);
    if (existingTimer) clearInterval(existingTimer);

    let renewal: Promise<void> | undefined;
    const renewTimer = setInterval(() => {
      if (renewal) return;
      renewal = this.store
        .acquireThreadLease(threadId, TURN_LEASE_TTL_MS)
        .then(stillHeld => {
          if (!stillHeld) {
            clearInterval(renewTimer);

            if (this.turnLeases.get(threadId) === renewTimer) {
              this.turnLeases.delete(threadId);
            }

            // Lease was lost (e.g. laptop slept and another device took over): cancel local turn to prevent split-brain writes.
            void this.threads.liveSession(threadId)?.cancel();
          }
        })
        .catch(() => {})
        .finally(() => {
          renewal = undefined;
        });
    }, TURN_LEASE_RENEW_MS);

    renewTimer.unref?.();
    this.turnLeases.set(threadId, renewTimer);

    const turnToken = ++this.nextTurnToken;
    this.pendingTurnTokens.set(threadId, turnToken);

    try {
      void withUsage(
        {
          threadId,
          observer: createTelemetryAiObserver(this.telemetry),
        },
        () =>
          session.handle(
            {
              type: 'session.message',
              text,
              attachments,
              ...(intent ? {intent} : {}),
              ...(external ? {external} : {}),
              ...(edited ? {edited: true} : {}),
              ...(typed ? {typed: true} : {}),
            },
            firstTurn,
          ),
      )
        // Turns can run for minutes, so callers don't wait for them; progress arrives as events.
        .catch((err: Error) => {
          console.error('Session error:', err);
          this.telemetry.captureError(err, {
            error_source: 'session_turn',
            handled: true,
          });
        })
        .finally(() => {
          this.pendingTurnTokens.delete(threadId);

          if (this.activeTurns.get(threadId)?.turnToken === turnToken) {
            this.activeTurns.delete(threadId);
          }

          this.cleanupTurnToolCalls(turnToken);

          return this.releaseTurnLease(threadId, renewal);
        });

      // Stopped while it was starting: it ends as a turn stopped right after its start does.
      if (stop.aborted) session.cancel();
    } finally {
      this.doneStarting(threadId);
    }
  }

  private cleanupTurnToolCalls(turnToken: number): void {
    for (const [callId, entry] of this.activeToolCalls) {
      if (entry.turnToken === turnToken) {
        this.activeToolCalls.delete(callId);
      }
    }
  }

  /** Releases this host's write lease and stops its renewal heartbeat for `threadId`. */
  private async releaseTurnLease(
    threadId: string,
    renewal?: Promise<void>,
  ): Promise<void> {
    const timer = this.turnLeases.get(threadId);

    if (timer) {
      clearInterval(timer);
      this.turnLeases.delete(threadId);
    }

    if (renewal) await renewal;
    await this.store.releaseThreadLease(threadId).catch(() => {});
  }

  /** Releases all active turn leases held by this host (called during host shutdown). */
  async releaseAllTurnLeases(): Promise<void> {
    const ids = [...this.turnLeases.keys()];
    await Promise.all(ids.map(id => this.releaseTurnLease(id)));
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
    projectId: string,
    threadId: string | null,
    skillDirs: readonly string[] = [],
    toolOutputFiles?: Set<string>,
  ) {
    const learned = this.learnedFor(projectId);
    let writable: string[] = [];
    const readOnly = [...skillDirs];

    // Opened when the sandbox is made, not when a skill is loaded: a sandbox made again later must still reach it.
    if (learned) {
      readOnly.push(learned.dir);

      try {
        mkdirSync(learned.stateRoot, {recursive: true});
        writable = [learned.stateRoot];
      } catch {
        // Scripts can't keep state; skills still load.
      }
    }

    const bot = this.bots.ofProject(projectId);
    const botRules = bot?.rules ?? [];
    let botDir: string | undefined;

    if (bot) {
      botDir = botFolder(this.env.dataDir, bot.id);
      mkdirSync(botDir, {recursive: true});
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
      projectId,
      threadId,
      this.cloud,
      writable,
      botRules,
      botDir,
      readOnly,
    );

    return {
      ...runtime,
      memoryModel:
        runtime.memoryModel && this.memoryCalls.tracking(runtime.memoryModel),
    };
  }

  /** The project's learned skills; none while its memory is off. */
  learnedFor(projectId: string) {
    if (!this.store.project(projectId) || !memoryOn(this.store, projectId))
      return undefined;

    return this.learnedSkills.for(
      projectMemoryScopes(this.store, projectId).project,
    );
  }

  /** The project's folders, where skills and `.mcp.json` live; in a thread's worktree when given one. */
  mcpProject(projectId: string, threadId?: string): McpProject | undefined {
    const worktree = threadId
      ? this.store.worktreeOf(projectId, threadId)
      : undefined;

    return this.projectIn(projectId, worktree);
  }

  /** The project's folders as seen from one of its worktrees, by id; its main checkout without one. */
  projectAt(projectId: string, worktreeId?: string): McpProject | undefined {
    return this.projectIn(
      projectId,
      this.store.projectRepo.worktree(projectId, worktreeId ?? null),
    );
  }

  private projectIn(
    projectId: string,
    worktree: StoredWorktree | undefined,
  ): McpProject | undefined {
    const project = this.store.project(projectId);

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
    if (await this.settings.refresh()) this.threads.invalidateAll();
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

  workspace(): Workspace {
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
    this.workspaceFeed.changed();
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
   * Opens a project, and a thread in it or a blank one, which will work in `worktreeId` (default: Local), as a
   * sub-thread of `parentId` when given.
   */
  activate(
    projectId: string | null,
    threadId: string | null,
    worktreeId: string | null = null,
    placement: 'local' | 'cloud' = this.env.cloudOnly ? 'cloud' : 'local',
    parentId: string | null = null,
    groupId?: string,
  ): void {
    // Coalesce selection + unread into one DB write, and let the session's event read run ahead of it.
    let release!: () => void;
    const sessionReady = new Promise<void>(resolve => {
      release = resolve;
    });

    this.store.batch(
      () => {
        this.store.setActive(
          projectId,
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
        this.stopTurn(t.id);
        this.threads.stopJobs(t.id);
      }

      void this.cloud.stopAll();
      const open = store.thread(store.activeThreadId);

      if (open && this.cloudHidden(open)) {
        store.setActive(
          open.projectId,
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
          store.activeProjectId,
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
      .project(store.activeProjectId)
      ?.worktrees?.find(w => w.id === store.draftWorktreeId);

    if (store.draftPlacement !== 'cloud' && worktree?.placement !== 'cloud')
      return moved;
    store.setActive(
      store.activeProjectId,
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
    this.activate(meta.projectId, threadId);
    // In front of any page, e.g. a bot's card the user was told about while in settings.
    this.events.push('showThread', {threadId});
  }

  /** How many workspaces the user has; a bot's own folder isn't one. */
  projectCount(): number {
    return this.store.projects.filter(p => !this.bots.ofProject(p.id)).length;
  }

  /** A checkout's folders, for a terminal opened in it: a worktree's copies of git folders, if it is one. */
  placeFolders(place: Place): {name: string; path: string}[] {
    const project = this.store.project(place.projectId);
    if (!project) throw new Error('Project not found.');
    const worktree = place.worktreeId
      ? project.worktrees?.find(w => w.id === place.worktreeId)
      : undefined;

    if (place.worktreeId && !worktree) throw new Error('Worktree not found.');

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
): Promise<McpConfigStore> {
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

  return new DocumentMcpConfig(doc, name, {allowLocal: !cloudOnly});
}
