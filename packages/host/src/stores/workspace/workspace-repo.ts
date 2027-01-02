import {randomUUID} from 'node:crypto';

import type {WorkspaceInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  CreateHookInput,
  CreateScriptInput,
  HookTrigger,
  WorkspaceHook,
  WorkspaceScript,
  UpdateHookInput,
  UpdateScriptInput,
} from '@n8n-werk/protocol/host-api/scripts';
import type {
  Workspace,
  RepoIdentity,
  WorkspaceGroup,
  WorktreeCopy,
} from '@n8n-werk/protocol/host-api/types';
import {randomWorkspaceIcon} from '@n8n-werk/protocol/host-api/workspace-icons';

import {WorktreeNotFoundError} from '../../dispatcher';
import {
  normalizeSources,
  type StoredWorktree,
  toPublicSource,
  worktreeProblem,
} from '../../sources';
import type {StoredCloud, StoredWorkspace} from './types';
import type {WorkspaceRecords} from './workspace-records';

/** Saves the patterns as typed, minus blanks; adding nothing saves as nothing, so it follows the account-wide setting. */
function copySetting(copy: WorktreeCopy | null): {worktreeCopy?: WorktreeCopy} {
  if (!copy) return {};
  const patterns = copy.patterns.map(p => p.trim()).filter(Boolean);
  if (copy.mode === 'add' && patterns.length === 0) return {};

  return {worktreeCopy: {mode: copy.mode, patterns}};
}

/** The projects in workspace.json: their sources, worktrees and Cloud. */
export class WorkspaceRepo {
  private indexedArray: readonly StoredWorkspace[] | null = null;
  private indexedLength = -1;
  private byId = new Map<string, StoredWorkspace>();

  constructor(private readonly file: WorkspaceRecords) {}

  private ensureIndex(): void {
    const projects = this.file.data.workspaces;
    if (
      this.indexedArray === projects &&
      this.indexedLength === projects.length
    )
      return;
    this.byId.clear();

    for (let i = 0; i < projects.length; i++) {
      const p = projects[i]!;
      this.byId.set(p.id, p);
    }

    this.indexedArray = projects;
    this.indexedLength = projects.length;
  }

  get all(): readonly StoredWorkspace[] {
    return this.file.data.workspaces;
  }

  get(id: string | null): StoredWorkspace | undefined {
    if (!id) return undefined;
    this.ensureIndex();

    return this.byId.get(id);
  }

  worktree(
    workspaceId: string,
    worktreeId: string | null,
  ): StoredWorktree | undefined {
    return worktreeId
      ? this.get(workspaceId)?.worktrees?.find(w => w.id === worktreeId)
      : undefined;
  }

  toPublic(p: StoredWorkspace): Workspace {
    const {cloud, worktreeCopy, dismissedWorktrees, ...rest} = p;
    const dismissed = dismissedWorktrees?.length
      ? new Set(dismissedWorktrees)
      : null;

    return {
      ...rest,
      // Projects saved a plain list before there was an account-wide setting, and it replaced the default.
      ...(worktreeCopy && {
        worktreeCopy: Array.isArray(worktreeCopy)
          ? {mode: 'replace', patterns: worktreeCopy}
          : worktreeCopy,
      }),
      sources: p.sources.map(toPublicSource),
      worktrees: (p.worktrees ?? [])
        .filter(
          w =>
            !dismissed ||
            w.placement === 'cloud' ||
            !dismissed.has(w.id) ||
            w.repos.some(r => r.path),
        )
        .map(w => ({
          ...w,
          name: w.name ?? w.repos[0]?.branch ?? 'Worktree',
          // A cloud worktree's folders are on the machine; whether they're there is found out when it's used.
          problem:
            w.placement === 'cloud' ? null : worktreeProblem(w, p.sources),
          placement: w.placement ?? 'local',
        })),
      cloud: cloud
        ? {
            // Self-heal records where a box was created outside `setupCloud` (no setup thread): a live box is ready.
            state:
              cloud.state === 'setting-up' &&
              !cloud.setupThreadId &&
              cloud.boxId
                ? 'ready'
                : cloud.state,
            setupThreadId: cloud.setupThreadId ?? null,
            secretFiles: cloud.secretFiles,
          }
        : null,
    };
  }

  /** A project made without saying anything about its icon gets a random one; a null icon keeps the default. */
  create(input: WorkspaceInput, opts?: {botId?: string}): StoredWorkspace {
    this.file.refresh();
    const sources = normalizeSources(input.sources, []);
    const icon =
      input.icon === undefined
        ? randomWorkspaceIcon(this.file.data.workspaces.map(p => p.icon))
        : input.icon;

    const workspace: StoredWorkspace = {
      id: randomUUID(),
      name: input.name.trim() || sources[0]?.name.trim() || 'Untitled',
      sources,
      ...(icon && {icon}),
      ...(input.warnSharedCommits && {warnSharedCommits: true}),
      ...(input.memoryOff && {memoryOff: true}),
      ...(input.worktreeCopy && copySetting(input.worktreeCopy)),
      ...(input.worktreeLocation && {
        worktreeLocation: input.worktreeLocation,
      }),
      ...(input.defaultPlacement && {
        defaultPlacement: input.defaultPlacement,
      }),
      ...(input.machineSize && {machineSize: input.machineSize}),
      ...(opts?.botId && {botId: opts.botId}),
      createdAt: Date.now(),
    };

    this.file.data.workspaces.push(workspace);
    this.file.save();

    return workspace;
  }

  /** Stamps a bot's id onto its backing project; saves only when it changed. */
  setBotId(id: string, botId: string): boolean {
    this.file.refresh();
    const workspace = this.get(id);
    if (!workspace || workspace.botId === botId) return false;
    workspace.botId = botId;
    this.file.save();

    return true;
  }

  /** Returns whether the sources changed. */
  update(id: string, input: WorkspaceInput): boolean {
    this.file.refresh();
    const workspace = this.get(id);
    if (!workspace) throw new Error('Workspace not found');
    const sources = normalizeSources(input.sources, workspace.sources);
    const changed =
      JSON.stringify(sources) !== JSON.stringify(workspace.sources);

    workspace.name =
      input.name.trim() || sources[0]?.name.trim() || workspace.name;

    workspace.sources = sources;
    if (input.icon) workspace.icon = input.icon;
    else if (input.icon === null) delete workspace.icon;
    if (input.warnSharedCommits) workspace.warnSharedCommits = true;
    else if (input.warnSharedCommits === false)
      delete workspace.warnSharedCommits;
    if (input.memoryOff) workspace.memoryOff = true;
    else if (input.memoryOff === false) delete workspace.memoryOff;

    if (input.worktreeCopy !== undefined) {
      delete workspace.worktreeCopy;
      Object.assign(workspace, copySetting(input.worktreeCopy));
    }

    if (input.worktreeLocation)
      workspace.worktreeLocation = input.worktreeLocation;
    else if (input.worktreeLocation === null) delete workspace.worktreeLocation;

    if (input.defaultPlacement)
      workspace.defaultPlacement = input.defaultPlacement;
    else if (input.defaultPlacement === null) delete workspace.defaultPlacement;

    if (input.machineSize) workspace.machineSize = input.machineSize;
    else if (input.machineSize === null) delete workspace.machineSize;

    this.file.save();

    return changed;
  }

  /** Records which repository each of a project's folders is; saves only when something changed. */
  setRepoIdentities(
    workspaceId: string,
    identities: ReadonlyMap<string, RepoIdentity | undefined>,
  ): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) return;
    let changed = false;

    workspace.sources = workspace.sources.map(source => {
      if (!identities.has(source.id)) return source;
      const repo = identities.get(source.id);
      if (JSON.stringify(repo) === JSON.stringify(source.repo)) return source;
      changed = true;
      const {repo: _, ...rest} = source;

      return repo ? {...rest, repo} : rest;
    });

    if (changed) this.file.save();
  }

  /**
   * The folder of an account project that's a checkout of `remote` and has no folder on this host yet: what another
   * computer (or the cloud) added, which this one can take on instead of making a second workspace.
   */
  unboundFolder(
    remote: string,
  ): {workspaceId: string; sourceId: string} | undefined {
    this.file.refresh();

    for (const workspace of this.file.data.workspaces)
      for (const source of workspace.sources)
        if (
          source.kind === 'folder' &&
          !source.path &&
          source.repo?.remote === remote
        )
          return {workspaceId: workspace.id, sourceId: source.id};
  }

  /** Gives an account project's folder its place on this host. */
  bindFolder(workspaceId: string, sourceId: string, path: string): void {
    this.file.refresh();
    const source = this.get(workspaceId)?.sources.find(s => s.id === sourceId);
    if (source?.kind !== 'folder') throw new Error('Folder not found');
    source.path = path;
    this.file.save();
  }

  /** Moves the project to `index` in the list, clamped to its ends. */
  move(id: string, index: number): void {
    this.file.refresh();
    const {workspaces} = this.file.data;
    const from = workspaces.findIndex(p => p.id === id);
    if (from === -1) throw new Error('Project not found');
    const [moved] = workspaces.splice(from, 1);
    const to = Math.max(0, Math.min(workspaces.length, index));
    workspaces.splice(to, 0, moved!);
    this.file.save();
  }

  /** Drops the project from the list; the caller removes its threads first and saves. */
  forget(id: string): void {
    this.file.data.workspaces = this.file.data.workspaces.filter(
      p => p.id !== id,
    );
  }

  /** Changes the project's Cloud record; `null` forgets it. */
  updateCloud(
    workspaceId: string,
    patch: Partial<StoredCloud> | null,
  ): StoredCloud | undefined {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');

    if (patch === null) {
      delete workspace.cloud;
      workspace.worktrees = (workspace.worktrees ?? []).filter(
        w => w.placement !== 'cloud',
      );
    } else
      workspace.cloud = {
        state: 'setting-up',
        secretFiles: [],
        ...workspace.cloud,
        ...patch,
      };

    this.file.save();

    return workspace.cloud;
  }

  addWorktree(workspaceId: string, worktree: StoredWorktree): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    workspace.worktrees = [...(workspace.worktrees ?? []), worktree];
    this.file.save();
  }

  /** Saves which branches a worktree's repositories now hold, e.g. after a checkout made outside the app. */
  updateWorktreeRepos(
    workspaceId: string,
    worktreeId: string,
    repos: StoredWorktree['repos'],
  ): void {
    this.file.refresh();
    const worktree = this.worktree(workspaceId, worktreeId);
    if (!worktree) return;
    worktree.repos = repos;
    this.file.save();
  }

  /** A blank name goes back to the worktree's branch. */
  renameWorktree(workspaceId: string, worktreeId: string, name: string): void {
    this.file.refresh();
    const worktree = this.worktree(workspaceId, worktreeId);
    if (!worktree) throw new WorktreeNotFoundError();
    const trimmed = name.trim();
    if (trimmed) worktree.name = trimmed;
    else delete worktree.name;
    this.file.save();
  }

  /** Reorders the given worktrees in place, keeping any unlisted ones in their existing slots. */
  reorderWorktrees(workspaceId: string, worktreeIds: readonly string[]): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const list = workspace.worktrees ?? [];
    const byId = new Map(list.map(w => [w.id, w]));
    const seen = new Set<string>();
    const ordered: StoredWorktree[] = [];

    for (const id of worktreeIds) {
      if (seen.has(id)) continue;
      const w = byId.get(id);
      if (!w) continue;
      seen.add(id);
      ordered.push(w);
    }

    if (ordered.length < 2) return;
    let cursor = 0;
    workspace.worktrees = list.map(w =>
      seen.has(w.id) ? (ordered[cursor++] ?? w) : w,
    );

    this.file.save();
  }

  /** Marks a worktree as created for or attached to the project's board. */
  markWorktreeBoardManaged(workspaceId: string, worktreeId: string): void {
    this.file.refresh();
    const worktree = this.worktree(workspaceId, worktreeId);
    if (!worktree || worktree.boardManaged) return;
    worktree.boardManaged = true;
    this.file.save();
  }

  setWorktreeSetupError(
    workspaceId: string,
    worktreeId: string,
    error: string | undefined,
  ): void {
    this.file.refresh();
    const worktree = this.worktree(workspaceId, worktreeId);
    if (!worktree) return;

    if (error) {
      if (worktree.setupError === error) return;
      worktree.setupError = error;
    } else {
      if (!worktree.setupError) return;
      delete worktree.setupError;
    }

    this.file.save();
  }

  /** Membership changes never rewrite a caller's stale copy of a project's notes or links. */
  moveWorktreesToGroup(
    workspaceId: string,
    groupId: string,
    worktreeIds: string[],
  ): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Workspace not found.');
    const target = workspace.groups?.find(g => g.id === groupId);
    if (!target && groupId !== 'default')
      throw new Error('Destination project not found.');
    const available = new Set(workspace.worktrees?.map(w => w.id));
    const moved = new Set(worktreeIds);

    for (const id of moved) {
      if (!available.has(id))
        throw new Error('Worktree not found in this workspace.');
    }

    workspace.groups = workspace.groups?.map(group => ({
      ...group,
      worktreeIds:
        group.id === groupId
          ? [...new Set([...group.worktreeIds, ...moved])]
          : group.worktreeIds.filter(id => !moved.has(id)),
    }));

    this.file.save();
  }

  /** Orders the named projects as listed. Any left out follow in the order they had, and Default keeps its slot. */
  reorderWorkspaceGroups(
    workspaceId: string,
    groupIds: readonly string[],
  ): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Workspace not found.');
    const groups = workspace.groups ?? [];
    const named = groups.filter(g => g.id !== 'default');
    const byId = new Map(named.map(g => [g.id, g]));
    const listed = new Set(groupIds.filter(id => byId.has(id)));
    const ordered = [
      ...[...listed].flatMap(id => byId.get(id) ?? []),
      ...named.filter(g => !listed.has(g.id)),
    ];

    let next = 0;
    workspace.groups = groups.map(g =>
      g.id === 'default' ? g : (ordered[next++] ?? g),
    );

    this.file.save();
  }

  /** Unassigned worktrees are in Default. Their threads and Git checkouts stay in place. */
  deleteWorkspaceGroup(workspaceId: string, groupId: string): void {
    this.file.refresh();
    if (groupId === 'default')
      throw new Error('The Default project cannot be deleted.');
    const workspace = this.get(workspaceId);
    if (!workspace?.groups?.some(g => g.id === groupId))
      throw new Error('Project not found.');
    workspace.groups = workspace.groups.filter(g => g.id !== groupId);
    this.file.save();
  }

  saveWorkspaceGroup(workspaceId: string, group: WorkspaceGroup): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const available = new Set(workspace.worktrees?.map(w => w.id));
    // A notes or Linear edit from another window must not undo a more recent move.
    const existing = workspace.groups?.find(g => g.id === group.id);
    const selected = new Set(existing?.worktreeIds ?? group.worktreeIds);

    for (const id of selected) {
      if (!available.has(id))
        throw new Error('Worktree not found in this workspace.');
    }

    // Older clients omit taskIds and linearInitiativeIds. Only an explicit empty list clears the links.
    const taskIds = group.taskIds ?? existing?.taskIds;
    const linearInitiativeIds =
      group.linearInitiativeIds ?? existing?.linearInitiativeIds;

    const saved = {
      ...group,
      ...(taskIds && {taskIds: [...new Set(taskIds)]}),
      ...(linearInitiativeIds && {
        linearInitiativeIds: [...new Set(linearInitiativeIds)],
      }),
      worktreeIds: [...selected],
      issueIds: [...new Set(group.issueIds)],
      linearProjectIds: [...new Set(group.linearProjectIds)],
    };

    const groups = workspace.groups ?? [];
    workspace.groups = groups.map(other =>
      other.id === saved.id
        ? saved
        : {
            ...other,
            worktreeIds: other.worktreeIds.filter(id => !selected.has(id)),
          },
    );

    if (!groups.some(g => g.id === saved.id)) workspace.groups.push(saved);
    this.file.save();
  }

  /** Saves or clears the project's custom board configuration. */
  updateBoard(workspaceId: string, board: StoredWorkspace['board']): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    if (board) workspace.board = board;
    else delete workspace.board;
    this.file.save();
  }

  /** Drops the worktree from the project, unsaved; the caller moves its threads and saves. Returns whether it found the workspace. */
  forgetWorktree(workspaceId: string, worktreeId: string): boolean {
    const workspace = this.get(workspaceId);
    if (!workspace) return false;
    const removed = workspace.worktrees?.find(w => w.id === worktreeId);
    workspace.worktrees = (workspace.worktrees ?? []).filter(
      w => w.id !== worktreeId,
    );

    if (
      removed &&
      removed.placement !== 'cloud' &&
      !removed.repos.some(r => r.path)
    ) {
      const dismissed = new Set(workspace.dismissedWorktrees ?? []);
      dismissed.add(worktreeId);
      workspace.dismissedWorktrees = [...dismissed];
    }

    if (workspace.groups) {
      workspace.groups = workspace.groups.map(group => ({
        ...group,
        worktreeIds: group.worktreeIds.filter(id => id !== worktreeId),
      }));
    }

    return true;
  }

  addScript(workspaceId: string, input: CreateScriptInput): WorkspaceScript {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const script: WorkspaceScript = {
      id: randomUUID(),
      name: input.name.trim(),
      command: input.command.trim(),
    };

    workspace.scripts = [...(workspace.scripts ?? []), script];
    this.file.save();

    return script;
  }

  updateScript(workspaceId: string, input: UpdateScriptInput): WorkspaceScript {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const script = workspace.scripts?.find(s => s.id === input.id);
    if (!script) throw new Error('Script not found');
    if (input.name !== undefined) script.name = input.name.trim();
    if (input.command !== undefined) script.command = input.command.trim();
    this.file.save();

    return script;
  }

  removeScript(workspaceId: string, scriptId: string): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const next = (workspace.scripts ?? []).filter(s => s.id !== scriptId);
    if (next.length > 0) workspace.scripts = next;
    else delete workspace.scripts;
    this.file.save();
  }

  addHook(workspaceId: string, input: CreateHookInput): WorkspaceHook {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const hook: WorkspaceHook = {
      id: randomUUID(),
      trigger: input.trigger,
      command: input.command.trim(),
      enabled: input.enabled ?? true,
    };

    workspace.hooks = [...(workspace.hooks ?? []), hook];
    this.file.save();

    return hook;
  }

  updateHook(workspaceId: string, input: UpdateHookInput): WorkspaceHook {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const hook = workspace.hooks?.find(h => h.id === input.id);
    if (!hook) throw new Error('Hook not found');
    if (input.trigger !== undefined) hook.trigger = input.trigger;
    if (input.command !== undefined) hook.command = input.command.trim();
    if (input.enabled !== undefined) hook.enabled = input.enabled;
    this.file.save();

    return hook;
  }

  removeHook(workspaceId: string, hookId: string): void {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const next = (workspace.hooks ?? []).filter(h => h.id !== hookId);
    if (next.length > 0) workspace.hooks = next;
    else delete workspace.hooks;
    this.file.save();
  }

  /** Replaces a project's saved scripts, preserving ids of kept scripts and returning removed ids. */
  setScripts(
    workspaceId: string,
    items: readonly {id?: string; name: string; command: string}[],
  ): {scripts: WorkspaceScript[]; removedIds: string[]} {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const existingIds = new Set((workspace.scripts ?? []).map(s => s.id));
    const keptIds = new Set<string>();
    const next: WorkspaceScript[] = items.map(item => {
      const id =
        item.id && existingIds.has(item.id) && !keptIds.has(item.id)
          ? item.id
          : randomUUID();

      keptIds.add(id);

      return {
        id,
        name: item.name.trim(),
        command: item.command.trim(),
      };
    });

    const removedIds = (workspace.scripts ?? [])
      .filter(s => !keptIds.has(s.id))
      .map(s => s.id);

    if (next.length > 0) workspace.scripts = next;
    else delete workspace.scripts;
    this.file.save();

    return {scripts: next, removedIds};
  }

  /** Replaces a project's lifecycle hooks, preserving ids of kept hooks and returning removed ids. */
  setHooks(
    workspaceId: string,
    items: readonly {
      id?: string;
      trigger: HookTrigger;
      command: string;
      enabled: boolean;
    }[],
  ): {hooks: WorkspaceHook[]; removedIds: string[]} {
    this.file.refresh();
    const workspace = this.get(workspaceId);
    if (!workspace) throw new Error('Project not found');
    const existingIds = new Set((workspace.hooks ?? []).map(h => h.id));
    const keptIds = new Set<string>();
    const next: WorkspaceHook[] = items.map(item => {
      const id =
        item.id && existingIds.has(item.id) && !keptIds.has(item.id)
          ? item.id
          : randomUUID();

      keptIds.add(id);

      return {
        id,
        trigger: item.trigger,
        command: item.command.trim(),
        enabled: item.enabled,
      };
    });

    const removedIds = (workspace.hooks ?? [])
      .filter(h => !keptIds.has(h.id))
      .map(h => h.id);

    if (next.length > 0) workspace.hooks = next;
    else delete workspace.hooks;
    this.file.save();

    return {hooks: next, removedIds};
  }
}
