import {randomUUID} from 'node:crypto';

import type {ImportedFrom} from '@n8n-werk/protocol/host-api/thread-bundle';

import type {ThreadMeta, ThreadRunOptions} from './types';
import type {WorkspaceRecords} from './workspace-records';

const MAX_TITLE = 60;

/** What a thread made without a first message is called until one titles it. */
export const NEW_THREAD_TITLE = 'New thread';

/** A thread's title from its first message: the first line, cut short. Empty for an empty message. */
export function titleFrom(firstMessage: string): string {
  const line = firstMessage.trim().split('\n')[0]!.trim();

  return line.length > MAX_TITLE
    ? `${line.slice(0, MAX_TITLE - 1).trimEnd()}…`
    : line;
}

/** What a thread's metadata may be changed to after it's made. */
export type ThreadPatch = Partial<
  Pick<
    ThreadMeta,
    | 'title'
    | 'updatedAt'
    | 'modelId'
    | 'contextLimit'
    | 'subagentModelId'
    | 'subagentEffort'
    | 'archivedAt'
    | 'pinned'
    | 'startedBy'
    | 'unread'
    | 'catchUp'
    | 'interrupted'
    | 'failed'
    | 'cloudBoxId'
    | 'policy'
    | 'network'
    | 'mcpServers'
    | 'effort'
    | 'fast'
    | 'privateTo'
    | 'owner'
    | 'placement'
    | 'topics'
    | 'topicsCheckedTurns'
    | 'issue'
    | 'links'
    | 'linearProgress'
  >
>;

/** What an imported thread brings to its metadata. */
export interface ImportedMeta {
  title: string;
  modelId?: string;
  contextLimit?: number;
  imported: ImportedFrom;
  interrupted: boolean;
}

/** The threads listed in workspace.json: their metadata, not their conversations (see ThreadFiles). */
export class ThreadIndex {
  private indexedArray: readonly ThreadMeta[] | null = null;
  private indexedLength = -1;
  private byId = new Map<string, ThreadMeta>();
  private byWorkspace = new Map<string, ThreadMeta[]>();

  constructor(private readonly file: WorkspaceRecords) {}

  private ensureIndex(): void {
    const threads = this.file.data.threads;
    if (this.indexedArray === threads && this.indexedLength === threads.length)
      return;
    this.byId.clear();
    this.byWorkspace.clear();

    for (let i = 0; i < threads.length; i++) {
      const t = threads[i]!;
      this.byId.set(t.id, t);
      let list = this.byWorkspace.get(t.workspaceId);

      if (!list) {
        list = [];
        this.byWorkspace.set(t.workspaceId, list);
      }

      list.push(t);
    }

    this.indexedArray = threads;
    this.indexedLength = threads.length;
  }

  get all(): readonly ThreadMeta[] {
    return this.file.data.threads;
  }

  get(id: string | null): ThreadMeta | undefined {
    if (!id) return undefined;
    this.ensureIndex();

    return this.byId.get(id);
  }

  inProject(workspaceId: string): ThreadMeta[] {
    this.ensureIndex();

    return [...(this.byWorkspace.get(workspaceId) ?? [])];
  }

  /** Where a thread runs; this computer for one that doesn't exist. */
  placement(id: string): 'local' | 'cloud' {
    return this.get(id)?.placement ?? 'local';
  }

  create(
    workspaceId: string,
    firstMessage: string,
    modelId?: string,
    worktreeId?: string,
    placement: 'local' | 'cloud' = 'local',
    run?: ThreadRunOptions,
  ): ThreadMeta {
    this.file.refresh();
    const now = Date.now();
    const thread: ThreadMeta = {
      id: run?.id ?? randomUUID(),
      workspaceId,
      title: titleFrom(firstMessage) || NEW_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      modelId,
      placement,
      worktreeId: worktreeId || null,
      owner: this.owner(now),
      ...(run?.workspaceGroupId && {workspaceGroupId: run.workspaceGroupId}),
      ...(run?.pinned && {pinned: true}),
      ...(run?.automationId && {automationId: run.automationId}),
      ...(run?.startedBy && {startedBy: run.startedBy}),
      ...(run?.fromBot && {fromBot: true}),
      ...(run?.privateTo && {privateTo: run.privateTo}),
      ...(run?.reviewOf && {reviewOf: run.reviewOf}),
      ...(run?.policy && {policy: run.policy}),
      ...(run?.mcpServers && {mcpServers: run.mcpServers}),
      ...(run?.effort && {effort: run.effort}),
      ...(run?.fast !== undefined && {fast: run.fast}),
      ...(run?.network && {network: run.network}),
      ...(run?.contextLimit && {contextLimit: run.contextLimit}),
      ...(run?.board && {board: run.board}),
      ...(run?.unattended && {unattended: true}),
      ...(run?.issue && {issue: {...run.issue}}),
      ...(run?.links?.length && {links: run.links.map(l => ({...l}))}),
      ...(run?.linearProgress && {linearProgress: {...run.linearProgress}}),
    };

    this.file.data.threads.push(thread);
    this.file.save();

    return thread;
  }

  /** A fork of `source` under `id`, listed and saved; its conversation is the caller's to write. */
  fork(
    source: ThreadMeta,
    id: string,
    turns: number,
    title?: string,
  ): ThreadMeta {
    const now = Date.now();
    const thread: ThreadMeta = {
      id,
      workspaceId: source.workspaceId,
      worktreeId: source.worktreeId,
      ...(source.workspaceGroupId && {
        workspaceGroupId: source.workspaceGroupId,
      }),
      // A fork in the cloud gets its own box, cloned afresh.
      placement: source.placement,
      title: title ?? source.title,
      createdAt: now,
      updatedAt: now,
      modelId: source.modelId,
      // It runs as the thread it came from does, whatever Settings say now.
      ...(source.policy && {policy: source.policy}),
      ...(source.network && {network: source.network}),
      ...(source.effort && {effort: source.effort}),
      ...(source.fast !== undefined && {fast: source.fast}),
      ...(source.contextLimit && {contextLimit: source.contextLimit}),
      forkedFrom: source.id,
      inheritedTurns: turns,
      // A fork of an import still starts with their turns, so it keeps where they came from.
      ...(source.imported && {
        imported: {
          ...source.imported,
          turns: Math.min(turns, source.imported.turns),
        },
      }),
      ...(source.topics?.length && {
        topics: source.topics.filter(t => t.turnIndex < turns),
      }),
      ...(source.topicsCheckedTurns !== undefined && {
        topicsCheckedTurns: Math.min(source.topicsCheckedTurns, turns),
      }),
      // A fork carries on the same work, so it keeps the issue/task links (or the user's unlinking) and Linear progress as they were.
      ...(source.issue && {issue: source.issue}),
      ...(source.links?.length && {links: source.links.map(l => ({...l}))}),
      ...(source.linearProgress && {
        linearProgress: {...source.linearProgress},
      }),
      owner: this.owner(now),
    };

    this.file.data.threads.push(thread);
    this.file.save();

    return thread;
  }

  /** An imported thread under `id`, in the project's Local checkout, owned by this host; listed and saved. */
  addImported(
    workspaceId: string,
    id: string,
    input: ImportedMeta,
  ): ThreadMeta {
    const now = Date.now();
    const thread: ThreadMeta = {
      id,
      workspaceId,
      worktreeId: null,
      placement: 'local',
      title: input.title.slice(0, MAX_TITLE) || 'Imported thread',
      createdAt: now,
      updatedAt: now,
      ...(input.modelId && {modelId: input.modelId}),
      ...(input.contextLimit && {contextLimit: input.contextLimit}),
      inheritedTurns: input.imported.turns,
      imported: input.imported,
      ...(input.interrupted && {interrupted: true}),
      unread: true,
      owner: this.owner(now),
    };

    this.file.data.threads.push(thread);
    this.file.save();

    return thread;
  }

  update(id: string, patch: ThreadPatch): void {
    this.updateMany([id], patch);
  }

  /** Applies `patch` to each of the threads, saving the file once. Returns whether any changed. */
  updateMany(ids: readonly string[], patch: ThreadPatch): boolean {
    this.file.refresh();
    const keys = Object.keys(patch) as (keyof ThreadPatch)[];
    let changed = false;

    for (const id of ids) {
      const thread = this.get(id);
      // Marking a thread read that already is, and the like, happens often and needn't rewrite the file.
      if (!thread || keys.every(k => thread[k] === patch[k])) continue;
      Object.assign(thread, patch);
      if ('archivedAt' in patch) delete thread.formerBranch;
      changed = true;
    }

    if (changed) this.file.save({kind: 'threads', ids});

    return changed;
  }

  /** Points threads at a worktree, or at Local with null. */
  setWorktree(threadIds: readonly string[], worktreeId: string | null): void {
    this.file.refresh();

    for (const id of threadIds) {
      const t = this.get(id);
      if (!t) continue;
      if (worktreeId) delete t.workspaceGroupId;
      t.worktreeId = worktreeId;
    }

    this.file.save({kind: 'threads', ids: threadIds});
  }

  /** Sets or clears a thread's board state. */
  setBoard(threadId: string, board: ThreadMeta['board']): void {
    this.file.refresh();
    const t = this.get(threadId);
    if (!t) return;
    if (board) t.board = board;
    else delete t.board;
    t.updatedAt = Date.now();
    this.file.save({kind: 'threads', ids: [threadId]});
  }

  /** Moves a thread to another project's main checkout. */
  setProject(threadId: string, workspaceId: string): void {
    this.file.refresh();
    const t = this.get(threadId);
    if (!t) return;
    if (t.workspaceId !== workspaceId) delete t.workspaceGroupId;
    t.workspaceId = workspaceId;
    t.worktreeId = null;
    delete t.board;
    this.indexedArray = null;
    this.file.save({kind: 'threads', ids: [threadId]});
  }

  /** Moves a removed worktree's threads to Local, unsaved; archived ones keep `kept` of it. */
  leaveWorktree(
    worktreeId: string,
    kept: Pick<ThreadMeta, 'workspaceGroupId' | 'formerBranch'>,
  ): void {
    for (const t of this.file.data.threads) {
      if (t.worktreeId !== worktreeId) continue;
      t.worktreeId = null;
      if (t.archivedAt) Object.assign(t, kept);
    }
  }

  /** Flags the threads `interrupted` says were cut off; saves only when something changed. */
  markInterrupted(interrupted: (id: string) => boolean): void {
    let changed = false;

    for (const t of this.file.data.threads) {
      if (t.interrupted || !interrupted(t.id)) continue;
      t.interrupted = true;
      changed = true;
    }

    if (changed) this.file.save();
  }

  /** Drops the thread from the list, unsaved. Returns whether it was there. */
  forget(id: string): boolean {
    const {data} = this.file;
    const before = data.threads.length;
    data.threads = data.threads.filter(t => t.id !== id);

    return data.threads.length !== before;
  }

  private owner(now: number): ThreadMeta['owner'] {
    return {hostId: this.file.hostId, since: now};
  }
}
