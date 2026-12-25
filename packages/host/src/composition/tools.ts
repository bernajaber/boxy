import {
  agentTools,
  appTools,
  askUserTools,
  harnessTools,
  memoryTools,
  mergeProviders,
  skillsForSession,
  subagentLimits,
  type SubagentModelRequest,
  type ToolProvider,
} from '@n8n-werk/core';
import {mcpAppTool} from '@n8n-werk/mcp';
import {isPrivate} from '@n8n-werk/sandbox';

import type {AppContext} from '../app-context';
import {boardToolProvider} from '../board/board-tool';
import {botGuidance} from '../bots/bot-guidance';
import {botHandoffTools} from '../bots/bot-handoff';
import {botSettingsTools} from '../bots/bot-settings-tool';
import {browserTools, withoutFiles} from '../browser';
import {codeGuideTools} from '../canvas/code-guide';
import {commentTools} from '../canvas/comment-tools';
import {pageTools} from '../canvas/page';
import {viewTools} from '../canvas/view-tools';
import {sandboxBrowser} from '../cloud/sandbox-browser';
import {isPgStorage} from '../data/pg/pg-storage';
import {isBotWork, skipsCards} from '../full-access-gate';
import {projectBriefTools} from '../issues/project-brief';
import {projectsEnabled} from '../issues/projects-flag';
import {
  memoryOn,
  projectMemoryScopes,
  staleGroupProposal,
  threadMemoryScopes,
} from '../memory/long-term-memory';
import {
  MEMORY_SQL_GUIDANCE,
  memoryScriptNamespace,
  memorySqlTool,
  SCRIPT_MEMORY_GUIDANCE,
} from '../memory/memory-sql-tool';
import {searchThreads} from '../memory/thread-search';
import {modAppTool} from '../mods/mod-tool';
import {privatePaths} from '../private-paths';
import {resolveRequestedSubagentModel, resolveSubagentModel} from '../runtime';
import {scratchpadTools} from '../scratchpad/scratchpad-tool';
import {NEW_THREAD_TITLE} from '../stores/workspace/thread-index';
import type {ThreadRegistry} from '../threads/thread-registry';
import {threadStarterHost} from '../threads/thread-starter';
import {threadWorktreeHost} from '../worktrees/thread-move';
import {threadProjectHost} from '../worktrees/thread-project';
import {saveBot, usableApps} from './bots';
import {toModBotInfo} from './mods';

type ExtraTools = ConstructorParameters<typeof ThreadRegistry>[0]['extraTools'];

/**
 * In place of `ask_user` for a thread nobody answers (`loop -p`): the base prompt says to ask when a request is
 * ambiguous, and here there is no one to ask.
 */
const UNATTENDED: ToolProvider = {
  tools: {},
  sections: [
    {
      slot: 'ask',
      title: 'Working unattended',
      body: `This run is headless: nobody reads questions or answers them until it ends, so there is no user to ask.
- When something is ambiguous, choose the reading that best fits the literal text of the task and the data you were given, and carry on. Don't stop to ask, and don't leave the choice open.
- Follow the task's stated rules, names, formats and paths exactly, even where another choice seems more sensible. Keep identifiers in exactly the shape the task or its examples show.
- Before you finish, go back through the task text line by line and check every stated requirement and constraint against what you actually produced: run it, read the output files, and fix whatever doesn't match.
- If you notice a rule or check your answer might break, fix the answer so it no longer breaks it before you finish. Listing it as a caveat, weak point or open question doesn't count as handling it.
- Finish the work in this run. Don't end with a plan, a question, or a note about what you're unsure of in place of resolving it.`,
    },
  ],
};

/**
 * The number of the thread's turn in progress when a message the user wrote in the composer started it, for what the
 * memory tool may save without asking. Only a turn marked `typed` counts, which the composer alone sets: not one an
 * agent, a ticket or task launch, a bot, a schedule, a button of the app or an outside channel started, none saved
 * before the mark was recorded, and none in a bot's conversation or a thread doing a bot's work.
 */
export function typedTurn(
  ctx: Pick<AppContext, 'store' | 'threads' | 'bots'>,
  threadId: string,
): number | undefined {
  if (isBotWork(ctx, threadId)) return undefined;
  const turns = ctx.threads
    .cachedEvents(threadId)
    .filter(e => e.type === 'turn.started');

  const started = turns.at(-1);

  return started?.typed &&
    !started.intent &&
    !started.external &&
    started.text.trim()
    ? turns.length
    : undefined;
}

/**
 * The tools a thread's session gets beyond the core ones: skills, MCP servers, memory, subagents, pages, the browser
 * and the app's own (settings, worktrees, other threads).
 */
export function sessionTools(ctx: AppContext): ExtraTools {
  const {store, settings, env} = ctx;

  return async (projectId, threadId, sessionSandbox, opts) => {
    // An agent review reads, runs and reports findings; it has nobody to ask and nothing to show, and keeps no memory.
    const reviewer = !!store.thread(threadId)?.reviewOf;

    const project = ctx.mcpProject(projectId, threadId) ?? {
      id: projectId,
      dirs: [],
    };

    // Cloud checkouts are not host folders, so repository MCP config is local-only.
    const mcpProject = ctx.isCloudThread(threadId) ? undefined : project;

    // Every session is rebuilt, so they pick up the changed tools with their next message. Global MCP servers are shared by
    // every project.
    const onChanged = () => ctx.threads.invalidateAll();

    const headless = Boolean(env.ephemeral || env.reviewProfile);
    const readOnlyHeadless =
      Boolean(env.reviewProfile) ||
      (headless &&
        (store.thread(threadId)?.policy ?? settings.policy) === 'read-only');

    const learned =
      reviewer || headless ? undefined : ctx.learnedFor(projectId);

    // Use the same home as the Linux sandbox's global skill discovery.
    const home = process.platform === 'linux' ? env.homeDir : undefined;

    const skillOptions = {
      projectDirs: project.dirs,
      home: env.globalSkills === false ? null : home,
      appDir: env.appSkillsDir,
      extraSkills: env.extraSkills,
      // A reviewer may read skills but not write learned ones.
      learned: learned && {store: learned, threadId},
      sandbox: ctx.isCloudThread(threadId) ? sessionSandbox : undefined,
      callbacks: {
        onUsed: (scope: string) =>
          ctx.telemetry.track('skill_used', {
            kind:
              scope === 'app'
                ? 'built-in'
                : scope === 'learned' || scope === 'mcp' || scope === 'runner'
                  ? scope
                  : 'project',
          }),
        onChanged: (action: 'create' | 'update') =>
          ctx.telemetry.track(
            action === 'create' ? 'skill_created' : 'skill_updated',
            {source: 'agent'},
          ),
      },
      remote: reviewer
        ? undefined
        : ctx.mcp.skillsForSession(
            store.thread(threadId)?.mcpServers,
            mcpProject,
          ),
      autoApproveRemote: () =>
        skipsCards(
          ctx,
          threadId,
          store.thread(threadId)?.policy ?? settings.policy,
        ),
      extraGlobalRoots: () => ctx.skillSources.extraRoots(),
      excludeAppSkills: settings.featureFlag('mods')
        ? undefined
        : ['mod-author'],
    };

    const follows =
      !headless && !reviewer && env.appTools !== false
        ? ctx.follows?.forThread(threadId)
        : undefined;

    // Subagents run on the model and effort picked for them, else the thread's, and save their progress with the
    // thread so they can be resumed.
    const runtime = ctx.runtime(projectId, threadId);
    // One sandbox per thread: subagents and pages see the folders the session sees, including after it
    // moves to a worktree mid-turn.
    const sandbox = sessionSandbox ?? runtime.sandbox;
    const scriptMode = settings.featureFlag('scriptMode');

    const [mcp, memory] = await Promise.all([
      // A bot's conversation gets only the apps it was given.
      ctx.mcp.forSession(
        store.thread(threadId)?.mcpServers,
        opts?.noWait ? 0 : undefined,
        follows?.beforeCall ?? ctx.botEvents?.beforeCall(threadId),
        mcpProject,
      ),
      memoryOn(store, projectId) && !reviewer
        ? memoryTools({
            store: ctx.memory,
            threadId,
            scriptMode,
            askFirst: () => settings.memoryAskFirst,
            searchThreads: query =>
              searchThreads(ctx.storage, store, threadId, query),
            onUsage: event => {
              if (event.kind === 'search') {
                ctx.telemetry.track('memory_searched', {
                  action: event.action,
                  scope_kind: event.scopeKind,
                  result_count: event.resultCount,
                  ...(event.threadHitCount !== undefined && {
                    thread_hit_count: event.threadHitCount,
                  }),
                });
              } else {
                ctx.telemetry.track('memory_updated', {
                  action: event.action,
                  source: 'agent',
                  scope_kind: event.scopeKind,
                });
              }
            },
            ...projectMemoryScopes(store, projectId),
            typedTurn: () => typedTurn(ctx, threadId),
            // Asked on every call: the thread or its worktree can move to another named project.
            group: () =>
              threadMemoryScopes(
                store,
                projectId,
                threadId,
                projectsEnabled(ctx),
              ).group,
            isProposalStale: p =>
              Boolean(staleGroupProposal(store, p, projectsEnabled(ctx))),
          })
        : undefined,
    ]);

    const custom = resolveSubagentModel(settings, store.thread(threadId));
    const {
      model,
      modelName,
      effort,
      providerOptions,
      modelHarness,
      contextWindow,
    } = custom ?? runtime;

    // When the agent asks for one subagent on another model, effort or context limit, the rest stays the thread's.
    const chooseModel = (request: SubagentModelRequest) => {
      const thread = store.thread(threadId);
      if (!thread) throw new Error('This thread is gone.');

      return resolveRequestedSubagentModel(settings, thread, request);
    };

    const onSubagentSpawn = ({customModel}: {customModel: boolean}) =>
      ctx.telemetry.track('subagent_spawned', {
        custom_model: customModel || Boolean(custom),
      });

    const attribution = !reviewer
      ? ctx.commitAttributionFor(threadId)
      : undefined;

    const attributionNotes = attribution ? [attribution.noteSource()] : [];

    const subagents = agentTools({
      model,
      modelName,
      effort,
      providerOptions,
      modelHarness,
      contextWindow,
      chooseModel,
      sandbox,
      services: reviewer ? [] : (mcp.deferred ?? []),
      // A reviewer's subagents read, like it.
      fullAgents: !reviewer && settings.subagentAccess === 'thread',
      ...subagentLimits(settings),
      store: store.agentStore(threadId),
      parentId: threadId,
      onSpawn: onSubagentSpawn,
      onFinish: ({modelName, effort}) =>
        attribution?.recordSubagent(modelName, effort),
    });

    const review = reviewer && ctx.agentReviews.tools(threadId);

    if (review) {
      const s = skillOptions;
      const skills = await skillsForSession(
        s.projectDirs,
        s.home,
        s.appDir,
        s.learned,
        s.sandbox,
        s.callbacks,
        undefined,
        s.extraSkills,
        s.extraGlobalRoots,
        s.excludeAppSkills,
      );

      return mergeProviders(subagents, skills, review);
    }

    const isBot = Boolean(ctx.bots.ofThread(threadId));
    const boardOn = settings.featureFlag('board');
    const boardTool = boardOn ? boardToolProvider(ctx, threadId) : undefined;
    const botSettings = botSettingsTools({
      maxDepth: () => settings.botTeamMaxDepth,
      self: () => {
        const bot = ctx.bots.ofThread(threadId);
        if (bot) ctx.botEvents?.describe([bot]);

        return bot;
      },
      bots: () => {
        const bots = ctx.bots.all();
        ctx.botEvents?.describe(bots);

        return bots;
      },
      events: id => ctx.threads.cachedEvents(id),
      save: (id, input) => saveBot(ctx, id, input),
      apps: () => usableApps(ctx),
      appEvents: async () =>
        ctx.botEvents?.list(store.thread(threadId)?.mcpServers),
      knownModel: id => !!settings.model(id),
      rebuild: id => ctx.threads.invalidate(id),
      boardEnabled: boardOn,
      // Bots' own places aren't projects a trigger can watch.
      projects: () =>
        store.projects
          .filter(p => !ctx.bots.ofProject(p.id))
          .map(({id, name}) => ({id, name})),
    });

    const orgMemorySqlOpts =
      !headless && memory && isPgStorage(ctx.storage)
        ? {
            sql: ctx.storage.sql,
            accountId: ctx.storage.accountId,
            onQuery: (stats: {
              elapsedMs: number;
              rows: number;
              ok: boolean;
              error?: string;
            }) => {
              if (!stats.ok) {
                console.warn(
                  `[memory-sql] error (${Math.round(stats.elapsedMs)}ms): ${stats.error}`,
                );
              } else {
                ctx.telemetry.track('memory_searched', {
                  action: 'sql',
                  result_count: stats.rows,
                });

                if (stats.elapsedMs > 500) {
                  console.info(
                    `[memory-sql] slow query (${Math.round(stats.elapsedMs)}ms, ${stats.rows} rows)`,
                  );
                }
              }
            },
          }
        : undefined;

    const memNamespace =
      orgMemorySqlOpts && scriptMode
        ? memoryScriptNamespace(
            orgMemorySqlOpts,
            ctx.threads.threadHistoryReader(),
          )
        : undefined;

    const appProvider: ToolProvider =
      headless || env.appTools === false || !ctx.mcpService
        ? {tools: {}}
        : appTools({
            ...(ctx.mcpService && {
              mcp: mcpAppTool({
                service: ctx.mcpService,
                project: mcpProject,
                onChanged,
                follows,
              }),
            }),
            settings: {host: ctx.settingsHost, threadId},
            worktree: threadWorktreeHost(ctx, threadId),
            // Offering a project change waits on a card, which nobody answers while a bot works through a routine; and a
            // bot's conversation stays in its own place.
            ...(!isBot && {project: threadProjectHost(ctx, threadId)}),
            threads: threadStarterHost(ctx, threadId),
            ...(settings.featureFlag('mods') && {
              mods: modAppTool(ctx.mods, {
                bot: isBot,
                inspect: env.desktop?.inspectPage,
              }),
            }),
            ...(!isBot && {
              bots: botSettings.tools.werk_bots,
              ...(boardTool && {board: boardTool.tools.werk_board}),
            }),
            // A bot hands long work to a thread, which reports back to it; it starts without a card, since a routine may
            // run while nobody watches, and the thread asks the user itself before anything risky.
            ...(ctx.bots.ofThread(threadId) && {threadsReportBack: true}),
            projects: projectsEnabled(ctx),
            // Read on each call, so a change applies at once.
            autoApprove: {
              worktree: () =>
                settings.autoWorktrees || Boolean(ctx.bots.ofThread(threadId)),
              threads: () =>
                settings.autoThreads || Boolean(ctx.bots.ofThread(threadId)),
            },
          });

    const modsEnabled = !headless && settings.featureFlag('mods');
    const modToolCtx = {threadId, projectId: project.id, isBot};
    const modNamespaces = modsEnabled
      ? ctx.mods.toolNamespaces(modToolCtx)
      : [];

    const liveModNamespaces = () =>
      modsEnabled ? ctx.mods.toolNamespaces(modToolCtx) : [];

    // The same subagents, skills, services and script mode the CLI gets (see core's harnessTools).
    const harness = await harnessTools({
      subagents: {
        model,
        modelName,
        effort,
        providerOptions,
        modelHarness,
        contextWindow,
        chooseModel,
        sandbox,
        // A change rebuilds the session, so it applies from the thread's next message.
        fullAgents: !readOnlyHeadless && settings.subagentAccess === 'thread',
        limits: settings,
        store: store.agentStore(threadId),
        parentId: threadId,
        onSpawn: onSubagentSpawn,
        onFinish: ({modelName, effort}) =>
          attribution?.recordSubagent(modelName, effort),
      },
      skills: skillOptions,
      // The MCP servers this thread has (including any that connect mid-turn); read-only subagents get their read-only tools, full ones all of them.
      services: {
        provider: mcp,
        namespaces: [
          ...(mcp.deferred ?? []),
          ...(memNamespace ? [memNamespace] : []),
          ...modNamespaces,
        ],
        live: () => [
          ...(mcp.liveDeferred?.() ?? mcp.deferred ?? []),
          ...(memNamespace ? [memNamespace] : []),
          ...liveModNamespaces(),
        ],
      },
      ...(appProvider.deferred?.length
        ? {scriptNamespaces: appProvider.deferred}
        : {}),
      scriptMode,
    });

    // In the context, not the system prompt, which is the same for every thread and model so it stays cached.
    const pullRequests: ToolProvider = {
      tools: {},
      sections: [
        {
          slot: 'app',
          title: 'Pull request footer',
          own: true,
          refreshContext: async () => `---\n${ctx.prFooterFor(threadId)}`,
        },
      ],
    };

    // An ephemeral CLI run has no desktop surfaces or thread-specific Pages folder.
    if (headless) {
      return mergeProviders(
        harness,
        pullRequests,
        ...(attribution
          ? [{tools: {}, notes: attributionNotes} as ToolProvider]
          : []),
        UNATTENDED,
      );
    }

    const readModThreadContext = () =>
      modsEnabled
        ? ctx.mods
            .threadPromptAdditions({
              threadId,
              projectId: project.id,
              branch: store.worktreeOf(project.id, threadId)?.name,
              workspaceDirs: store.mounts(project.id, threadId),
              isBot,
            })
            .join('\n\n')
        : '';

    const initialModContext = readModThreadContext();

    const modThreadProvider: ToolProvider = {
      tools: {},
      ...(modsEnabled
        ? {
            ...(modNamespaces.length ? {deferred: modNamespaces} : {}),
            liveDeferred: liveModNamespaces,
            sections: [
              {
                slot: 'app' as const,
                title: 'Mod context',
                context: initialModContext,
                refreshContext: async () => readModThreadContext(),
              },
            ],
            onChange: changed => ctx.mods.onToolsChanged(changed),
          }
        : {}),
    };

    const tools = mergeProviders(
      harness,
      pullRequests,
      modThreadProvider,
      ...(attribution
        ? [{tools: {}, notes: attributionNotes} as ToolProvider]
        : []),
      ...(follows ? [follows.guidance] : []),
      store.thread(threadId)?.unattended ? UNATTENDED : askUserTools(),
      botGuidance(
        () => ctx.bots.ofThread(threadId),
        undefined,
        id => store.projects.find(p => p.id === id)?.name,
        () => {
          const self = ctx.bots.ofThread(threadId);
          if (!self) return [];

          return ctx.queue
            .allBotQueues()
            .filter(q => {
              const t = store.thread(q.threadId);

              return (
                t && !t.archivedAt && (!t.privateTo || t.privateTo === self.id)
              );
            })
            .map(q => ({
              threadId: q.threadId,
              threadTitle: store.thread(q.threadId)?.title ?? q.threadId,
              paused: q.paused,
              ...(q.reason ? {reason: q.reason} : {}),
              messages: q.messages,
            }));
        },
        boardOn,
        () => ctx.bots.all(),
        bot =>
          settings.featureFlag('mods')
            ? ctx.mods.botPromptAdditions(toModBotInfo(bot))
            : {sections: [], hasExternalChannel: false},
      ),
      // Only a bot's conversation gets it, from the start: the bots it can ask are looked up as it runs.
      botHandoffTools({
        self: () => ctx.bots.ofThread(threadId),
        bots: () => ctx.bots.all(),
        events: id => ctx.threads.cachedEvents(id),
        queued: id => ctx.queue.list(id).filter(m => !m.steering),
        send: (id, message) => ctx.bots.deliver(id, message),
        onHandoff: action => ctx.telemetry.track('bot_interacted', {action}),
      }),
      // A bot gets werk_bots (and werk_board when the board flag is on) directly; regular threads get them deferred in the werk namespace via appTools below.
      ...(isBot ? [botSettings, ...(boardTool ? [boardTool] : [])] : []),
      ctx.userEdits.guidance(threadId),
      scratchpadTools({
        store: ctx.scratchpad,
        actor: () => {
          const bot = ctx.bots.ofThread(threadId);
          if (bot) return bot.name;
          const title = store.thread(threadId)?.title?.trim();
          if (title && title !== NEW_THREAD_TITLE) return title;

          return `thread:${threadId.slice(0, 8)}`;
        },
        onUsed: action =>
          ctx.telemetry.track('scratchpad_used', {action, source: 'agent'}),
      }),
      displayTools({
        guide: codeGuideTools({
          threadId,
          threadDir: store.attachmentsDir(threadId),
          designDir: project.dirs[0],
          projectKey: project.id,
          choices: ctx.themeChoices,
          blobs: ctx.storage.blobs,
          deferred: true,
          onShown: () =>
            ctx.telemetry.track('artifact_shown', {
              kind: 'code_guide',
              source: 'agent',
            }),
        }),
        view: viewTools({
          deferred: !ctx.bots.ofThread(threadId),
          onShown: () =>
            ctx.telemetry.track('artifact_shown', {
              kind: 'view',
              source: 'agent',
            }),
        }),
        page: pageTools({
          threadId,
          threadDir: store.attachmentsDir(threadId),
          sandbox,
          designDir: project.dirs[0],
          projectKey: project.id,
          choices: ctx.themeChoices,
          inspect: env.desktop?.inspectPage,
          blobs: ctx.storage.blobs,
          deferred: true,
          onShown: kind =>
            ctx.telemetry.track('artifact_shown', {
              kind,
              source: 'agent',
            }),
        }),
        directView: Boolean(ctx.bots.ofThread(threadId)),
      }),
      commentTools({threadDir: store.attachmentsDir(threadId)}),
      ...(env.desktop?.browser
        ? [
            browserTools({
              browser: withoutFiles(
                env.desktop.browser.forThread(threadId),
                path => isPrivate(path, privatePaths(env.dataDir)),
              ),
              threadDir: store.attachmentsDir(threadId),
              onOpen: () =>
                ctx.telemetry.track('browser_opened', {source: 'agent'}),
            }),
          ]
        : ctx.isCloudThread(threadId)
          ? [
              browserTools({
                browser: sandboxBrowser(sandbox, threadId),
                threadDir: store.attachmentsDir(threadId),
                onOpen: () =>
                  ctx.telemetry.track('browser_opened', {source: 'agent'}),
              }),
            ]
          : []),
      appProvider,
      ...(!isBot && !reviewer && env.appTools !== false && projectsEnabled(ctx)
        ? [projectBriefTools(ctx, projectId, threadId)]
        : []),
      ...(memory ? [memory] : []),
      ...(orgMemorySqlOpts
        ? memNamespace
          ? [
              {
                tools: {},
                deferred: [memNamespace],
                sections: [
                  {
                    slot: 'memory' as const,
                    title: 'Querying org memory',
                    body: SCRIPT_MEMORY_GUIDANCE,
                  },
                ],
              },
            ]
          : [
              {
                tools: {
                  query_memory: memorySqlTool(orgMemorySqlOpts),
                },
                sections: [
                  {
                    slot: 'memory' as const,
                    title: 'Querying org memory',
                    body: MEMORY_SQL_GUIDANCE,
                  },
                ],
              },
            ]
        : []),
    );

    return tools;
  };
}

/** The tool-catalog namespace holding rich display artifacts (pages, code guides, and non-bot views). */
const DISPLAY_NAMESPACE = 'display';

/**
 * Bundles the display tools into the deferred `display` namespace so their large schemas stay out of every turn.
 * On bot threads (`directView: true`), `show_view` stays direct because bots render scannable answers with it on
 * almost every reply.
 */
export function displayTools({
  guide,
  view,
  page,
  directView,
}: {
  guide: ToolProvider;
  view: ToolProvider;
  page: ToolProvider;
  directView: boolean;
}): ToolProvider {
  const deferredTools = {
    ...guide.tools,
    ...(directView ? {} : view.tools),
    ...page.tools,
  };

  return {
    tools: directView ? {...view.tools} : {},
    deferred: [
      {
        name: DISPLAY_NAMESPACE,
        summary: directView
          ? 'Rich display artifacts shown in the chat: interactive HTML pages and prototypes (show_page) and guided code walkthroughs (show_code_guide)'
          : 'Rich display artifacts shown in the chat: native info cards (show_view), interactive HTML pages and prototypes (show_page), and guided code walkthroughs (show_code_guide)',
        tools: deferredTools,
      },
    ],
    sections: [
      ...(guide.sections ?? []),
      ...(view.sections ?? []),
      ...(page.sections ?? []),
    ],
  };
}
