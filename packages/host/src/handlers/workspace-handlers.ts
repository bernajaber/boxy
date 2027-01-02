import {createHash} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import {rm} from 'node:fs/promises';
import path from 'node:path';

import {memoryScopeKey} from '@n8n-werk/protocol';
import type {WorkspaceInput} from '@n8n-werk/protocol/host-api/inputs';

import type {AppContext} from '../app-context';
import {CloudSetupError} from '../cloud/cloud';
import {deleteThreadBlobs} from '../data/blob-sync';
import type {Handlers} from '../dispatcher';
import {assertInsideFoldersRoot} from '../folders-root';
import {
  cloneGitHubRepo,
  createWorkspaceFolder,
  listGitHubRepos,
} from '../git/github-repos';
import {refreshRepoIdentities, repoIdentity} from '../git/repo-identity';
import {forgetLinearGroup} from '../issues/linear-cache';
import {threadInGroup} from '../issues/project-members';
import {requireProjects} from '../issues/projects-flag';
import {
  clearGroupMemoryCleanup,
  flushGroupMemoryCleanup,
  queueGroupMemoryCleanup,
} from '../memory/long-term-memory';
import type {WorkspaceStore} from '../stores/workspace-store';
import {destroyThread, pruneThreadDrafts} from '../threads/archive-purge';
import {threadOwnSettings} from '../threads/thread-defaults';
import {listWorkspaceThreadsView} from '../views/workspace';
import {listWslDistros, toWslUncPath} from '../wsl/wsl';

type ProjectHandlers = Pick<
  Handlers,
  | 'getAppState'
  | 'getAppStateChanges'
  | 'listWorkspaceThreads'
  | 'pickFolders'
  | 'listGitHubRepos'
  | 'cloneGitHubRepo'
  | 'createWorkspaceFolder'
  | 'wslDistros'
  | 'createWorkspace'
  | 'createPersonalWorkspace'
  | 'updateWorkspace'
  | 'deleteWorkspace'
  | 'moveWorkspace'
  | 'moveThreadToGroup'
  | 'moveWorktreesToGroup'
  | 'reorderWorkspaceGroups'
  | 'workspaceGroupImpact'
  | 'deleteWorkspaceGroup'
  | 'saveWorkspaceGroup'
>;

/**
 * Where the Personal project lives: `~/Boxy/Personal`. An existing `~/Boxy/Personal` moves there once and
 * leaves a backward symlink `~/Boxy/Personal -> ~/Boxy/Personal`; on rename failure it stays in place.
 */
const personalFolder = (homeDir: string) => {
  const werk = path.join(homeDir, 'Boxy', 'Personal');
  if (existsSync(werk)) return werk;
  const legacy = path.join(homeDir, 'Boxy', 'Personal');

  try {
    const stat = lstatSync(legacy);

    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      mkdirSync(path.dirname(werk), {recursive: true});
      renameSync(legacy, werk);

      try {
        symlinkSync(
          werk,
          legacy,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      } catch {
        // Best-effort backward symlink.
      }

      return werk;
    }
  } catch {
    if (existsSync(legacy)) return legacy;
  }

  return werk;
};

/**
 * Projects need a folder or a repository: it is where shell commands run. A cloud-only host has no folders of its own
 * to offer, so its projects are repositories. A one-person server with a folder root offers folders inside it, typed in
 * rather than picked: a new name there makes the folder, as a folder dialog's New Folder would.
 */
function requireFolder(
  input: WorkspaceInput,
  env: Pick<AppContext['env'], 'cloudOnly' | 'foldersRoot'>,
): WorkspaceInput {
  const {cloudOnly, foldersRoot} = env;

  if (input.sources.length === 0)
    throw new Error(
      cloudOnly
        ? 'Add at least one repository.'
        : 'Add at least one folder or repository.',
    );
  if (cloudOnly && input.sources.some(s => s.kind === 'folder'))
    throw new Error(
      'This host runs every thread in the cloud, so projects are git repositories, not folders.',
    );

  if (!foldersRoot) return input;

  const sources = input.sources.map(s =>
    s.kind === 'folder' ? {...s, path: path.resolve(s.path)} : s,
  );

  for (const s of sources) {
    if (s.kind !== 'folder') continue;
    // Checked before and after making it: `..` can't climb out, and a symlink inside can't point out.
    assertInsideFoldersRoot(foldersRoot, s.path);
    if (!existsSync(s.path)) mkdirSync(s.path, {recursive: true});
    else if (!statSync(s.path).isDirectory())
      throw new Error(`Not a folder on the server: ${s.path}`);
    assertInsideFoldersRoot(foldersRoot, s.path);
  }

  return {...input, sources};
}

/**
 * A project is known by its repository, not by where it is on disk: one folder that's a checkout of a repository the
 * account already has a project for, with no folder on this host yet, joins that project. Returns its id.
 */
async function bindExisting(
  store: WorkspaceStore,
  input: WorkspaceInput,
): Promise<string | undefined> {
  const [only, ...rest] = input.sources;
  if (rest.length > 0 || only?.kind !== 'folder') return;
  const remote = (await repoIdentity(only.path).catch(() => undefined))?.remote;
  const unbound = remote ? store.unboundFolder(remote) : undefined;
  if (!unbound) return;
  store.bindFolder(unbound.workspaceId, unbound.sourceId, only.path);

  return unbound.workspaceId;
}

export function projectHandlers(ctx: AppContext): ProjectHandlers {
  const {store} = ctx;
  const deleting = new Set<string>();

  /**
   * The project's pinned threads nobody has written in (the one made with it, unless used): they are deleted with
   * the project, where every other thread moves to No project.
   */
  async function unusedPinned(id: string, groupId: string): Promise<string[]> {
    const unused: string[] = [];

    for (const t of store.threads) {
      if (
        t.workspaceId === id &&
        t.workspaceGroupId === groupId &&
        t.pinned &&
        !t.worktreeId &&
        ctx.threads.status(t.id) === 'idle' &&
        !ctx.isStartingTurn(t.id) &&
        ctx.queue.list(t.id).length === 0 &&
        !(await ctx.threads.peekEvents(t.id)).some(
          e => e.type === 'turn.started',
        )
      )
        unused.push(t.id);
    }

    return unused;
  }

  async function impact(id: string, groupId: string) {
    requireProjects(ctx);
    if (groupId === 'default')
      throw new Error('The Default project cannot be deleted.');
    const project = store.workspace(id);
    const group = project?.groups?.find(g => g.id === groupId);
    if (!project || !group) throw new Error('Project not found.');
    const trees = new Set(
      project.worktrees
        ?.filter(w => group.worktreeIds.includes(w.id))
        .map(w => w.id),
    );

    const unused = await unusedPinned(id, groupId);
    // Those that move to No project: not the ones deleted with it.
    const threads = store.threads.filter(
      t =>
        t.workspaceId === id &&
        threadInGroup(t, groupId, trees) &&
        !unused.includes(t.id),
    );

    const memoryKey = memoryScopeKey({kind: 'group', workspaceId: id, groupId});
    const memories =
      (await ctx.memory.scopes()).find(
        s => memoryScopeKey(s.scope) === memoryKey,
      )?.count ?? 0;

    const revision = createHash('sha256')
      .update(
        JSON.stringify([id, group, threads.map(t => t.id).sort(), memories]),
      )
      .digest('hex');

    return {
      name: group.name,
      worktrees: trees.size,
      threads: threads.length,
      memories,
      links:
        group.issueIds.length +
        group.linearProjectIds.length +
        (group.linearInitiativeIds?.length ?? 0) +
        (group.taskIds?.length ?? 0),
      revision,
    };
  }

  return {
    getAppState() {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return ctx.appState();
    },

    getAppStateChanges(cursor) {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return ctx.appStateFeed.since(cursor);
    },

    listWorkspaceThreads(workspaceId, opts) {
      return listWorkspaceThreadsView(ctx, workspaceId, opts);
    },

    async pickFolders(defaultPath) {
      return (
        (await ctx.env.desktop?.pickFolders(defaultPath || ctx.env.homeDir)) ??
        []
      );
    },

    async wslDistros() {
      if (process.platform !== 'win32') return [];
      const distros = await listWslDistros();

      return distros
        .filter(d => d.version === 2)
        .map(d => ({
          name: d.name,
          default: d.isDefault,
          rootPath: toWslUncPath(d.name, '/home'),
        }));
    },

    listGitHubRepos() {
      return listGitHubRepos(ctx.env.dataDir);
    },

    cloneGitHubRepo(input) {
      return cloneGitHubRepo(ctx.env.dataDir, input);
    },

    createWorkspaceFolder(input) {
      return createWorkspaceFolder(ctx.env.dataDir, input);
    },

    async createWorkspace(input) {
      const checked = requireFolder(input, ctx.env);
      // Every workspace on a cloud-only host — and any repository-only workspace on a folder server — runs in a cloud
      // sandbox, so it needs cloud setup ready before creation.
      const repoOnly =
        checked.sources.length > 0 &&
        !checked.sources.some(s => s.kind === 'folder');

      const problem =
        ctx.env.cloudOnly || (ctx.env.foldersRoot && repoOnly)
          ? ctx.cloud.setupProblem()
          : null;

      if (problem) throw new CloudSetupError(problem);
      // A private one-turn host has no saved projects to bind or sync across machines.
      const bound = ctx.env.ephemeral
        ? undefined
        : await bindExisting(store, checked);

      if (bound) {
        ctx.activate(bound, null);
        ctx.threads.invalidateAll(bound);

        return;
      }

      const project = store.createWorkspace(checked);
      ctx.telemetry.track('project_created', {
        source: 'user',
        has_git_repo: checked.sources.some(s => s.kind === 'repo'),
        placement: ctx.env.cloudOnly ? 'cloud' : 'local',
      });

      ctx.activate(project.id, null);
      if (ctx.env.ephemeral) return;
      void refreshRepoIdentities(store, project.id).catch(err =>
        console.error('Repo identity refresh failed:', err),
      );
    },

    // Opens the project on the Personal folder, making both when they don't exist yet.
    createPersonalWorkspace() {
      if (ctx.env.cloudOnly || ctx.env.foldersRoot)
        throw new Error(
          ctx.env.foldersRoot
            ? `Create a workspace with a folder inside ${ctx.env.foldersRoot} instead.`
            : 'This host runs every thread in the cloud; add a project from a git repository instead.',
        );
      const folder = personalFolder(ctx.env.homeDir);
      mkdirSync(folder, {recursive: true});
      const legacyFolder = path.join(ctx.env.homeDir, 'Boxy', 'Personal');
      const existing = store.workspaces.find(p =>
        p.sources.some(
          a =>
            a.kind === 'folder' &&
            (a.path === folder || a.path === legacyFolder),
        ),
      );

      if (
        existing &&
        folder !== legacyFolder &&
        existing.sources.some(
          a => a.kind === 'folder' && a.path === legacyFolder,
        )
      ) {
        store.updateWorkspace(existing.id, {
          name: existing.name,
          sources: existing.sources.map(a =>
            a.kind === 'folder' && a.path === legacyFolder
              ? {...a, path: folder}
              : a,
          ),
        });
      }

      const project =
        existing ??
        store.createWorkspace({
          name: 'Personal',
          sources: [{kind: 'folder', path: folder}],
          icon: {glyph: 'stack', color: 'blush'},
        });

      // A new one goes first, above the projects an import just brought in; one already there stays where it was put.
      if (!existing) {
        store.moveWorkspace(project.id, 0);
        ctx.telemetry.track('project_created', {
          source: 'onboarding',
          has_git_repo: false,
          placement: 'local',
        });
      }

      ctx.activate(project.id, null);
    },

    updateWorkspace(id, input) {
      const memoryWas = Boolean(
        store.workspaces.find(p => p.id === id)?.memoryOff,
      );

      if (store.updateWorkspace(id, requireFolder(input, ctx.env))) {
        void ctx.mcp?.closeWorkspace?.(id);
        ctx.threads.invalidateAll(id);

        if (!ctx.env.ephemeral) {
          void refreshRepoIdentities(store, id).catch(err =>
            console.error('Repo identity refresh failed:', err),
          );
        }
      } else if (
        Boolean(store.workspaces.find(p => p.id === id)?.memoryOff) !==
        memoryWas
      ) {
        // Memory is part of every thread's tools and context.
        ctx.threads.invalidateAll(id);
      }

      ctx.broadcastWorkspace();
      // The project's options don't change what the open thread did, so its events stay out of the push.
      if (store.activeWorkspaceId === id) ctx.broadcastSession(false);
    },

    moveThreadToGroup(id, groupId, threadId) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.moveThreadToGroup(id, groupId, threadId);
      ctx.broadcastWorkspace();
    },

    moveWorktreesToGroup(id, groupId, worktreeIds) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.moveWorktreesToGroup(id, groupId, worktreeIds);
      ctx.broadcastWorkspace();
    },
    reorderWorkspaceGroups(id, groupIds) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      store.reorderWorkspaceGroups(id, groupIds);
      ctx.broadcastWorkspace();
    },
    workspaceGroupImpact: impact,
    async deleteWorkspaceGroup(id, groupId, revision) {
      requireProjects(ctx);
      if (deleting.has(id))
        throw new Error('Another project is being deleted.');
      deleting.add(id);

      try {
        await store.refresh();
        const current = await impact(id, groupId);
        if (current.revision !== revision)
          throw new Error(
            'Project contents changed. Reopen the dialog to review the new counts.',
          );

        const unused = await unusedPinned(id, groupId);
        const active = store.activeThreadId;
        store.deleteWorkspaceGroup(id, groupId);
        if (active && unused.includes(active)) ctx.activate(id, null);
        for (const threadId of unused) await destroyThread(ctx, threadId);
        ctx.broadcastWorkspace();
        const groupScope = {kind: 'group' as const, workspaceId: id, groupId};
        await queueGroupMemoryCleanup(ctx.storage, [groupScope]);
        await store.flush();
        // The project's own memory goes with it; the workspace's stays. If deletion fails, startup retries it.
        await ctx.memory.deleteGroupMemory(groupScope);
        await clearGroupMemoryCleanup(ctx.storage, [groupScope]).catch(
          () => {},
        );

        await forgetLinearGroup(ctx, id, groupId).catch(err =>
          console.warn(
            'Could not clear the deleted project’s ticket cache.',
            err,
          ),
        );
      } finally {
        deleting.delete(id);
      }
    },
    saveWorkspaceGroup(id, group, mode) {
      requireProjects(ctx);
      if (deleting.has(id)) throw new Error('A project is being deleted.');
      const groups = store.workspace(id)?.groups ?? [];
      const existing = groups.find(g => g.id === group.id);
      if (mode === 'create' && (existing || group.id === 'default'))
        throw new Error('Project already exists.');
      if (!existing && mode !== 'create' && group.id !== 'default')
        throw new Error('Project no longer exists.');
      if (mode && group.id === 'default')
        throw new Error('The Default project cannot be renamed.');
      const name = group.name.toLowerCase();
      if (
        mode &&
        (name === 'no project' ||
          name === 'default project' ||
          groups.some(g => g.id !== group.id && g.name.toLowerCase() === name))
      )
        throw new Error('This project name is already in use.');
      const saved =
        existing && mode === 'edit'
          ? {...existing, name: group.name, description: group.description}
          : {...existing, ...group};

      for (const key of [
        'icon',
        'status',
        'priority',
        'targetDate',
        'archivedAt',
        'leadThreadId',
      ] as const) {
        if (key in group && group[key] == null) delete saved[key];
      }

      store.saveWorkspaceGroup(id, saved);

      // A new project starts with one empty thread, pinned to its top, as the user's "New thread" there would make.
      if (mode === 'create' && !ctx.bots.ofWorkspace(id)) {
        const where = ctx.defaultPlacementFor
          ? ctx.defaultPlacementFor(id)
          : ctx.env.cloudOnly
            ? 'cloud'
            : 'local';

        if (ctx.placements().includes(where)) {
          const modelId = ctx.settings.modelFor(null)?.id;
          const thread = store.createThread(id, '', modelId, undefined, where, {
            ...threadOwnSettings(ctx.settings, modelId),
            workspaceGroupId: group.id,
            pinned: true,
            source: 'system',
          });

          store.saveWorkspaceGroup(id, {...saved, leadThreadId: thread.id});
          ctx.threads.seedEmpty(thread.id);
        }
      }

      ctx.broadcastWorkspace();
    },

    moveWorkspace(id, index) {
      store.moveWorkspace(id, index);
      ctx.broadcastWorkspace();
    },

    deleteWorkspace(id) {
      const wasActive = store.activeWorkspaceId === id;
      const project = store.workspace(id);
      const threadsBefore = store.threads.filter(t => t.workspaceId === id);

      for (const thread of threadsBefore) {
        ctx.agentReviews.removeReviewers(thread.id);
        ctx.queue.clear(thread.id);
      }

      ctx.scripts.stopProject(id);

      const deletedIds = store.deleteWorkspace(id);
      ctx.mods?.onWorkspaceDeleted(id);
      void ctx.mcp?.closeWorkspace?.(id);

      const groupScopes = (project?.groups ?? [])
        .filter(g => g.id !== 'default')
        .map(g => ({kind: 'group' as const, workspaceId: id, groupId: g.id}));

      if (groupScopes.length > 0) {
        void queueGroupMemoryCleanup(ctx.storage, groupScopes)
          .then(() => flushGroupMemoryCleanup(ctx.storage, ctx.memory, store))
          .catch(err => {
            console.warn(
              `Couldn't delete named-project memory for deleted project ${id}:`,
              err,
            );
          });
      }

      for (const threadId of deletedIds) {
        ctx.threads.discard(threadId);
      }

      // Clean up cloud blobs, cloud boxes, view-state drafts, and local worktree dirs in the background.
      if (ctx.storage.blobs && deletedIds.length > 0) {
        const blobs = ctx.storage.blobs;

        for (const threadId of deletedIds) {
          void deleteThreadBlobs(blobs, threadId).catch(err => {
            console.warn(
              `Couldn't delete cloud blobs for thread ${threadId}:`,
              err,
            );
          });
        }
      }

      if (project?.cloud?.boxId) {
        void ctx.cloud.destroyMachine(id, project.cloud.boxId).catch(err => {
          console.warn(
            `Couldn't destroy cloud machine for project ${id}:`,
            err,
          );
        });
      }

      for (const thread of threadsBefore) {
        if (thread.placement === 'cloud') {
          void ctx.cloud.destroy(thread.id, thread.cloudBoxId).catch(err => {
            console.warn(
              `Couldn't destroy cloud box for thread ${thread.id}:`,
              err,
            );
          });
        }
      }

      if (deletedIds.length > 0) {
        void pruneThreadDrafts(ctx.storage.documents, deletedIds).catch(err => {
          console.warn(`Couldn't prune drafts for deleted project ${id}:`, err);
        });
      }

      if (project?.worktrees?.length) {
        const resolveReal = (p: string) => {
          try {
            return realpathSync(p);
          } catch {
            return path.resolve(p);
          }
        };

        const worktreesRoot = resolveReal(
          path.join(ctx.env.dataDir, 'worktrees'),
        );

        for (const wt of project.worktrees) {
          if ((wt.placement ?? 'local') !== 'local') continue;

          for (const repo of wt.repos) {
            const target = resolveReal(repo.path);

            if (target.startsWith(worktreesRoot + path.sep)) {
              void rm(target, {recursive: true, force: true}).catch(() => {});
            }
          }
        }
      }

      ctx.places?.closeWorkspace(id);
      ctx.terminals.closeWorkspace(id);
      if (wasActive) ctx.activate(store.activeWorkspaceId, null);
      else ctx.broadcastWorkspace();
    },
  };
}
