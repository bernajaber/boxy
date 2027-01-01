import {join} from 'node:path';

import type {AppContext} from '../app-context';
import type {StoredBot} from '../bots/bots';
import {ModManager} from '../mods/mod-manager';
import {ModStore} from '../mods/mod-store';
import type {
  ModBotInfo,
  ModCreatedThreadInfo,
  ModCreateThreadInput,
  ModDraftThreadInput,
} from '../mods/types';
import {saveAttachment} from '../threads/attachments';
import {botFolder} from './bots';

function resolveDefaultModProjectId(ctx: AppContext): string | undefined {
  const botProjectIds = new Set(
    (ctx.bots.all?.() ?? []).map(b => b.workspaceId),
  );

  const isNonBotProject = (id: string) =>
    !botProjectIds.has(id) &&
    !ctx.bots.ofWorkspace(id) &&
    !ctx.store.workspace(id)?.botId;

  const recentThread = [...(ctx.store.threads ?? [])]
    .filter(t => isNonBotProject(t.workspaceId))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];

  return (
    recentThread?.workspaceId ??
    (ctx.store.workspaces ?? []).find(p => isNonBotProject(p.id))?.id
  );
}

/** Creates a native Werk thread owned by a mod in the chosen or default workspace. */
function createModThread(
  ctx: AppContext,
  input: ModCreateThreadInput,
): ModCreatedThreadInfo {
  const workspaceId =
    input.workspaceId ?? input.projectId ?? resolveDefaultModProjectId(ctx);

  if (!workspaceId) {
    throw new Error(
      'threads.create: no workspace available to create a thread in.',
    );
  }

  const project = ctx.store.workspace(workspaceId);

  if (!project || ctx.bots.ofWorkspace(workspaceId)) {
    throw new Error(
      `threads.create: no workspace available with id "${workspaceId}".`,
    );
  }

  const placement = ctx.env.cloudOnly ? 'cloud' : 'local';
  const title = input.title?.trim() || 'New mod thread';
  const thread = ctx.store.createThread(
    workspaceId,
    title,
    input.modelId,
    undefined,
    placement,
    {source: 'mod'},
  );

  return {
    id: thread.id,
    title: thread.title,
    workspaceId: thread.workspaceId,
    projectId: thread.workspaceId,
    ...(input.groupKey ? {groupKey: input.groupKey} : {}),
    updatedAt: thread.updatedAt,
  };
}

/** Asks the clients to open a new thread's page with the mod's text in it. The user sends it, or doesn't. */
export function draftModThread(
  ctx: AppContext,
  input: ModDraftThreadInput,
  modName: string,
): void {
  const thread = input.threadId ? ctx.store.thread(input.threadId) : undefined;

  if (input.threadId && !thread)
    throw new Error(`There is no thread with id ${input.threadId}.`);

  let workspaceId = input.workspaceId ?? input.projectId ?? thread?.workspaceId;

  if (!workspaceId) {
    workspaceId = resolveDefaultModProjectId(ctx);
  }

  if (!workspaceId) {
    throw new Error(
      'threads.draft: no workspace available to start a thread in.',
    );
  }

  const project = ctx.store.workspace(workspaceId);
  if (!project || ctx.bots.ofWorkspace(workspaceId))
    throw new Error(
      `There is no workspace a thread can start in: ${workspaceId}.`,
    );

  // Where the thread named works, if it's in that workspace and its worktree is still there; else the main checkout.
  const near = thread?.workspaceId === workspaceId ? thread : undefined;
  const worktree = project.worktrees?.find(
    w =>
      w.id === near?.worktreeId &&
      (!ctx.env.cloudOnly || w.placement === 'cloud'),
  );

  ctx.events.push('modThreadDraft', {
    modName,
    workspaceId,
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
    workspaceId: bot.workspaceId,
    projectId: bot.workspaceId,
  };
}

/** Wires the host mod store and runtime onto AppContext's bots, threads, storage, and secrets. */
export async function composeMods(ctx: AppContext): Promise<ModManager> {
  const store = await ModStore.open(ctx.storage.documents, ctx.env.cipher);
  const userDir = join(ctx.env.dataDir, 'mods');

  return new ModManager(store, {
    userDir,
    workspaceRoots: () => {
      const botProjectIds = new Set(ctx.bots.all().map(b => b.workspaceId));
      const roots: {workspaceId: string; workspaceName: string; dir: string}[] =
        [];

      const seen = new Set<string>();

      for (const project of ctx.store.workspaces) {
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
    changed: () => {
      ctx.events.push('modsChanged', null);

      if (
        ctx.bots.all().some(b => b.triggers?.some(t => t.when.source === 'mod'))
      ) {
        ctx.events.push('botsChanged', null);
      }
    },
    uiChanged: () => ctx.events.push('modsUiChanged', null),
    emitEvent: payload => ctx.events.push('modEvent', payload),
    emitTrigger: event => ctx.modEvents.emit(event),
    uiEffect: effect => ctx.events.push('modUiEffect', effect),
    promptRequest: request => ctx.events.push('modPromptRequest', request),
    hasThread: threadId => Boolean(ctx.store.thread(threadId)),
    stageHtml: (html, opts) => ctx.previewStage.page(html, opts),
    workspaces: () => {
      const botProjectIds = new Set(ctx.bots.all().map(b => b.workspaceId));

      return ctx.store.workspaces
        .filter(p => !p.botId && !botProjectIds.has(p.id))
        .map(p => ({
          id: p.id,
          name: p.name,
          dirs: p.sources.filter(s => s.kind === 'folder').map(s => s.path),
        }));
    },
    threads: workspaceId => {
      const list = workspaceId
        ? ctx.store.threads.filter(t => t.workspaceId === workspaceId)
        : ctx.store.threads;

      return list.map(t => ({
        id: t.id,
        title: t.title,
        workspaceId: t.workspaceId,
        projectId: t.workspaceId,
        branch: ctx.store.worktreeOf(t.workspaceId, t.id)?.name,
        running: ctx.threads.busy(t.id),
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
    running: threadId => ctx.threads.busy(threadId),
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
      if (!ctx.threads.busy(threadId))
        throw new Error('Approval is no longer active.');

      return ctx.tell(threadId, msg);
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
    createThread: input => createModThread(ctx, input),
    threadMeta: threadId => {
      const t = ctx.store.thread(threadId);
      if (!t) return undefined;

      return {
        id: t.id,
        title: t.title,
        workspaceId: t.workspaceId,
        projectId: t.workspaceId,
        updatedAt: t.updatedAt,
      };
    },
    mcp: {
      listServers: () => ctx.mcpService?.listServerNames() ?? [],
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
      call: (server, tool, args, signal, opts) => {
        if (!ctx.mcpService) {
          return Promise.resolve({
            ok: false,
            text: '',
            error: 'MCP is not available in this host.',
          });
        }

        return ctx.mcpService.callToolRaw(server, tool, args, signal, {
          readOnlyOnly: opts?.readOnlyOnly ?? true,
        });
      },
      listResources: (server, signal) => {
        if (!ctx.mcpService) {
          return Promise.resolve({
            ok: false,
            resources: [],
            error: 'MCP is not available in this host.',
          });
        }

        return ctx.mcpService.listResourcesRaw(server, signal);
      },
      readResource: (server, uri, signal) => {
        if (!ctx.mcpService) {
          return Promise.resolve({
            ok: false,
            uri,
            error: 'MCP is not available in this host.',
          });
        }

        return ctx.mcpService.readResourceRaw(server, uri, signal);
      },
    },
    tasks: {
      list: filter => {
        const items = filter?.threadId
          ? (ctx.todos?.tasksForThread(filter.threadId) ?? [])
          : (ctx.todos?.snapshot().tasks ?? []);

        if (!filter) return items;
        const q = filter.query?.trim().toLowerCase();

        return items.filter(item => {
          if (filter.source && item.source !== filter.source) return false;
          const targetWorkspaceId = filter.workspaceId ?? filter.projectId;
          if (targetWorkspaceId && item.workspaceId !== targetWorkspaceId)
            return false;
          if (
            filter.completed !== undefined &&
            item.completed !== filter.completed
          )
            return false;
          if (
            filter.plannedFor !== undefined &&
            item.plannedFor !== filter.plannedFor
          )
            return false;

          if (q) {
            const hay =
              `${item.key ?? ''} ${item.title} ${item.notes ?? ''}`.toLowerCase();

            if (!hay.includes(q)) return false;
          }

          return true;
        });
      },
      get: id => ctx.todos?.getTask(id),
      forThread: threadId => ctx.todos?.tasksForThread(threadId) ?? [],
      create: input => {
        if (!ctx.todos) throw new Error('Tasks service is not available.');

        return ctx.todos.create(input);
      },
      update: input => {
        if (!ctx.todos) throw new Error('Tasks service is not available.');

        return ctx.todos.update(input);
      },
      linkThread: (taskId, threadId) => {
        if (!ctx.todos) throw new Error('Tasks service is not available.');

        return ctx.todos.linkThread(taskId, threadId);
      },
      unlinkThread: taskId => {
        if (!ctx.todos) throw new Error('Tasks service is not available.');

        return ctx.todos.unlinkThread(taskId);
      },
    },
    workspaceDirs: threadId => {
      const bot = ctx.bots.ofThread(threadId);

      if (bot) {
        const project = ctx.store.workspace(bot.workspaceId);
        const own = botFolder(ctx.env.dataDir, bot.id);
        if (!project) return [{name: bot.id, path: own}];

        return ctx.store.mounts(bot.workspaceId, threadId);
      }

      const thread = ctx.store.thread(threadId);
      if (!thread) return [];

      return ctx.store.mounts(thread.workspaceId, threadId);
    },
  });
}
