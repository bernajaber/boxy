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
import {attachThreadToBoard} from '../board/board-service';
import {JsonDoc} from '../data/json-doc';
import {parseIssueRef} from '../issues/issue-link';
import {sandboxMounts} from '../sources';
import {threadOwnSettings} from '../threads/thread-defaults';
import {worktreeService} from '../worktrees/worktree-service';
import {type RemoteTodoRecord, TODO_ADAPTERS} from './adapters';
import {ALL_SOURCE_IDS, SOURCE_META} from './capabilities';

export function buildTodoPrompt(
  item: Pick<TodoItem, 'key' | 'title' | 'url' | 'notes' | 'checklist'>,
  group?: {name?: string; description?: string} | null,
): string {
  const promptParts = [
    group?.name ? `Project: ${group.name}` : null,
    group?.description ? `Project goal: ${group.description}` : null,
    `Work on this task: ${item.key ? `[${item.key}] ` : ''}${item.title}`,
    item.url ? `Source link: ${item.url}` : null,
    item.notes ? `\nDetails:\n${item.notes}` : null,
    item.checklist.length > 0
      ? `\nChecklist:\n${item.checklist.map(c => `- [${c.done ? 'x' : ' '}] ${c.text}`).join('\n')}`
      : null,
  ].filter(Boolean);

  return promptParts.join('\n');
}

interface LocalTodoRecord {
  id: string;
  title: string;
  notes?: string;
  completed: boolean;
  plannedFor: string | null;
  workspaceId?: string | null;
  checklist: TodoChecklistItem[];
  linkedThreadId?: string | null;
  createdAt: number;
  updatedAt: number;
}

interface TodoOverlay {
  plannedFor?: string | null;
  workspaceId?: string | null;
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
  private syncPromise: Promise<TodosSnapshot> | null = null;
  private syncTargets: Set<TodoSourceId> | null = null;
  private syncTargetRevisions = new Map<TodoSourceId, number>();
  private readonly sourceRevisions = new Map<TodoSourceId, number>();
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  private readonly createTaskWorktree: (
    workspaceId: string,
    placement: 'local' | 'cloud',
    title: string,
    suggestedSlug?: string | null,
  ) => Promise<string | null>;

  constructor(
    private readonly ctx: AppContext,
    opts?: {
      createTaskWorktree?: (
        workspaceId: string,
        placement: 'local' | 'cloud',
        title: string,
        suggestedSlug?: string | null,
      ) => Promise<string | null>;
    },
  ) {
    this.doc = new JsonDoc<TodosDoc>(
      ctx.storage.documents,
      'todos.json',
      defaultDoc,
    );

    this.createTaskWorktree =
      opts?.createTaskWorktree ??
      ((workspaceId, placement, title, suggestedSlug) =>
        worktreeService(this.ctx).createForNewThread(
          workspaceId,
          placement,
          title,
          suggestedSlug,
        ));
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

    // Migrate legacy `projectId` keys to `workspaceId` and strip `projectId` so clearing `workspaceId` cannot resurrect it.
    let migrated = false;

    for (const rec of this.data.localTasks) {
      const legacy = rec as LocalTodoRecord & {projectId?: string | null};

      if ('projectId' in legacy) {
        if (rec.workspaceId === undefined) {
          rec.workspaceId = legacy.projectId ?? null;
        }

        delete legacy.projectId;
        migrated = true;
      }
    }

    for (const overlay of Object.values(this.data.overlays)) {
      const legacy = overlay as TodoOverlay & {projectId?: string | null};

      if ('projectId' in legacy) {
        if (overlay.workspaceId === undefined) {
          overlay.workspaceId = legacy.projectId ?? null;
        }

        delete legacy.projectId;
        migrated = true;
      }
    }

    if (migrated) {
      await this.save().catch(() => {});
    }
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

  private readonly changeListeners = new Set<() => void>();

  onChanged(fn: () => void): () => void {
    this.changeListeners.add(fn);

    return () => this.changeListeners.delete(fn);
  }

  private emitChanged(): void {
    this.ctx.events.push('todosChanged', null);

    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors so one subscriber can't break task updates.
      }
    }
  }

  private async save(): Promise<void> {
    await this.doc.write(this.data);
  }

  /** The MCP server Linear is read through: the one the Linear source names, else `linear`. */
  linearServer(): string {
    return this.sourceConfig('linear').mcpServer ?? 'linear';
  }

  /** The MCP server Plain is read through: the one the Plain source names, else `plain`. */
  plainServer(): string {
    return this.sourceConfig('plain').mcpServer ?? 'plain';
  }

  /** Current config for any Todo source. */
  configFor(id: TodoSourceId): TodoSourceConfig {
    return this.sourceConfig(id);
  }

  /** Look up one task by full id (`source:externalId` or local id), or by `source` + `externalId`/`key`. */
  getTask(id: string, source?: TodoSourceId): TodoItem | undefined {
    const items = this.snapshot().tasks;
    const exact = items.find(
      t => t.id === id && (!source || t.source === source),
    );

    if (exact) return exact;
    if (!source) return undefined;

    return items.find(
      t =>
        t.source === source &&
        (t.externalId === id ||
          (t.key && t.key.toLowerCase() === id.toLowerCase())),
    );
  }

  /** All tasks linked to a given thread (via overlay `linkedThreadId`, `ThreadMeta.links`, or legacy `ThreadMeta.issue`). */
  tasksForThread(threadId: string): TodoItem[] {
    const all = this.snapshot().tasks;
    const meta = this.ctx.store.thread(threadId);
    const activeLinks = (meta?.links ?? []).filter(l => !l.unlinked);
    const legacyLinearId = meta?.issue?.id ?? null;
    const seen = new Set<string>();
    const out: TodoItem[] = [];

    for (const t of all) {
      if (t.linkedThreadId === threadId) {
        seen.add(t.id);
        out.push(t);
        continue;
      }

      const matchesLegacy =
        legacyLinearId &&
        t.source === 'linear' &&
        (t.key?.toUpperCase() === legacyLinearId.toUpperCase() ||
          t.externalId === legacyLinearId);

      const matchesLink =
        matchesLegacy ||
        activeLinks.some(
          l =>
            l.source === t.source &&
            (l.id === t.id ||
              l.id === t.externalId ||
              (t.key && l.id.toLowerCase() === t.key.toLowerCase())),
        );

      if (matchesLink && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }

    return out;
  }

  private attachLinkToThread(
    threadId: string,
    item: TodoItem,
    origin: 'start' | 'user',
  ): void {
    const meta = this.ctx.store.thread(threadId);
    if (!meta) return;
    const linkId = item.externalId ?? item.id;
    const existing = meta.links ?? [];
    const nextLinks = [
      ...existing.filter(l => {
        if (item.source === 'linear' && l.source === 'linear') return false;

        return !(
          l.source === item.source &&
          (l.id === linkId || l.id === item.id)
        );
      }),
      {
        source: item.source,
        id: linkId,
        ...(item.key ? {key: item.key} : {}),
        origin,
      },
    ];

    const issueId =
      item.source === 'linear'
        ? parseIssueRef(item.key ?? item.externalId ?? '')
        : null;

    this.ctx.store.updateThread(threadId, {
      links: nextLinks,
      ...(issueId ? {issue: {id: issueId, source: origin}} : {}),
    });
  }

  private detachLinkFromThread(threadId: string, item: TodoItem): void {
    const meta = this.ctx.store.thread(threadId);
    if (!meta) return;
    const linkId = item.externalId ?? item.id;
    const matchKey =
      item.source === 'plain'
        ? /^T-\d+$/i.test(item.key ?? '')
          ? item.key!.toLowerCase()
          : undefined
        : item.key?.toLowerCase();

    const matches = (l: {source: TodoSourceId; id: string; key?: string}) =>
      l.source === item.source &&
      (l.id === linkId ||
        l.id === item.id ||
        (matchKey !== undefined && l.id.toLowerCase() === matchKey) ||
        (matchKey !== undefined && l.key?.toLowerCase() === matchKey));

    const hadLink = (meta.links ?? []).some(matches);
    const currentIssueId = meta.issue?.id ?? null;
    const clearsIssue =
      item.source === 'linear' &&
      currentIssueId !== null &&
      (currentIssueId.toUpperCase() === item.key?.toUpperCase() ||
        currentIssueId === item.externalId);

    if (!hadLink && !clearsIssue) return;

    const nextLinks =
      item.source === 'plain'
        ? (meta.links ?? []).map(l =>
            matches(l)
              ? {
                  ...l,
                  ...(item.key && !l.key ? {key: item.key} : {}),
                  origin: 'user' as const,
                  unlinked: true,
                }
              : l,
          )
        : (meta.links ?? []).filter(l => !matches(l));

    this.ctx.store.updateThread(threadId, {
      ...(meta.links ? {links: nextLinks} : {}),
      ...(clearsIssue ? {issue: {id: null, source: 'user'}} : {}),
    });
  }

  private clearStoredOverlayLinks(
    threadId: string,
    source: TodoSourceId,
    id?: string | null,
    excludeTaskId?: string,
  ): boolean {
    let changed = false;
    const idLower = id?.toLowerCase();

    if (source === 'local') {
      for (const local of this.data.localTasks) {
        if (local.linkedThreadId !== threadId || local.id === excludeTaskId) {
          continue;
        }

        if (idLower && local.id.toLowerCase() !== idLower) continue;
        local.linkedThreadId = null;
        changed = true;
      }

      return changed;
    }

    const cachedByExternalId = new Map<string, string | undefined>();

    for (const rec of this.data.remoteCache[source] ?? []) {
      cachedByExternalId.set(rec.externalId, rec.key);
    }

    for (const [taskId, overlay] of Object.entries(this.data.overlays)) {
      if (overlay.linkedThreadId !== threadId || taskId === excludeTaskId) {
        continue;
      }

      const parsed = parseRemoteTaskId(taskId);
      if (!parsed || parsed.source !== source) continue;

      if (idLower) {
        const cachedKey = cachedByExternalId.get(parsed.externalId);
        const matchKey =
          source === 'plain'
            ? /^T-\d+$/i.test(cachedKey ?? '')
              ? cachedKey!.toLowerCase()
              : undefined
            : cachedKey?.toLowerCase();

        if (
          taskId.toLowerCase() !== idLower &&
          parsed.externalId.toLowerCase() !== idLower &&
          matchKey !== idLower
        ) {
          continue;
        }
      }

      overlay.linkedThreadId = null;
      changed = true;
    }

    return changed;
  }

  async linkThread(taskId: string, threadId: string): Promise<TodoItem> {
    const item = this.findItem(taskId);
    const meta = this.ctx.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const prevThreadId = item.linkedThreadId;

    if (prevThreadId && prevThreadId !== threadId) {
      this.detachLinkFromThread(prevThreadId, item);
    }

    // A thread has a single active Linear issue: clear any previous Linear task overlay on this thread.
    if (item.source === 'linear') {
      this.clearStoredOverlayLinks(threadId, 'linear', undefined, item.id);
    }

    this.setLinkedThread(item.id, threadId);
    this.attachLinkToThread(threadId, item, 'user');
    await this.save();
    this.ctx.broadcastWorkspace();
    this.emitChanged();

    return this.findItem(item.id);
  }

  /** Clear overlay `linkedThreadId` for any task matching `(threadId, source, id)` without mutating `ThreadMeta`. Pass `keepId` to clear all other links for that source on the thread (e.g. when replacing a Linear issue). */
  async clearOverlayLink(
    threadId: string,
    source: TodoSourceId,
    id?: string | null,
    keepId?: string | null,
  ): Promise<void> {
    let excludeTaskId: string | undefined;

    if (keepId) {
      const match = this.getTask(keepId, source);
      excludeTaskId = match?.id;
    }

    const changed = this.clearStoredOverlayLinks(
      threadId,
      source,
      id,
      excludeTaskId,
    );

    if (changed) {
      await this.save();
      this.emitChanged();
    }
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
      workspaceId: meta.workspaceId,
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
      workspaceId: thread
        ? thread.workspaceId
        : (rec.workspaceId ??
          (rec as LocalTodoRecord & {projectId?: string | null}).projectId ??
          null),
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
    // A Notion status is written only to the property its task names; older caches name none.
    const statusOptions =
      source === 'notion' && !rec.statusProperty ? [] : rec.statusOptions;

    const capabilities = statusOptions
      ? {...baseCaps, statusOptions}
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
      workspaceId: thread
        ? thread.workspaceId
        : (overlay.workspaceId ??
          (overlay as TodoOverlay & {projectId?: string | null}).projectId ??
          null),
      checklist: overlay.checklist ?? [],
      linkedThreadId: thread ? thread.id : null,
      thread,
      ...(rec.sourceMeta ? {sourceMeta: rec.sourceMeta} : {}),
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

  private sourceRevision(id: TodoSourceId): number {
    return this.sourceRevisions.get(id) ?? 0;
  }

  private bumpSourceRevision(id: TodoSourceId): number {
    const next = this.sourceRevision(id) + 1;
    this.sourceRevisions.set(id, next);

    return next;
  }

  async sync(
    onlySource?: TodoSourceId,
    options?: {auto?: boolean},
  ): Promise<TodosSnapshot> {
    const requestedRevision = onlySource
      ? this.sourceRevision(onlySource)
      : undefined;

    while (this.syncPromise) {
      if (
        onlySource &&
        options?.auto &&
        (!this.sourceConfig(onlySource).enabled ||
          this.sourceRevision(onlySource) !== requestedRevision)
      ) {
        return this.snapshot();
      }

      const coversRequest = onlySource
        ? (this.syncTargets === null || this.syncTargets.has(onlySource)) &&
          this.syncTargetRevisions.get(onlySource) ===
            this.sourceRevision(onlySource)
        : !this.syncTargets &&
          ALL_SOURCE_IDS.every(
            id =>
              id === 'local' ||
              !this.sourceConfig(id).enabled ||
              this.syncTargetRevisions.get(id) === this.sourceRevision(id),
          );

      if (coversRequest) return this.syncPromise;
      await this.syncPromise;
    }

    if (
      onlySource &&
      options?.auto &&
      (!this.sourceConfig(onlySource).enabled ||
        this.sourceRevision(onlySource) !== requestedRevision)
    ) {
      return this.snapshot();
    }

    const targets = onlySource
      ? [onlySource]
      : ALL_SOURCE_IDS.filter(
          id => id !== 'local' && this.sourceConfig(id).enabled,
        );

    const startRevisions = new Map<TodoSourceId, number>(
      targets.map(id => [id, this.sourceRevision(id)]),
    );

    this.syncing = true;
    this.syncTargets = onlySource ? new Set(targets) : null;
    this.syncTargetRevisions = startRevisions;
    this.emitChanged();

    const run = (async (): Promise<TodosSnapshot> => {
      try {
        await Promise.all(
          targets.map(async id => {
            if (id === 'local') return;
            const startRevision = startRevisions.get(id) ?? 0;
            const config = this.sourceConfig(id);

            if (
              this.sourceRevision(id) !== startRevision ||
              (options?.auto && !config.enabled)
            ) {
              return;
            }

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

            // Discard stale results if settings changed or the source was disabled mid-sync.
            if (
              this.sourceRevision(id) !== startRevision ||
              !this.sourceConfig(id).enabled
            ) {
              return;
            }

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
        this.syncPromise = null;
        this.syncTargets = null;
        this.syncTargetRevisions = new Map();
        this.emitChanged();
      }

      return this.snapshot();
    })();

    this.syncPromise = run;

    return run;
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
        workspaceId: input.workspaceId ?? null,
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

      if (input.workspaceId || input.plannedFor) {
        this.data.overlays[id] = {
          ...this.data.overlays[id],
          ...(input.workspaceId ? {workspaceId: input.workspaceId} : {}),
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
      return this.runInLoop(created.id, input.workspaceId ?? undefined);
    }

    return created;
  }

  async update(input: TodoUpdateInput): Promise<TodoItem> {
    const localIdx = this.data.localTasks.findIndex(t => t.id === input.id);

    if (localIdx >= 0) {
      const rec = this.data.localTasks[localIdx]!;
      const hasActiveThread = Boolean(this.hydrateThread(rec.linkedThreadId));

      if (input.workspaceId !== undefined && hasActiveThread) {
        throw new Error(
          'Workspace is locked while a Boxy thread is attached. Use Move thread or Start new thread instead.',
        );
      }

      if (input.title !== undefined) rec.title = input.title;
      if (input.notes !== undefined) rec.notes = input.notes;
      if (input.plannedFor !== undefined) rec.plannedFor = input.plannedFor;

      if (input.workspaceId !== undefined) {
        rec.workspaceId = input.workspaceId;
        delete (rec as LocalTodoRecord & {projectId?: string | null}).projectId;
      }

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

    if (input.workspaceId !== undefined && hasActiveThread) {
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

    if (input.workspaceId !== undefined) {
      overlay.workspaceId = input.workspaceId;
      delete (overlay as TodoOverlay & {projectId?: string | null}).projectId;
    }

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
      const removed = this.data.localTasks[localIdx]!;
      this.data.localTasks.splice(localIdx, 1);

      let threadsChanged = false;

      for (const t of this.ctx.store.threads ?? []) {
        const links = t.links;

        if (!links?.some(l => l.source === 'local' && l.id === removed.id)) {
          continue;
        }

        this.ctx.store.updateThread(t.id, {
          links: links.filter(
            l => !(l.source === 'local' && l.id === removed.id),
          ),
        });

        threadsChanged = true;
      }

      await this.save();
      if (threadsChanged) this.ctx.broadcastWorkspace();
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

  private resolveTargetWorkspace(requestedId?: string | null): string {
    const projects = this.ctx.store.workspaces;

    if (requestedId && projects.some(p => p.id === requestedId)) {
      return requestedId;
    }

    const active = this.ctx.store.activeWorkspaceId;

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
    const item = this.getTask(id);
    this.setLinkedThread(id, threadId);
    if (item) this.attachLinkToThread(threadId, item, 'start');

    try {
      await this.save();
    } catch (error) {
      const local = this.data.localTasks.find(t => t.id === id);
      const record = local ?? this.data.overlays[id];
      if (record?.linkedThreadId === threadId) record.linkedThreadId = null;
      throw error;
    }

    this.ctx.broadcastWorkspace();
    this.emitChanged();
  }

  async runInLoop(
    id: string,
    requestedWorkspaceId?: string,
    forceNew = false,
  ): Promise<TodoItem> {
    const item = this.findItem(id);

    if (item.thread && !forceNew) {
      return item;
    }

    const workspaceId = this.resolveTargetWorkspace(
      requestedWorkspaceId ?? item.workspaceId,
    );

    const workspace = this.ctx.store.workspace(workspaceId);
    const matchedGroup = workspace?.groups?.find(
      g =>
        g.taskIds?.includes(id) ||
        (item.source === 'linear' &&
          item.key != null &&
          g.issueIds?.some(
            issueId => issueId.toUpperCase() === item.key!.toUpperCase(),
          )),
    );

    const placement = this.ctx.effectivePlacement('local');
    const modelId = this.ctx.settings.modelFor(null)?.id;
    const threadTitle = item.key ? `${item.key}: ${item.title}` : item.title;

    let worktreeId: string | undefined;

    if (
      this.ctx.settings.autoWorktrees &&
      !this.ctx.bots?.ofWorkspace?.(workspaceId)
    ) {
      const created = await this.createTaskWorktree(
        workspaceId,
        placement,
        threadTitle,
        item.key ? item.key.toLowerCase() : item.title,
      );

      if (created) worktreeId = created;
    }

    if (
      worktreeId &&
      matchedGroup &&
      typeof this.ctx.store.moveWorktreesToGroup === 'function'
    ) {
      this.ctx.store.moveWorktreesToGroup(workspaceId, matchedGroup.id, [
        worktreeId,
      ]);
    }

    const thread = this.ctx.store.createThread(
      workspaceId,
      threadTitle.slice(0, 120),
      modelId,
      worktreeId,
      placement,
      {
        ...threadOwnSettings(this.ctx.settings, modelId),
        ...(!worktreeId &&
          matchedGroup &&
          matchedGroup.id !== 'default' && {
            workspaceGroupId: matchedGroup.id,
          }),
      },
    );

    // Record the link on the thread (and mirror Linear issues to ThreadMeta.issue for compatibility).
    this.attachLinkToThread(thread.id, item, 'start');
    attachThreadToBoard(this.ctx, workspaceId, thread.id, worktreeId);

    this.setLinkedThread(id, thread.id);
    await this.save();
    this.ctx.broadcastWorkspace();

    const queuedId = this.ctx.queue.add(
      thread.id,
      {
        text: buildTodoPrompt(item, matchedGroup),
        attachments: [],
        telemetryIsNewThread: true,
      },
      {hold: this.ctx.threads.lastTurnStatus(thread.id) === 'context-full'},
    );

    if (queuedId) {
      this.ctx.trackMessageSent?.(thread.id, {
        delivery: 'queue',
        isNewThread: true,
      });
    }

    this.emitChanged();

    return this.findItem(id);
  }

  async reply(id: string, text: string): Promise<TodoItem> {
    const item = this.findItem(id);

    if (!item.thread) {
      throw new Error('This task does not have an active Boxy thread yet.');
    }

    const queuedId = this.ctx.queue.add(
      item.thread.id,
      {text, attachments: [], typed: true},
      {
        hold:
          this.ctx.threads.lastTurnStatus(item.thread.id) === 'context-full',
      },
    );

    if (queuedId) {
      this.ctx.trackMessageSent?.(item.thread.id, {
        delivery: 'queue',
        typed: true,
      });
    }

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

    if (meta.workspaceId === targetProjectId) {
      return item;
    }

    const from = this.ctx.store.workspace(meta.workspaceId);
    const target = this.ctx.store.workspace(targetProjectId);
    if (!target) throw new Error('Target workspace not found.');

    this.ctx.store.setThreadWorkspace(threadId, target.id);

    if (meta.placement === 'local') {
      const mounts = sandboxMounts(target.sources);

      try {
        this.ctx.threads.retarget(threadId, mounts, {unrelated: true});
      } catch (err) {
        if (from) this.ctx.store.setThreadWorkspace(threadId, from.id);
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
    const item = this.findItem(id);
    const prevThreadId = item.linkedThreadId;
    this.setLinkedThread(id, null);

    if (prevThreadId) {
      this.detachLinkFromThread(prevThreadId, item);
    }

    await this.save();

    if (prevThreadId) {
      this.ctx.broadcastWorkspace();
    }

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
    const scopeChanged =
      input.scope !== undefined && input.scope !== current.scope;

    const defaultListChanged =
      input.defaultList !== undefined &&
      input.defaultList !== current.defaultList;

    const enabledChanged =
      input.enabled !== undefined && input.enabled !== current.enabled;

    const shouldResync =
      next.enabled &&
      input.id !== 'local' &&
      (input.enabled === true || scopeChanged || defaultListChanged);

    if (enabledChanged || scopeChanged || defaultListChanged) {
      this.bumpSourceRevision(input.id);
    }

    if (input.enabled === false || shouldResync) {
      const rt = this.runtime.get(input.id);

      if (rt) {
        this.runtime.set(input.id, {
          ...rt,
          error: undefined,
          connectionState:
            rt.connectionState === 'error' ? undefined : rt.connectionState,
        });
      }
    }

    await this.save();
    this.emitChanged();

    if (shouldResync) {
      void this.sync(input.id, {auto: true});
    }

    return this.buildSourceStatuses().find(s => s.id === input.id)!;
  }
}
