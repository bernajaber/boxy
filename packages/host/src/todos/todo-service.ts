import crypto from 'node:crypto';

import type {
  TodoChecklistItem,
  TodoConnectionState,
  TodoCreateInput,
  TodoItem,
  TodoLinkedThread,
  TodoPostCommentResult,
  TodoSourceConfig,
  TodoSourceId,
  TodoSourceStatus,
  TodoSourceUpdateInput,
  TodosSnapshot,
  TodoThreadState,
  TodoUpdateInput,
} from '@n8n-werk/protocol/host-api/todos';

import type {AppContext} from '../app-context';
import {JsonDoc} from '../data/json-doc';
import {parseIssueRef} from '../issues/issue-link';
import {sandboxMounts} from '../sources';
import {threadOwnSettings} from '../threads/thread-defaults';
import {type RemoteTodoRecord, TODO_ADAPTERS} from './adapters';
import {ALL_SOURCE_IDS, SOURCE_META} from './capabilities';

interface LocalTodoRecord {
  id: string;
  title: string;
  notes?: string;
  completed: boolean;
  plannedFor: string | null;
  projectId?: string | null;
  checklist: TodoChecklistItem[];
  linkedThreadId?: string | null;
  createdAt: number;
  updatedAt: number;
}

interface TodoOverlay {
  plannedFor?: string | null;
  projectId?: string | null;
  checklist?: TodoChecklistItem[];
  linkedThreadId?: string | null;
  dismissed?: boolean;
}

interface SourceRuntimeState {
  lastSyncedAt?: number;
  error?: string;
  connectionState?: TodoConnectionState;
}

interface TodosDoc {
  version: 1;
  localTasks: LocalTodoRecord[];
  remoteCache: Partial<Record<TodoSourceId, RemoteTodoRecord[]>>;
  overlays: Record<string, TodoOverlay>;
  sources: Partial<Record<TodoSourceId, TodoSourceConfig>>;
  lastSyncedAt?: number;
}

function defaultDoc(): TodosDoc {
  return {
    version: 1,
    localTasks: [],
    remoteCache: {},
    overlays: {},
    sources: {},
  };
}

function remoteTaskId(source: TodoSourceId, externalId: string): string {
  return `${source}:${externalId}`;
}

function parseRemoteTaskId(
  id: string,
): {source: TodoSourceId; externalId: string} | null {
  const idx = id.indexOf(':');
  if (idx <= 0) return null;
  const source = id.slice(0, idx) as TodoSourceId;
  const externalId = id.slice(idx + 1);

  if (!ALL_SOURCE_IDS.includes(source) || source === 'local' || !externalId) {
    return null;
  }

  return {source, externalId};
}

function defaultPlannedForDue(due?: string | null): string | null {
  if (!due) return null;
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  if (due <= today) return 'today';
  if (due === tomorrow) return 'tomorrow';

  return due;
}

export class TodoService {
  private readonly doc: JsonDoc<TodosDoc>;
  private data: TodosDoc = defaultDoc();
  private readonly runtime = new Map<TodoSourceId, SourceRuntimeState>();
  private syncing = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly ctx: AppContext) {
    this.doc = new JsonDoc<TodosDoc>(
      ctx.storage.documents,
      'todos.json',
      defaultDoc,
    );
  }

  async open(): Promise<void> {
    this.data = await this.doc.read();

    if (!this.data || typeof this.data !== 'object') {
      this.data = defaultDoc();
    }

    this.data.localTasks ??= [];
    this.data.remoteCache ??= {};
    this.data.overlays ??= {};
    this.data.sources ??= {};
  }

  start(): void {
    if (this.syncTimer) return;
    // Gentle background sync every 3 minutes for enabled & connected remote sources.
    this.syncTimer = setInterval(() => {
      void this.syncConnectedInBackground();
    }, 3 * 60_000);

    this.syncTimer.unref?.();
  }

  dispose(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private get enabled(): boolean {
    return this.ctx.settings.featureFlag('todos');
  }

  /** Called by AppContext when any thread finishes a turn; notifies Tasks views if linked. */
  onThreadChanged(threadId: string): void {
    if (!this.enabled) return;
    const isLinked =
      this.data.localTasks.some(t => t.linkedThreadId === threadId) ||
      Object.values(this.data.overlays).some(
        o => o.linkedThreadId === threadId,
      );

    if (isLinked) {
      this.emitChanged();
    }
  }

  private emitChanged(): void {
    this.ctx.events.push('todosChanged', null);
  }

  private async save(): Promise<void> {
    await this.doc.write(this.data);
  }

  /** The MCP server Linear is read through: the one the Linear source names, else `linear`. */
  linearServer(): string {
    return this.sourceConfig('linear').mcpServer ?? 'linear';
  }

  private sourceConfig(id: TodoSourceId): TodoSourceConfig {
    return {
      ...SOURCE_META[id].defaultConfig,
      ...this.data.sources[id],
      id,
    };
  }

  private hydrateThread(
    threadId: string | null | undefined,
  ): TodoLinkedThread | null {
    if (!threadId) return null;
    const meta = this.ctx.store.thread(threadId);
    if (!meta || meta.archivedAt) return null;

    const status = this.ctx.threads.status(threadId);
    const events = this.ctx.threads.cachedEvents(threadId) ?? [];

    const resolvedApprovals = new Set<string>();

    for (const e of events) {
      if (e.type === 'approval.resolved') {
        resolvedApprovals.add(e.requestId);
      }
    }

    const hasPendingApproval = events.some(
      e => e.type === 'approval.request' && !resolvedApprovals.has(e.requestId),
    );

    // Extract the latest assistant text after the last turn.started (or from all cached events).
    let lastTurnIdx = -1;

    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'turn.started') {
        lastTurnIdx = i;
        break;
      }
    }

    let summary = '';

    for (let i = Math.max(0, lastTurnIdx); i < events.length; i++) {
      const e = events[i];

      if (e?.type === 'assistant.delta') {
        summary += e.text;
      }
    }

    const trimmedSummary = summary.trim().replace(/\s+/g, ' ').slice(0, 260);

    let state: TodoThreadState = 'done';

    if (status === 'running') {
      state = 'running';
    } else if (status === 'waiting' || hasPendingApproval) {
      state = 'needs-input';
    } else if (meta.failed) {
      state = 'failed';
    } else if (meta.unread) {
      state = 'review';
    }

    return {
      id: meta.id,
      projectId: meta.projectId,
      title: meta.title,
      status,
      state,
      hasWorktree: Boolean(meta.worktreeId),
      ...(trimmedSummary ? {summary: trimmedSummary} : {}),
      updatedAt: meta.updatedAt,
    };
  }

  private buildLocalItem(rec: LocalTodoRecord): TodoItem {
    const thread = this.hydrateThread(rec.linkedThreadId);

    return {
      id: rec.id,
      source: 'local',
      title: rec.title,
      notes: rec.notes,
      completed: rec.completed,
      plannedFor: rec.plannedFor,
      projectId: thread ? thread.projectId : (rec.projectId ?? null),
      checklist: rec.checklist ?? [],
      linkedThreadId: thread ? thread.id : null,
      thread,
      capabilities: SOURCE_META.local.capabilities,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  private buildRemoteItem(
    source: TodoSourceId,
    rec: RemoteTodoRecord,
  ): TodoItem {
    const id = remoteTaskId(source, rec.externalId);
    const overlay = this.data.overlays[id] ?? {};
    const baseCaps = SOURCE_META[source].capabilities;
    const capabilities = rec.statusOptions
      ? {...baseCaps, statusOptions: rec.statusOptions}
      : baseCaps;

    const thread = this.hydrateThread(overlay.linkedThreadId);
    const plannedFor =
      overlay.plannedFor !== undefined
        ? overlay.plannedFor
        : baseCaps.syncsWhen
          ? defaultPlannedForDue(rec.remoteDue)
          : null;

    return {
      id,
      source,
      externalId: rec.externalId,
      key: rec.key,
      url: rec.url,
      title: rec.title,
      notes: rec.notes,
      remoteStatus: rec.remoteStatus,
      completed: rec.completed,
      dismissed: Boolean(overlay.dismissed),
      plannedFor,
      remoteDue: rec.remoteDue ?? null,
      assignee: rec.assignee ?? null,
      priority: rec.priority ?? null,
      team: rec.team ?? null,
      ...(rec.labels?.length ? {labels: rec.labels} : {}),
      projectId: thread ? thread.projectId : (overlay.projectId ?? null),
      checklist: overlay.checklist ?? [],
      linkedThreadId: thread ? thread.id : null,
      thread,
      capabilities,
      createdAt: rec.updatedAt,
      updatedAt: rec.updatedAt,
    };
  }

  private requireMcp() {
    if (!this.ctx.mcpService)
      throw new Error('MCP management is disabled for this host.');

    return this.ctx.mcpService;
  }

  private buildSourceStatuses(): TodoSourceStatus[] {
    return ALL_SOURCE_IDS.map(id => {
      const meta = SOURCE_META[id];
      const config = this.sourceConfig(id);
      const adapter = TODO_ADAPTERS[id];
      const rt = this.runtime.get(id);
      const liveState = this.ctx.mcpService
        ? adapter.connectionState(this.ctx.mcpService, config)
        : 'disconnected';

      const connectionState =
        rt?.connectionState === 'error' && liveState === 'connected'
          ? 'error'
          : liveState;

      return {
        id,
        label: meta.label,
        archetype: meta.capabilities.archetype,
        connected:
          connectionState === 'built-in' || connectionState === 'connected',
        connectionState,
        mcpServer: meta.mcpServer,
        lastSyncedAt: rt?.lastSyncedAt,
        error: rt?.error,
        config,
        capabilities: meta.capabilities,
      };
    });
  }

  snapshot(): TodosSnapshot {
    const items: TodoItem[] = [];

    for (const local of this.data.localTasks) {
      items.push(this.buildLocalItem(local));
    }

    for (const source of ALL_SOURCE_IDS) {
      if (source === 'local') continue;
      const config = this.sourceConfig(source);
      if (!config.enabled) continue;
      const cached = this.data.remoteCache[source] ?? [];

      for (const rec of cached) {
        items.push(this.buildRemoteItem(source, rec));
      }
    }

    // Newest first by when the task appeared, not when it last changed: sorting by updatedAt moved a task to the top
    // of the list every time it was edited, ticked or planned, so rows jumped under the pointer.
    items.sort((a, b) => b.createdAt - a.createdAt);

    return {
      tasks: items,
      sources: this.buildSourceStatuses(),
      syncing: this.syncing,
      lastSyncedAt: this.data.lastSyncedAt,
    };
  }

  /**
   * Earlier builds keyed GitHub tasks by issue/PR number (`github:10`, with `key: '#10'`)
   * instead of GitHub's global id. On the first sync after upgrade (while the previous cache
   * still holds legacy records), move each matching `github:<number>` overlay to the new id
   * and drop unmatched legacy overlays so they cannot attach to an unrelated item later.
   */
  private migrateGithubOverlays(
    prevCache: RemoteTodoRecord[],
    nextItems: RemoteTodoRecord[],
  ): void {
    const legacyPrev = prevCache.filter(r => r.key === `#${r.externalId}`);
    if (legacyPrev.length === 0) return;

    const newIds = new Set(nextItems.map(r => r.externalId));

    // Group synced items by their bare issue/PR number (`owner/repo#10` -> `10`).
    const byNumber = new Map<string, RemoteTodoRecord[]>();

    for (const item of nextItems) {
      const num = item.key?.match(/#(\d+)$/)?.[1];
      if (!num || num === item.externalId) continue;
      const list = byNumber.get(num);

      if (list) list.push(item);
      else byNumber.set(num, [item]);
    }

    for (const prev of legacyPrev) {
      const num = prev.externalId;
      if (newIds.has(num)) continue;
      const oldId = remoteTaskId('github', num);
      const overlay = this.data.overlays[oldId];
      if (!overlay) continue;

      const candidates = byNumber.get(num) ?? [];
      const match = prev.url
        ? candidates.find(c => c.url === prev.url)
        : candidates.length === 1
          ? candidates[0]
          : undefined;

      if (match) {
        const nextId = remoteTaskId('github', match.externalId);

        if (!this.data.overlays[nextId]) {
          this.data.overlays[nextId] = overlay;
        }
      }

      delete this.data.overlays[oldId];
    }
  }

  private async syncConnectedInBackground(): Promise<void> {
    if (!this.enabled || this.syncing) return;
    const targets = ALL_SOURCE_IDS.filter(id => {
      if (id === 'local') return false;
      const cfg = this.sourceConfig(id);
      if (!cfg.enabled) return false;
      const state = this.ctx.mcpService
        ? TODO_ADAPTERS[id].connectionState(this.ctx.mcpService, cfg)
        : 'disconnected';

      return state === 'connected';
    });

    if (targets.length === 0) return;

    await this.sync();
  }

  async sync(onlySource?: TodoSourceId): Promise<TodosSnapshot> {
    if (this.syncing) return this.snapshot();
    this.syncing = true;
    this.emitChanged();

    const targets = onlySource
      ? [onlySource]
      : ALL_SOURCE_IDS.filter(
          id => id !== 'local' && this.sourceConfig(id).enabled,
        );

    try {
      await Promise.all(
        targets.map(async id => {
          if (id === 'local') return;
          const config = this.sourceConfig(id);
          const adapter = TODO_ADAPTERS[id];
          const liveState = this.ctx.mcpService
            ? adapter.connectionState(this.ctx.mcpService, config)
            : 'disconnected';

          if (liveState !== 'connected') {
            this.runtime.set(id, {
              connectionState: liveState,
              lastSyncedAt: this.runtime.get(id)?.lastSyncedAt,
            });

            return;
          }

          const res = await adapter.sync(this.requireMcp(), config);
          const now = Date.now();
          this.runtime.set(id, {
            connectionState: res.connectionState,
            lastSyncedAt:
              res.connectionState === 'connected'
                ? now
                : this.runtime.get(id)?.lastSyncedAt,
            error: res.error,
          });

          if (res.connectionState === 'connected') {
            if (id === 'github') {
              this.migrateGithubOverlays(
                this.data.remoteCache.github ?? [],
                res.items,
              );
            }

            this.data.remoteCache[id] = res.items;
            this.data.lastSyncedAt = now;
          }
        }),
      );

      await this.save();
    } finally {
      this.syncing = false;
      this.emitChanged();
    }

    return this.snapshot();
  }

  async create(input: TodoCreateInput): Promise<TodoItem> {
    const source: TodoSourceId = input.source ?? 'local';
    const meta = SOURCE_META[source];

    if (!meta.capabilities.canCreate) {
      throw new Error(
        `Creating tasks directly in ${meta.label} is not enabled.`,
      );
    }

    const now = Date.now();
    let created: TodoItem;

    if (source === 'local') {
      const rec: LocalTodoRecord = {
        id: `local:${crypto.randomUUID()}`,
        title: input.title,
        ...(input.notes ? {notes: input.notes} : {}),
        completed: false,
        plannedFor: input.plannedFor ?? null,
        projectId: input.projectId ?? null,
        checklist: [],
        createdAt: now,
        updatedAt: now,
      };

      this.data.localTasks.unshift(rec);
      await this.save();
      created = this.buildLocalItem(rec);
    } else {
      const adapter = TODO_ADAPTERS[source];
      const config = this.sourceConfig(source);

      if (!adapter.create) {
        throw new Error(`${meta.label} does not support creating tasks.`);
      }

      const remoteRec = await adapter.create(this.requireMcp(), config, {
        title: input.title,
        notes: input.notes,
        plannedFor: input.plannedFor ?? null,
      });

      const cache = this.data.remoteCache[source] ?? [];
      this.data.remoteCache[source] = [remoteRec, ...cache];
      const id = remoteTaskId(source, remoteRec.externalId);

      if (input.projectId || input.plannedFor) {
        this.data.overlays[id] = {
          ...this.data.overlays[id],
          ...(input.projectId ? {projectId: input.projectId} : {}),
          ...(input.plannedFor !== undefined
            ? {plannedFor: input.plannedFor}
            : {}),
        };
      }

      await this.save();
      created = this.buildRemoteItem(source, remoteRec);
    }

    this.emitChanged();

    if (input.runInLoop) {
      return this.runInLoop(created.id, input.projectId ?? undefined);
    }

    return created;
  }

  async update(input: TodoUpdateInput): Promise<TodoItem> {
    const localIdx = this.data.localTasks.findIndex(t => t.id === input.id);

    if (localIdx >= 0) {
      const rec = this.data.localTasks[localIdx]!;
      const hasActiveThread = Boolean(this.hydrateThread(rec.linkedThreadId));

      if (input.projectId !== undefined && hasActiveThread) {
        throw new Error(
          'Workspace is locked while a Boxy thread is attached. Use Move thread or Start new thread instead.',
        );
      }

      if (input.title !== undefined) rec.title = input.title;
      if (input.notes !== undefined) rec.notes = input.notes;
      if (input.plannedFor !== undefined) rec.plannedFor = input.plannedFor;
      if (input.projectId !== undefined) rec.projectId = input.projectId;
      if (input.completed !== undefined) rec.completed = input.completed;
      if (input.checklist !== undefined) rec.checklist = input.checklist;
      rec.updatedAt = Date.now();

      await this.save();
      this.emitChanged();

      return this.buildLocalItem(rec);
    }

    const parsed = parseRemoteTaskId(input.id);
    if (!parsed) throw new Error(`Task not found: ${input.id}`);

    const cache = this.data.remoteCache[parsed.source] ?? [];
    const rec = cache.find(r => r.externalId === parsed.externalId);
    if (!rec) throw new Error(`Task not found: ${input.id}`);

    const caps = SOURCE_META[parsed.source].capabilities;
    const overlay = this.data.overlays[input.id] ?? {};
    const hasActiveThread = Boolean(this.hydrateThread(overlay.linkedThreadId));

    if (input.title !== undefined && !caps.editableFields.title) {
      throw new Error(
        `Title is read-only for ${SOURCE_META[parsed.source].label} tasks.`,
      );
    }

    if (input.notes !== undefined && !caps.editableFields.notes) {
      throw new Error(
        `Description is read-only for ${SOURCE_META[parsed.source].label} tasks.`,
      );
    }

    if (input.projectId !== undefined && hasActiveThread) {
      throw new Error(
        'Workspace is locked while a Boxy thread is attached. Use Move thread or Start new thread instead.',
      );
    }

    // Remote mutations (status, completion, editable title/notes, synced due date)
    const needsRemoteWrite =
      input.statusId !== undefined ||
      input.completed !== undefined ||
      (input.title !== undefined && caps.editableFields.title) ||
      (input.notes !== undefined && caps.editableFields.notes) ||
      (input.plannedFor !== undefined && caps.syncsWhen);

    if (needsRemoteWrite) {
      const adapter = TODO_ADAPTERS[parsed.source];
      const config = this.sourceConfig(parsed.source);

      if (adapter.update) {
        const remotePatch = await adapter.update(
          this.requireMcp(),
          config,
          rec,
          {
            title: input.title,
            notes: input.notes,
            completed: input.completed,
            statusId: input.statusId,
            plannedFor: caps.syncsWhen ? input.plannedFor : undefined,
          },
        );

        if (remotePatch) {
          Object.assign(rec, remotePatch);
        }
      }

      if (input.title !== undefined) rec.title = input.title;
      if (input.notes !== undefined) rec.notes = input.notes;
      if (input.completed !== undefined) rec.completed = input.completed;
      rec.updatedAt = Date.now();
    }

    // Local overlay mutations
    if (input.plannedFor !== undefined) overlay.plannedFor = input.plannedFor;
    if (input.projectId !== undefined) overlay.projectId = input.projectId;
    if (input.checklist !== undefined) overlay.checklist = input.checklist;
    if (input.dismissed !== undefined) overlay.dismissed = input.dismissed;

    this.data.overlays[input.id] = overlay;
    await this.save();
    this.emitChanged();

    return this.buildRemoteItem(parsed.source, rec);
  }

  async delete(id: string): Promise<void> {
    const localIdx = this.data.localTasks.findIndex(t => t.id === id);

    if (localIdx >= 0) {
      this.data.localTasks.splice(localIdx, 1);
      await this.save();
      this.emitChanged();

      return;
    }

    const parsed = parseRemoteTaskId(id);
    if (!parsed) throw new Error(`Task not found: ${id}`);

    const caps = SOURCE_META[parsed.source].capabilities;

    if (!caps.canDelete) {
      throw new Error(
        `${SOURCE_META[parsed.source].label} tasks cannot be deleted from Boxy. Dismiss them instead.`,
      );
    }

    const cache = this.data.remoteCache[parsed.source] ?? [];
    const idx = cache.findIndex(r => r.externalId === parsed.externalId);
    if (idx < 0) throw new Error(`Task not found: ${id}`);

    const rec = cache[idx]!;
    const adapter = TODO_ADAPTERS[parsed.source];

    if (adapter.remove) {
      await adapter.remove(
        this.requireMcp(),
        this.sourceConfig(parsed.source),
        rec,
      );
    }

    cache.splice(idx, 1);
    delete this.data.overlays[id];
    await this.save();
    this.emitChanged();
  }

  private findItem(id: string): TodoItem {
    const local = this.data.localTasks.find(t => t.id === id);
    if (local) return this.buildLocalItem(local);

    const parsed = parseRemoteTaskId(id);

    if (parsed) {
      const rec = (this.data.remoteCache[parsed.source] ?? []).find(
        r => r.externalId === parsed.externalId,
      );

      if (rec) return this.buildRemoteItem(parsed.source, rec);
    }

    throw new Error(`Task not found: ${id}`);
  }

  private setLinkedThread(id: string, threadId: string | null): void {
    const local = this.data.localTasks.find(t => t.id === id);

    if (local) {
      local.linkedThreadId = threadId;
      local.updatedAt = Date.now();

      return;
    }

    this.data.overlays[id] = {
      ...this.data.overlays[id],
      linkedThreadId: threadId,
    };
  }

  private resolveTargetProject(requestedId?: string | null): string {
    const projects = this.ctx.store.projects;

    if (requestedId && projects.some(p => p.id === requestedId)) {
      return requestedId;
    }

    const active = this.ctx.store.activeProjectId;

    if (active && projects.some(p => p.id === active)) {
      return active;
    }

    const first = projects[0];

    if (!first) {
      throw new Error('Add a workspace in Boxy before running a task.');
    }

    return first.id;
  }

  checkProjectTask(id: string, title: string): void {
    const item = this.findItem(id);
    if (item.source === 'linear')
      throw new Error('Start Linear tickets from the project ticket list.');
    if (item.title !== title || !this.sourceConfig(item.source).enabled)
      throw new Error('Task changed. Refresh and review again.');
    if (item.completed || item.dismissed)
      throw new Error('Task is completed or dismissed.');
    if (item.thread) throw new Error('Task already has a thread.');
  }

  /** Unlike Run in Loop, Start work only links an empty thread. */
  async attachProjectThread(id: string, threadId: string): Promise<void> {
    this.setLinkedThread(id, threadId);

    try {
      await this.save();
    } catch (error) {
      const local = this.data.localTasks.find(t => t.id === id);
      const record = local ?? this.data.overlays[id];
      if (record?.linkedThreadId === threadId) record.linkedThreadId = null;
      throw error;
    }

    this.emitChanged();
  }

  async runInLoop(
    id: string,
    requestedProjectId?: string,
    forceNew = false,
  ): Promise<TodoItem> {
    const item = this.findItem(id);

    if (item.thread && !forceNew) {
      return item;
    }

    const projectId = this.resolveTargetProject(
      requestedProjectId ?? item.projectId,
    );

    const modelId = this.ctx.settings.modelFor(null)?.id;
    const threadTitle = item.key ? `${item.key}: ${item.title}` : item.title;
    const thread = this.ctx.store.createThread(
      projectId,
      threadTitle.slice(0, 120),
      modelId,
      undefined,
      this.ctx.effectivePlacement('local'),
      threadOwnSettings(this.ctx.settings, modelId),
    );

    // A thread started from a Linear issue works on it; that link outranks any found later (see issues/issue-link.ts).
    const issueId =
      item.source === 'linear'
        ? parseIssueRef(item.key ?? item.externalId ?? '')
        : null;

    if (issueId)
      this.ctx.store.updateThread(thread.id, {
        issue: {id: issueId, source: 'start'},
      });

    this.setLinkedThread(id, thread.id);
    await this.save();
    this.ctx.broadcastWorkspace();

    const promptParts = [
      `Work on this task: ${item.key ? `[${item.key}] ` : ''}${item.title}`,
      item.url ? `Source link: ${item.url}` : null,
      item.notes ? `\nDetails:\n${item.notes}` : null,
      item.checklist.length > 0
        ? `\nChecklist:\n${item.checklist.map(c => `- [${c.done ? 'x' : ' '}] ${c.text}`).join('\n')}`
        : null,
    ].filter(Boolean);

    void this.ctx.queue.add(
      thread.id,
      {text: promptParts.join('\n'), attachments: []},
      {hold: this.ctx.threads.lastTurnStatus(thread.id) === 'context-full'},
    );

    this.emitChanged();

    return this.findItem(id);
  }

  async reply(id: string, text: string): Promise<TodoItem> {
    const item = this.findItem(id);

    if (!item.thread) {
      throw new Error('This task does not have an active Boxy thread yet.');
    }

    void this.ctx.queue.add(
      item.thread.id,
      {text, attachments: []},
      {
        hold:
          this.ctx.threads.lastTurnStatus(item.thread.id) === 'context-full',
      },
    );

    this.emitChanged();

    return this.findItem(id);
  }

  async moveThread(id: string, targetProjectId: string): Promise<TodoItem> {
    const item = this.findItem(id);

    if (!item.thread) {
      throw new Error('This task does not have an active Boxy thread to move.');
    }

    const threadId = item.thread.id;
    const meta = this.ctx.store.thread(threadId);
    if (!meta) throw new Error('Linked thread no longer exists.');

    if (this.ctx.threads.status(threadId) !== 'idle') {
      throw new Error('Wait for the thread to finish before moving it.');
    }

    if (meta.worktreeId) {
      throw new Error(
        'Threads with a git worktree cannot be moved directly. Start a new thread in the target workspace instead.',
      );
    }

    if (meta.projectId === targetProjectId) {
      return item;
    }

    const from = this.ctx.store.project(meta.projectId);
    const target = this.ctx.store.project(targetProjectId);
    if (!target) throw new Error('Target workspace not found.');

    this.ctx.store.setThreadProject(threadId, target.id);

    if (meta.placement === 'local') {
      const mounts = sandboxMounts(target.sources);

      try {
        this.ctx.threads.retarget(threadId, mounts, {unrelated: true});
      } catch (err) {
        if (from) this.ctx.store.setThreadProject(threadId, from.id);
        throw new Error(
          `Couldn't move thread: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.ctx.threads.invalidate(threadId);

    if (this.ctx.store.activeThreadId === threadId) {
      this.ctx.activate(target.id, threadId);
    } else {
      this.ctx.broadcastWorkspace();
      this.ctx.broadcastSession();
    }

    this.emitChanged();

    return this.findItem(id);
  }

  async unlinkThread(id: string): Promise<TodoItem> {
    this.findItem(id);
    this.setLinkedThread(id, null);
    await this.save();
    this.emitChanged();

    return this.findItem(id);
  }

  async postComment(id: string, body: string): Promise<TodoPostCommentResult> {
    const parsed = parseRemoteTaskId(id);

    if (!parsed) {
      return {
        ok: false,
        error: 'Comments can only be posted to external task sources.',
      };
    }

    const rec = (this.data.remoteCache[parsed.source] ?? []).find(
      r => r.externalId === parsed.externalId,
    );

    if (!rec) return {ok: false, error: 'Task not found.'};

    const adapter = TODO_ADAPTERS[parsed.source];

    if (!adapter.postComment) {
      return {
        ok: false,
        error: `${SOURCE_META[parsed.source].label} does not support posting comments from Boxy.`,
      };
    }

    return adapter.postComment(
      this.requireMcp(),
      this.sourceConfig(parsed.source),
      rec,
      body,
    );
  }

  async updateSource(input: TodoSourceUpdateInput): Promise<TodoSourceStatus> {
    const current = this.sourceConfig(input.id);
    const next: TodoSourceConfig = {
      ...current,
      ...(input.enabled !== undefined ? {enabled: input.enabled} : {}),
      ...(input.scope !== undefined ? {scope: input.scope} : {}),
      ...(input.commentMode !== undefined
        ? {commentMode: input.commentMode}
        : {}),
      ...(input.autoRunSection !== undefined
        ? {autoRunSection: input.autoRunSection}
        : {}),
      ...(input.defaultList !== undefined
        ? {defaultList: input.defaultList}
        : {}),
    };

    this.data.sources[input.id] = next;
    await this.save();
    this.emitChanged();

    if (input.enabled && input.id !== 'local') {
      void this.sync(input.id);
    }

    return this.buildSourceStatuses().find(s => s.id === input.id)!;
  }
}
