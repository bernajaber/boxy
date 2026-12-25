import {mkdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {
  type SessionOptions,
  summarizeWork,
  withUsage,
  writeQuickReply,
} from '@n8n-werk/core';
import type {ApprovalPolicy} from '@n8n-werk/protocol';
import {type BotInput, stripHandoff} from '@n8n-werk/protocol/host-api/bots';

import type {AppContext} from '../app-context';
import {smallModel} from '../bots/bot-gate';
import {Bots, type StoredBot} from '../bots/bots';
import {moveAutomationsToBots} from '../bots/move-automations';
import {modelOwnSettings, threadOwnSettings} from '../threads/thread-defaults';
import {removeProjectWorktrees} from '../worktrees/remove-clean';
import {toModBotInfo} from './mods';

/** Where a bot's own files are: its folder, which is all its place has. */
export const botFolder = (dataDir: string, botId: string) =>
  join(dataDir, 'bots', botId);

/**
 * A bot's place: the folders it works in, then its own, each once. The first folder is where commands and relative
 * paths start, so a bot that took over an automation keeps working in that automation's project.
 */
function placeSources(own: string, folders: readonly string[] = []) {
  return [...new Set([...folders, own])].map(path => ({
    kind: 'folder' as const,
    path,
  }));
}

/** The settings editor and an approved chat proposal go through the same live schema check. */
export async function saveBot(
  ctx: Pick<AppContext, 'bots' | 'botEvents'>,
  id: string | null,
  input: BotInput,
) {
  const old = id ? ctx.bots.all().find(b => b.id === id) : undefined;

  for (const t of input.triggers ?? []) {
    if (!t.enabled || t.when.source !== 'mcp') continue;
    const had = old?.triggers?.find(x => x.id === t.id);
    if (
      had?.enabled &&
      isDeepStrictEqual(had.when, t.when) &&
      had.prompt === t.prompt &&
      had.gather === t.gather
    )
      continue;
    if (!ctx.botEvents || !input.mcpServers.includes(t.when.name))
      throw new Error('Give the bot access to the connected app first.');
    await ctx.botEvents.validate(t.when);
    if (
      id &&
      !isDeepStrictEqual(
        old,
        ctx.bots.all().find(b => b.id === id),
      )
    )
      throw new Error('Bot settings changed. Try again.');
  }

  return ctx.bots.save(id, input);
}

/** Reconciles a bot's project sources with its folders and own scratch dir, preserving existing source ids. */
function syncBotProjectSources(
  store: AppContext['store'],
  env: AppContext['env'],
  bot: Pick<StoredBot, 'id' | 'name' | 'projectId' | 'folders' | 'icon'>,
) {
  const project = store.project(bot.projectId);
  if (!project) return false;

  const own = botFolder(env.dataDir, bot.id);
  mkdirSync(own, {recursive: true});
  const folderSources = project.sources.filter(s => s.kind === 'folder');
  const byPath = new Map<string, string>();

  for (const s of folderSources) {
    if (s.path && !byPath.has(s.path)) byPath.set(s.path, s.id);
  }

  // Reuse the existing own-folder source id even when unbound on this host, so sync never mints duplicate bot folders.
  const ownId =
    byPath.get(own) ??
    folderSources.find(s => s.name === bot.id && s.path)?.id ??
    folderSources.find(s => s.name === bot.id)?.id;

  return store.updateProject(bot.projectId, {
    name: bot.name,
    // The folders it works in, then its own; a folder it already had keeps its id.
    sources: placeSources(own, env.cloudOnly ? [] : bot.folders).map(s => {
      const id = s.path === own ? ownId : byPath.get(s.path);

      return id ? {...s, id} : s;
    }),
    ...(bot.icon && {icon: bot.icon}),
  });
}

function hasDuplicateFolderSources(
  sources: readonly {kind: string; name: string; path?: string}[],
): boolean {
  const seenNames = new Set<string>();
  const seenPaths = new Set<string>();

  for (const s of sources) {
    if (s.kind !== 'folder') continue;
    if (seenNames.has(s.name) || (s.path && seenPaths.has(s.path))) return true;
    seenNames.add(s.name);
    if (s.path) seenPaths.add(s.path);
  }

  return false;
}

/** Bots, each in a place of its own with one conversation. Started by the caller. */
export async function composeBots(ctx: AppContext): Promise<Bots> {
  const {store, settings, env} = ctx;

  const bots = await Bots.open({
    documents: ctx.storage.documents,
    onTriggerFired: trigger =>
      ctx.telemetry.track('bot_interacted', {
        action: 'trigger_fired',
        trigger_kind: trigger.when.event,
      }),
    maxDepth: () => settings.botTeamMaxDepth,
    makePlace: ({id, name, input}) => {
      const folder = botFolder(env.dataDir, id);
      mkdirSync(folder, {recursive: true});
      // On cloud-only hosts a bot never mounts arbitrary server folders, only its own scratch folder.
      const folders = env.cloudOnly ? [] : input.folders;
      const project = store.createProject(
        {
          name,
          sources: placeSources(folder, folders),
          ...(input.icon && {icon: input.icon}),
        },
        {botId: id},
      );

      // Bots answer quick questions, so they start on the subagent model when there is one, not the big default.
      const model =
        settings.model(input.model) ??
        settings.subagentModel ??
        settings.modelFor(null);

      const thread = store.createThread(
        project.id,
        name,
        model?.id,
        undefined,
        'local',
        {
          ...threadOwnSettings(settings, model?.id),
          policy: input.policy,
          mcpServers: input.mcpServers,
          source: 'bot',
        },
      );

      store.updateThread(thread.id, {title: name});
      ctx.broadcastWorkspace();

      return {
        projectId: project.id,
        threadId: thread.id,
        ...(project.icon && {icon: project.icon}),
        ...(model && {model: model.id}),
      };
    },
    syncPlace: (bot, previous) => {
      const sourcesChanged = syncBotProjectSources(store, env, bot);
      if (sourcesChanged) void ctx.mcp?.closeProject?.(bot.projectId);

      const thread = store.thread(bot.threadId);
      const policyChanged = Boolean(
        (previous !== undefined && previous.policy !== bot.policy) ||
        (thread && thread.policy !== bot.policy),
      );

      if (thread) {
        // A model picked in its settings that's still enabled; a switch brings that model's own effort and context.
        const model = settings.model(bot.model);
        const switched =
          model && settings.modelFor(thread.modelId)?.id !== model.id;

        store.updateThread(bot.threadId, {
          title: bot.name,
          policy: bot.policy,
          mcpServers: bot.mcpServers,
          ...(switched && {modelId: model.id, ...modelOwnSettings(model)}),
        });

        // Its apps and job are read when the session is built: rebuilt, they apply from its next message.
        ctx.threads.invalidate(bot.threadId);
        // The policy reaches the live session at once, so a running turn's next action follows it.
        ctx.threads.applyPolicy(bot.threadId);
      }

      if (policyChanged) propagateBotPolicy(ctx, bot, bot.policy);

      const appsChanged = !isDeepStrictEqual(
        previous?.mcpServers,
        bot.mcpServers,
      );

      if (appsChanged || !isDeepStrictEqual(previous?.access, bot.access)) {
        const hidden = store.threads
          .filter(t => t.privateTo === bot.id && !t.archivedAt)
          .map(t => t.id);

        if (appsChanged && hidden.length) {
          store.updateThreads(hidden, {mcpServers: [...bot.mcpServers]});
        }

        for (const id of hidden) ctx.threads.invalidate(id);
      }

      if (ctx.settings.featureFlag('mods')) {
        ctx.mods?.onBotEvent(
          previous
            ? {
                type: 'updated',
                bot: toModBotInfo(bot),
                previousName: previous.name,
              }
            : {type: 'created', bot: toModBotInfo(bot)},
        );
      }

      ctx.broadcastWorkspace();
      if (policyChanged) ctx.broadcastSession(false);
    },
    removePlace: (bot: StoredBot) => {
      if (ctx.threads.status(bot.threadId) === 'running')
        ctx.threads.liveSession(bot.threadId)?.cancel();

      const place = store.project(bot.projectId);

      if (place) {
        void ctx.mcp?.closeProject?.(bot.projectId);
        for (const threadId of store.deleteProject(bot.projectId))
          ctx.threads.discard(threadId);
        void removeProjectWorktrees(ctx, bot.projectId, place.worktrees ?? []);
      }

      rmSync(botFolder(env.dataDir, bot.id), {recursive: true, force: true});
      // Its own threads would have nowhere left to open from: they go back in the user's lists.
      const released = store.threads
        .filter(t => t.privateTo === bot.id)
        .map(t => t.id);

      store.updateThreads(released, {
        privateTo: undefined,
        mcpServers: undefined,
      });

      for (const id of released) ctx.threads.invalidate(id);

      if (ctx.settings.featureFlag('mods')) {
        ctx.mods?.onBotEvent({type: 'removed', botId: bot.id});
      }

      ctx.broadcastWorkspace();
    },
    busy: threadId =>
      ctx.threads.status(threadId) !== 'idle' ||
      ctx.isStartingTurn(threadId) ||
      ctx.gitQueue.covers(threadId),
    contextFull: threadId =>
      ctx.threads.lastTurnStatus(threadId) === 'context-full',
    send: (threadId, message) => {
      void ctx.startTurn(threadId, message).catch(err => {
        console.error(`[bots] Couldn't start turn for ${threadId}:`, err);
      });

      if (ctx.attention.markUnread(threadId)) ctx.broadcastWorkspace();
    },
    post: (threadId, message) => {
      if (message.intent?.kind === 'bot') {
        const targetBot = ctx.bots.ofThread(threadId);

        if (targetBot && ctx.settings.featureFlag('mods')) {
          ctx.mods?.onBotEvent({
            type: 'bot-delegated',
            fromBotId: message.intent.fromId,
            toBotId: targetBot.id,
          });
        }
      }

      const queuedId = ctx.queue.add(threadId, message, {
        hold: ctx.threads.lastTurnStatus(threadId) === 'context-full',
      });

      if (ctx.attention.markUnread(threadId)) ctx.broadcastWorkspace();

      return queuedId;
    },
    events: threadId => ctx.threads.peekEvents(threadId),
    eventsVersion: threadId => ctx.threads.eventsVersion(threadId),
    // Messages that will join the running turn are part of what it's doing, not waiting their turn.
    queued: threadId => ctx.queue.list(threadId).filter(m => !m.steering),
    threadBotQueue: threadId => {
      const state = ctx.queue.botQueueState(threadId);
      const messages = ctx.queue.listBotMessages(threadId).map(m => ({
        id: m.id,
        fromId: m.intent?.kind === 'task' ? m.intent.fromId : undefined,
        fromName: m.intent?.kind === 'task' ? m.intent.fromName : undefined,
        text: m.text,
      }));

      return {
        paused: state.paused,
        ...(state.reason ? {reason: state.reason} : {}),
        messages,
      };
    },
    thread: threadId => {
      const t = store.thread(threadId);

      return (
        t && {title: t.title, ...(t.startedBy && {startedBy: t.startedBy})}
      );
    },
    invalidateThreads: threadIds => {
      for (const threadId of threadIds) ctx.threads.invalidate(threadId);
    },
    changed: () => {
      ctx.botEvents?.sync();
      ctx.events.push('botsChanged', null);
      void ctx.commitWatch?.refresh();
    },
    describeWork: async (message, signal, bot) => {
      const small = smallModel(ctx);

      return small
        ? withUsage(botUsage(bot), () =>
            summarizeWork({
              model: small.model,
              providerOptions: small.providerOptions,
              message,
              abortSignal: signal,
            }),
          )
        : null;
    },
  });

  // Backfill botId on existing bot projects so clients never mistake them for user workspaces before bots load.
  const allBots = bots.all();

  if (allBots.some(b => store.project(b.projectId)?.botId !== b.id)) {
    store.file.batch(() => {
      for (const bot of allBots) {
        store.setProjectBotId(bot.projectId, bot.id);
      }
    });
  }

  // Self-heal any bot project that accumulated duplicate folder sources or lacks a local binding for its own folder.
  if (!env.cloudOnly) {
    for (const bot of bots.all()) {
      const project = store.project(bot.projectId);
      if (!project) continue;
      const own = botFolder(env.dataDir, bot.id);
      const hasOwnBound = project.sources.some(
        s => s.kind === 'folder' && s.path === own,
      );

      if (hasDuplicateFolderSources(project.sources) || !hasOwnBound) {
        syncBotProjectSources(store, env, bot);
      }
    }
  }

  return bots;
}

/** A visible handoff is linked to the bot, but only a private thread uses its rules and app limits. */
export function botForThread(
  ctx: Pick<AppContext, 'bots' | 'store'>,
  projectId: string,
  threadId: string,
): StoredBot | undefined {
  const own = ctx.bots.ofProject(projectId);
  if (own) return own;
  const owner = ctx.store.thread(threadId)?.privateTo;

  return owner ? ctx.bots.all().find(bot => bot.id === owner) : undefined;
}

/**
 * Propagates a bot's updated approval policy to its active (non-archived) spawned child threads,
 * updating their stored policy and applying it immediately to any live session.
 */
export function propagateBotPolicy(
  ctx: Pick<AppContext, 'store' | 'threads'>,
  bot: Pick<StoredBot, 'id' | 'threadId'>,
  policy: ApprovalPolicy,
): string[] {
  const childIds = ctx.store.threads
    .filter(
      t =>
        !t.archivedAt &&
        (t.privateTo === bot.id || t.startedBy === bot.threadId),
    )
    .map(t => t.id);

  if (!childIds.length) return [];

  ctx.store.updateThreads(childIds, {policy});

  for (const id of childIds) {
    ctx.threads.applyPolicy(id);
  }

  return childIds;
}

/** How a bot's own upkeep calls are tagged in the usage ledger: as the bot's, in its conversation. */
const botUsage = (bot: Pick<StoredBot, 'id' | 'projectId' | 'threadId'>) => ({
  botId: bot.id,
  projectId: bot.projectId,
  threadId: bot.threadId,
});

/**
 * A bot's chat answers a message sent while the bot works at once, from what's been said, rather than when its current
 * step ends; the bot is told what was said when it reads the message. Other threads, its task threads included, don't.
 */
export function botQuickReply(
  ctx: Pick<AppContext, 'settings' | 'catalog' | 'bots'>,
  threadId: string,
): SessionOptions['quickReply'] {
  const bot = ctx.bots.ofThread(threadId);
  if (!bot) return undefined;

  return async ({history, message, signal}) => {
    const small = smallModel(ctx);

    return small
      ? withUsage(botUsage(bot), () =>
          writeQuickReply({
            model: small.model,
            providerOptions: small.providerOptions,
            history,
            message: stripHandoff(message),
            working: ctx.bots.statusOf(threadId),
            abortSignal: signal,
          }),
        )
      : null;
  };
}

/** Apps that are on and signed in: one that's off or failing would leave a bot without it. */
export function usableApps(ctx: Pick<AppContext, 'mcp'>): string[] {
  const usable = new Set(['idle', 'starting', 'connected']);

  return ctx.mcp
    .view()
    .servers.filter(s => usable.has(s.state))
    .map(s => s.name);
}

/**
 * Bots took the place of automations: the ones an older Loop saved become bots at the first launch after it, each in the
 * project it worked in, with the same schedule, apps and freedom to act, and its past runs listed as its earlier runs.
 */
export function moveOldAutomations(ctx: AppContext): void {
  const {store, env} = ctx;

  try {
    const made = moveAutomationsToBots({
      dataDir: env.dataDir,
      projectOf: id => {
        const p = store.project(id);

        return (
          p && {
            name: p.name,
            folders: p.sources.flatMap(s =>
              s.kind === 'folder' ? [s.path] : [],
            ),
          }
        );
      },
      enabledApps: () => usableApps(ctx),
      botFolder: id => botFolder(env.dataDir, id),
      saveBot: input => ctx.bots.save(null, input),
      now: () => Date.now(),
    });

    if (made.length)
      console.info(`[bots] moved ${made.length} automation(s) into bots`);
  } catch (err) {
    console.error("[bots] couldn't move automations into bots:", err);
  }
}
