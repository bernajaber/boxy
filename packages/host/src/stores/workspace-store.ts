import {randomUUID} from 'node:crypto';
import {existsSync, rmSync} from 'node:fs';
import {basename, join} from 'node:path';

import type {AgentStore} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import type {ProjectInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  CreateHookInput,
  CreateScriptInput,
  HookTrigger,
  ProjectHook,
  ProjectScript,
  UpdateHookInput,
  UpdateScriptInput,
} from '@n8n-werk/protocol/host-api/scripts';
import type {
  Project,
  RepoIdentity,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';

import {threadPagesRoot} from '../canvas/preview-files';
import {NotThreadOwner} from '../data/record';
import {ProjectNotFoundError} from '../dispatcher';
import {dropSnapshot} from '../git/snapshot';
import {type StoredWorktree, sandboxMounts} from '../sources';
import type {JournalEntry} from '../threads/thread-recovery';
import type {TurnHistory} from '../threads/turn-history';
import {ProjectRepo} from './workspace/project-repo';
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
  StoredProject,
  ThreadData,
  ThreadMeta,
  ThreadRunOptions,
  ThreadSource,
  WorktreeSource,
} from './workspace/types';
import {WorkspaceRecords} from './workspace/workspace-records';

export type {
  History,
  StoredCloud,
  StoredProject,
  ThreadData,
  ThreadMeta,
  ThreadRunOptions,
  WorktreeSource,
} from './workspace/types';

/**
 * The host's workspace: projects (ProjectRepo), thread metadata (ThreadIndex) and what's open (SelectionState), kept
 * together in workspace.json, and each thread's own files (ThreadFiles). Its methods are the operations that span them.
 */
export class WorkspaceStore {
  readonly file: WorkspaceRecords;
  readonly projectRepo: ProjectRepo;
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

  private constructor(
    legacyWorkspace: string | null,
    /** The host's data folder. */
    readonly dataDir: string,
    file: WorkspaceRecords,
    files: ThreadFiles,
    defaultPlacement?: 'local' | 'cloud',
  ) {
    this.file = file;
    this.projectRepo = new ProjectRepo(this.file);
    this.threadIndex = new ThreadIndex(this.file);
    this.selection = new SelectionState(this.file, defaultPlacement);
    this.file.onReload = () => this.selection.check();

    if (!this.file.exists && legacyWorkspace) {
      this.projectRepo.create({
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
      /** No other running host has this one's id, so a lease it holds at open is from a run that was killed. */
      ownsDataDir?: boolean;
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

    // A turn that finishes folds its journal into the thread's file and removes it; one still there was cut off.
    const interruptedIds = new Set<string>();
    const clearInterruptedIds = new Set<string>();

    // When the backend can list journaled threads in one query, skip N+1 per-thread journal checks for clean threads.
    const journaled = files.log.journalIds
      ? new Set(await files.log.journalIds())
      : null;

    await Promise.all(
      store.threads.map(async t => {
        if (journaled && !journaled.has(t.id)) {
          if (t.interrupted && !(await files.lastTurnInterrupted(t.id))) {
            clearInterruptedIds.add(t.id);
          }

          return;
        }

        // Left in place, it reads as another host still writing the turn.
        if (backends.ownsDataDir)
          await store.releaseThreadLease(t.id).catch(() => {});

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

  get projects(): readonly StoredProject[] {
    return this.projectRepo.all;
  }

  get threads(): readonly ThreadMeta[] {
    return this.threadIndex.all;
  }

  get activeProjectId(): string | null {
    return this.selection.projectId;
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

  project(id: string | null): StoredProject | undefined {
    return this.projectRepo.get(id);
  }

  thread(id: string | null): ThreadMeta | undefined {
    return this.threadIndex.get(id);
  }

  toPublicProject(p: StoredProject): Project {
    return this.projectRepo.toPublic(p);
  }

  updateCloud(
    projectId: string,
    patch: Partial<StoredCloud> | null,
  ): StoredCloud | undefined {
    return this.projectRepo.updateCloud(projectId, patch);
  }

  /** The folders a thread, or a blank thread of the project, works in: the worktree's copies of git folders, if it has one. */
  mounts(
    projectId: string,
    threadId: string | null,
  ): {name: string; path: string}[] {
    const project = this.project(projectId);
    if (!project) return [];
    // A cloud thread's folders are on its machine, not on this computer.
    if (this.placement(threadId) === 'cloud') return [];

    return sandboxMounts(project.sources, this.worktreeOf(projectId, threadId));
  }

  /** A checkout's folders, whether or not a thread works in it: the worktree's copies of git folders, if it is one. */
  checkoutMounts(place: {
    projectId: string;
    worktreeId: string | null;
  }): {name: string; path: string}[] {
    const project = this.project(place.projectId);
    if (!project) throw new ProjectNotFoundError();
    const worktree = place.worktreeId
      ? project.worktrees?.find(w => w.id === place.worktreeId)
      : undefined;

    if (place.worktreeId && !worktree) throw new Error('Worktree not found.');

    return sandboxMounts(project.sources, worktree);
  }

  /** The worktree a thread, or the project's blank thread (null), works in; undefined for Local or Cloud's checkout. */
  worktreeOf(
    projectId: string,
    threadId: string | null,
  ): StoredWorktree | undefined {
    const worktreeId = threadId
      ? (this.thread(threadId)?.worktreeId ?? null)
      : this.selection.draftWorktreeId;

    return this.projectRepo.worktree(projectId, worktreeId);
  }

  setActive(
    projectId: string | null,
    threadId: string | null,
    worktreeId: string | null = null,
    placement: 'local' | 'cloud' = 'local',
    parentId: string | null = null,
    groupId?: string,
  ): void {
    this.selection.set(
      projectId,
      threadId,
      worktreeId,
      placement,
      parentId,
      groupId,
    );
  }

  /** Opens a project's Overview: no thread open, and no blank one. */
  setOverview(projectId: string): void {
    this.selection.setOverview(projectId);
  }

  /** Opens a project's Board: no thread open, and no blank one. */
  setBoard(projectId: string): void {
    this.selection.setBoard(projectId);
  }

  /** Coalesces multiple mutations into a single commit; see `DataStore.batch`. */
  batch<T>(
    fn: () => T,
    opts?: {after?: () => Promise<unknown> | undefined},
  ): T {
    return this.file.batch(fn, opts);
  }

  addWorktree(
    projectId: string,
    worktree: StoredWorktree,
    source: WorktreeSource = 'user',
  ): void {
    this.projectRepo.addWorktree(projectId, worktree);
    this.onWorktreeAdded?.(worktree, source);
  }

  updateWorktreeRepos(
    projectId: string,
    worktreeId: string,
    repos: StoredWorktree['repos'],
  ): void {
    this.projectRepo.updateWorktreeRepos(projectId, worktreeId, repos);
  }

  renameWorktree(projectId: string, worktreeId: string, name: string): void {
    this.projectRepo.renameWorktree(projectId, worktreeId, name);
  }

  reorderWorktrees(projectId: string, worktreeIds: readonly string[]): void {
    this.projectRepo.reorderWorktrees(projectId, worktreeIds);
  }

  markWorktreeBoardManaged(projectId: string, worktreeId: string): void {
    this.projectRepo.markWorktreeBoardManaged(projectId, worktreeId);
  }

  /** Resolve Default to an omitted membership, and reject foreign project ids. */
  threadGroup(projectId: string, groupId: string): string | undefined {
    const project = this.project(projectId);
    if (!project) throw new Error('Workspace not found.');
    if (groupId === 'default') return undefined;
    if (!project.groups?.some(g => g.id === groupId))
      throw new Error('Destination project not found.');

    return groupId;
  }

  moveThreadToGroup(
    projectId: string,
    groupId: string,
    threadId: string,
  ): void {
    this.file.refresh();
    const target = this.threadGroup(projectId, groupId);
    const thread = this.thread(threadId);
    if (!thread || thread.projectId !== projectId)
      throw new Error('Thread not found in this workspace.');
    if (thread.worktreeId)
      throw new Error('Cannot move a worktree thread independently.');
    if (target) thread.workspaceGroupId = target;
    else delete thread.workspaceGroupId;
    this.file.save({kind: 'threads', ids: [threadId]});
  }

  moveWorktreesToGroup(
    projectId: string,
    groupId: string,
    worktreeIds: string[],
  ): void {
    this.projectRepo.moveWorktreesToGroup(projectId, groupId, worktreeIds);
  }

  reorderWorkspaceGroups(projectId: string, groupIds: readonly string[]): void {
    this.projectRepo.reorderWorkspaceGroups(projectId, groupIds);
  }

  /** Deletes a named project; its threads and worktrees go back to No project. */
  deleteWorkspaceGroup(projectId: string, groupId: string): void {
    const threads = this.threadIndex.inProject(projectId);

    this.batch(() => {
      this.projectRepo.deleteWorkspaceGroup(projectId, groupId);

      for (const thread of threads) {
        if (thread.workspaceGroupId === groupId) delete thread.workspaceGroupId;
      }

      this.selection.check();
    });
  }

  saveWorkspaceGroup(projectId: string, group: WorkspaceGroup): void {
    this.projectRepo.saveWorkspaceGroup(projectId, group);
  }

  updateBoard(projectId: string, board: StoredProject['board']): void {
    this.projectRepo.updateBoard(projectId, board);
  }

  setThreadBoard(threadId: string, board: ThreadMeta['board']): void {
    this.threadIndex.setBoard(threadId, board);
  }

  /** Forgets a worktree; its threads move to Local. Archived ones stay in its project and keep its branch's name. */
  removeWorktree(projectId: string, worktreeId: string): void {
    this.file.refresh();
    const group = this.project(projectId)?.groups?.find(
      g => g.id !== 'default' && g.worktreeIds.includes(worktreeId),
    );

    const worktree = this.projectRepo.worktree(projectId, worktreeId);
    if (!this.projectRepo.forgetWorktree(projectId, worktreeId)) return;
    this.threadIndex.leaveWorktree(worktreeId, {
      ...(group && {workspaceGroupId: group.id}),
      formerBranch: worktree?.repos[0]?.branch,
    });

    this.selection.check();
    this.file.save();
  }

  setThreadsWorktree(
    threadIds: readonly string[],
    worktreeId: string | null,
  ): void {
    this.threadIndex.setWorktree(threadIds, worktreeId);
  }

  /** Moves a thread to another project, working in its main checkout; callers tell the windows. */
  setThreadProject(threadId: string, projectId: string): void {
    this.threadIndex.setProject(threadId, projectId);
  }

  createProject(input: ProjectInput, opts?: {botId?: string}): StoredProject {
    return this.projectRepo.create(input, opts);
  }

  setProjectBotId(id: string, botId: string): boolean {
    return this.projectRepo.setBotId(id, botId);
  }

  /** An account project's folder for `remote` that has no place on this host yet. */
  unboundFolder(
    remote: string,
  ): {projectId: string; sourceId: string} | undefined {
    return this.projectRepo.unboundFolder(remote);
  }

  bindFolder(projectId: string, sourceId: string, path: string): void {
    this.projectRepo.bindFolder(projectId, sourceId, path);
  }

  updateProject(id: string, input: ProjectInput): boolean {
    return this.projectRepo.update(id, input);
  }

  addProjectScript(projectId: string, input: CreateScriptInput): ProjectScript {
    return this.projectRepo.addScript(projectId, input);
  }

  updateProjectScript(
    projectId: string,
    input: UpdateScriptInput,
  ): ProjectScript {
    return this.projectRepo.updateScript(projectId, input);
  }

  removeProjectScript(projectId: string, scriptId: string): void {
    this.projectRepo.removeScript(projectId, scriptId);
  }

  addProjectHook(projectId: string, input: CreateHookInput): ProjectHook {
    return this.projectRepo.addHook(projectId, input);
  }

  updateProjectHook(projectId: string, input: UpdateHookInput): ProjectHook {
    return this.projectRepo.updateHook(projectId, input);
  }

  removeProjectHook(projectId: string, hookId: string): void {
    this.projectRepo.removeHook(projectId, hookId);
  }

  setProjectScripts(
    projectId: string,
    items: readonly {id?: string; name: string; command: string}[],
  ): {scripts: ProjectScript[]; removedIds: string[]} {
    return this.projectRepo.setScripts(projectId, items);
  }

  setProjectHooks(
    projectId: string,
    items: readonly {
      id?: string;
      trigger: HookTrigger;
      command: string;
      enabled: boolean;
    }[],
  ): {hooks: ProjectHook[]; removedIds: string[]} {
    return this.projectRepo.setHooks(projectId, items);
  }

  setRepoIdentities(
    projectId: string,
    identities: ReadonlyMap<string, RepoIdentity | undefined>,
  ): void {
    this.projectRepo.setRepoIdentities(projectId, identities);
  }

  moveProject(id: string, index: number): void {
    this.projectRepo.move(id, index);
  }

  /** Deletes the project and its threads, returning the deleted thread IDs. */
  deleteProject(id: string): string[] {
    this.file.refresh();
    const threadIds = this.threadIndex.inProject(id).map(t => t.id);
    for (const threadId of threadIds) this.deleteThread(threadId);
    this.projectRepo.forget(id);
    this.selection.closeProject(id);
    this.file.save();

    return threadIds;
  }

  createThread(
    projectId: string,
    firstMessage: string,
    modelId?: string,
    worktreeId?: string,
    placement: 'local' | 'cloud' = 'local',
    run?: ThreadRunOptions,
  ): ThreadMeta {
    const parent = run?.startedBy ? this.thread(run.startedBy) : undefined;
    const groupId =
      run?.workspaceGroupId ??
      (!worktreeId && parent?.projectId === projectId
        ? parent.workspaceGroupId
        : undefined);

    if (groupId !== undefined) {
      if (worktreeId)
        throw new Error('Cannot assign a worktree thread to a project.');
      run = {...run, workspaceGroupId: this.threadGroup(projectId, groupId)};
    }

    const thread = this.threadIndex.create(
      projectId,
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

    if (meta) {
      for (const mount of this.mounts(meta.projectId, id))
        rmSync(threadPagesRoot(mount.path, id), {recursive: true, force: true});
    }

    // Its snapshots, kept in the repositories it worked in: the worktree's, or the project's own for Local.
    const project = meta ? this.project(meta.projectId) : undefined;

    const worktree = meta
      ? this.projectRepo.worktree(meta.projectId, meta.worktreeId)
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

  /**
   * Adds a thread imported from someone's export, in `projectId`'s Local checkout, owned by this host, under a new id.
   * `build` writes its files (attachments, subagents, turn history, the bundle's context) into the folders it's given
   * and returns the thread; it appears only once that's done, and when `build` throws nothing is left behind.
   */
  async importThread(
    projectId: string,
    build: (
      dirs: ThreadDirs & {id: string},
    ) => ImportedMeta & {data: ThreadData},
  ): Promise<ThreadMeta> {
    this.file.refresh();
    if (!this.project(projectId)) throw new Error('Project not found.');
    const id = randomUUID();

    try {
      const {data, ...input} = build({id, ...this.files.dirs(id)});
      // Listed first: saveThread only writes threads it knows.
      const thread = this.threadIndex.addImported(projectId, id, input);
      await this.saveThread(id, data);
      this.onCreated?.(thread, 'import');

      return thread;
    } catch (err) {
      if (this.threadIndex.forget(id)) this.file.save();
      await this.files.removeImport(id);
      throw err;
    }
  }

  /**
   * Everything stored for a thread, as it stands on disk, for exporting it: the saved file and a running turn's journal
   * as they are (nothing is recovered), and its folders.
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

  private prepareRecover(id: string): boolean {
    this.file.refresh();
    const thread = this.thread(id);
    if (!thread) return false;
    this.ensureOwner(thread);

    return true;
  }

  async loadThread(id: string): Promise<ThreadData> {
    return this.files.load(
      id,
      data => this.saveThread(id, data),
      () => this.prepareRecover(id),
    );
  }

  async loadThreadEvents(id: string): Promise<{
    events: CoreEvent[];
    history: History | null;
    recovered: boolean;
    missesTurn?: boolean;
    version?: number;
    size?: number;
  }> {
    return this.files.loadEvents(
      id,
      data => this.saveThread(id, data),
      () => this.prepareRecover(id),
    );
  }

  /** Recovers a turn that was cut off, unless it's one of `known`, while this host holds the thread's lease. */
  async recoverTurn(id: string, known?: ReadonlySet<string>): Promise<boolean> {
    return this.files.recoverTurn(id, data => this.saveThread(id, data), known);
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

  /** Saves the whole thread, atomically, when it's still listed; a running turn's journal is folded in, so it can be cleared after. */
  async saveThread(id: string, data: ThreadData): Promise<void> {
    this.file.refresh();
    const thread = this.thread(id);
    if (!thread) return;
    this.ensureOwner(thread);
    await this.files.write(id, data);
  }

  /** Saves a running turn's progress, flushed to disk before it returns, when the thread is still listed. */
  async appendJournal(id: string, entry: JournalEntry): Promise<void> {
    const thread = this.thread(id);
    if (!thread) return;
    this.ensureOwner(thread);
    await this.files.appendJournal(id, entry);
  }

  /** This host's unique identifier, used for thread ownership and write leases. */
  get hostId(): string {
    return this.file.hostId;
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

  async clearJournal(id: string): Promise<void> {
    await this.files.clearJournal(id);
  }

  /** Acquires or renews an expiring write lease for this host on thread `id`. */
  async acquireThreadLease(id: string, ttlMs: number): Promise<boolean> {
    return this.files.acquireLease(id, this.file.hostId, ttlMs);
  }

  /** Releases this host's write lease on thread `id`. */
  async releaseThreadLease(id: string): Promise<void> {
    await this.files.releaseLease(id, this.file.hostId);
  }

  /** Current unexpired lease holder for `id`, or `null`. */
  async threadLeaseOwner(id: string): Promise<string | null> {
    return this.files.leaseOwner(id);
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
