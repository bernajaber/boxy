import {BIFROST_PROVIDER_ID, isLocalProvider} from '@n8n-werk/core';
import {HostError} from '@n8n-werk/protocol/host-api/errors';

import {AppContext} from './app-context';
import {fileStorage} from './data/file-storage';
import type {Storage} from './data/storage';
import {Dispatcher, type Handlers} from './dispatcher';
import type {HostEnv} from './env';
import {HostEvents} from './events';
import {withGitPriority} from './git/git-host';
import {refreshRepoIdentities} from './git/repo-identity';
import {agentSessionsHandlers} from './handlers/agent-sessions-handlers';
import {boardHandlers} from './handlers/board-handlers';
import {botHandlers} from './handlers/bot-handlers';
import {bundleHandlers} from './handlers/bundle-handlers';
import {checksHandlers} from './handlers/checks-handlers';
import {cloudHandlers} from './handlers/cloud-handlers';
import {commitMessageHandlers} from './handlers/commit-message-handlers';
import {feedbackHandlers} from './handlers/feedback-handlers';
import {fileHandlers} from './handlers/file-handlers';
import {iconThemeHandlers} from './handlers/icon-theme-handlers';
import {importHandlers} from './handlers/import-handlers';
import {issueHandlers} from './handlers/issue-handlers';
import {keymapHandlers} from './handlers/keymap-handlers';
import {linkPreviewHandlers} from './handlers/link-preview-handlers';
import {mcpHandlers} from './handlers/mcp-handlers';
import {memoryHandlers} from './handlers/memory-handlers';
import {modHandlers} from './handlers/mod-handlers';
import {portsHandlers} from './handlers/ports-handlers';
import {scratchpadHandlers} from './handlers/scratchpad-handlers';
import {scriptsHandlers} from './handlers/scripts-handlers';
import {settingsHandlers} from './handlers/settings-handlers';
import {skillHandlers} from './handlers/skill-handlers';
import {terminalHandlers} from './handlers/terminal-handlers';
import {themeHandlers} from './handlers/theme-handlers';
import {threadHandlers} from './handlers/thread-handlers';
import {threadRoutineHandlers} from './handlers/thread-routine-handlers';
import {projectTaskStarter, todoHandlers} from './handlers/todo-handlers';
import {usageHandlers} from './handlers/usage-handlers';
import {viewStateHandlers} from './handlers/view-state-handlers';
import {voiceHandlers} from './handlers/voice-handlers';
import {projectHandlers} from './handlers/workspace-handlers';
import {worktreeHandlers} from './handlers/worktree-handlers';
import {hostId} from './host-id';
import {ticketPlan, validateProjectTicket} from './issues/issue-service';
import {projectLinear} from './issues/linear-cache';
import {projectCatchUpHandlers} from './issues/project-catch-up';
import {projectLauncher} from './issues/project-launch';
import {projectMemoryDiscoveryHandlers} from './issues/project-memory-discovery';
import {requireProjects} from './issues/projects-flag';
import {startCredentialCheck} from './settings-apply';
import {SettingsStore} from './stores/settings-store';
import {WorkspaceStore} from './stores/workspace-store';
import {WorkspaceRecords} from './stores/workspace/workspace-records';
import {ArchivePurger} from './threads/archive-purge';
import {continueAfterOlderApp} from './threads/older-restart';
import {ProcessSocket} from './threads/process-socket';
import {reviewHandlers} from './threads/review';
import {worktreeService} from './worktrees/worktree-service';

function hostHandlers(ctx: AppContext) {
  const worktrees = worktreeService(ctx);
  const threads = threadHandlers(ctx, worktrees);

  const projectTicketPlan: Handlers['projectTicketPlan'] = (
    workspaceId,
    groupId,
    mode,
  ) => {
    requireProjects(ctx);

    return projectLinear(ctx, workspaceId, groupId, mode);
  };

  const validate: Handlers['validateProjectTicket'] = (
    workspaceId,
    groupId,
    id,
  ) => {
    requireProjects(ctx);

    return validateProjectTicket(ctx, workspaceId, groupId, id);
  };

  return {
    ...settingsHandlers(ctx),
    ...projectHandlers(ctx),
    ...threads,
    // A diff opened in the window goes ahead of background git, such as a project switch's refreshes. Agent reviews
    // read theirs through the plain calls below, at normal priority.
    getFileDiff: (...args: Parameters<typeof threads.getFileDiff>) =>
      withGitPriority('high', async () => threads.getFileDiff(...args)),
    getFileDiffs: (...args: Parameters<typeof threads.getFileDiffs>) =>
      withGitPriority('high', async () => threads.getFileDiffs(...args)),
    ...reviewHandlers(ctx, threads.getFileDiffs, async (threadId, scope) => {
      const [log, pr] = await Promise.all([
        Promise.resolve(threads.getBranchLog(threadId, scope.base)).catch(
          () => null,
        ),
        Promise.resolve(threads.getBranchPr(threadId)).catch(() => null),
      ]);

      const lines: string[] = [];

      if (pr) {
        lines.push(
          `Pull request #${pr.number}: ${pr.title}${pr.author ? ` (by @${pr.author})` : ''}`,
        );
      }

      if (log) {
        lines.push(
          `Branch: ${log.branch ?? 'HEAD'} vs ${log.base ?? scope.base} (${log.ahead} commit${log.ahead === 1 ? '' : 's'} ahead)`,
        );

        const branchCommits =
          log.ahead > 0 ? log.commits.slice(0, log.ahead) : log.commits;

        if (branchCommits.length > 0) {
          lines.push(
            'Commits:\n' +
              branchCommits
                .slice(0, 20)
                .map(c => `- ${c.hash.slice(0, 7)} ${c.subject} (${c.author})`)
                .join('\n'),
          );
        }
      }

      return lines.join('\n');
    }),
    ...bundleHandlers(ctx),
    ...mcpHandlers(ctx),
    ...skillHandlers(ctx),
    ...themeHandlers(ctx),
    ...iconThemeHandlers(ctx),
    ...keymapHandlers(ctx),
    ...importHandlers(ctx),
    ...memoryHandlers(ctx),
    ...scratchpadHandlers(ctx),
    ...fileHandlers(ctx),
    ...usageHandlers(ctx),
    ...viewStateHandlers(ctx),
    ...worktreeHandlers(ctx, worktrees),
    ...issueHandlers(ctx),
    ...projectCatchUpHandlers(ctx),
    ...projectMemoryDiscoveryHandlers(ctx),
    projectTicketPlan,
    validateProjectTicket: validate,
    launchProjectTickets: projectLauncher(
      ctx,
      worktrees,
      (workspaceId, groupId, ids) => ticketPlan(ctx, workspaceId, groupId, ids),
    ),
    ...cloudHandlers(ctx),
    ...botHandlers(ctx),
    ...modHandlers(ctx),
    ...threadRoutineHandlers(ctx),
    ...boardHandlers(ctx),
    ...todoHandlers(ctx),
    startProjectTask: projectTaskStarter(ctx, worktrees),
    ...linkPreviewHandlers(ctx),
    ...checksHandlers(ctx),
    ...portsHandlers(ctx),
    ...scriptsHandlers(ctx),
    ...agentSessionsHandlers(ctx),
    ...commitMessageHandlers(ctx),
    ...terminalHandlers(ctx),
    ...voiceHandlers(ctx),
    ...feedbackHandlers(ctx),
  };
}

/** The calls the host serves itself. */
export type HostHandlers = ReturnType<typeof hostHandlers>;

/** Calls only the app running the host can serve (terminals on desktop, its dev-data switch). */
export type AppHandlers = Omit<Handlers, keyof HostHandlers>;

export interface HostOptions {
  /** Where the host runs: its data folder, secrets, sandboxes, and the desktop when there is one. */
  env: HostEnv;
  /** Pushes to every connected client. A new one is made when absent; pass one to keep subscribers across rebuilds. */
  events?: HostEvents;
  /**
   * How the host refreshes the models.dev catalog:
   * - `true` / `'background'` (default): refresh in the background after boot.
   * - `false` / `'offline'`: stay on the bundled snapshot (tests).
   * - `'on-demand'`: use the bundled snapshot and any on-disk cache; fetch only when a model's price is missing.
   */
  loadCatalog?: boolean | 'background' | 'on-demand' | 'offline';
  /** How often a background-policy host re-fetches the models.dev catalog while running (default: 6 hours). */
  catalogRefreshIntervalMs?: number;
  /** Where the host keeps what it saves; files in the data folder for whatever's absent. */
  storage?: Partial<Storage>;
  /**
   * Goes on by itself with turns that were cut off and messages that waited. For the app and the server: a command line
   * on the same data shows nobody those turns, and cuts them off again as it closes.
   */
  picksUpThreads?: boolean;
}

export interface Host {
  readonly context: AppContext;
  readonly events: HostEvents;
  readonly handlers: HostHandlers;
  /**
   * Serves the full contract once the app adds the calls only it can serve. `app` is read on every call, like the
   * handler table, so the app can rebuild its own parts.
   */
  dispatcher(app: () => AppHandlers): Dispatcher;
  /**
   * Attaches or detaches a signed-in cloud account on a live desktop host without restarting it or swapping
   * local storage. Passing `null` stops background sync and hides cloud-only features/threads while keeping
   * all local data untouched.
   */
  setAccount?(account: import('./boot').HostAccount | null): Promise<void>;
  /** Stops threads, writes the last snapshots (waiting at most `snapshotMs`) and closes MCP servers. */
  dispose(snapshotMs?: number): Promise<void>;
}

/** Longest dispose waits on the last snapshots by default. */
const DISPOSE_SNAPSHOT_MS = 5000;
/** How often a running host refreshes the models.dev catalog in the background. */
const CATALOG_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Shortest wait before coming back to the app tries again, e.g. after a refresh that failed offline. */
const EXPECTED_RPC_ERROR_PATTERNS = [
  /sign-in (?:was cancel(?:ed|led)|timed out|didn['’]t finish)/i,
  /sign-in (?:request has expired|callback is invalid)/i,
  /Allow Boxy to use your ChatGPT plan/i,
  /OpenAI didn['’]t approve this connection/i,
  /Subscription sign-in is only available|sign-in requires the desktop app/i,
  /^Enter the key again\b/i,
  /^The agent is still working\b/i,
  /^Folders can['’]t be attached\b/i,
  /^No (?:OpenAI|Google|xAI) API key found\b/i,
  /^Another worktree operation\b.*still running/i,
];

/** User-facing HostErrors, canceled/timed-out auth flows, and expected form/guardrail rejections. */
export function isExpectedRpcError(err: unknown): boolean {
  if (err instanceof HostError) return true;
  if (!(err instanceof Error)) return false;

  if (
    err.name === 'HostError' ||
    err.name === 'ClaudeCliError' ||
    err.name === 'AbortError' ||
    err.name === 'TimeoutError'
  ) {
    return true;
  }

  return EXPECTED_RPC_ERROR_PATTERNS.some(pattern => pattern.test(err.message));
}

const CATALOG_RETRY_MS = 5 * 60 * 1000;
const PICKUP_EVERY_MS = 30_000;

/**
 * Builds a host on `env`: stores, live threads, and handlers for every portable call of the host API. It needs nothing
 * from Electron, so the desktop app, a test or a later headless server can run it.
 */
export async function createHost({
  env,
  events = new HostEvents(),
  loadCatalog: fetchCatalog = true,
  catalogRefreshIntervalMs = CATALOG_REFRESH_INTERVAL_MS,
  storage,
  picksUpThreads = false,
}: HostOptions): Promise<Host> {
  const kept: Storage = {...fileStorage(env.dataDir), ...storage};
  const [settings, records, prefetchedJournalIds] = await Promise.all([
    SettingsStore.open(env, kept.documents),
    WorkspaceRecords.open(kept.workspace, hostId(env.dataDir)),
    kept.threadLog.journalIds
      ? kept.threadLog.journalIds()
      : Promise.resolve(null),
  ]);

  const store = await WorkspaceStore.open(
    settings.takeLegacyWorkspace(),
    env.dataDir,
    {
      records,
      threadLog: kept.threadLog,
      defaultPlacement: env.cloudOnly ? 'cloud' : 'local',
      prefetchedJournalIds,
    },
  );

  const catalogPolicy =
    fetchCatalog === false
      ? 'offline'
      : fetchCatalog === true
        ? 'background'
        : fetchCatalog;

  // A server's folder isn't kept, and nobody else on its machine uses it.
  const processSocket = env.cloudOnly
    ? undefined
    : await ProcessSocket.open(env.dataDir);

  const context = await AppContext.open(
    settings,
    store,
    env,
    events,
    kept,
    processSocket,
  );

  context.catalogPolicy = catalogPolicy;
  if (catalogPolicy === 'on-demand') await context.loadCachedCatalog();
  // Cloud may have been turned off since the app last ran with a thread open there.
  context.cloudChanged();
  const handlers = hostHandlers(context);

  // Show cached routes at once. Refresh their metadata before checking the gateway.
  const refreshGateways = () => {
    for (const c of settings.credentials)
      if (c.providerId === BIFROST_PROVIDER_ID)
        startCredentialCheck(context, c.id);
  };

  // Subscriptions keep their own list of models, which a new catalog alone doesn't change.
  const refreshSubscriptions = async () => {
    if (env.ephemeral) return;

    // One that can't be reached keeps the list it had.
    await Promise.allSettled(
      settings.credentials
        .filter(
          c =>
            c.authKind === 'claude-subscription' ||
            c.authKind === 'chatgpt-subscription',
        )
        .map(async c => handlers.discoverCredentialModels(c.id)),
    );
  };

  // An OpenAI-compatible endpoint, such as a LiteLLM proxy, lists its own models and prices, which change on its side, not
  // with the catalog: asked again on each refresh, so spend is counted at its current rates without opening Settings.
  // Local model servers (Ollama, LM Studio…) are left alone: they price nothing. A custom endpoint is asked wherever it
  // is, since a LiteLLM proxy often runs on this machine or the company network; one that's down fails fast.
  const refreshEndpoints = async () => {
    if (env.ephemeral) return;

    // One that can't be reached keeps the list it had.
    await Promise.allSettled(
      settings.credentials
        .filter(
          c =>
            c.adapter === 'openai-compatible' &&
            c.providerId !== BIFROST_PROVIDER_ID &&
            c.authKind !== 'chatgpt-subscription' &&
            c.authKind !== 'claude-subscription' &&
            c.baseURL &&
            !isLocalProvider(c.providerId),
        )
        .map(async c => handlers.discoverCredentialModels(c.id)),
    );
  };

  let catalogTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  if (catalogPolicy === 'background') {
    let downloadedAt = 0;
    let triedAt = 0;
    let refreshing = false;

    const runCatalogRefresh = (force: boolean) => {
      refreshing = true;
      triedAt = Date.now();

      return context
        .refreshCatalog({force})
        .then(() => {
          if (disposed || force) return;
          context.broadcastSettings();
        })
        .catch(err => console.error('Catalog refresh failed:', err))
        .then(async () => {
          const previous = downloadedAt;
          downloadedAt = await context.catalogDownloadedAt();
          if (disposed) return;
          refreshGateways();
          // Nothing new was downloaded, e.g. offline: subscriptions are asked once it is.
          await Promise.all([
            refreshEndpoints(),
            downloadedAt !== previous ? refreshSubscriptions() : undefined,
          ]);
        })
        .finally(() => {
          refreshing = false;
        });
    };

    void runCatalogRefresh(false);

    if (catalogRefreshIntervalMs > 0) {
      catalogTimer = setInterval(
        () => void runCatalogRefresh(true),
        catalogRefreshIntervalMs,
      );

      catalogTimer.unref?.();

      // The timer stands still while the computer sleeps, so coming back to the app checks too.
      context.refreshModelsIfDue = () => {
        if (disposed || refreshing) return;
        const now = Date.now();
        if (now - triedAt < CATALOG_RETRY_MS) return;
        if (now - downloadedAt < catalogRefreshIntervalMs) return;
        void runCatalogRefresh(true);
      };
    }
  } else {
    refreshGateways();
  }

  // Automatically remove archived threads past the configured archive window along with their blobs and orphaned worktrees.
  const archivePurger = new ArchivePurger(context, {
    removeWorktree: (workspaceId, worktreeId) =>
      handlers.removeWorktree(workspaceId, worktreeId, {
        threads: 'local',
        force: true,
      }),
  });

  if (!env.ephemeral) {
    // Projects made before repo identity was recorded, or whose folders' remotes changed since.
    void refreshRepoIdentities(store).catch(err =>
      console.error('Repo identity refresh failed:', err),
    );

    archivePurger.start();
  }

  let pickupTimer: ReturnType<typeof setInterval> | undefined;

  if (!env.ephemeral && !picksUpThreads)
    await context
      .releaseDead()
      .catch(err =>
        console.error("Couldn't free a crashed app's threads:", err),
      );

  if (!env.ephemeral && picksUpThreads) {
    const pickUp = async () => {
      if (disposed) return;
      await context
        .pickUp()
        .catch(err => console.error("Couldn't pick up threads:", err));
    };

    void context
      .restoreThreads()
      .catch(err => console.error("Couldn't restore threads:", err))
      .then(pickUp)
      .then(() => continueAfterOlderApp(context))
      .then(() => context.sendRestored())
      .catch(err => console.error("Couldn't send queued messages:", err));

    pickupTimer = setInterval(() => void pickUp(), PICKUP_EVERY_MS);
    pickupTimer.unref?.();
  }

  return {
    context,
    events,
    handlers,
    dispatcher: app =>
      new Dispatcher(
        () => ({...handlers, ...app()}) as Handlers,
        (name, err) => {
          if (isExpectedRpcError(err)) return;
          context.telemetry.captureError(err, {
            error_source: 'host_rpc',
            method: name,
            handled: true,
          });
        },
      ),
    async dispose(snapshotMs = DISPOSE_SNAPSHOT_MS) {
      const bounded = (task: Promise<unknown>, ms: number): Promise<void> =>
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, ms);
          void task.then(
            () => {
              clearTimeout(timer);
              resolve();
            },
            () => {
              clearTimeout(timer);
              resolve();
            },
          );
        });

      try {
        disposed = true;

        if (catalogTimer) {
          clearInterval(catalogTimer);
          catalogTimer = null;
        }

        if (pickupTimer) clearInterval(pickupTimer);

        archivePurger.stop();
        // Threads in the middle of a turn haven't been snapshotted since their files last changed.
        const busy = store.threads
          .filter(t => context.threads.status(t.id) !== 'idle')
          .map(t => t.id);

        context.triggers.stop();
        context.commitWatch.stop();
        context.bots.stop();
        context.threadRoutines.stop();
        context.todos.dispose();
        const queued = context.queue.flush();
        context.queue.dispose();
        context.fileWatch.stop();
        context.fileIndex.dispose();
        context.checkoutWatch.stop();
        context.dreamer.stop();
        context.scratchpad.stop();
        await bounded(
          Promise.allSettled([
            context.mods.stop(),
            context.follows?.close(),
            context.botEvents?.close(),
            context.threads.shutdown(),
            queued,
          ]),
          Math.min(1_000, snapshotMs),
        );

        // The turns it stopped never say they ended; the desktop can let the computer sleep again.
        context.reportAgentsWorking();

        context.terminals.shutdown();
        context.scripts.shutdown();
        // Snapshots, cloud machines, MCP servers and memory watch run in parallel under the same deadline so a hung
        // MCP server or slow cloud stop can never starve storage close.
        await bounded(
          Promise.allSettled([
            context.snapshots?.flush(busy),
            context.cloud.stopAll(),
            context.mcp.close(),
            context.memoryWatch.stop(),
          ]),
          snapshotMs,
        );

        // Whatever waits on a timer to save writes now, before storage closes: a database can't take it afterwards.
        await bounded(
          Promise.allSettled([
            settings.flush(),
            store.flush(),
            context.bots.flush(),
            context.memoryCalls.flush(),
            context.usage.close(),
          ]),
          1_000,
        );
      } finally {
        await processSocket?.close();
        store.file.store.stopRetrying();
        await kept.close();
      }
    },
  };
}
