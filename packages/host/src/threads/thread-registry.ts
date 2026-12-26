import {
  type Checkpoint,
  type DurableCandidate,
  type ExtraTools,
  estimateContextBreakdown,
  harnessSessionOptions,
  type Cards,
  Jobs,
  ScriptProcess,
  MEMORY_EVENT,
  type Middleware,
  modelView,
  requestPreamble,
  REVIEW_PROFILE,
  Session,
  type SessionOptions,
  type ThreadHistoryReader,
} from '@n8n-werk/core';
import {
  type Attachment,
  type CoreEvent,
  type McpUpdateCard,
  memoryMarks,
  type PermissionRule,
  rulesForProject,
  type TurnStatus,
} from '@n8n-werk/protocol';
import type {
  ThreadContext,
  ThreadStatus,
} from '@n8n-werk/protocol/host-api/types';

import {type ImageCodec, passthroughImages} from '../env';
import {editsIn, type PathEdits} from '../git/thread-commit';
import type {Runtime} from '../runtime';
import type {SettingsStore} from '../stores/settings-store';
import type {
  History,
  ThreadData,
  ThreadMeta,
  WorkspaceStore,
} from '../stores/workspace-store';
import {INITIAL_EVENT_TAIL} from '../views/workspace';
import {reviewerSession} from './agent-review';
import {attachmentReader, saveAttachment} from './attachments';
import {rewindThreadData} from './fork';
import {turnKey} from './thread-recovery';
import {changedTurnRuntime, lastTurnRuntime, turnRuntime} from './turn-runtime';

/**
 * The provider-measured context size and exact history position it covers when reopening a saved thread, or undefined
 * when the model changed, a resume happened after the last measurement, or no positioned measurement was recorded.
 */
export function lastMeasuredContextTokens(
  events: readonly CoreEvent[],
  history: readonly {role: string}[],
  currentModelId?: string,
): {tokens: number; messages: number} | undefined {
  if (history.length === 0) return undefined;

  if (
    currentModelId !== undefined &&
    lastTurnRuntime(events)?.model.id !== currentModelId
  ) {
    return undefined;
  }

  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;

    if (event.type === 'memory.updated' && event.phase === 'resumed') {
      return undefined;
    }

    if (event.type === 'turn.finished') {
      const m = event.measuredContext;

      if (m && m.tokens > 0 && m.messages > 0 && m.messages <= history.length) {
        return m;
      }

      return undefined;
    }
  }

  return undefined;
}

/** A thread that has been opened since launch. Its session is created lazily and dropped when settings change. */
/** How long a running turn's write lease stays valid before another host can take over after a crash. */
const LEASE_TTL_MS = 60_000;
/** How often a running turn renews its write lease. */
const LEASE_RENEW_MS = 20_000;

interface LiveThread {
  session: Session | null;
  /** The session's sandbox, shared with its subagents and pages; retargeted in place when the thread moves mid-turn. */
  sandbox?: Runtime['sandbox'];
  /** Loaded on demand when a turn starts or history is requested; null while only viewing the thread's events. */
  history: History | null;
  events: CoreEvent[];
  status: ThreadStatus;
  /** Cards (questions, approvals) the running turn is waiting on the user to answer, by request id. */
  asking: Set<string>;
  /** Rebuild the session after the current turn, because its sources or settings changed. */
  stale: boolean;
  /** The version of the thread's file this copy last read or wrote. */
  version: number;
  /** How many of `events` are on disk, in the thread's file or its journal. */
  saved: number;
  /** The size of its file when it was loaded, to keep the loaded threads within `LOADED_BYTES`. */
  bytes: number;
  /** Where the history stops being on disk, after a checkpoint couldn't be written; the next one covers from here. */
  unsavedFrom?: number;
  /** Serialized writes (journal appends and end-of-turn saves) for this thread so they never reorder. */
  writeQueue: Promise<void>;
  /** Set while a write is in flight so eviction waits for it to land. */
  writing: boolean;
  /** Storage has a turn this copy lacks, running elsewhere or cut off; saving this copy would delete it. */
  missesTurn?: boolean;
  /** The turns that started in this copy, by `turnKey`; one the user took back is no longer in `events`. */
  begun?: Set<string>;
  /** Just created empty on this host; avoids redundant DB reads before its first turn. */
  fresh?: boolean;
  /** Periodic lease-renewal timer while a turn is running. */
  leaseTimer?: ReturnType<typeof setInterval>;
  renewal?: Promise<void>;
  /** High-water mark for event sequence numbers after events were cut, so new events never reuse dropped seqs. */
  minNextSeq?: number;
  /** Keep a new turn from overtaking a transcript-only write. */
  updating?: Promise<void>;
  /** The thread's catch-up as it was before the running turn started, put back if that turn is withdrawn. */
  catchUpBefore?: ThreadMeta['catchUp'];
}

export interface ThreadRegistryDeps {
  settings: SettingsStore;
  ephemeral?: boolean;
  reviewProfile?: boolean;
  store: WorkspaceStore;
  runtime(
    projectId: string,
    threadId: string | null,
    skillDirs?: readonly string[],
    toolOutputFiles?: Set<string>,
  ): Runtime;
  globalSkillDirs?(threadId: string): Promise<string[]> | undefined;
  /** Downscales images tools return before they're stored with the thread; none by default. */
  images?: ImageCodec;
  /** Tools beyond the built-in ones: the project's skills, its MCP tools once its servers have started, and those that manage Rokura. */
  extraTools(
    projectId: string,
    threadId: string,
    /** The session's own sandbox, shared with its subagents and pages so a thread has one view of its folders. */
    sandbox?: Runtime['sandbox'],
    /** For showing them rather than running a turn: servers not connected yet aren't waited for. */
    opts?: {noWait?: boolean},
  ): Promise<ExtraTools>;
  /** Long-term memory: what the Observer is shown, and where the facts it finds worth keeping go. */
  longTerm?: {
    render(projectId: string, threadId: string): Promise<string>;
    durable(
      projectId: string,
      threadId: string,
      candidates: readonly DurableCandidate[],
    ): void;
    /** Optional sink for compact per-thread Observer summaries (e.g. `session_summary` rows in `org_events`). */
    sessionSummary?(
      projectId: string,
      threadId: string,
      title: string,
      observations: string,
    ): void;
  };
  /**
   * The owning bot's rules are read alongside app-wide rules. Its "always allow" answers stay with the bot.
   */
  ownRules?(
    projectId: string,
    threadId: string,
  ): {
    rules(): PermissionRule[];
    remember(rules: PermissionRule[]): void;
  } | null;
  /** Extra checks on the thread's tool calls, e.g. a bot's limits on its apps. */
  middleware?(projectId: string, threadId: string): Middleware[];
  /** Answers messages sent while the agent works at once, e.g. in a bot's chat; see `SessionOptions.quickReply`. */
  quickReply?(threadId: string): SessionOptions['quickReply'];
  /** How long cards wait in runs nobody watches, e.g. a bot's routine; see `SessionOptions.approvalTimeout`. */
  approvalTimeout?(threadId: string): SessionOptions['approvalTimeout'];
  onEvent(event: CoreEvent): void;
  /** Every event with the thread it belongs to, for background watchers such as memory watch. */
  onThreadEvent?(threadId: string, event: CoreEvent): void;
  /** A thread's turn finished by itself, just before the status change is reported. */
  onTurnFinished(threadId: string): void;
  /** The user stopped a turn; `withdrawn` when the agent hadn't done anything yet, so the turn is taken back. */
  onTurnStopped?(threadId: string, withdrawn: boolean): void;
  /** Something happened in a thread the user should look at outside a turn, e.g. a background command failed. */
  onAttention?(threadId: string): void;
  /** A thread's status changed, or it started a turn. */
  onStatusChanged(): void;
  /** A thread's transcript changed outside a turn, e.g. a backfilled context breakdown. */
  onThreadChanged(threadId: string): void;
  /** The user stopped a turn before the agent did anything, and it was taken back; `empty` when no turns are left. */
  onTurnWithdrawn(threadId: string, empty: boolean): void;
}

/** How many recently used threads stay loaded; older idle ones are dropped and reloaded from disk when needed. */
export const KEEP_LOADED = 16;

/** How much saved thread the recently used ones may add up to; a few very long threads count for many short ones. */
const LOADED_BYTES = 48 * 1024 * 1024;

/** The number for an event that no session of the thread gives one. */
const nextSeq = (t: LiveThread): number =>
  Math.max(t.events.at(-1)?.seq ?? -1, t.minNextSeq ?? -1) + 1;

/**
 * Owns the sessions of recently opened threads, and keeps their history and events saved: a running turn step by
 * step in its journal, so a crash or quit loses at most the step in progress, and the whole thread when the turn ends.
 */
export class ThreadRegistry {
  private readonly live = new Map<string, LiveThread>();
  /** Each thread's background commands; kept apart from `live`, since they outlast its sessions and its eviction. */
  private readonly jobs = new Map<string, Jobs>();
  /** Where each thread's scripts run, for as long as `jobs`: a script can be left running in the background too. */
  private readonly scripts = new Map<string, ScriptProcess>();
  /** Each thread's cards waiting for an answer: one that a background script shows can outlive its session too. */
  private readonly cards = new Map<string, Cards>();
  /** Like jobs, saved output grants survive session rebuilds and live-thread eviction. */
  private readonly outputFiles = new Map<string, Set<string>>();
  /** How each thread's most recent turn ended in this host run, so the UI knows whether a finish was positive or negative. */
  private readonly lastStatus = new Map<string, TurnStatus>();
  private quitting = false;
  private readonly edits = new Map<string, {key: string; edits: PathEdits[]}>();
  /** Host-scoped provider image limits learned during turns (never shared across tenants). */
  private readonly learnedLimits: NonNullable<SessionOptions['learnedLimits']> =
    new Map();

  constructor(private readonly deps: ThreadRegistryDeps) {}

  status(id: string): ThreadStatus {
    return this.live.get(id)?.status ?? 'idle';
  }

  /** How the thread's most recent turn ended in this host run, if one has finished. */
  lastTurnStatus(id: string): TurnStatus | undefined {
    return this.lastStatus.get(id);
  }

  /** Whether the thread's session is running a turn. */
  running(id: string): boolean {
    return this.live.get(id)?.session?.running ?? false;
  }

  /**
   * Whether an agent is working in any thread: a turn running and not waiting on the user. Never once the host is
   * shutting down, since the turns it stops don't report how they end.
   */
  working(): boolean {
    if (this.quitting) return false;

    for (const t of this.live.values()) if (t.status === 'running') return true;

    return false;
  }

  async events(id: string): Promise<CoreEvent[]> {
    return (await this.get(id)).events;
  }

  /**
   * Recovers a turn that was cut off, here or on another host, as the next one would replace it. For the holder of the
   * thread's lease.
   */
  async recoverTurn(id: string): Promise<void> {
    // A load that runs meanwhile could read the thread from before and the journal from after, and miss the turn.
    for (;;) {
      const load = this.loading.get(id) ?? this.tailLoading.get(id);
      if (!load) break;
      await load.catch(() => {});
    }

    const t = this.live.get(id);
    if (t?.fresh) return;
    // A journal of this copy's own turn is about to be replaced by a save, or that failed: the copy has more of it.
    const recovery = this.deps.store.recoverTurn(id, t?.begun);
    this.recovering.set(id, recovery);

    try {
      if (!(await recovery)) return;
      this.letGo(id, t);
      this.live.delete(id);
      this.releaseScripts();
      this.tailCache.delete(id);
    } finally {
      this.recovering.delete(id);
    }

    this.deps.onThreadChanged(id);
  }

  /**
   * Returns the last `limit` events (plus total count and omittedFinishedTurns) without loading the entire thread
   * history into memory when backed by Postgres/remote storage. Falls back to `events(id)` when the thread is
   * already in `live`, is currently loading, has a crash-recovery journal, or uses file storage.
   */
  async eventTail(
    id: string,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    omittedFinishedTurns: number;
  }> {
    // Fast path 1: already in live — return immediately (stale-while-revalidate in background for idle hits).
    const existing = this.live.get(id);

    if (existing && !existing.missesTurn) {
      this.live.delete(id);
      this.live.set(id, existing);

      if (!existing.fresh && !existing.session?.running && !existing.writing) {
        this.revalidateInBackground(id, existing.version);
      }

      return this.sliceEventTail(existing.events, limit);
    }

    // If a full load is already in flight, reuse it. A copy that misses a turn is replaced by one.
    if (existing || this.loading.has(id) || this.recovering.has(id)) {
      return this.sliceEventTail((await this.get(id)).events, limit);
    }

    // Fast path 2: bounded tailCache hit — return immediately and revalidate version in background.
    const cachedTail = this.tailCache.get(id);

    if (cachedTail && cachedTail.limit >= limit) {
      this.tailCache.delete(id);
      this.tailCache.set(id, cachedTail);
      this.revalidateInBackground(id, cachedTail.version);

      return {
        events: cachedTail.events,
        total: cachedTail.total,
        omittedFinishedTurns: cachedTail.omittedFinishedTurns,
      };
    }

    const inflight = this.tailLoading.get(id);
    if (inflight) return inflight;

    const load = (async () => {
      const tail = this.deps.store.loadThreadEventTail
        ? await this.deps.store.loadThreadEventTail(id, limit)
        : null;

      if (tail) {
        // Re-check live/loading after the storage await so a late prefetch never overwrites a running session or repopulates tailCache after get().
        const nowLive = this.live.get(id);

        if (nowLive) {
          return this.sliceEventTail(nowLive.events, limit);
        }

        if (!this.loading.has(id)) {
          // Small thread: we got every event, so populate `live` directly for instant warm hits & sends.
          if (tail.total <= limit && tail.version !== undefined) {
            const t: LiveThread = {
              session: null,
              history: null,
              events: tail.events,
              status: 'idle',
              asking: new Set(),
              stale: false,
              version: tail.version,
              saved: tail.events.length,
              bytes: tail.size ?? 0,
              writeQueue: Promise.resolve(),
              writing: false,
            };

            this.live.set(id, t);
            if (this.endLostJobs(id, t.events)) this.persist(id);
            void this.backfillContextBreakdown(id, t);
            this.evict(id);
          } else if (tail.version !== undefined) {
            // Reconcile any background jobs still marked running after a restart by promoting through get() so the fix persists.
            if (this.endLostJobs(id, tail.events)) {
              return this.sliceEventTail((await this.get(id)).events, limit);
            }

            this.tailCache.delete(id);
            this.tailCache.set(id, {
              events: tail.events,
              total: tail.total,
              omittedFinishedTurns: tail.omittedFinishedTurns,
              version: tail.version,
              limit,
            });

            while (this.tailCache.size > 32) {
              const oldest = this.tailCache.keys().next().value;
              if (oldest === undefined) break;
              this.tailCache.delete(oldest);
            }
          }
        }

        return {
          events: tail.events,
          total: tail.total,
          omittedFinishedTurns: tail.omittedFinishedTurns,
        };
      }

      return this.sliceEventTail((await this.get(id)).events, limit);
    })().finally(() => {
      this.tailLoading.delete(id);
    });

    this.tailLoading.set(id, load);

    return load;
  }

  private sliceEventTail(
    all: CoreEvent[],
    limit: number,
  ): {events: CoreEvent[]; total: number; omittedFinishedTurns: number} {
    if (all.length <= limit) {
      return {events: all, total: all.length, omittedFinishedTurns: 0};
    }

    let start = all.length - limit;

    while (start > 0 && all[start]!.type !== 'turn.started') {
      start--;
    }

    let omittedFinishedTurns = 0;

    for (let i = 0; i < start; i++) {
      if (all[i]!.type === 'turn.finished') omittedFinishedTurns++;
    }

    return {
      events: start > 0 ? all.slice(start) : all,
      total: all.length,
      omittedFinishedTurns,
    };
  }

  /**
   * Returns a page of events strictly before `beforeSeq`. Uses Postgres/remote indexed paging when the thread is not
   * already in `live` so paging earlier turns never forces a full 200k-event load.
   */
  async eventsBefore(
    id: string,
    beforeSeq: number,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    hasMore: boolean;
    earliestSeq: number | null;
    totalCount: number;
    omittedFinishedTurns: number;
  } | null> {
    if (this.live.has(id) || !this.deps.store.loadThreadEventsBefore)
      return null;
    const page = await this.deps.store.loadThreadEventsBefore(
      id,
      beforeSeq,
      limit,
    );

    if (!page) return null;

    const events = page.events;

    return {
      events,
      hasMore: page.hasMore,
      earliestSeq: events.length > 0 ? events[0]!.seq : null,
      totalCount: page.total,
      omittedFinishedTurns: page.omittedFinishedTurns,
    };
  }

  /**
   * The events after `seq`, for a client catching up. Held events are as streamed; saved ones had runs of deltas merged,
   * so a seq inside a merged run can't be resumed from, and the whole log is given instead.
   */
  async eventsSince(
    id: string,
    seq: number,
  ): Promise<{resumed: boolean; events: CoreEvent[]}> {
    const t = this.live.get(id);
    const events = t ? t.events : await this.deps.store.peekEvents(id);
    const at = events.findIndex(e => e.seq === seq);
    if (seq >= 0 && at < 0) return {resumed: false, events: [...events]};

    return {resumed: true, events: events.slice(at + 1)};
  }

  /**
   * A thread's events without opening it. A turn running here is ahead of the disk; otherwise the disk is at least as
   * new as what's held here, and may be newer: another copy of the app may have saved the thread or be running a turn
   * in it, which an open thread here wouldn't know until it reloads.
   */
  async peekEvents(id: string): Promise<readonly CoreEvent[]> {
    const t = this.live.get(id);
    if (t?.session?.running) return t.events;
    // Held and still the file's version: the copy here is the same (or ahead), so the file isn't read and parsed again.
    if (t && t.version === (await this.deps.store.threadVersion(id)))
      return t.events;

    return this.deps.store.peekEvents(id);
  }

  /** A thread's history without opening it, held here when it's current (as peekEvents), else read from its file. */
  /** Shared ACL-checked history reader for both direct read_history and script-mode mem.read_history. */
  threadHistoryReader(): ThreadHistoryReader {
    return {
      readTurn: async (otherId, turn) => {
        if (!this.deps.store.thread(otherId)) return null;

        try {
          return await this.deps.store.readTurnWindow(otherId, turn);
        } catch {
          return null;
        }
      },
      listTurns: async (otherId, offset, limit) => {
        if (!this.deps.store.thread(otherId)) return null;

        try {
          return await this.deps.store.listTurnSummaries(
            otherId,
            offset,
            limit,
          );
        } catch {
          return null;
        }
      },
      loadFull: async otherId => {
        if (!this.deps.store.thread(otherId)) return null;

        try {
          return await this.peekHistory(otherId);
        } catch {
          return null;
        }
      },
    };
  }

  async peekHistory(id: string): Promise<Readonly<History>> {
    const t = this.live.get(id);
    if (t?.session?.running) return t.session.history;

    if (t && t.version === (await this.deps.store.threadVersion(id))) {
      if (t.session) return t.session.history;
      if (t.history !== null) return t.history;
    }

    return this.deps.store.peekHistory(id);
  }

  /**
   * A thread's file edits, as peekEvents would give them. They're kept per version of the thread's files, so checking
   * which files threads share doesn't read every thread in the project again each time.
   */
  async peekEdits(id: string): Promise<PathEdits[]> {
    const running = this.runningEvents(id);
    // A running turn only adds events, and its edits change only when a call finishes, so where the last one finished
    // tells whether they can have changed. Not the count of events: every streamed token changes that.
    const key = running
      ? `running:${running.findLastIndex(e => e.type === 'tool.finished')}`
      : await this.deps.store.eventsVersion(id);

    const hit = this.edits.get(id);

    if (hit?.key === key) {
      this.edits.delete(id);
      this.edits.set(id, hit);

      return hit.edits;
    }

    const edits = editsIn(running ?? (await this.peekEvents(id)));
    this.edits.delete(id);
    this.edits.set(id, {key, edits});

    while (this.edits.size > 128) {
      const oldest = this.edits.keys().next().value;
      if (oldest === undefined) break;
      this.edits.delete(oldest);
    }

    return edits;
  }

  /** Changes whenever `peekEvents(id)` can return different events, including during a running turn. */
  async eventsVersion(id: string): Promise<string> {
    const running = this.runningEvents(id);
    const persisted = await this.deps.store.eventsVersion(id);

    return running ? `${persisted}:running:${running.length}` : persisted;
  }

  /** The events of a thread whose turn is running, which are ahead of its saved file; null otherwise. */
  runningEvents(id: string): readonly CoreEvent[] | null {
    const t = this.live.get(id);

    return t?.session?.running ? t.events : null;
  }

  /** The thread's conversation as it stands, including a running turn that hasn't been saved yet. */
  async data(id: string): Promise<ThreadData> {
    const t = await this.get(id);

    return {
      history: t.session
        ? [...t.session.history]
        : await this.ensureHistory(id, t),
      events: t.events,
    };
  }

  /**
   * Truncates a thread in place to its first `turns` finished turns (0 clears all turns so the first message can be
   * edited). Returns any attachments from the replaced turn so the caller can keep them when resending.
   */
  async rewind(
    threadId: string,
    turns: number,
  ): Promise<{attachments: Attachment[]}> {
    if (this.running(threadId))
      throw new Error('Wait for the agent to finish before editing.');

    const t = await this.get(threadId);
    while (t.updating) await t.updating;
    if (t.session?.running || t.status !== 'idle')
      throw new Error('Wait for the agent to finish before editing.');

    // Wait for any in-flight memory observation from a dropped turn so it doesn't land after we truncate.
    const observing = t.session?.memorySettled;
    if (observing) await observing;
    if (t.session?.running)
      throw new Error('Wait for the agent to finish before editing.');

    const turnStarts = t.events.filter(
      (e): e is Extract<CoreEvent, {type: 'turn.started'}> =>
        e.type === 'turn.started',
    );

    const target = turnStarts[turns];
    if (!target) throw new Error('That message was not found.');

    const history = t.session
      ? [...t.session.history]
      : await this.ensureHistory(threadId, t);

    const cut = rewindThreadData({events: t.events, history}, turns);
    const prevMaxSeq = t.events.at(-1)?.seq ?? -1;

    if (t.session) {
      t.session.dispose();
      t.session = null;
    }

    t.sandbox = undefined;
    t.stale = false;
    t.asking.clear();
    t.minNextSeq = Math.max(t.minNextSeq ?? -1, prevMaxSeq);
    t.events = cut.events;
    t.history = cut.history;
    t.saved = cut.events.length;
    t.unsavedFrom = undefined;
    this.lastStatus.delete(threadId);
    this.deps.store.updateThread(threadId, {
      catchUp: {
        turn: cut.events.findLast(e => e.type === 'turn.started')?.seq ?? -1,
      },
    });

    const write = t.writeQueue.then(async () => {
      await this.deps.store.saveThread(threadId, {
        history: cut.history,
        events: cut.events,
      });

      await this.deps.store.clearJournal(threadId);
      t.version = await this.deps.store.threadVersion(threadId);
      t.bytes = await this.deps.store.threadSize(threadId);
      t.saved = cut.events.length;
    });

    t.writing = true;
    const nextQueue = write
      .catch(() => {})
      .finally(() => {
        if (t.writeQueue === nextQueue) t.writing = false;
      });

    t.writeQueue = nextQueue;

    await write;
    this.deps.onThreadChanged(threadId);

    return {attachments: target.attachments ?? []};
  }

  /** The thread's session if already loaded in memory; null otherwise. */
  liveSession(threadId: string): Session | null {
    return this.live.get(threadId)?.session ?? null;
  }

  /** The thread's cached events if loaded in memory; empty otherwise (for synchronous callbacks). */
  cachedEvents(threadId: string): readonly CoreEvent[] {
    return this.live.get(threadId)?.events ?? [];
  }

  /** A passive notice, never a model message. Publish only once its key is durable. */
  async appendMcpUpdate(
    threadId: string,
    key: string,
    message: string,
    valid: () => boolean,
    card?: McpUpdateCard,
  ): Promise<boolean> {
    const {store} = this.deps;

    const ready = () => {
      const meta = store.thread(threadId);

      return (
        !this.quitting &&
        !!meta &&
        !meta.archivedAt &&
        (!meta.owner || meta.owner.hostId === store.hostId) &&
        !this.running(threadId) &&
        this.status(threadId) === 'idle' &&
        valid()
      );
    };

    if (!ready()) return false;
    const t = await this.get(threadId);
    if (t.missesTurn) return false;
    const write = t.writeQueue.then(async () => {
      const savedHistory = await this.ensureHistory(threadId, t);
      const owner = await store.threadLeaseOwner(threadId);
      if (
        (owner && owner !== store.hostId) ||
        this.live.get(threadId) !== t ||
        !ready()
      )
        return false;
      if (t.events.some(e => e.type === 'mcp.update' && e.key === key))
        return true;

      const history = t.session ? [...t.session.history] : savedHistory;

      const event: CoreEvent = {
        type: 'mcp.update',
        ...(card && {card}),
        sessionId: threadId,
        key,
        message,
        seq: t.session?.reserveEventSeq() ?? nextSeq(t),
      };

      const events = [...t.events, event];
      await store.saveThread(threadId, {history, events});
      if (!store.thread(threadId) || this.live.get(threadId) !== t)
        return false;
      t.events.splice(events.length - 1, 0, event);
      t.fresh = false;
      t.saved = Math.max(t.saved, events.length);

      if (valid() && !this.quitting) {
        this.deps.onEvent(event);
        this.deps.onAttention?.(threadId);
      }

      t.version = await store.threadVersion(threadId);
      t.bytes = await store.threadSize(threadId);

      return true;
    });

    t.writing = true;
    const next = write
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
        if (t.updating === next) t.updating = undefined;
      });

    t.updating = t.writeQueue = next;

    return write;
  }

  /** The thread's session, created with current settings if it has none. */
  async session(threadId: string): Promise<Session> {
    const t = await this.get(threadId);
    if (t.session && !t.updating) return t.session;
    const discovery = this.deps.globalSkillDirs?.(threadId);

    const skillDirs = discovery && (await discovery);
    while (t.updating || !t.history)
      await (t.updating ?? this.ensureHistory(threadId, t));
    const meta = this.deps.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    // Meanwhile the thread may have been dropped from memory, or another caller may have created the session. Nothing
    // is awaited from here on, so it gets only one.
    if (this.live.get(threadId) !== t) return this.session(threadId);
    if (t.session) return t.session;
    const files = this.outputFiles.get(threadId) ?? new Set<string>();
    this.outputFiles.set(threadId, files);
    const cards: Cards = this.cards.get(threadId) ?? new Map();
    this.cards.set(threadId, cards);
    const {
      model,
      modelId,
      providerOptions,
      modelHarness,
      sandbox,
      inputs,
      contextWindow,
      memoryModel,
      placement,
      effort,
    } = this.deps.runtime(meta.projectId, threadId, skillDirs, files);

    t.sandbox = sandbox;
    // A user can claim a bot's thread while an approval is pending.
    const ownRules = () => this.deps.ownRules?.(meta.projectId, threadId);
    const middleware = this.deps.middleware?.(meta.projectId, threadId);

    // The model, policy, limits, memory and tools every n8n Werk agent runs with, the same as the CLI's.
    const harness = harnessSessionOptions({
      model: {
        model,
        modelId,
        providerOptions,
        modelHarness,
        inputs,
        contextWindow,
      },
      // A bot's conversation keeps the policy it was given; other threads follow the app's.
      policy: meta.policy ?? this.deps.settings.policy,
      // A change in settings rebuilds the session (invalidateAll), so it applies from the next turn.
      limits: {
        maxSteps: this.deps.settings.maxSteps,
        maxImages: this.deps.settings.maxImages,
      },
      memory: memoryModel,
      learnedLimits: this.learnedLimits,
      loadTools: () => this.deps.extraTools(meta.projectId, threadId, sandbox),
    });

    const readOnlyEphemeral =
      Boolean(this.deps.ephemeral) &&
      (meta.policy ?? this.deps.settings.policy) === 'read-only';

    const history = [...t.history];
    const initialContextTokens = lastMeasuredContextTokens(
      t.events,
      history,
      harness.modelId,
    );

    const session: Session = new Session({
      ...harness,
      ...(this.deps.ephemeral && {ephemeral: true}),
      ...((readOnlyEphemeral || this.deps.reviewProfile) && {
        tools: reviewerSession.tools,
      }),
      ...(this.deps.reviewProfile && {reviewProfile: REVIEW_PROFILE}),
      id: threadId,
      ...(!this.deps.ephemeral && {workspaceKey: meta.projectId}),
      sandbox,
      jobs: this.jobsOf(threadId),
      scripts: this.scriptsOf(threadId),
      cards,
      current: () => this.session(threadId),
      readAttachment: attachmentReader(
        this.deps.store.attachmentsDir(threadId),
      ),
      // Kept out of the thread's attachment list: only the tool result refers to it.
      saveImage: async ({data, mediaType}) => {
        const saved = await saveAttachment(
          this.deps.store.attachmentsDir(threadId),
          {
            name: `tool-image.${mediaType.split('/')[1] ?? 'png'}`,
            mediaType,
            data: new Uint8Array(data),
          },
          this.deps.images ?? passthroughImages,
        );

        return {id: saved.id, mediaType: saved.mediaType};
      },
      ...(middleware?.length && {middleware}),
      quickReply: this.deps.quickReply?.(threadId),
      approvalTimeout: this.deps.approvalTimeout?.(threadId),
      permissions: {
        rules: () => [
          ...(ownRules()?.rules() ?? []),
          ...rulesForProject(this.deps.settings.rules, meta.projectId),
        ],
        // A folder outside the workspace is allowed for this project, not every project.
        remember: rules => {
          const own = ownRules();
          if (own) return own.remember(rules);
          this.deps.settings.addRules(
            rules.map(r =>
              r.match.kind === 'external'
                ? {...r, match: {...r.match, project: meta.projectId}}
                : r,
            ),
          );
        },
      },
      history,
      ...(initialContextTokens !== undefined && {initialContextTokens}),
      loadThreadHistory: this.threadHistoryReader(),
      firstSeq: nextSeq(t),
      // Read at each turn: the policy and other app-wide settings change without the session being rebuilt.
      runtime: () =>
        changedTurnRuntime(
          turnRuntime(
            this.deps.settings,
            {modelId, contextWindow, placement, effort},
            // Read fresh: the thread's own policy can change while its session lives (see applyPolicy).
            {
              policy: this.deps.store.thread(threadId)?.policy,
              network: meta.network,
            },
          ),
          this.live.get(threadId)?.events ?? [],
        ),
      onEvent: event => {
        const now = this.live.get(threadId);

        // The card of a script that this session left running closes after another one took its place.
        if (now && now.session !== session)
          event.seq = now.session?.reserveEventSeq() ?? nextSeq(now);
        this.onSessionEvent(threadId, event);
      },
      onCheckpoint: checkpoint => this.journal(threadId, checkpoint),
      memory: {
        ...(typeof harness.memory === 'object' && harness.memory),
        ...(this.deps.longTerm && {
          longTerm: () => this.deps.longTerm!.render(meta.projectId, threadId),
        }),
      },
      onMemory: event => {
        if (event.type === MEMORY_EVENT.failed)
          console.warn(`[memory] thread ${threadId}: save failed`, event);
        else console.info(`[memory] thread ${threadId}:`, event);

        if (event.type === MEMORY_EVENT.observed && event.durable.length)
          this.deps.longTerm?.durable(meta.projectId, threadId, event.durable);

        if (event.type === MEMORY_EVENT.observed && event.observations) {
          const title = this.deps.store.thread(threadId)?.title ?? meta.title;
          this.deps.longTerm?.sessionSummary?.(
            meta.projectId,
            threadId,
            title,
            event.observations,
          );
        }

        // An observation lands after its turn was saved; save it too, unless the next turn is running and will.
        if (
          event.type === MEMORY_EVENT.observed &&
          !this.quitting &&
          !this.live.get(threadId)?.session?.running
        ) {
          this.persist(threadId);
        }
      },
      // An agent review: the reviewer's role, no edit tools, nobody to ask, and no memory.
      ...(meta.reviewOf && reviewerSession),
    });

    t.session = session;

    return session;
  }

  /** What the model is sent in this thread: the current system prompt and tools, and the conversation so far. */
  async context(
    threadId: string,
  ): Promise<Omit<ThreadContext, 'pricing' | 'memoryPricing'>> {
    const t = await this.get(threadId);
    const meta = this.deps.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const extra = await this.deps.extraTools(
      meta.projectId,
      threadId,
      undefined,
      {noWait: true},
    );

    const preamble = requestPreamble(extra);
    const messages = t.session
      ? t.session.history
      : await this.ensureHistory(threadId, t);

    const usage: ThreadContext['usage'] = [];
    const memory: ThreadContext['memory'] = [];

    for (const e of t.events) {
      if (e.type === 'turn.started') {
        usage.push([]);
        memory.push([]);
      } else if (e.type === 'context.updated')
        usage.at(-1)?.push(e.step ?? null);
      else if (e.type === 'memory.updated' && e.step) {
        memory.at(-1)?.push({
          step: e.step,
          ...(e.model && {model: e.model}),
          reflected: e.reflected ?? false,
        });
      }
    }

    return {
      ...preamble,
      // Read-only from here on (sent over IPC or written to an export), so no deep copy of a long history.
      messages: [...messages] as ThreadContext['messages'],
      usage,
      memory,
      leads: leadsOf(messages),
    };
  }

  /** Rebuilds sessions with current settings, after their turn if one is running. */
  invalidateAll(projectId?: string): void {
    for (const [id, t] of this.live) {
      if (projectId && this.deps.store.thread(id)?.projectId !== projectId)
        continue;
      this.invalidateLive(t);
    }
  }

  /**
   * Hands live sessions the approval policy they should run under now, the thread's own or else the app's, so a change
   * applies from the agent's next action rather than its next turn. With an id, only that thread's.
   */
  applyPolicy(threadId?: string): void {
    for (const [id, t] of this.live) {
      if (!t.session || (threadId && id !== threadId)) continue;
      const meta = this.deps.store.thread(id);
      t.session.setPolicy(meta?.policy ?? this.deps.settings.policy);
    }
  }

  /**
   * Points a thread's live sandbox at other folders now, for a move in the middle of its turn; the session itself is
   * rebuilt after the turn as usual (invalidate). False when there's no live session or its sandbox can't move.
   */
  retarget(
    id: string,
    mounts: Parameters<NonNullable<Runtime['sandbox']['retarget']>>[0],
    opts?: {unrelated?: boolean},
  ): boolean {
    const t = this.live.get(id);
    if (!t?.session || !t.sandbox?.retarget) return false;
    t.sandbox.retarget(mounts, opts);

    return true;
  }

  /** Rebuilds one thread's session with current settings, after its turn if one is running. */
  invalidate(id: string): void {
    const t = this.live.get(id);
    if (t) this.invalidateLive(t);
  }

  /** How many background commands are running, in every thread: the app asks before quitting stops them. */
  runningJobs(): number {
    let n = 0;
    for (const jobs of this.jobs.values()) n += jobs.running().length;

    return n;
  }

  /** Stops the thread's turn, and refuses its cards: those of a background script are there without a turn too. */
  cancel(id: string): void {
    this.live.get(id)?.session?.cancel();
    this.refuseCards(id, 'Cancelled by user');
  }

  private refuseCards(id: string, note: string): void {
    const cards = this.cards.get(id);
    for (const answer of cards?.values() ?? []) answer({approved: false, note});
    cards?.clear();
  }

  /** Closes this copy of a thread, as a newer one is saved: the cards it shows aren't in that one, to be answered. */
  private letGo(id: string, t: LiveThread | undefined): void {
    if (!t) return;
    this.refuseCards(id, 'The thread was changed elsewhere');
    t.session?.dispose();
  }

  /** Stops a thread's background commands and scripts, e.g. when it's archived. */
  stopJobs(id: string): void {
    this.jobs.get(id)?.stopAll();
    this.scripts.get(id)?.stop();
  }

  discard(id: string): void {
    const busy = (this.live.get(id)?.status ?? 'idle') !== 'idle';
    this.stopJobs(id);
    this.jobs.delete(id);
    this.scripts.get(id)?.dispose();
    this.scripts.delete(id);
    this.cards.delete(id);
    this.outputFiles.delete(id);
    const session = this.live.get(id)?.session;
    session?.cancel();
    session?.dispose();
    this.live.delete(id);
    this.edits.delete(id);
    this.lastStatus.delete(id);
    // The end of its turn may come after it's gone, and is then ignored: say here that it went quiet.
    if (busy) this.deps.onStatusChanged();
  }

  /**
   * Saves running turns as interrupted rather than cancelled, so they can be continued next time; stops their commands.
   * Later events and checkpoints are ignored, so stopping doesn't record the turn as cancelled.
   */
  async shutdown(): Promise<void> {
    const running = [...this.live].filter(([, t]) => t.session?.running);
    for (const [, t] of running) t.session?.flushPendingCheckpoints();
    for (const [id] of running) this.journal(id);
    this.quitting = true;
    for (const [, t] of running) t.session?.cancel();
    for (const t of this.live.values()) t.session?.dispose();
    for (const [id, t] of this.live) this.stopLease(id, t);
    // They can't outlive the app; the next launch marks them as ended when it closed.
    for (const jobs of this.jobs.values()) jobs.stopAll();
    for (const scripts of this.scripts.values()) scripts.dispose();
    this.deps.store.flushAgentSaves();
    await Promise.all([...this.live.values()].map(t => t.writeQueue));
  }

  /** Waits for all queued journal and thread saves to finish. */
  async flush(threadId?: string): Promise<void> {
    if (threadId) return this.live.get(threadId)?.writeQueue;
    await Promise.all([...this.live.values()].map(t => t.writeQueue));
  }

  private scriptsOf(threadId: string): ScriptProcess {
    const scripts = this.scripts.get(threadId) ?? new ScriptProcess();
    this.scripts.set(threadId, scripts);

    return scripts;
  }

  /**
   * Ends the script processes of threads that left memory. One with a script left running in it goes at a later call,
   * once that is over.
   */
  private releaseScripts(): void {
    for (const [id, scripts] of this.scripts) {
      if (this.live.has(id) || scripts.running) continue;
      scripts.dispose();
      this.scripts.delete(id);
    }
  }

  private jobsOf(threadId: string): Jobs {
    let jobs = this.jobs.get(threadId);

    if (!jobs) {
      jobs = new Jobs();
      this.jobs.set(threadId, jobs);
    }

    return jobs;
  }

  /**
   * Background commands the thread's saved events show as running, that aren't running here: they ended when an earlier
   * run of the app closed or crashed. Each gets an ending event, so its row stops showing it as running, and the agent
   * is told at its next turn.
   */
  private endLostJobs(threadId: string, events: CoreEvent[]): boolean {
    const open = new Map<string, Extract<CoreEvent, {type: 'job.updated'}>>();

    let files = this.outputFiles.get(threadId);

    for (const e of events) {
      if (e.type !== 'job.updated') continue;

      if (e.logFile) {
        if (!files) {
          files = new Set<string>();
          this.outputFiles.set(threadId, files);
        }

        files.add(e.logFile);
      }

      if (e.state === 'running') open.set(e.jobId, e);
      else open.delete(e.jobId);
    }

    const jobs = this.jobsOf(threadId);
    let seq = (events.at(-1)?.seq ?? -1) + 1;
    let changed = false;

    for (const e of open.values()) {
      if (jobs.get(e.jobId)?.running) continue;
      jobs.markLost({id: e.jobId, command: e.command, logFile: e.logFile});
      events.push({
        ...e,
        seq: seq++,
        state: 'ended',
        waiting: false,
        endedAt: Date.now(),
      });

      changed = true;
    }

    return changed;
  }

  /** Seeds a brand-new empty thread into memory so activate + startTurn skip redundant empty DB reads. */
  seedEmpty(id: string): void {
    if (this.live.has(id)) return;
    this.live.set(id, {
      session: null,
      history: [],
      events: [],
      status: 'idle',
      asking: new Set(),
      stale: false,
      version: 0,
      saved: 0,
      bytes: 0,
      writeQueue: Promise.resolve(),
      writing: false,
      fresh: true,
    });

    this.evict(id);
  }

  /**
   * Seeds a freshly forked thread into memory and persists its files + log in the background on `writeQueue`, so
   * `activate` switches immediately without waiting on Postgres or file copies.
   */
  seedFork(
    id: string,
    data: ThreadData,
    persistFork: () => Promise<void>,
  ): void {
    const t: LiveThread = {
      session: null,
      history: [...data.history],
      events: [...data.events],
      status: 'idle',
      asking: new Set(),
      stale: false,
      version: 0,
      saved: 0,
      bytes: 0,
      writeQueue: Promise.resolve(),
      writing: true,
    };

    const next = t.writeQueue
      .then(async () => {
        if (this.live.get(id) !== t || !this.deps.store.thread(id)) return;
        await persistFork();

        if (this.live.get(id) !== t || !this.deps.store.thread(id)) {
          // If the fork was deleted while its background persist was in flight, clean up the orphaned rows/files.
          if (!this.deps.store.thread(id)) {
            await this.deps.store.deleteThread(id).catch(() => {});
          }

          return;
        }

        t.version = await this.deps.store.threadVersion(id);
        t.bytes = await this.deps.store.threadSize(id);
        t.saved = Math.max(t.saved, data.events.length);
      })
      .catch(err => {
        console.error(`Couldn't persist forked thread ${id}:`, err);
      })
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
      });

    t.writeQueue = next;
    this.tailCache.delete(id);
    this.live.set(id, t);
    this.evict(id);
  }

  /**
   * Checks in the background whether another host saved a newer version of `id`. If so, evicts our cached copy and
   * notifies the UI via `onThreadChanged` so the open view refreshes without blocking the initial switch.
   */
  private revalidateInBackground(id: string, cachedVersion: number): void {
    if (this.revalidating.has(id)) return;
    this.revalidating.add(id);

    void this.deps.store
      .threadVersion(id)
      .then(latest => {
        if (latest === cachedVersion) return;
        const tail = this.tailCache.get(id);
        if (tail && tail.version === cachedVersion) this.tailCache.delete(id);
        const live = this.live.get(id);

        if (
          live &&
          live.version === cachedVersion &&
          !live.session?.running &&
          !live.writing
        ) {
          this.letGo(id, live);
          this.live.delete(id);
          this.releaseScripts();
        }

        this.deps.onThreadChanged(id);
      })
      .catch(() => {})
      .finally(() => {
        this.revalidating.delete(id);
      });
  }

  /** Warms a thread's event tail into memory ahead of a click; a no-op if already loaded or any load is in flight. */
  prefetch(id: string): void {
    if (
      this.live.has(id) ||
      this.tailCache.has(id) ||
      this.loading.size > 0 ||
      this.tailLoading.size > 0
    )
      return;
    void this.eventTail(id, INITIAL_EVENT_TAIL).catch(() => {});
  }

  /** Bounded LRU of tail-only reads for huge idle threads so opening them avoids loading 100k+ events. */
  private readonly tailCache = new Map<
    string,
    {
      events: CoreEvent[];
      total: number;
      omittedFinishedTurns: number;
      version: number;
      limit: number;
    }
  >();

  /** Coalesces background version checks for stale-while-revalidate hits. */
  private readonly revalidating = new Set<string>();

  /** Concurrent tail loads of the same thread share one read. */
  private readonly tailLoading = new Map<
    string,
    Promise<{
      events: CoreEvent[];
      total: number;
      omittedFinishedTurns: number;
    }>
  >();

  /** Concurrent loads of the same thread share one read so two callers never race on recovery. */
  private readonly loading = new Map<string, Promise<LiveThread>>();

  /** Threads whose cut off turn is being recovered; loads wait for it. */
  private readonly recovering = new Map<string, Promise<boolean>>();

  /** The thread, reloaded if it is idle and another running copy of the app has saved it since. */
  private async get(id: string): Promise<LiveThread> {
    await this.recovering.get(id)?.catch(() => {});
    const existing = this.live.get(id);
    const staleVersion = existing?.version;

    if (existing) {
      const current =
        existing.fresh ||
        existing.session?.running ||
        existing.writing ||
        (!existing.missesTurn &&
          existing.version === (await this.deps.store.threadVersion(id)));

      // A recovery began or finished while the version was read.
      if (this.recovering.has(id) || this.live.get(id) !== existing)
        return this.get(id);

      if (current) {
        // Map order is recency order: move it to the end.
        this.live.delete(id);
        this.live.set(id, existing);

        return existing;
      }
    }

    const inflight = this.loading.get(id);
    if (inflight) return inflight;

    const load = (async (): Promise<LiveThread> => {
      const data = await this.deps.store.loadThreadEvents(id);

      const [version, bytes] =
        !data.recovered && data.version !== undefined && data.size !== undefined
          ? [data.version, data.size]
          : await Promise.all([
              this.deps.store.threadVersion(id),
              this.deps.store.threadSize(id),
            ]);

      const t: LiveThread = {
        session: null,
        history: data.history,
        events: data.events,
        status: 'idle',
        asking: new Set(),
        stale: false,
        // Loading may have recovered an interrupted turn and saved it, changing the file.
        version,
        saved: data.events.length,
        bytes,
        writeQueue: Promise.resolve(),
        writing: false,
        missesTurn: data.missesTurn,
      };

      const current = this.live.get(id);
      // What this host did with the thread while it was read is newer.
      if (
        current &&
        (current.version !== staleVersion ||
          current.session?.running ||
          current.writing)
      )
        return current;

      this.tailCache.delete(id);
      this.letGo(id, current);
      this.live.set(id, t);

      if (!t.missesTurn) {
        if (this.endLostJobs(id, t.events)) this.persist(id);
        void this.backfillContextBreakdown(id, t);
      }

      this.evict(id);

      return t;
    })().finally(() => {
      this.loading.delete(id);
    });

    this.loading.set(id, load);

    return load;
  }

  /**
   * Drops the least recently used threads beyond `KEEP_LOADED`, or beyond `LOADED_BYTES` together, keeping any that
   * are busy: running or waiting, not fully saved, or still writing a memory observation. Everything they hold is on
   * disk, so they reload as they were.
   */
  private evict(keep: string): void {
    let excess = this.live.size - KEEP_LOADED;
    let bytes = 0;
    for (const t of this.live.values()) bytes += t.bytes;

    for (const [id, t] of this.live) {
      if (excess <= 0 && bytes <= LOADED_BYTES) break;
      const busy =
        id === keep ||
        t.status !== 'idle' ||
        t.session?.running ||
        t.session?.memorySettled ||
        t.stale ||
        t.writing ||
        this.jobs.get(id)?.running().length ||
        this.scripts.get(id)?.running ||
        t.saved < t.events.length ||
        t.unsavedFrom !== undefined;

      if (busy) continue;
      t.session?.dispose();
      this.live.delete(id);
      const jobs = this.jobs.get(id);
      if (jobs && !jobs.hasPending()) this.jobs.delete(id);
      excess--;
      bytes -= t.bytes;
    }

    this.releaseScripts();
  }

  private onSessionEvent(threadId: string, event: CoreEvent): void {
    if (this.quitting) return;
    const t = this.live.get(threadId);
    if (!t) return;
    t.events.push(event);
    if (event.type === 'turn.started')
      (t.begun ??= new Set()).add(turnKey(event));
    this.deps.onEvent(event);
    this.deps.onThreadEvent?.(threadId, event);

    // A background command's output and endings arrive between turns too; they don't make the thread busy.
    if (
      (event.type === 'job.updated' || event.type === 'tool.output') &&
      !t.session?.running
    ) {
      if (event.type === 'job.updated' && event.state !== 'running') {
        this.persist(threadId);
        // A command that failed after its turn ended is news the user should see, like a finished turn.
        if (event.state === 'exited' && event.exitCode !== 0)
          this.deps.onAttention?.(threadId);
      }

      return;
    }

    if (event.type === 'approval.request') t.asking.add(event.requestId);
    else if (event.type === 'approval.resolved')
      t.asking.delete(event.requestId);
    // A script that goes on after the turn can still have a card open.
    else if (event.type === 'turn.finished')
      t.asking = new Set(this.cards.get(threadId)?.keys());

    // Still waiting while any card is open, whatever else the turn does meanwhile (a background command's output, a
    // parallel call finishing, a subagent working). With none open it's busy only during a turn: the card of a background
    // script can be answered after its turn ended.
    const status: ThreadStatus = t.asking.size
      ? 'waiting'
      : t.session?.running && event.type !== 'turn.finished'
        ? 'running'
        : 'idle';

    if (event.type === 'turn.started') {
      t.catchUpBefore = this.deps.store.thread(threadId)?.catchUp;
      this.deps.store.updateThread(threadId, {
        updatedAt: Date.now(),
        catchUp: {turn: event.seq},
        interrupted: false,
        failed: undefined,
      });

      this.startLease(threadId, t);
    }

    // Waiting for an answer can take a while; record now that the call hasn't run, in case the app stops meanwhile.
    if (event.type === 'approval.request') this.journal(threadId);

    if (event.type === 'turn.finished') {
      // A withdrawn turn leaves no trace: the session already took its message out of the history.
      if (event.withdrawn) {
        const start = t.events.findLastIndex(e => e.type === 'turn.started');
        t.events.length = Math.max(0, start);
        t.minNextSeq = event.seq;
        t.saved = Math.min(t.saved, t.events.length);
        // Its start replaced the last real turn's outcome, which catch-up should still show.
        this.deps.store.updateThread(threadId, {catchUp: t.catchUpBefore});
        if (event.status === 'context-full')
          this.lastStatus.set(threadId, 'context-full');
      } else {
        this.lastStatus.set(threadId, event.status);
      }

      if (
        event.status !== 'interrupted' &&
        this.deps.store.thread(threadId)?.interrupted
      ) {
        this.deps.store.updateThread(threadId, {interrupted: false});
      }

      this.persist(threadId);
      this.stopLease(threadId, t);
      if (t.stale) this.retire(t);
      // A cancelled turn was stopped by the user, so there's nothing new to tell them about.
      if (event.status !== 'cancelled') this.deps.onTurnFinished(threadId);
      else this.deps.onTurnStopped?.(threadId, event.withdrawn ?? false);

      if (event.withdrawn)
        this.deps.onTurnWithdrawn(threadId, t.events.length === 0);
    }

    // The memory works in the background after a turn; it doesn't make the thread busy.
    if (event.type === 'memory.updated') return;

    if (status !== t.status || event.type === 'turn.started') {
      t.status = status;
      this.deps.onStatusChanged();
    }
  }

  /** Loads `t.history` from storage the first time a viewed thread actually needs its model history. */
  private async ensureHistory(id: string, t: LiveThread): Promise<History> {
    if (t.history === null) {
      const saved = await this.deps.store.peekHistory(id);
      // Another caller may have read it first, and a turn have added to it.
      t.history ??= saved;
    }

    return t.history;
  }

  /** Saves the whole thread, which then holds everything the running turn's journal did. */
  private persist(threadId: string): void {
    const t = this.live.get(threadId);
    if (!t) return;

    if (t.updating) {
      void t.updating.then(() => {
        if (this.live.get(threadId) === t) this.persist(threadId);
      });

      return;
    }

    if (t.session) t.history = [...t.session.history];
    const eventsSnapshot = [...t.events];
    const historySnapshot = t.history !== null ? [...t.history] : null;

    const targetSaved = t.events.length;
    t.fresh = false;
    t.writing = true;
    const next = t.writeQueue
      .then(async () => {
        const history = historySnapshot ?? [
          ...(await this.ensureHistory(threadId, t)),
        ];

        await this.deps.store.saveThread(threadId, {
          history,
          events: eventsSnapshot,
        });

        await this.deps.store.clearJournal(threadId);
        t.version = await this.deps.store.threadVersion(threadId);
        t.bytes = await this.deps.store.threadSize(threadId);
        t.saved = Math.max(t.saved, targetSaved);
        t.unsavedFrom = undefined;
      })
      .catch(err => {
        console.error(`Couldn't save thread ${threadId}:`, err);
      })
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
      });

    t.writeQueue = next;
  }

  /** Adds the turn's progress since the last save to its journal: how the conversation moved on, and the new events. */
  private journal(threadId: string, checkpoint?: Checkpoint): void {
    if (this.quitting) return;
    const t = this.live.get(threadId);
    if (!t) return;
    const events = t.events.slice(t.saved);
    if (!checkpoint && events.length === 0) return;
    // After a failed write, cover the history from where the journal left off, so it can still be replayed in order.
    const from = t.unsavedFrom;

    if (checkpoint && from !== undefined && from < checkpoint.at && t.session) {
      checkpoint = {
        ...checkpoint,
        at: from,
        messages: t.session.history.slice(from),
      };
    }

    const targetSaved = t.events.length;
    // Optimistically advance `saved` so the next checkpoint doesn't duplicate these events while the write is in flight.
    const prevSaved = t.saved;
    t.saved = targetSaved;
    const entry = {
      ...(checkpoint ? {checkpoint} : {}),
      events,
    };

    t.writing = true;
    const next = t.writeQueue
      .then(async () => {
        await this.deps.store.appendJournal(threadId, entry);
        if (checkpoint) t.unsavedFrom = undefined;
      })
      .catch(err => {
        // The turn goes on; the next checkpoint tries again, and the thread is saved whole when the turn ends.
        t.saved = Math.min(t.saved, prevSaved);
        if (checkpoint)
          t.unsavedFrom = Math.min(
            t.unsavedFrom ?? checkpoint.at,
            checkpoint.at,
          );
        console.error(`Couldn't save thread ${threadId}'s progress:`, err);
      })
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
      });

    t.writeQueue = next;
  }

  private startLease(threadId: string, t: LiveThread): void {
    if (t.leaseTimer) clearInterval(t.leaseTimer);

    // Queue initial acquisition ahead of any journal writes so a journal row can't land before its lease exists.
    const acquire = async () => {
      await this.deps.store
        .acquireThreadLease(threadId, LEASE_TTL_MS)
        .catch(() => undefined);
    };

    t.writeQueue = t.writeQueue.then(acquire, acquire);

    t.leaseTimer = setInterval(() => {
      if (!t.renewal)
        t.renewal = acquire().finally(() => {
          t.renewal = undefined;
        });
    }, LEASE_RENEW_MS);

    t.leaseTimer.unref?.();
  }

  private stopLease(threadId: string, t: LiveThread): void {
    if (t.leaseTimer) {
      clearInterval(t.leaseTimer);
      t.leaseTimer = undefined;
    }

    // An in-flight heartbeat must not reacquire the lease after release.
    const renewal = t.renewal;

    const release = async () => {
      if (renewal) await renewal;
      await this.deps.store.releaseThreadLease(threadId).catch(() => undefined);
    };

    t.writeQueue = t.writeQueue.then(release, release);
  }

  private invalidateLive(t: LiveThread): void {
    if (!t.session) return;
    if (t.session.running) t.stale = true;
    else this.retire(t);
  }

  /** Drops a thread's session, keeping its history, so the next message starts one with current settings. */
  private retire(t: LiveThread): void {
    const session = t.session;
    // An observation still being written would land in the dropped session's history and be lost; wait for it.
    const observing = session?.memorySettled;

    if (session && observing) {
      t.stale = true;
      void observing.then(() => {
        if (t.session === session && t.stale && !session.running)
          this.retire(t);
      });

      return;
    }

    if (t.session) {
      t.history = [...t.session.history];
      t.session.dispose();
    }

    t.session = null;
    t.sandbox = undefined;
    t.stale = false;
  }

  /** Threads saved before breakdowns existed only know their context total; estimate the split so the panel can show it. */
  private async backfillContextBreakdown(
    threadId: string,
    t: LiveThread,
  ): Promise<void> {
    const last = t.events.findLast(e => e.type === 'context.updated');
    if (last?.type !== 'context.updated' || last.breakdown) return;
    if (!this.deps.store.thread(threadId)) return;
    last.breakdown = estimateContextBreakdown(
      await this.ensureHistory(threadId, t),
      last.contextTokens,
    );

    this.deps.onThreadChanged(threadId);
  }
}

/**
 * For each switch to observations, the message the model's view starts with from there: the observations, and mid-turn
 * the context and the turn's request, merged into one user message. Built by the session's own `modelView`, so the
 * context page shows exactly what was sent. Mid-turn, its wording changes once the next turn starts, so both are kept.
 */
function leadsOf(
  messages: Parameters<typeof modelView>[0],
): NonNullable<ThreadContext['leads']> {
  const leads: NonNullable<ThreadContext['leads']> = [];

  messages.forEach((m, i) => {
    const {resume} = memoryMarks(m);
    if (!resume) return;
    let next = -1;

    for (let j = i + 1; j < messages.length; j++)
      if (messages[j]?.role === 'user') {
        next = j;
        break;
      }

    const during = modelView(messages.slice(0, i + 1))[0];
    const after =
      next === -1 ? during : modelView(messages.slice(0, next + 1))[0];

    if (!during || !after) return;
    leads.push({from: resume.from, during, after} as NonNullable<
      ThreadContext['leads']
    >[number]);
  });

  return leads;
}
