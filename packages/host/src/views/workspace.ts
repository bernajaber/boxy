import type {CoreEvent} from '@n8n-werk/protocol';
import type {
  EarlierEventsPage,
  ModelPricing,
  QueuedMessage,
  SessionInfo,
  ThreadSummary,
  AppState,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {modelPrice} from '../model-price';
import {CloudSetupError, ProjectError} from '../runtime';
import {
  projectEventsForView,
  trimTailToByteBudget,
} from '../stores/workspace/event-compaction';
import type {ThreadMeta} from '../stores/workspace/types';

/** Max threads returned in `workspaceView()` before truncating older threads from inactive projects. */
export const WORKSPACE_THREAD_CAP = 2000;

/** Max events returned initially by `sessionView()` for huge threads; older turns are paged on demand.
 * Saved events are already compacted (deltas merged), so 400 events covers ~20–30 complete turns (matching
 * `TURNS_SHOWN = 20` so ordinary threads don't show a "Load earlier messages" button) while keeping huge-thread
 * payloads small; `readEventTail` still extends backward to `turn.started` so a turn is never split. */
export const INITIAL_EVENT_TAIL = 400;

/** Default number of earlier events returned per `getEarlierThreadEvents` page. */
export const EARLIER_EVENT_PAGE = 500;

/** Where new threads can run on this host now. */
export function placements(
  ctx: Pick<AppContext, 'cloud' | 'env'>,
): ('local' | 'cloud')[] {
  const cloud = ctx.cloud.available ? (['cloud'] as const) : [];

  return ctx.env.cloudOnly ? [...cloud] : ['local', ...cloud];
}

type ThreadSummaryItem = AppState['threads'][number];
interface CachedThreadSummary {
  rev: number | undefined;
  updatedAt: number;
  title: string;
  workspaceId: string;
  worktreeId: string | null;
  unread: boolean;
  pinned: boolean;
  archivedAt: number | null;
  interrupted: boolean;
  failed: boolean;
  status: ThreadSummaryItem['status'];
  lastTurnStatus: ThreadSummaryItem['lastTurnStatus'];
  view: ThreadSummaryItem;
}
const threadSummaryCache = new WeakMap<object, CachedThreadSummary>();

type ThreadViewCtx = Pick<AppContext, 'threads' | 'queue'>;

/** Builds a public `ThreadSummary` for `t`, reusing a cached view when none of its visible fields changed. */
function toThreadSummary(ctx: ThreadViewCtx, t: ThreadMeta): ThreadSummaryItem {
  const status = ctx.threads.status(t.id);
  const lastTurnStatus = ctx.threads.lastTurnStatus(t.id);
  const queued = ctx.queue.list(t.id);
  const rev = (t as {rev?: number}).rev;
  const unread = t.unread ?? false;
  const archivedAt = t.archivedAt ?? null;
  const interrupted = t.interrupted ?? false;
  const failed = t.failed ?? false;

  if (queued.length === 0) {
    const cached = threadSummaryCache.get(t);

    if (
      cached &&
      cached.rev === rev &&
      cached.updatedAt === t.updatedAt &&
      cached.title === t.title &&
      cached.workspaceId === t.workspaceId &&
      cached.worktreeId === t.worktreeId &&
      cached.unread === unread &&
      cached.pinned === Boolean(t.pinned) &&
      cached.archivedAt === archivedAt &&
      cached.interrupted === interrupted &&
      cached.failed === failed &&
      cached.status === status &&
      cached.lastTurnStatus === lastTurnStatus
    ) {
      return cached.view;
    }
  }

  const waitingFrom = queued.length > 0 ? threadsWaiting(queued) : [];
  const queuedBots = queued.length > 0 ? botsQueued(queued) : [];
  const {topicsCheckedTurns: _checked, catchUp: _catchUp, topics, ...pub} = t;
  const view: ThreadSummaryItem = {
    ...pub,
    status,
    archivedAt,
    unread,
    interrupted,
    failed,
    ...(topics && topics.length >= 2 ? {topics} : {}),
    ...(lastTurnStatus && {lastTurnStatus}),
    ...(waitingFrom.length && {waitingFrom}),
    ...(queuedBots.length && {queuedBots}),
  };

  if (queued.length === 0) {
    threadSummaryCache.set(t, {
      rev,
      updatedAt: t.updatedAt,
      title: t.title,
      workspaceId: t.workspaceId,
      worktreeId: t.worktreeId,
      unread,
      pinned: Boolean(t.pinned),
      archivedAt,
      interrupted,
      failed,
      status,
      lastTurnStatus,
      view,
    });
  }

  return view;
}

/** Keeps the `k` threads with the largest `updatedAt` in O(N log k) without sorting all N items. */
function topKRecent(items: readonly ThreadMeta[], k: number): ThreadMeta[] {
  if (k <= 0) return [];
  if (items.length <= k) return [...items];

  const heap: ThreadMeta[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;

    if (heap.length < k) {
      heap.push(item);
      let c = heap.length - 1;

      while (c > 0) {
        const p = (c - 1) >> 1;
        if (heap[p]!.updatedAt <= heap[c]!.updatedAt) break;
        const tmp = heap[p]!;
        heap[p] = heap[c]!;
        heap[c] = tmp;
        c = p;
      }
    } else if (item.updatedAt > heap[0]!.updatedAt) {
      heap[0] = item;
      let p = 0;

      while (true) {
        const l = (p << 1) + 1;
        const r = l + 1;
        let smallest = p;
        if (l < k && heap[l]!.updatedAt < heap[smallest]!.updatedAt)
          smallest = l;
        if (r < k && heap[r]!.updatedAt < heap[smallest]!.updatedAt)
          smallest = r;
        if (smallest === p) break;
        const tmp = heap[p]!;
        heap[p] = heap[smallest]!;
        heap[smallest] = tmp;
        p = smallest;
      }
    }
  }

  return heap;
}

/** The projects and threads as clients show them, newest thread first. */
export function workspaceView(
  ctx: Pick<
    AppContext,
    'store' | 'threads' | 'env' | 'cloud' | 'gitQueue' | 'cloudHidden' | 'queue'
  > & {bots?: Pick<AppContext['bots'], 'all'>},
): AppState {
  const {store} = ctx;
  const where = placements(ctx);
  const rawThreads = store.threads;
  const activeThreadId = store.activeThreadId;
  const activeWorkspaceId = store.activeWorkspaceId;

  const visible: ThreadMeta[] = [];

  for (let i = 0; i < rawThreads.length; i++) {
    const t = rawThreads[i]!;
    if (ctx.cloudHidden(t)) continue;
    // Agent reviews stay out of every list; one is sent only while it's open, from its thread's Files view.
    if (t.reviewOf && t.id !== activeThreadId) continue;
    visible.push(t);
  }

  let selected: ThreadMeta[];
  let threadsTruncated = false;

  if (visible.length <= WORKSPACE_THREAD_CAP) {
    selected = visible;
  } else {
    threadsTruncated = true;
    const priority: ThreadMeta[] = [];
    const rest: ThreadMeta[] = [];
    const archived: ThreadMeta[] = [];

    for (let i = 0; i < visible.length; i++) {
      const t = visible[i]!;

      if (t.archivedAt && t.id !== activeThreadId) {
        archived.push(t);
      } else if (
        t.workspaceId === activeWorkspaceId ||
        t.id === activeThreadId ||
        t.unread ||
        // A pinned thread stays at the top of its project however old it is.
        t.pinned ||
        t.interrupted ||
        t.failed ||
        ctx.threads.status(t.id) !== 'idle' ||
        ctx.queue.list(t.id).length > 0
      ) {
        priority.push(t);
      } else {
        rest.push(t);
      }
    }

    selected = priority;

    // Archived threads are kept for good, so they only get the room that live ones leave.
    for (const group of [rest, archived])
      selected = selected.concat(
        topKRecent(group, WORKSPACE_THREAD_CAP - selected.length),
      );
  }

  const threads: ThreadSummaryItem[] = selected.map(t =>
    toThreadSummary(ctx, t),
  );

  threads.sort((a, b) => b.updatedAt - a.updatedAt);

  const botIdByProject = new Map<string, string>();

  for (const bot of ctx.bots?.all() ?? []) {
    botIdByProject.set(bot.workspaceId, bot.id);
  }

  return {
    // With the cloud flag off, Cloud's worktrees and threads aren't sent at all, so no list can offer them.
    workspaces: store.workspaces.map(p => {
      const pub = store.toPublicWorkspace(p);
      const botId = pub.botId ?? botIdByProject.get(p.id);

      return {
        ...pub,
        ...(botId && {botId}),
        worktrees: pub.worktrees.filter(w => !ctx.cloudHidden(w)),
      };
    }),
    threads,
    activeWorkspaceId: store.activeWorkspaceId,
    activeThreadId: store.activeThreadId,
    overview: store.overview,
    board: store.board,
    activeWorktreeId: store.draftWorktreeId,
    activeDraftParentId: store.draftParentId,
    activeDraftGroupId: store.draftGroupId,
    // A cloud-only host has nowhere else to run threads, whatever was saved; elsewhere a saved Cloud that's since been
    // turned off (or disconnected) falls back to this computer.
    activePlacement: ctx.env.cloudOnly
      ? 'cloud'
      : where.includes(store.draftPlacement)
        ? store.draftPlacement
        : 'local',
    placements: where,
    local: !ctx.env.cloudOnly,
    gitJobs: ctx.gitQueue.list(),
    ...(threadsTruncated && {
      threadsTruncated: true,
      totalThreadCount: visible.length,
    }),
  };
}

/** Searches threads on the host (matching title, worktree/branch, or project name), sorted newest first. */
export function searchThreadsView(
  ctx: Pick<AppContext, 'store' | 'threads' | 'cloudHidden' | 'queue'>,
  query: string,
  opts?: {workspaceId?: string; limit?: number; excludeIds?: string[]},
): ThreadSummary[] {
  const {store} = ctx;
  const q = query.trim().toLowerCase();
  const limit = opts?.limit ?? 50;
  const excluded = opts?.excludeIds?.length ? new Set(opts.excludeIds) : null;
  const activeThreadId = store.activeThreadId;
  const candidates = opts?.workspaceId
    ? store.threadIndex.inProject(opts.workspaceId)
    : store.threadIndex.all;

  const projectNames = new Map<string, string>();
  const worktreeNames = new Map<string, string>();

  for (const p of store.workspaces) {
    projectNames.set(p.id, p.name.toLowerCase());

    for (const w of p.worktrees ?? []) {
      const branches = w.repos.map(r => r.branch).join(' ');
      worktreeNames.set(w.id, `${w.name} ${branches}`.toLowerCase());
    }
  }

  const matched: ThreadMeta[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const t = candidates[i]!;
    if (t.archivedAt || t.privateTo) continue;
    if (excluded?.has(t.id)) continue;
    if (ctx.cloudHidden(t)) continue;
    if (t.reviewOf && t.id !== activeThreadId) continue;

    if (q) {
      const idHit = t.id.toLowerCase() === q;
      const titleHit = !idHit && t.title.toLowerCase().includes(q);
      const wtHit =
        !idHit &&
        !titleHit &&
        t.worktreeId !== null &&
        (worktreeNames.get(t.worktreeId)?.includes(q) ?? false);

      const projHit =
        !idHit &&
        !titleHit &&
        !wtHit &&
        (projectNames.get(t.workspaceId)?.includes(q) ?? false);

      if (!idHit && !titleHit && !wtHit && !projHit) continue;
    }

    matched.push(t);
  }

  const top = topKRecent(matched, limit);
  top.sort((a, b) => b.updatedAt - a.updatedAt);

  return top.map(t => toThreadSummary(ctx, t));
}

/** Lists a project's visible threads sorted by `updatedAt` descending, paged by `offset`/`limit`. */
export function listWorkspaceThreadsView(
  ctx: Pick<AppContext, 'store' | 'threads' | 'cloudHidden' | 'queue'>,
  workspaceId: string,
  opts?: {limit?: number; offset?: number},
): {threads: ThreadSummary[]; total: number; hasMore: boolean} {
  const {store} = ctx;
  const limit = opts?.limit ?? 200;
  const offset = opts?.offset ?? 0;
  const activeThreadId = store.activeThreadId;
  const raw = store.threadIndex.inProject(workspaceId);
  const visible: ThreadMeta[] = [];

  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!;
    if (ctx.cloudHidden(t)) continue;
    if (t.reviewOf && t.id !== activeThreadId) continue;
    visible.push(t);
  }

  visible.sort((a, b) => b.updatedAt - a.updatedAt);
  const slice = visible.slice(offset, offset + limit);

  return {
    threads: slice.map(t => toThreadSummary(ctx, t)),
    total: visible.length,
    hasMore: offset + slice.length < visible.length,
  };
}

/**
 * Finds the index of the last `turn.started` event at or before `targetStart` so a tail or earlier page never splits
 * a turn in half. Falls back to `targetStart` if no `turn.started` precedes it, or `0` when `targetStart <= 0`.
 */
export function findTurnBoundaryStart(
  events: readonly CoreEvent[],
  targetStart: number,
): number {
  if (targetStart <= 0) return 0;

  for (let i = Math.min(targetStart, events.length - 1); i >= 0; i--) {
    if (events[i]?.type === 'turn.started') return i;
  }

  return targetStart;
}

/** Returns a turn-aligned page of events with `seq < beforeSeq`. */
export function earlierEventsPage(
  allEvents: readonly CoreEvent[],
  beforeSeq: number,
  limit = EARLIER_EVENT_PAGE,
): EarlierEventsPage {
  let end = allEvents.length;

  for (let i = allEvents.length - 1; i >= 0; i--) {
    if (allEvents[i]!.seq < beforeSeq) {
      end = i + 1;
      break;
    }

    if (i === 0) end = 0;
  }

  if (end <= 0) {
    return {
      events: [],
      hasMore: false,
      earliestSeq: null,
      totalCount: allEvents.length,
      omittedFinishedTurns: 0,
    };
  }

  const targetStart = Math.max(0, end - limit);
  const start = findTurnBoundaryStart(allEvents, targetStart);
  const projected = projectEventsForView(allEvents.slice(start, end));
  const trimmed = trimTailToByteBudget(projected);
  const events = trimmed.events;
  let omittedFinishedTurns = trimmed.omittedFinishedTurns;

  for (let i = 0; i < start; i++) {
    if (allEvents[i]!.type === 'turn.finished') omittedFinishedTurns++;
  }

  return {
    events,
    hasMore: start > 0 || trimmed.events.length < projected.length,
    earliestSeq: events.length > 0 ? events[0]!.seq : null,
    totalCount: allEvents.length,
    omittedFinishedTurns,
  };
}

/** The threads that sent the queued messages, in order, each once. */
export function threadsWaiting(queued: readonly QueuedMessage[]): string[] {
  return [
    ...new Set(
      queued.flatMap(m =>
        m.intent?.kind === 'thread' && !m.intent.started
          ? [m.intent.threadId]
          : [],
      ),
    ),
  ];
}

/** The bots that currently have messages sitting in the thread's bot queue, in order, each once. */
export function botsQueued(
  queued: readonly QueuedMessage[],
): {botId: string; botName: string}[] {
  const seen = new Set<string>();
  const out: {botId: string; botName: string}[] = [];

  for (const m of queued) {
    if (!m.botQueue || m.intent?.kind !== 'task') continue;
    if (seen.has(m.intent.fromId)) continue;
    seen.add(m.intent.fromId);
    out.push({botId: m.intent.fromId, botName: m.intent.fromName});
  }

  return out;
}

const warmingUsage = new WeakSet<AppContext['usage']>();

/** The open session; `withEvents: false` leaves out the thread's events (see `SessionInfo.eventsOmitted`). */
export async function sessionView(
  ctx: Pick<
    AppContext,
    'settings' | 'store' | 'threads' | 'queue' | 'runtime' | 'catalog' | 'usage'
  > & {
    broadcastSession?: AppContext['broadcastSession'];
    promptSuggestions?: Pick<AppContext['promptSuggestions'], 'get'>;
  },
  withEvents = true,
): Promise<SessionInfo> {
  const {settings, store} = ctx;
  const workspaceId = store.activeWorkspaceId;
  const threadId = store.activeThreadId;
  const own = threadId ? store.thread(threadId) : undefined;
  let events: CoreEvent[] = [];
  let hasEarlierEvents: boolean | undefined;
  let earliestSeq: number | undefined;
  let totalEventCount: number | undefined;
  let omittedFinishedTurns: number | undefined;
  let loadError: string | null = null;

  if (threadId && withEvents) {
    try {
      if (typeof ctx.threads.eventTail === 'function') {
        const tail = await ctx.threads.eventTail(threadId, INITIAL_EVENT_TAIL);

        if (tail.total > tail.events.length && tail.events.length > 0) {
          events = tail.events;
          hasEarlierEvents = true;
          earliestSeq = events[0]!.seq;
          totalEventCount = tail.total;
          omittedFinishedTurns = tail.omittedFinishedTurns;
        } else {
          events = tail.events;
        }
      } else {
        const allEvents = await ctx.threads.events(threadId);

        if (allEvents.length > INITIAL_EVENT_TAIL) {
          const start = findTurnBoundaryStart(
            allEvents,
            allEvents.length - INITIAL_EVENT_TAIL,
          );

          if (start > 0) {
            events = allEvents.slice(start);
            hasEarlierEvents = true;
            earliestSeq = events[0]!.seq;
            totalEventCount = allEvents.length;
            let finished = 0;

            for (let i = 0; i < start; i++) {
              if (allEvents[i]!.type === 'turn.finished') finished++;
            }

            omittedFinishedTurns = finished;
          } else {
            events = allEvents;
          }
        } else {
          events = allEvents;
        }
      }
    } catch (err) {
      console.error(`Couldn't load thread ${threadId}:`, err);
      loadError =
        err instanceof Error ? err.message : "Couldn't load this thread.";
    }
  }

  // Don't block opening a thread on loading months of usage logs from the database; warm once in the background and refresh the cost badge.
  if (threadId && !ctx.usage.isLoaded && !warmingUsage.has(ctx.usage)) {
    warmingUsage.add(ctx.usage);
    void ctx.usage.load().then(
      () => {
        const active = ctx.store.activeThreadId;
        if (active && ctx.usage.peekSpend(active))
          void ctx.broadcastSession?.(false);
      },
      () => {
        warmingUsage.delete(ctx.usage);
      },
    );
  }

  const spend = threadId ? ctx.usage.peekSpend(threadId) : null;

  const info: SessionInfo = {
    workspaceId,
    threadId,
    modelLabel: null,
    modelId: threadId
      ? (settings.modelFor(store.thread(threadId)?.modelId)?.id ?? null)
      : (settings.modelFor(null)?.id ?? null),
    contextWindow: null,
    threadContextLimit: null,
    // A thread keeps its own from when it started; the composer shows and changes those rather than the app's.
    threadPolicy: own?.policy ?? null,
    threadNetwork: own?.network ?? null,
    threadEffort: null,
    threadFast: null,
    threadSubagentModelId: settings.model(own?.subagentModelId)?.id ?? null,
    threadSubagentEffort: own?.subagentEffort ?? null,
    pricing: threadPricing(ctx, threadId),
    spend,
    sandbox: null,
    error: loadError,
    errorSource: loadError ? 'thread' : null,
    events,
    ...(withEvents ? {} : {eventsOmitted: true}),
    ...(hasEarlierEvents && {
      hasEarlierEvents,
      earliestSeq,
      totalEventCount,
      omittedFinishedTurns,
    }),
    queued: threadId ? ctx.queue.list(threadId) : [],
    promptSuggestion: threadId
      ? (ctx.promptSuggestions?.get(threadId) ?? null)
      : null,
    ...(() => {
      const botQueue = threadId ? ctx.queue.botQueueState(threadId) : undefined;

      return botQueue?.paused
        ? {botQueuePaused: true, botQueuePauseReason: botQueue.reason}
        : {};
    })(),
  };

  if (!workspaceId || loadError) return info;

  try {
    const {label, contextWindow, threadContextLimit, effort, fast, sandbox} =
      ctx.runtime(workspaceId, threadId);

    return {
      ...info,
      modelLabel: label,
      contextWindow,
      threadContextLimit,
      // What it runs at: its own effort, unless its model doesn't offer that level.
      threadEffort: own?.effort ? effort : null,
      threadFast: own?.fast !== undefined ? fast : null,
      sandbox: sandbox.description,
    };
  } catch (err) {
    return {
      ...info,
      error: (err as Error).message,
      errorSource:
        err instanceof ProjectError
          ? 'workspace'
          : err instanceof CloudSetupError
            ? 'cloud'
            : 'settings',
    };
  }
}

/** The prices of the model a thread runs on, or of the default model when there's no thread yet. */
export function threadPricing(
  ctx: Pick<AppContext, 'settings' | 'store' | 'catalog'>,
  threadId: string | null,
): ModelPricing | null {
  const thread = threadId ? ctx.store.thread(threadId) : undefined;
  const model = ctx.settings.modelFor(thread?.modelId ?? null);
  const fast = model?.fastMode
    ? thread?.fast !== undefined
      ? thread.fast
      : Boolean(model.fast)
    : false;

  const cost = model && modelPrice(ctx.catalog, {...model, fast});

  return model && cost ? {modelName: model.name, ...cost} : null;
}

/**
 * The prices of a model by its id, e.g. "anthropic/claude-haiku-4-5": one the user added, or else straight from the
 * catalog, as the provider's small models that observational memory can run on needn't be added.
 */
export function modelPricing(
  ctx: Pick<AppContext, 'settings' | 'catalog'>,
  id: string,
): ModelPricing | null {
  const added = ctx.settings.model(id);

  if (added) {
    const cost = modelPrice(ctx.catalog, added);

    return cost ? {modelName: added.name, ...cost} : null;
  }

  const slash = id.indexOf('/');
  const listed = ctx.catalog[id.slice(0, slash)]?.models.find(
    m => m.id === id.slice(slash + 1),
  );

  return listed?.cost ? {modelName: listed.name, ...listed.cost} : null;
}
