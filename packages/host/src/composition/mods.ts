import {join} from 'node:path';

import type {AppContext} from '../app-context';
import type {StoredBot} from '../bots/bots';
import {ModManager} from '../mods/mod-manager';
import {ModStore} from '../mods/mod-store';
import type {ModBotInfo, ModDraftThreadInput} from '../mods/types';
import {saveAttachment} from '../threads/attachments';
import {botFolder} from './bots';

/** Asks the clients to open a new thread's page with the mod's text in it. The user sends it, or doesn't. */
export function draftModThread(
  ctx: AppContext,
  input: ModDraftThreadInput,
  modName: string,
): void {
  const thread = input.threadId ? ctx.store.thread(input.threadId) : undefined;

  if (input.threadId && !thread)
    throw new Error(`There is no thread with id ${input.threadId}.`);

  const projectId = input.projectId ?? thread?.projectId;
  if (!projectId) throw new Error('threads.draft: pass projectId or threadId.');
  const project = ctx.store.project(projectId);
  if (!project || ctx.bots.ofProject(projectId))
    throw new Error(
      `There is no workspace a thread can start in: ${projectId}.`,
    );

  // Where the thread named works, if it's in that workspace and its worktree is still there; else the main checkout.
  const near = thread?.projectId === projectId ? thread : undefined;
  const worktree = project.worktrees?.find(
    w =>
      w.id === near?.worktreeId &&
      (!ctx.env.cloudOnly || w.placement === 'cloud'),
  );

  ctx.events.push('modThreadDraft', {
    modName,
    projectId,
    worktreeId: worktree?.id ?? null,
    placement: worktree
      ? (worktree.placement ?? 'local')
      : ctx.env.cloudOnly
        ? 'cloud'
        : (near?.placement ?? 'local'),
    prompt: input.prompt,
  });
}

export function toModBotInfo(bot: StoredBot): ModBotInfo {
  return {
    id: bot.id,
    name: bot.name,
    job: bot.job,
    threadId: bot.threadId,
    projectId: bot.projectId,
  };
}

/** Wires the host mod store and runtime onto AppContext's bots, threads, storage, and secrets. */
export async function composeMods(ctx: AppContext): Promise<ModManager> {
  const store = await ModStore.open(ctx.storage.documents, ctx.env.cipher);
  const userDir = join(ctx.env.dataDir, 'mods');

  return new ModManager(store, {
    userDir,
    workspaceRoots: () => {
      const botProjectIds = new Set(ctx.bots.all().map(b => b.projectId));
      const roots: {workspaceId: string; workspaceName: string; dir: string}[] =
        [];

      const seen = new Set<string>();

      for (const project of ctx.store.projects) {
        if (project.botId || botProjectIds.has(project.id)) continue;

        for (const source of project.sources) {
          if (source.kind !== 'folder') continue;
          if (seen.has(source.path)) continue;
          seen.add(source.path);
          roots.push({
            workspaceId: project.id,
            workspaceName: project.name,
            dir: source.path,
          });
        }
      }

      return roots;
    },
    changed: () => ctx.events.push('modsChanged', null),
    uiChanged: () => ctx.events.push('modsUiChanged', null),
    emitEvent: payload => ctx.events.push('modEvent', payload),
    uiEffect: effect => ctx.events.push('modUiEffect', effect),
    promptRequest: request => ctx.events.push('modPromptRequest', request),
    hasThread: threadId => Boolean(ctx.store.thread(threadId)),
    stageHtml: (html, opts) => ctx.previewStage.page(html, opts),
    projects: () => {
      const botProjectIds = new Set(ctx.bots.all().map(b => b.projectId));

      return ctx.store.projects
        .filter(p => !p.botId && !botProjectIds.has(p.id))
        .map(p => ({
          id: p.id,
          name: p.name,
          dirs: p.sources.filter(s => s.kind === 'folder').map(s => s.path),
        }));
    },
    threads: projectId => {
      const list = projectId
        ? ctx.store.threads.filter(t => t.projectId === projectId)
        : ctx.store.threads;

      return list.map(t => ({
        id: t.id,
        title: t.title,
        projectId: t.projectId,
        branch: ctx.store.worktreeOf(t.projectId, t.id)?.name,
        running: ctx.threads.running(t.id),
        updatedAt: t.updatedAt,
      }));
    },
    allBots: () => ctx.bots.all().map(toModBotInfo),
    getBot: id => {
      const found = ctx.bots.all().find(b => b.id === id);

      return found ? toModBotInfo(found) : undefined;
    },
    botOfThread: threadId => {
      const found = ctx.bots.ofThread(threadId);

      return found ? toModBotInfo(found) : undefined;
    },
    deliver: (threadId, message) =>
      ctx.bots.deliver(threadId, {
        text: message.text,
        attachments: message.attachments ?? [],
        ...(message.external ? {external: message.external} : {}),
      }),
    events: threadId => ctx.threads.cachedEvents(threadId),
    running: threadId => ctx.threads.running(threadId),
    threadOwner: threadId => {
      const direct = ctx.bots.ofThread(threadId);
      if (direct) return {bot: toModBotInfo(direct)};

      const thread = ctx.store.thread(threadId);
      if (!thread) return undefined;

      if (thread.privateTo) {
        const bot = ctx.bots.all().find(b => b.id === thread.privateTo);
        if (bot) return {bot: toModBotInfo(bot), threadTitle: thread.title};
      }

      if (thread.startedBy) {
        const bot = ctx.bots.ofThread(thread.startedBy);
        if (bot) return {bot: toModBotInfo(bot), threadTitle: thread.title};
      }

      return undefined;
    },
    respondApproval: (threadId, msg) => {
      const session = ctx.threads.liveSession(threadId);
      if (!session) throw new Error('Approval is no longer active.');

      return session.handle(msg);
    },
    saveAttachment: (threadId, input) =>
      saveAttachment(
        ctx.store.attachmentsDir(threadId),
        {
          name: input.name,
          mediaType: input.mediaType,
          data: new Uint8Array(input.data),
        },
        ctx.env.images,
      ),
    draftThread: (input, modName) => draftModThread(ctx, input, modName),
    mcp: {
      server: name => {
        if (!ctx.mcpService) {
          return {
            name,
            state: 'not-configured',
            signedIn: false,
            tools: [],
          };
        }

        const status = ctx.mcpService.server(name);

        if (!status) {
          return {
            name,
            state: 'not-configured',
            signedIn: false,
            tools: [],
          };
        }

        return {
          name: status.name,
          state: status.state,
          signedIn: status.signedIn,
          ...(status.error ? {error: status.error} : {}),
          tools: ctx.mcpService.toolDetails(name),
        };
      },
      call: (server, tool, args, signal) => {
        if (!ctx.mcpService) {
          return Promise.resolve({
            ok: false,
            text: '',
            error: 'MCP is not available in this host.',
          });
        }

        return ctx.mcpService.callToolRaw(server, tool, args, signal, {
          readOnlyOnly: true,
        });
      },
    },
    workspaceDirs: threadId => {
      const bot = ctx.bots.ofThread(threadId);

      if (bot) {
        const project = ctx.store.project(bot.projectId);
        const own = botFolder(ctx.env.dataDir, bot.id);
        if (!project) return [{name: bot.id, path: own}];

        return ctx.store.mounts(bot.projectId, threadId);
      }

      const thread = ctx.store.thread(threadId);
      if (!thread) return [];

      return ctx.store.mounts(thread.projectId, threadId);
    },
  });
}
