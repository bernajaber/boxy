import {randomUUID} from 'node:crypto';
import {existsSync, rmSync} from 'node:fs';
import {basename, join} from 'node:path';

import type {AgentStore} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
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
} from '@n8n-werk/protocol/host-api/types';

import {threadPagesRoot} from '../canvas/preview-files';
import {NotThreadOwner} from '../data/record';
import {isLive} from '../data/runs/run-rules';
import type {ThreadRuns, ThreadWriter} from '../data/runs/thread-runs';
import {ProjectNotFoundError, WorktreeNotFoundError} from '../dispatcher';
import {dropSnapshot} from '../git/snapshot';
import {type StoredWorktree, sandboxMounts} from '../sources';
import {closeTurn, type JournalEntry} from '../threads/thread-recovery';
import type {TurnHistory} from '../threads/turn-history';
import {SelectionState} from './workspace/selection-state';
import {type ThreadDirs, ThreadFiles} from './workspace/thread-files';
import {
  type ImportedMeta,
  ThreadIndex,
  type ThreadPatch,
} from './workspace/thread-index';
import type {ThreadLog} from './workspace/thread-log';
import type {
  History,
  StoredCloud,
  StoredWorkspace,
  ThreadData,
  ThreadMeta,
  ThreadRunOptions,
  ThreadSource,
  WorktreeSource,
} from './workspace/types';
import {WorkspaceRecords} from './workspace/workspace-records';
import {WorkspaceRepo} from './workspace/workspace-repo';

export type {
  History,
  StoredCloud,
  StoredWorkspace,
  ThreadData,
  ThreadMeta,
  ThreadRunOptions,
  WorktreeSource,
} from './workspace/types';

/**
 * The host's workspace: projects (WorkspaceRepo), thread metadata (ThreadIndex) and what's open (SelectionState), kept
 * together in workspace.json, and each thread's own files (ThreadFiles). Its methods are the operations that span them.
 */
export class WorkspaceStore {
  readonly file: WorkspaceRecords;
  readonly workspaceRepo: WorkspaceRepo;
  readonly threadIndex: ThreadIndex;
  readonly selection: SelectionState;
  readonly files: ThreadFiles;
  /** Told of threads just archived, however that happened (by hand, or with their worktree): bots' triggers wait for it. */
  onArchived?: (threadIds: readonly string[]) => void;
  onThreadAccessChanged?: () => void;
  /** Told of a thread just deleted, however that happened, so what hangs off it (its schedules) goes too. */
  onDeleted?: (threadId: string) => void;
  /** Told of every new thread, however it was made, and what started it. */
  onCreated?: (thread: ThreadMeta, source: ThreadSource) => void;
  /** Told of every new worktree, however it was made, and what started it. */
  onWorktreeAdded?: (worktree: StoredWorktree, source: WorktreeSource) => void;
  /** Worktrees currently reserved for removal: no new thread creation or reassignment may attach to them. */
  private readonly closingWorktrees = new Set<string>();

  private constructor(
    legacyWorkspace: string | null,
    /** The host's data folder. */
    readonly dataDir: string,
    file: WorkspaceRecords,
    files: ThreadFiles,
    defaultPlacement?: 'local' | 'cloud',
  ) {
    this.file = file;
    this.workspaceRepo = new WorkspaceRepo(this.file);
    this.threadIndex = new ThreadIndex(this.file);
    this.selection = new SelectionState(this.file, defaultPlacement);
    this.file.onReload = () => this.selection.check();

    if (!this.file.exists && legacyWorkspace) {
      this.workspaceRepo.create({
        name: basename(legacyWorkspace),
        sources: [{kind: 'folder', path: legacyWorkspace}],
      });
    }

    this.selection.check();
    this.files = files;
  }

  static async open(
    legacyWorkspace: string | null,
    /** The host's data folder. */
    dataDir: string,
    /** Where records and conversations are kept; files in the data folder for what's absent. */
    backends: {
      records?: WorkspaceRecords;
      threadLog?: ThreadLog;
      defaultPlacement?: 'local' | 'cloud';
      prefetchedJournalIds?: readonly string[] | null;
    } = {},
  ): Promise<WorkspaceStore> {
    const file = backends.records ?? (await WorkspaceRecords.inFolder(dataDir));
    const files = new ThreadFiles(join(dataDir, 'threads'), backends.threadLog);
    const store = new WorkspaceStore(
      legacyWorkspace,
      dataDir,
      file,
      files,
      backends.defaultPlacement,
    );

    // Cut off in an app from before logs: a turn that finished there left no journal.
    const interruptedIds = new Set<string>();
    const clearInterruptedIds = new Set<string>();

    // When the backend can list journaled threads in one query, skip N+1 per-thread journal checks for clean threads.
    const journaled =
      backends.prefetchedJournalIds !== undefined
        ? backends.prefetchedJournalIds
          ? new Set(backends.prefetchedJournalIds)
          : null
        : files.log.journalIds
          ? new Set(await files.log.journalIds())
          : null;

    // How these ended isn't settled yet; whoever picks them up says so.
    const open = new Set((await files.log.runs.open()).map(r => r.id));

    await Promise.all(
      store.threads.map(async t => {
        if (open.has(t.id)) return;

        if (journaled && !journaled.has(t.id)) {
          if (t.interrupted && !(await files.lastTurnInterrupted(t.id))) {
            clearInterruptedIds.add(t.id);
          }

          return;
        }

        if (await files.interrupted(t.id)) {
          interruptedIds.add(t.id);
        } else if (t.interrupted && !(await files.lastTurnInterrupted(t.id))) {
          // A flag left behind by a stale journal or multi-host race; clear it when the saved turn finished cleanly.
          clearInterruptedIds.add(t.id);
        }
      }),
    );

    store.threadIndex.markInterrupted(id => interruptedIds.has(id));
    if (clearInterruptedIds.size > 0)
      store.threadIndex.updateMany([...clearInterruptedIds], {
        interrupted: false,
      });

    return store;
  }

  /** Picks up what another running copy of the app saved; this copy keeps what it has open while that still exists. */
  refresh(): Promise<void> {
    return this.file.refreshAsync();
  }

  /** Monotonic epoch for this store's change-feed cursors. */
  get epoch(): string {
    return this.file.store.epoch;
  }

  get workspaces(): readonly StoredWorkspace[] {
    return this.workspaceRepo.all;
  }

  get threads(): readonly ThreadMeta[] {
    return this.threadIndex.all;
  }

  get activeWorkspaceId(): string | null {
    return this.selection.workspaceId;
  }

  get activeThreadId(): string | null {
    return this.selection.threadId;
  }

  get draftWorktreeId(): string | null {
    return this.selection.draftWorktreeId;
  }

  get draftPlacement(): 'local' | 'cloud' {
    return this.selection.draftPlacement;
  }

  get draftGroupId(): string | undefined {
    return this.selection.draftGroupId;
  }

  get draftParentId(): string | null {
    return this.selection.draftParentId;
  }

  /** Whether the open project's Overview is showing instead of a thread. */
  get overview(): boolean {
    return this.selection.overview;
  }

  /** Whether the open project's Board is showing instead of a thread. */
  get board(): boolean {
    return this.selection.board;
  }

  /** Where a thread, or the blank one (null), runs. */
  placement(threadId: string | null): 'local' | 'cloud' {
    return threadId
      ? this.threadIndex.placement(threadId)
      : this.selection.draftPlacement;
  }

  workspace(id: string | null): StoredWorkspace | undefined {
    return this.workspaceRepo.get(id);
  }

  thread(id: string | null): ThreadMeta | undefined {
    return this.threadIndex.get(id);
  }

  toPublicWorkspace(p: StoredWorkspace): Workspace {
    return this.workspaceRepo.toPublic(p);
  }

  updateCloud(
    workspaceId: string,
    patch: Partial<StoredCloud> | null,
  ): StoredCloud | undefined {
    return this.workspaceRepo.updateCloud(workspaceId, patch);
  }

  /** The folders a thread, or a blank thread of the project, works in: the worktree's copies of git folders, if it has one. */
  mounts(
    workspaceId: string,
    threadId: string | null,
  ): {name: string; path: string}[] {
    const project = this.workspace(workspaceId);
    if (!project) return [];
    // A cloud thread's folders are on its machine, not on this computer.
    if (this.placement(threadId) === 'cloud') return [];

    return sandboxMounts(
      project.sources,
      this.worktreeOf(workspaceId, threadId),
    );
  }

  /** A checkout's folders, whether or not a thread works in it: the worktree's copies of git folders, if it is one. */
  checkoutMounts(place: {
    workspaceId: string;
    worktreeId: string | null;
  }): {name: string; path: string}[] {
    const project = this.workspace(place.workspaceId);
    if (!project) throw new ProjectNotFoundError();
    const worktree = place.worktreeId
      ? project.worktrees?.find(w => w.id === place.worktreeId)
      : undefined;

    if (place.worktreeId && !worktree) throw new WorktreeNotFoundError();

    return sandboxMounts(project.sources, worktree);
  }

  /** The worktree a thread, or the project's blank thread (null), works in; undefined for Local or Cloud's checkout. */
  worktreeOf(
    workspaceId: string,
    threadId: string | null,
  ): StoredWorktree | undefined {
    const worktreeId = threadId
      ? (this.thread(threadId)?.worktreeId ?? null)
      : this.selection.draftWorktreeId;

    return this.workspaceRepo.worktree(workspaceId, worktreeId);
  }

  setActive(
    workspaceId: string | null,
    threadId: string | null,
    worktreeId: string | null = null,
    placement: 'local' | 'cloud' = 'local',
    parentId: string | null = null,
    groupId?: string,
  ): void {
    this.selection.set(
      workspaceId,
      threadId,
      worktreeId,
      placement,
      parentId,
      groupId,
    );
  }

  /** Opens a project's Overview: no thread open, and no blank one. */
  setOverview(workspaceId: string): void {
    this.selection.setOverview(workspaceId);
  }

  /** Opens a project's Board: no thread open, and no blank one. */
  setBoard(workspaceId: string): void {
    this.selection.setBoard(workspaceId);
  }

  /** Coalesces multiple mutations into a single commit; see `DataStore.batch`. */
  batch<T>(
    fn: () => T,
    opts?: {after?: () => Promise<unknown> | undefined},
  ): T {
    return this.file.batch(fn, opts);
  }

  addWorktree(
    workspaceId: string,
    worktree: StoredWorktree,
    source: WorktreeSource = 'user',
  ): void {
    this.workspaceRepo.addWorktree(workspaceId, worktree);
    this.onWorktreeAdded?.(worktree, source);
  }

  updateWorktreeRepos(
    workspaceId: string,
    worktreeId: string,
    repos: StoredWorktree['repos'],
  ): void {
    this.workspaceRepo.updateWorktreeRepos(workspaceId, worktreeId, repos);
  }

  renameWorktree(workspaceId: string, worktreeId: string, name: string): void {
    this.workspaceRepo.renameWorktree(workspaceId, worktreeId, name);
  }

  reorderWorktrees(workspaceId: string, worktreeIds: readonly string[]): void {
    this.workspaceRepo.reorderWorktrees(workspaceId, worktreeIds);
  }

  markWorktreeBoardManaged(workspaceId: string, worktreeId: string): void {
    this.workspaceRepo.markWorktreeBoardManaged(workspaceId, worktreeId);
  }

  setWorktreeSetupError(
    workspaceId: string,
    worktreeId: string,
    error: string | undefined,
  ): void {
    this.workspaceRepo.setWorktreeSetupError(workspaceId, worktreeId, error);
  }

  /** Resolve Default to an omitted membership, and reject foreign project ids. */
  threadGroup(workspaceId: string, groupId: string): string | undefined {
    const project = this.workspace(workspaceId);
    if (!project) throw new Error('Workspace not found.');
    if (groupId === 'default') return undefined;
    if (!project.groups?.some(g => g.id === groupId))
      throw new Error('Destination project not found.');

    return groupId;
  }

  moveThreadToGroup(
    workspaceId: string,
    groupId: string,
    threadId: string,
  ): void {
    this.file.refresh();
    const target = this.threadGroup(workspaceId, groupId);
    const thread = this.thread(threadId);
    if (!thread || thread.workspaceId !== workspaceId)
      throw new Error('Thread not found in this workspace.');
    if (thread.worktreeId)
      throw new Error('Cannot move a worktree thread independently.');
    if (target) thread.workspaceGroupId = target;
    else delete thread.workspaceGroupId;
    this.file.save({kind: 'threads', ids: [threadId]});
  }

  moveWorktreesToGroup(
    workspaceId: string,
    groupId: string,
    worktreeIds: string[],
  ): void {
    this.workspaceRepo.moveWorktreesToGroup(workspaceId, groupId, worktreeIds);
  }

  reorderWorkspaceGroups(
    workspaceId: string,
    groupIds: readonly string[],
  ): void {
    this.workspaceRepo.reorderWorkspaceGroups(workspaceId, groupIds);
  }

  /** Deletes a named project; its threads and worktrees go back to No project. */
  deleteWorkspaceGroup(workspaceId: string, groupId: string): void {
    const threads = this.threadIndex.inProject(workspaceId);

    this.batch(() => {
      this.workspaceRepo.deleteWorkspaceGroup(workspaceId, groupId);

      for (const thread of threads) {
        if (thread.workspaceGroupId === groupId) delete thread.workspaceGroupId;
      }

      this.selection.check();
    });
  }

  saveWorkspaceGroup(workspaceId: string, group: WorkspaceGroup): void {
    this.workspaceRepo.saveWorkspaceGroup(workspaceId, group);
  }

  updateBoard(workspaceId: string, board: StoredWorkspace['board']): void {
    this.workspaceRepo.updateBoard(workspaceId, board);
  }

  setThreadBoard(threadId: string, board: ThreadMeta['board']): void {
    this.threadIndex.setBoard(threadId, board);
  }

  /** Forgets a worktree; its threads move to Local. Archived ones stay in its workspace and keep its branch's name. */
  removeWorktree(workspaceId: string, worktreeId: string): void {
    this.file.refresh();
    const group = this.workspace(workspaceId)?.groups?.find(
      g => g.id !== 'default' && g.worktreeIds.includes(worktreeId),
    );

    const worktree = this.workspaceRepo.worktree(workspaceId, worktreeId);
    if (!this.workspaceRepo.forgetWorktree(workspaceId, worktreeId)) return;
    this.threadIndex.leaveWorktree(worktreeId, {
      ...(group && {workspaceGroupId: group.id}),
      formerBranch: worktree?.repos[0]?.branch,
    });

    this.selection.check();
    this.file.save();
  }

  beginWorktreeRemoval(workspaceId: string, worktreeId: string): void {
    this.closingWorktrees.add(`${workspaceId}:${worktreeId}`);
  }

  endWorktreeRemoval(workspaceId: string, worktreeId: string): void {
    this.closingWorktrees.delete(`${workspaceId}:${worktreeId}`);
  }

  isWorktreeClosing(workspaceId: string, worktreeId: string): boolean {
    return this.closingWorktrees.has(`${workspaceId}:${worktreeId}`);
  }

  setThreadsWorktree(
    threadIds: readonly string[],
    worktreeId: string | null,
  ): void {
    if (worktreeId) {
      for (const id of threadIds) {
        const meta = this.thread(id);

        if (meta && this.isWorktreeClosing(meta.workspaceId, worktreeId)) {
          throw new Error('This worktree is being removed.');
        }
      }
    }

    this.threadIndex.setWorktree(threadIds, worktreeId);
  }

  /** Moves a thread to another project, working in its main checkout; callers tell the windows. */
  setThreadWorkspace(threadId: string, workspaceId: string): void {
    this.threadIndex.setProject(threadId, workspaceId);
  }

  createWorkspace(
    input: WorkspaceInput,
    opts?: {botId?: string},
  ): StoredWorkspace {
    return this.workspaceRepo.create(input, opts);
  }

  setWorkspaceBotId(id: string, botId: string): boolean {
    return this.workspaceRepo.setBotId(id, botId);
  }

  /** An account project's folder for `remote` that has no place on this host yet. */
  unboundFolder(
    remote: string,
  ): {workspaceId: string; sourceId: string} | undefined {
    return this.workspaceRepo.unboundFolder(remote);
  }

  bindFolder(workspaceId: string, sourceId: string, path: string): void {
    this.workspaceRepo.bindFolder(workspaceId, sourceId, path);
  }

  updateWorkspace(id: string, input: WorkspaceInput): boolean {
    return this.workspaceRepo.update(id, input);
  }

  addWorkspaceScript(
    workspaceId: string,
    input: CreateScriptInput,
  ): WorkspaceScript {
    return this.workspaceRepo.addScript(workspaceId, input);
  }

  updateWorkspaceScript(
    workspaceId: string,
    input: UpdateScriptInput,
  ): WorkspaceScript {
    return this.workspaceRepo.updateScript(workspaceId, input);
  }

  removeWorkspaceScript(workspaceId: string, scriptId: string): void {
    this.workspaceRepo.removeScript(workspaceId, scriptId);
  }

  addWorkspaceHook(workspaceId: string, input: CreateHookInput): WorkspaceHook {
    return this.workspaceRepo.addHook(workspaceId, input);
  }

  updateWorkspaceHook(
    workspaceId: string,
    input: UpdateHookInput,
  ): WorkspaceHook {
    return this.workspaceRepo.updateHook(workspaceId, input);
  }

  removeWorkspaceHook(workspaceId: string, hookId: string): void {
    this.workspaceRepo.removeHook(workspaceId, hookId);
  }

  setWorkspaceScripts(
    workspaceId: string,
    items: readonly {id?: string; name: string; command: string}[],
  ): {scripts: WorkspaceScript[]; removedIds: string[]} {
    return this.workspaceRepo.setScripts(workspaceId, items);
  }

  setWorkspaceHooks(
    workspaceId: string,
    items: readonly {
      id?: string;
      trigger: HookTrigger;
      command: string;
      enabled: boolean;
    }[],
  ): {hooks: WorkspaceHook[]; removedIds: string[]} {
    return this.workspaceRepo.setHooks(workspaceId, items);
  }

  setRepoIdentities(
    workspaceId: string,
    identities: ReadonlyMap<string, RepoIdentity | undefined>,
  ): void {
    this.workspaceRepo.setRepoIdentities(workspaceId, identities);
  }

  moveWorkspace(id: string, index: number): void {
    this.workspaceRepo.move(id, index);
  }

  /** Deletes the project and its threads, returning the deleted thread IDs. */
  deleteWorkspace(id: string): string[] {
    this.file.refresh();
    const threadIds = this.threadIndex.inProject(id).map(t => t.id);
    for (const threadId of threadIds) this.deleteThread(threadId);
    this.workspaceRepo.forget(id);
    this.selection.closeWorkspace(id);
    this.file.save();

    return threadIds;
  }

  createThread(
    workspaceId: string,
    firstMessage: string,
    modelId?: string,
    worktreeId?: string,
    placement: 'local' | 'cloud' = 'local',
    run?: ThreadRunOptions,
  ): ThreadMeta {
    if (worktreeId && this.isWorktreeClosing(workspaceId, worktreeId)) {
      throw new Error('This worktree is being removed.');
    }

    const parent = run?.startedBy ? this.thread(run.startedBy) : undefined;
    const groupId =
      run?.workspaceGroupId ??
      (!worktreeId && parent?.workspaceId === workspaceId
        ? parent.workspaceGroupId
        : undefined);

    if (groupId !== undefined) {
      if (worktreeId)
        throw new Error('Cannot assign a worktree thread to a project.');
      run = {...run, workspaceGroupId: this.threadGroup(workspaceId, groupId)};
    }

    const thread = this.threadIndex.create(
      workspaceId,
      firstMessage,
      modelId,
      worktreeId,
      placement,
      run,
    );

    this.onCreated?.(thread, run?.source ?? 'user');

    return thread;
  }

  updateThread(id: string, patch: ThreadPatch): void {
    this.updateThreads([id], patch);
  }

  /** Applies `patch` to each of the threads, saving once. Returns whether any changed. */
  updateThreads(ids: readonly string[], patch: ThreadPatch): boolean {
    const archiving = patch.archivedAt
      ? ids.filter(id => {
          const t = this.thread(id);

          return t && !t.archivedAt;
        })
      : [];

    const changed = this.threadIndex.updateMany(ids, patch);
    if (archiving.length) this.onArchived?.(archiving);
    if (
      changed &&
      ('archivedAt' in patch ||
        'mcpServers' in patch ||
        'owner' in patch ||
        'policy' in patch ||
        'privateTo' in patch)
    )
      this.onThreadAccessChanged?.();

    return changed;
  }

  /**
   * A new thread in the source's project with its first `turns` turns, as `cut` makes them for the new id.
   * Attachments are copied so either thread can be deleted on its own. `title` names it, else it keeps the source's.
   */
  async forkThread(
    sourceId: string,
    turns: number,
    cut: (forkId: string) => ThreadData,
    title?: string,
  ): Promise<ThreadMeta> {
    const {thread, persist} = this.prepareFork(sourceId, turns, cut, title);
    await persist();

    return thread;
  }

  /**
   * Registers a forked thread's metadata and cuts its in-memory data immediately, returning a `persist` callback that
   * copies its files and writes its messages/events to storage. Lets the host switch the UI at once while storage
   * catches up on the thread's serialized write queue.
   */
  prepareFork(
    sourceId: string,
    turns: number,
    cut: (forkId: string) => ThreadData,
    title?: string,
  ): {thread: ThreadMeta; data: ThreadData; persist: () => Promise<void>} {
    this.file.refresh();
    const source = this.thread(sourceId);
    if (!source) throw new Error('Thread not found.');

    if (
      source.worktreeId &&
      this.isWorktreeClosing(source.workspaceId, source.worktreeId)
    ) {
      throw new Error('This worktree is being removed.');
    }

    const id = randomUUID();
    const data = cut(id);
    const thread = this.threadIndex.fork(source, id, turns, title);
    const imported = !!source.imported;
    this.onCreated?.(thread, 'user');

    return {
      thread,
      data,
      persist: async () => {
        await this.files.copyForFork(sourceId, id, imported);
        await this.saveThread(id, data);
      },
    };
  }

  deleteThread(id: string): Promise<void> {
    this.file.refresh();
    // The previews it built in the project: scratch files nothing else uses. Its folders follow its worktree, so they're
    // found before the thread is gone.
    const meta = this.thread(id);

    if (meta) this.removePages(this.mounts(meta.workspaceId, id), id);

    // Its snapshots, kept in the repositories it worked in: the worktree's, or the project's own for Local.
    const project = meta ? this.workspace(meta.workspaceId) : undefined;

    const worktree = meta
      ? this.workspaceRepo.worktree(meta.workspaceId, meta.worktreeId)
      : undefined;

    const repoDirs = meta?.worktreeId
      ? (worktree?.repos.map(r => r.path) ?? [])
      : (project?.sources.flatMap(s => (s.kind === 'folder' ? [s.path] : [])) ??
        []);

    for (const dir of repoDirs)
      if (existsSync(dir)) void dropSnapshot(dir, id).catch(() => {});
    this.threadIndex.forget(id);
    this.selection.closeThread(id);
    const removed = this.files.remove(id).catch(err => {
      console.warn(`Couldn't remove thread ${id}:`, err);
    });

    this.file.save();
    if (meta) this.onDeleted?.(id);

    return removed;
  }

  /** Removes the pages a thread built in the project's folders. */
  private removePages(mounts: readonly {path: string}[], id: string): void {
    for (const mount of mounts)
      rmSync(threadPagesRoot(mount.path, id), {recursive: true, force: true});
  }

  /**
   * Adds a thread imported from someone's export, in `workspaceId`'s Local checkout, owned by this host, under a new id.
   * `build` writes its files (attachments, subagents, turn history, the bundle's context) into the folders it's given
   * and returns the thread; it appears only once that's done. When `build` throws, or the project is deleted meanwhile,
   * nothing is left behind.
   */
  async importThread(
    workspaceId: string,
    build: (
      dirs: ThreadDirs & {id: string},
    ) =>
      | (ImportedMeta & {data: ThreadData})
      | Promise<ImportedMeta & {data: ThreadData}>,
  ): Promise<ThreadMeta> {
    this.file.refresh();
    if (!this.workspace(workspaceId)) throw new ProjectNotFoundError();
    const id = randomUUID();
    // Found before the project can be deleted: after that it has no folders to look in.
    const mounts = this.mounts(workspaceId, null);

    try {
      const {data, ...input} = await build({
        id,
        ...this.files.dirs(id),
      });

      this.file.refresh();
      if (!this.workspace(workspaceId)) throw new ProjectNotFoundError();

      // Listed first: saveThread only writes threads it knows.
      const thread = this.threadIndex.addImported(workspaceId, id, input);
      await this.saveThread(id, data);
      this.file.refresh();
      if (!this.thread(id))
        throw new Error('The thread was deleted while it was being imported.');
      this.onCreated?.(thread, 'import');

      return thread;
    } catch (err) {
      if (this.threadIndex.forget(id)) this.file.save();
      await this.files.removeImport(id);
      this.removePages(mounts, id);
      throw err;
    }
  }

  /**
   * Everything stored for a thread, for exporting it: its conversation, an open turn's steps included, and its folders.
   */
  async threadSources(
    id: string,
  ): Promise<ThreadDirs & {saved: ThreadData; journal: JournalEntry[]}> {
    return this.files.sources(id);
  }

  importedDir(id: string): string {
    return this.files.importedDir(id);
  }

  turnHistory(id: string): TurnHistory {
    return this.files.turnHistory(id);
  }

  attachmentsDir(id: string): string {
    return this.files.attachmentsDir(id);
  }

  /** The thread's conversation for reading; a turn that was cut off, and isn't waiting for an answer, reads as interrupted. */
  async loadThread(id: string): Promise<ThreadData> {
    const {history, events, open, run} = await this.files.load(id);
    const goesOn =
      run?.state === 'waiting' || (run !== null && isLive(run, Date.now()));

    return open && !goesOn
      ? closeTurn({history, events}, open.pending)
      : {history, events};
  }

  /** The thread as its log stands, to go on from; its history only when it has to be read anyway. */
  openThread(id: string): ReturnType<ThreadFiles['loadEvents']> {
    return this.files.loadEvents(id);
  }

  async loadThreadEventTail(
    id: string,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    omittedFinishedTurns: number;
    version?: number;
    size?: number;
  } | null> {
    return this.files.loadEventTail(id, limit);
  }

  async loadThreadEventsBefore(
    id: string,
    beforeSeq: number,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    hasMore: boolean;
    omittedFinishedTurns: number;
  } | null> {
    return this.files.loadEventsBefore(id, beforeSeq, limit);
  }

  async loadThreadEventsBySeqs(
    id: string,
    seqs: readonly number[],
  ): Promise<CoreEvent[]> {
    return this.files.loadEventsBySeqs(id, seqs);
  }

  async peekEvents(id: string): Promise<CoreEvent[]> {
    return this.files.peekEvents(id);
  }

  async peekHistory(id: string): Promise<History> {
    return this.files.peekHistory(id);
  }

  async readTurnWindow(
    id: string,
    turn: number,
  ): Promise<{messages: History; totalTurns: number} | null> {
    return this.files.readTurnWindow(id, turn);
  }

  async listTurnSummaries(
    id: string,
    offset?: number,
    limit?: number,
  ): Promise<{
    totalTurns: number;
    turns: {turn: number; preview: string; messages: number}[];
  } | null> {
    return this.files.listTurnSummaries(id, offset, limit);
  }

  async threadVersion(id: string): Promise<number> {
    return this.files.version(id);
  }

  async threadSize(id: string): Promise<number> {
    return this.files.size(id);
  }

  async eventsVersion(id: string): Promise<string> {
    return this.files.eventsVersion(id);
  }

  /**
   * Saves the whole thread, atomically, when it's still listed; a running turn's journal is folded in. `writer` says
   * why this process may: its run has the thread, or it saw the latest version.
   */
  async saveThread(
    id: string,
    data: ThreadData,
    writer?: ThreadWriter,
  ): Promise<void> {
    this.file.refresh();
    const thread = this.thread(id);
    if (!thread) return;
    if (!writer || !('owner' in writer)) this.ensureOwner(thread);
    await this.files.write(id, data, writer);
  }

  /** This host's unique identifier, used for thread ownership and write leases. */
  get hostId(): string {
    return this.file.hostId;
  }

  /** Whether this host currently owns the thread (or no owner has been recorded yet) and may write/recover it. */
  ownsThread(id: string): boolean {
    const thread = this.thread(id);

    return Boolean(
      thread && (!thread.owner || thread.owner.hostId === this.file.hostId),
    );
  }

  /**
   * Claims ownership of a thread for this host (for example when a cloud host takes over a thread uploaded from a
   * desktop computer, or when desktop resumes a thread after web/mobile messaged it). Returns true when ownership changed.
   */
  claimThreadOwnership(id: string): boolean {
    const thread = this.thread(id);
    if (!thread) return false;
    if (thread.owner?.hostId === this.file.hostId) return false;
    this.updateThread(id, {
      owner: {hostId: this.file.hostId, since: Date.now()},
    });

    return true;
  }

  /**
   * Only the host that owns a thread writes its conversation, so two computers on one account can't both run it. A
   * thread from before owners were recorded belongs to whoever has it.
   */
  private ensureOwner(thread: ThreadMeta): void {
    const owner = thread.owner?.hostId;
    if (owner && owner !== this.file.hostId)
      throw new NotThreadOwner(thread.id, owner);
  }

  /** Who runs each thread, and what waits for it. */
  get runs(): ThreadRuns {
    return this.files.log.runs;
  }

  /** Whether another host runs the thread right now. */
  async runsElsewhere(id: string): Promise<boolean> {
    const host = await this.files.runningHost(id);

    return host !== null && host !== this.file.hostId;
  }

  agentStore(threadId: string): AgentStore {
    return this.files.agentStore(threadId);
  }

  flushAgentSaves(dir?: string): void {
    this.files.flushAgentSaves(dir);
  }

  /** Reloads workspace records from the backend. */
  async refreshAsync(): Promise<void> {
    await this.file.refreshAsync();
  }

  /** Waits for any in-flight workspace record saves to finish. */
  async flush(): Promise<void> {
    await this.file.flush();
  }
}
