import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import {
  type Checkpoint,
  type DurableCandidate,
  type ExtraTools,
  estimateContextBreakdown,
  harnessSessionOptions,
  Jobs,
  MEMORY_EVENT,
  type Middleware,
  modelView,
  type OpenTurn,
  requestPreamble,
  REVIEW_PROFILE,
  Session,
  type SessionOptions,
  type ThreadHistoryReader,
  type TurnOptions,
} from '@n8n-werk/core';
import {
  type Attachment,
  type CoreEvent,
  type McpUpdateCard,
  memoryMarks,
  type PermissionRule,
  rulesForWorkspace,
  type TurnStatus,
} from '@n8n-werk/protocol';
import type {
  ThreadContext,
  ThreadStatus,
  ToolCallDetail,
} from '@n8n-werk/protocol/host-api/types';

import type {EntryKind, LogEntry} from '../data/runs/log-entry';
import {gaveUp, isLive, pickupMs, type ThreadRun} from '../data/runs/run-rules';
import {type InboxItem, ThreadMovedError} from '../data/runs/thread-runs';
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
import {
  ARTIFACT_CALL_TOOLS,
  extractToolCallDetail,
  hasOmittedDetails,
  normalizeEventCallIds,
  projectEventsForView,
  trimTailToByteBudget,
} from '../stores/workspace/event-compaction';
import {INITIAL_EVENT_TAIL} from '../views/workspace';
import {reviewerSession} from './agent-review';
import {attachmentReader, saveAttachment} from './attachments';
import {rewindThreadData} from './fork';
import {
  controlOf,
  type ExpiredQuestion,
  expiredOf,
  messageOf,
} from './inbox-items';
import type {OutgoingMessage} from './message-queue';
import {RunKeeper, type RunTiming} from './run-keeper';
import {closeTurn} from './thread-recovery';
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

interface Handed {
  item: InboxItem;
  until: 'steered' | 'end' | {requestId: string};
  /** The transcript has the message; the conversation takes it in at the agent's next step. */
  shown?: true;
}

/** A thread that has been opened since launch. Its session is created lazily and dropped when settings change. */
interface LiveThread {
  session: Session | null;
  /** The session's sandbox, shared with its subagents and pages; retargeted in place when the thread moves mid-turn. */
  sandbox?: Runtime['sandbox'];
  /** Loaded on demand when a turn starts or history is requested; null while only viewing the thread's events. */
  history: History | null;
  events: CoreEvent[];
  status: ThreadStatus;
  /** Cards (questions, approvals) the thread is waiting on the user to answer, by request id. */
  asking: Set<string>;
  /** Subset of `asking` belonging to the turn itself (paused questions), cleared when that turn finishes. */
  turnQuestions: Set<string>;
  /** Originating session for each open approval, so answers still reach it if the thread's session is rebuilt. */
  approvalSessions: Map<string, Session>;
  /** Active background `run_script` handles keyed by stop callback; holds the lease and pins the thread while non-empty. */
  activeBgScripts: Map<() => void, {session: Session; seq: number}>;
  /** Currently waiting background script tokens per open shared folder approval card, cleared on leave or resolution. */
  approvalWaiters?: Map<string, Set<() => void>>;
  /** Synchronous handoff of the launching background script token into the immediately emitted `approval.request`. */
  askingBgStop?: () => void;
  /** Index into `events` of an uncommitted passive notice whose save is in flight; readers hide `events.slice(holdFrom)`. */
  holdFrom?: number;
  /** Set while `rewind()` stops discarded scripts so `onBgScript('end')` does not queue a release ahead of the rewind write. */
  rewinding?: boolean;
  /** Raw callIds for artifact tools (show_page, show_code_guide) whose previewKey depends on the original ID. */
  artifactCallIds?: Set<string>;
  /** Rebuild the session after the current turn, because its sources or settings changed. */
  stale: boolean;
  /** The version of the thread's file this copy last read or wrote. */
  version: number;
  /** How many of `events` are saved. */
  saved: number;
  /** The log's next entry when this copy last had all of it. */
  nextSeq: number;
  /** The turn the log stops in, until a session goes on with it. */
  open?: OpenTurn;
  openOptions?: TurnOptions;
  /** Shown at the end of a turn that was left for the user; it isn't in the log, as the turn may still go on. */
  shownEnd?: CoreEvent;
  /** Inbox items that were dealt with, for the next step saved. */
  took: LogEntry[];
  /** Inbox items the running turn has, each until what it leads to happens: they stay in the inbox until then. */
  handed: Handed[];
  /** Every inbox item handed over or taken during this run. */
  seen: Set<string>;
  /** Steps that can only be saved when somebody runs the thread again. */
  deferred: LogEntry[];
  /** The size of its file when it was loaded, to keep the loaded threads within `LOADED_BYTES`. */
  bytes: number;
  /** Why a step couldn't be saved; the turn stops before its next one. */
  unsaved?: unknown;
  /** Serialized writes for this thread so they never reorder. */
  writeQueue: Promise<void>;
  /** Number of queued/running writes on `writeQueue`; prevents releasing ownership ahead of a later queued write. */
  pendingWrites: number;
  /** Release deferred until the final queued write on `writeQueue` commits. */
  pendingRelease?: 'finish' | 'wait';
  /** Incremented on every committed rewind cut so pre-rewind event snapshots filter out discarded events. */
  rewindEpoch: number;
  /** Event sequence numbers discarded by `rewind()` or already persisted atomically in the rewind entry so queued pre-rewind snapshots never replay them after the cut. */
  discardedSeqs?: Set<number>;
  /** Sessions that opened a folder approval card on this thread; kept until their local folderCards drain so sealed saves stay discoverable after retirement. */
  folderCardSessions?: Set<Session>;
  /** Set while a write is in flight so eviction waits for it to land. */
  writing: boolean;
  /** Just created empty on this host; avoids redundant DB reads before its first turn. */
  fresh?: boolean;
  /** High-water mark for event sequence numbers after an in-place rewind so new events never reuse dropped seqs. */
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
  /** Where this host's threads run, `cloud` for a server's; the host itself by default. */
  place?: string;
  /** This process among those of the host. */
  process?: string;
  /** Something waits in the inbox of a thread that no turn is running in, for this host to go on with. */
  onWaiting?(threadId: string): void;
  /** The conversation took in the message with this id. */
  onTaken?(threadId: string, messageId: string): void;
  /** The turn stopped before it took these messages in: they go back to waiting for the user. */
  onUntaken?(
    threadId: string,
    messages: {id: string; message: OutgoingMessage}[],
  ): void | Promise<void>;
  timing?: Partial<RunTiming>;
  runtime(
    workspaceId: string,
    threadId: string | null,
    skillDirs?: readonly string[],
    toolOutputFiles?: Set<string>,
  ): Runtime;
  globalSkillDirs?(threadId: string): Promise<string[]> | undefined;
  /** Downscales images tools return before they're stored with the thread; none by default. */
  images?: ImageCodec;
  /** Tools beyond the built-in ones: the project's skills, its MCP tools once its servers have started, and those that manage Rokura. */
  extraTools(
    workspaceId: string,
    threadId: string,
    /** The session's own sandbox, shared with its subagents and pages so a thread has one view of its folders. */
    sandbox?: Runtime['sandbox'],
    /** For showing them rather than running a turn: servers not connected yet aren't waited for. */
    opts?: {noWait?: boolean},
  ): Promise<ExtraTools>;
  /** Long-term memory: what the Observer is shown, and where the facts it finds worth keeping go. */
  longTerm?: {
    render(workspaceId: string, threadId: string): Promise<string>;
    durable(
      workspaceId: string,
      threadId: string,
      candidates: readonly DurableCandidate[],
    ): void;
    /** Optional sink for compact per-thread Observer summaries (e.g. `session_summary` rows in `org_events`). */
    sessionSummary?(
      workspaceId: string,
      threadId: string,
      title: string,
      observations: string,
    ): void;
  };
  /**
   * The owning bot's rules are read alongside app-wide rules. Its "always allow" answers stay with the bot.
   */
  ownRules?(
    workspaceId: string,
    threadId: string,
  ): {
    rules(): PermissionRule[];
    remember(rules: PermissionRule[]): void;
  } | null;
  /** Extra checks on the thread's tool calls, e.g. a bot's limits on its apps. */
  middleware?(workspaceId: string, threadId: string): Middleware[];
  /** Answers messages sent while the agent works at once, e.g. in a bot's chat; see `SessionOptions.quickReply`. */
  quickReply?(threadId: string): SessionOptions['quickReply'];
  /** How long cards wait in runs nobody watches, e.g. a bot's routine; see `SessionOptions.approvalTimeout`. */
  approvalTimeout?(threadId: string): SessionOptions['approvalTimeout'];
  onEvent(event: CoreEvent): void;
  /** Every event with the thread it belongs to, for background watchers such as memory watch. */
  onThreadEvent?(threadId: string, event: CoreEvent): void;
  /** A thread's turn finished, just before the status change is reported. */
  onTurnFinished(threadId: string): void;
  /** A thread's turn was stopped after doing work (status 'cancelled', not withdrawn). */
  onTurnStopped?(threadId: string): void;
  /** A thread's turn was cancelled by Stop. Routed only to board stage-bot cleanup, not general finish observers. */
  onTurnCancelled?(threadId: string): void;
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

/**
 * Owns the sessions of recently opened threads, and appends what happens in them to their logs, a step at a time, so a
 * crash or quit loses at most the step in progress. What people send goes through each thread's inbox, wherever the
 * thread runs.
 */
export class ThreadRegistry {
  private readonly live = new Map<string, LiveThread>();
  /** Each thread's background commands; kept apart from `live`, since they outlast its sessions and its eviction. */
  private readonly jobs = new Map<string, Jobs>();
  /** Like jobs, saved output grants survive session rebuilds and live-thread eviction. */
  private readonly outputFiles = new Map<string, Set<string>>();
  /** How each thread's most recent turn ended in this host run, so the UI knows whether a finish was positive or negative. */
  private readonly lastStatus = new Map<string, TurnStatus>();
  private quitting = false;
  /** Whether turns that stopping the app cuts off go on by themselves at the next start. */
  private goesOn: boolean;
  private readonly edits = new Map<string, {key: string; edits: PathEdits[]}>();
  /** Host-scoped provider image limits learned during turns (never shared across tenants). */
  private readonly learnedLimits: NonNullable<SessionOptions['learnedLimits']> =
    new Map();

  /** The threads this host runs. */
  readonly runs: RunKeeper;
  /** Threads whose turn waits for an answer, loaded or not, wherever they run. */
  private readonly parked = new Set<string>();
  /** Questions that are skipped when nobody answers in time, by request. */
  private readonly expiries = new Map<string, NodeJS.Timeout>();
  /** Network access level each Session was created with, to close unsafe background approvals on downgrade. */
  private readonly sessionNetwork = new WeakMap<Session, string>();
  /** Immutable launch-time network access each Sandbox was created with, so job revocation never depends on emitter. */
  private readonly sandboxNetwork = new WeakMap<Runtime['sandbox'], string>();

  constructor(private readonly deps: ThreadRegistryDeps) {
    const {store} = deps;

    // Nobody quits a server: it stops to be replaced.
    this.goesOn = deps.place === 'cloud';
    this.runs = new RunKeeper({
      runs: store.runs,
      host: store.hostId,
      place: deps.place ?? store.hostId,
      ...(deps.process && {process: deps.process}),
      onLost: id => this.lose(id),
      onArrived: id => void this.receive(id),
      ...(deps.timing && {timing: deps.timing}),
    });
  }

  /**
   * Takes the thread to go on with it, leaving `item` in its inbox first. Gives what waits there, in order, or null when
   * there's nothing to do here: another device runs the thread and will take the item in itself.
   */
  async begin(threadId: string, item?: InboxItem): Promise<InboxItem[] | null> {
    // The end of the last turn is still being saved.
    await this.live.get(threadId)?.writeQueue;
    const had = this.runs.owner(threadId) !== undefined;
    const known = this.live.get(threadId);
    // Asked first: a new message gives the thread its tries back.
    const before = had ? null : await this.deps.store.runs.run(threadId);

    if (item) await this.runs.patiently(() => this.runs.put(threadId, item));
    if (!(await this.runs.take(threadId))) return null;

    try {
      const waiting = await this.deps.store.runs.inbox(threadId);
      if (had) return waiting;

      if (known && !(await this.current(threadId, known, before)))
        this.outdated(threadId, known);
      this.setParked(threadId, false);
      const t = await this.get(threadId);

      if (openTurn(t)) {
        const next = waiting.find(i => !i.held && messageOf(i));
        const other = next && messageOf(next)!.intent?.kind !== 'resume';

        // The user moved on from a turn they were shown as interrupted, so that's how it ended.
        if (other && this.left(before)) await this.closeOpenTurn(threadId, t);
        else {
          this.reopen(threadId, t);
          await this.dropHalfReply(threadId, t);
        }
      }

      // What ran in an earlier start of the app, or on another computer, doesn't run here.
      if (await this.jobsLost(threadId, t.events, () => this.nextSeq(t)))
        this.append(threadId, t, 'notice');

      return waiting;
    } catch (err) {
      if (!had) await this.abandon(threadId, item?.messageId);
      throw err;
    }
  }

  /** The turn to go on with in a thread this host runs, if its last one is still open. */
  openTurn(
    threadId: string,
  ): {turn: OpenTurn; options?: TurnOptions} | undefined {
    const t = this.live.get(threadId);
    const turn = t && openTurn(t);

    return turn && {turn, ...(t.openOptions && {options: t.openOptions})};
  }

  /** Marks what waits as dealt with, all of it or up to `next`, the message that starts a turn. */
  takeIn(
    threadId: string,
    waiting: readonly InboxItem[],
    next?: InboxItem,
  ): void {
    const t = this.live.get(threadId);
    if (!t) return;
    const end = next ? waiting.indexOf(next) : waiting.length;

    for (const item of waiting.slice(0, end))
      if (!item.held && !t.seen.has(item.messageId)) this.take(t, item);
    if (!next) return;
    t.openOptions = messageOf(next)?.firstTurn;
    this.take(t, next, t.openOptions);
    this.deps.onTaken?.(threadId, next.messageId);
  }

  /** Ends the thread's run, or reports that something still waits for it. */
  async settle(threadId: string): Promise<void> {
    const t = this.live.get(threadId);
    if (!t || !this.runs.owner(threadId)) return;

    t.pendingWrites++;
    const write = t.writeQueue.then(async () => {
      try {
        if (this.live.get(threadId) !== t || !this.runs.owner(threadId)) return;
        const open = openTurn(t);

        // Keep the owner lease while any live background script is running or awaiting approval (even if a newer
        // foreground turn parked) so no competing worker steals it. Still schedule foreground expiry timers when parked.
        if (hasLiveBgWork(t)) {
          const took = t.took.splice(0);
          const entries = [...t.deferred, ...took];

          if (entries.length > 0) {
            await this.runs.append(threadId, {entries});
            t.deferred = [];
          }

          if (open) this.expireLater(threadId, t, Date.now());

          return;
        }

        const effectiveRelease = this.deferOrRelease(
          t,
          open ? 'wait' : 'finish',
        );

        const took = t.took.splice(0);
        const step = {
          entries: [
            ...t.deferred,
            ...took,
            {kind: open ? ('question' as const) : ('end' as const)},
          ],
        };

        const seq = await this.runs.append(threadId, {
          ...step,
          ...(effectiveRelease && {release: effectiveRelease}),
        });

        if (seq === null && effectiveRelease) {
          t.took.unshift(...took);
          this.deps.onWaiting?.(threadId);

          return;
        }

        t.deferred = [];
        if (seq !== null && effectiveRelease)
          await this.released(threadId, t, seq);
      } finally {
        this.finishQueueStep(threadId, t);
      }
    });

    t.writing = true;
    const next = write
      .catch(() => {})
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
      });

    t.writeQueue = next;
    await write;
  }

  /** The thread was let go of, with everything here saved. */
  private async released(
    threadId: string,
    t: LiveThread,
    seq: number,
  ): Promise<void> {
    t.pendingRelease = undefined;
    t.nextSeq = seq;
    t.seen.clear();
    if (!t.session?.running)
      t.status = openTurn(t) || t.asking.size ? 'waiting' : 'idle';
    t.version = await this.deps.store.threadVersion(threadId);
    t.bytes = await this.deps.store.threadSize(threadId);
    this.setParked(threadId, openTurn(t) !== undefined);
    this.expireLater(threadId, t, Date.now());
  }

  /**
   * Another device saved the thread, or left something for it: a copy that isn't running here is loaded again, and a turn
   * that waits here goes on when that was its answer.
   */
  savedElsewhere(threadId: string): void {
    if (this.running(threadId) || this.runs.owner(threadId)) {
      void this.runs.check(threadId);

      return;
    }

    if (this.status(threadId) === 'waiting') this.deps.onWaiting?.(threadId);
    const t = this.live.get(threadId);
    if (t) this.revalidateInBackground(threadId, t.version, t.nextSeq);
    else this.tailCache.delete(threadId);
  }

  /** Lets the thread go after a turn couldn't start, taking back the message that was to start it. */
  async abandon(threadId: string, messageId?: string): Promise<void> {
    try {
      const owner = this.runs.owner(threadId);
      if (messageId)
        await this.deps.store.runs.withdraw(threadId, messageId, owner);
      if (!owner) return;
      const t = this.live.get(threadId);
      if (messageId && t)
        t.took = t.took.filter(e => e.messageId !== messageId);
      const waits = (await this.deps.store.runs.inbox(threadId)).some(
        i => !i.held,
      );

      const cutOff = t && openTurn(t) && t.asking.size === 0;
      if (t && !waits && !cutOff) return await this.settle(threadId);
      // What nobody just asked for is tried again later, a few times.
      const again = waits || !messageId || !t;
      await this.runs.quitOne(threadId, again ? 'again' : 'user');
      if (t) this.outdated(threadId, t);
      if (again) return;
      this.deps.store.updateThread(threadId, {interrupted: true});
      this.deps.onStatusChanged();
    } catch (err) {
      this.runs.drop(threadId);
      console.error(`Couldn't let go of thread ${threadId}:`, err);
    }
  }

  /** The session is done for now with the thread `owner` ran: its turn ended, or stopped at a question. */
  async ended(threadId: string, owner: string | undefined): Promise<void> {
    await this.live.get(threadId)?.writeQueue;
    if (!owner || this.quitting || this.runs.owner(threadId) !== owner) return;
    if (this.running(threadId)) return;
    await this.settle(threadId).catch(err =>
      console.error(`Couldn't end the run of thread ${threadId}:`, err),
    );
  }

  /** How the thread's last turn ended; undefined when it never ran one. */
  async lastEnded(threadId: string): Promise<TurnStatus | undefined> {
    const t = await this.get(threadId);
    if (openTurn(t)) return 'interrupted';
    const last = t.events.findLast(e => e.type === 'turn.finished');

    return last?.type === 'turn.finished' ? last.status : undefined;
  }

  /** Whether a turn is running, or stopped at a question: a new message isn't simply the next one. */
  busy(id: string): boolean {
    return this.running(id) || this.status(id) === 'waiting';
  }

  /**
   * Hands what waits in the inbox to the running turn, in order. When called with `waiting` from `begin` while no turn
   * is running (e.g. a background `run_script` card open after turn end), drains only matching answers and expirations
   * from that bounded prefix under the current run owner. An item leaves the inbox only with the step that saves what
   * it led to, so a crash before that loses nothing.
   */
  async receive(
    threadId: string,
    waiting?: readonly InboxItem[],
  ): Promise<void> {
    const t = this.live.get(threadId);

    if (!t?.session?.running) {
      if (t && this.runs.owner(threadId) && hasLiveBgAsking(t)) {
        const items = waiting ?? (await this.deps.store.runs.inbox(threadId));
        let answered = false;

        for (const item of items) {
          if (this.live.get(threadId) !== t || t.session?.running) break;
          if (item.held || t.seen.has(item.messageId)) continue;

          const control = controlOf(item);
          const expired = expiredOf(item);
          const requestId =
            control?.type === 'approval.respond'
              ? control.requestId
              : expired?.requestId;

          const needsForegroundResume =
            messageOf(item) !== undefined ||
            (openTurn(t) !== undefined &&
              (control?.type === 'session.cancel' ||
                (requestId !== undefined && t.turnQuestions.has(requestId))));

          // Preserve strict FIFO and hand foreground messages/answers/stops back to AppContext.begin() to resume.
          if (needsForegroundResume) {
            if (!waiting) this.deps.onWaiting?.(threadId);
            break;
          }

          const targetSession =
            requestId !== undefined
              ? (t.approvalSessions.get(requestId) ?? t.session)
              : null;

          if (
            requestId === undefined ||
            !t.asking.has(requestId) ||
            t.turnQuestions.has(requestId) ||
            !targetSession
          )
            continue;

          try {
            this.hand(t, targetSession, item);
            answered = true;
          } catch (err) {
            console.error(
              `Couldn't pass an answer to thread ${threadId}:`,
              err,
            );

            t.handed = t.handed.filter(h => h.item !== item);
            this.take(t, item);
          }
        }

        if (answered) await t.writeQueue;

        return;
      }

      if (waiting) return;
      if (t && (!t.writing || !this.runs.owner(threadId)))
        this.deps.onWaiting?.(threadId);

      return;
    }

    const {session} = t;

    for (const item of await this.deps.store.runs.inbox(threadId)) {
      if (this.live.get(threadId) !== t || !session.running) return;
      // What was sent after a stop isn't for the turn it stops.
      if (t.handed.some(h => h.until === 'end')) return;
      if (item.held || t.seen.has(item.messageId)) continue;

      try {
        this.hand(t, session, item);
      } catch (err) {
        console.error(`Couldn't pass a message to thread ${threadId}:`, err);
        t.handed = t.handed.filter(h => h.item !== item);
        this.take(t, item);
      }
    }
  }

  private hand(t: LiveThread, session: Session, item: InboxItem): void {
    const message = messageOf(item);
    const control = controlOf(item);
    const expired = expiredOf(item);
    const requestId =
      control?.type === 'approval.respond'
        ? control.requestId
        : expired?.requestId;

    const until =
      message && message.intent?.kind !== 'resume'
        ? 'steered'
        : control?.type === 'session.cancel'
          ? 'end'
          : requestId !== undefined && t.asking.has(requestId)
            ? {requestId}
            : undefined;

    // For a turn that has gone on since, such as a second answer to the same question.
    if (!until) return this.take(t, item);
    t.seen.add(item.messageId);
    t.handed.push({item, until});

    if (message)
      session.steer(message.text, message.attachments, message.intent);
    else if (expired) {
      const target = t.approvalSessions.get(expired.requestId) ?? session;
      target.expire(expired.requestId, expired.afterMs);
    } else if (control) {
      const target =
        control.type === 'approval.respond'
          ? (t.approvalSessions.get(control.requestId) ?? session)
          : session;

      void target.handle(control).catch(err => {
        console.error(`Couldn't pass an answer to a turn:`, err);
      });
    }
  }

  /** The item is dealt with: it leaves the inbox with the next step saved. */
  private take(t: LiveThread, item: InboxItem, options?: TurnOptions): void {
    t.seen.add(item.messageId);
    const control = controlOf(item);
    t.took.push({
      kind:
        control?.type === 'session.cancel'
          ? 'stop'
          : control?.type === 'approval.respond' || expiredOf(item)
            ? 'answer'
            : 'message',
      messageId: item.messageId,
      ...(options && {options}),
    });
  }

  /** What handed-over items led to happened. */
  private takeHanded(threadId: string, t: LiveThread, event: CoreEvent): void {
    if (event.type === 'turn.steered') {
      const next = t.handed.find(h => h.until === 'steered' && !h.shown);
      if (!next) return;
      next.shown = true;
      this.deps.onTaken?.(threadId, next.item.messageId);
    } else if (event.type === 'approval.resolved')
      this.takeWhere(
        t,
        h =>
          typeof h.until === 'object' && h.until.requestId === event.requestId,
      );
    else if (event.type === 'turn.finished') {
      t.openOptions = undefined;
      this.takeWhere(t, h => h.until !== 'steered' || h.shown === true);
    }
  }

  private takeWhere(t: LiveThread, match: (h: Handed) => boolean): void {
    const done = t.handed.filter(match);
    t.handed = t.handed.filter(h => !done.includes(h));
    for (const h of done) this.take(t, h.item);
  }

  /** The conversation moved on: the messages the turn no longer has waiting are part of it. */
  private takeSteered(t: LiveThread): void {
    const steered = t.handed.filter(h => h.until === 'steered');
    const joined = steered.slice(
      0,
      Math.max(0, steered.length - (t.session?.steersWaiting ?? 0)),
    );

    this.takeWhere(t, h => joined.includes(h));
  }

  /** Takes a message back from the running turn or its inbox; false once the conversation has it. */
  async unsteer(threadId: string, messageId: string): Promise<boolean> {
    const t = this.live.get(threadId);
    const steers =
      t?.handed.filter(h => h.until === 'steered' && !h.shown) ?? [];

    const at = steers.findIndex(h => h.item.messageId === messageId);

    if (at !== -1) {
      if (!t!.session?.unsteer(at)) return false;
      t!.handed = t!.handed.filter(h => h !== steers[at]);
    }

    const owner = this.runs.owner(threadId);
    const back = await this.deps.store.runs.withdraw(
      threadId,
      messageId,
      owner,
    );

    // It may be sent to this turn again.
    if (back) t?.seen.delete(messageId);

    return back;
  }

  /** Whether this copy is all there is of a thread this host just took; `before` is its run until then. */
  private async current(
    threadId: string,
    t: LiveThread,
    before: ThreadRun | null,
  ): Promise<boolean> {
    if (t.unsaved !== undefined) return false;
    if (openTurn(t) || t.asking.size > 0)
      return t.nextSeq === this.runs.nextSeq(threadId);

    return (
      (before === null || before.state === 'idle') &&
      t.version === (await this.deps.store.threadVersion(threadId))
    );
  }

  /** Whether a thread's open turn was left for the user, rather than being gone on with by itself. */
  private left(run: ThreadRun | null): boolean {
    const maxAge = pickupMs(this.deps.place ?? this.deps.store.hostId);

    // Without a run, or with one that knows of no turn, it's from an app from before logs.
    return !run || run.state === 'idle' || gaveUp(run, maxAge, Date.now());
  }

  /** The open turn goes on: it's no longer shown as interrupted. */
  private reopen(threadId: string, t: LiveThread): void {
    const {shownEnd} = t;

    if (shownEnd) {
      const at = t.events.indexOf(shownEnd);
      t.events.splice(at, 1);
      if (at < t.saved) t.saved--;
      t.shownEnd = undefined;
      // A client that was shown it mustn't take another event for it.
      t.minNextSeq = Math.max(t.minNextSeq ?? -1, shownEnd.seq);
      this.deps.onThreadChanged(threadId);
    }

    t.status = 'running';
    this.lastStatus.delete(threadId);
    this.deps.store.updateThread(threadId, {
      updatedAt: Date.now(),
      interrupted: undefined,
      failed: undefined,
    });

    this.deps.onStatusChanged();
  }

  /** The number for an event that is added at once: one that no event has had, also none that is no longer shown. */
  private nextSeq(t: LiveThread): number {
    const floor = Math.max(t.events.at(-1)?.seq ?? -1, t.minNextSeq ?? -1) + 1;
    const fromSession = t.session?.reserveEventSeq();
    const seq =
      fromSession !== undefined ? Math.max(fromSession, floor) : floor;

    t.minNextSeq = Math.max(t.minNextSeq ?? -1, seq);

    return seq;
  }

  /** A reply the app was closed in the middle of is asked for again, so what was shown of it goes. */
  private async dropHalfReply(threadId: string, t: LiveThread): Promise<void> {
    // Such as a background command that ended while the reply was being written.
    const beside = (e: CoreEvent) =>
      e.type === 'job.updated' || e.type === 'mcp.update';

    const whole =
      t.events.findLastIndex(e => e.type !== 'assistant.delta' && !beside(e)) +
      1;

    const half = t.events.slice(whole);
    if (!half.some(e => e.type === 'assistant.delta')) return;
    const history =
      t.session?.history ?? (await this.ensureHistory(threadId, t));

    if (history.at(-1)?.role === 'assistant') return;
    t.minNextSeq = Math.max(t.minNextSeq ?? -1, t.events.at(-1)!.seq);
    t.events.length = whole;
    t.saved = Math.min(t.saved, whole);
    const toSeq = t.events.at(-1)?.seq ?? -1;
    for (const e of half)
      if (beside(e)) t.events.push({...e, seq: this.nextSeq(t)});
    this.append(threadId, t, 'notice', {toSeq});
    this.deps.onThreadChanged(threadId);
  }

  /** Ends an open turn that nobody goes on with, as interrupted. */
  private async closeOpenTurn(threadId: string, t: LiveThread): Promise<void> {
    const {pending} = openTurn(t)!;
    const history = t.session
      ? [...t.session.history]
      : await this.ensureHistory(threadId, t);

    const events = t.events.filter(e => e !== t.shownEnd);
    const closed = closeTurn(
      {history: structuredClone(history), events},
      pending,
    );

    t.session?.dispose();
    t.session = null;
    t.open = t.openOptions = t.shownEnd = undefined;
    t.asking.clear();
    t.turnQuestions.clear();
    t.approvalSessions.clear();
    t.history = closed.history;
    t.events = closed.events;
    t.saved = Math.min(t.saved, events.length);
    this.append(threadId, t, 'end', {
      checkpoint: change(history, closed.history),
    });

    await t.writeQueue;
  }

  /** The turns left open, as storage has them: which wait for an answer, and which were left for the user. */
  async noteOpen(open: readonly {id: string; run: ThreadRun}[]): Promise<void> {
    const waiting = new Map(
      open.flatMap(({id, run}) => (run.state === 'waiting' ? [[id, run]] : [])),
    );

    for (const id of this.parked)
      if (!waiting.has(id) && !this.runs.owner(id)) {
        this.setParked(id, false);
        const t = this.live.get(id);
        if (t && !t.session?.running) this.outdated(id, t);
      }

    const place = this.deps.place ?? this.deps.store.hostId;

    for (const {id, run} of open) {
      const meta = this.deps.store.thread(id);
      if (!meta || this.runs.owner(id)) continue;
      this.setParked(id, run.state === 'waiting');
      if (run.place !== place) continue;

      if (run.state === 'waiting') {
        if (this.deps.approvalTimeout?.(id))
          this.expireLater(id, await this.get(id), run.lastAt);
      } else if (meta.interrupted === undefined && this.left(run)) {
        const loaded = await this.get(id);
        const inboxWaiting = (await this.deps.store.runs.inbox(id)).some(
          i => !i.held,
        );

        if (!openTurn(loaded) && !inboxWaiting) {
          // A closed-turn lease left past the pickup window (e.g. a dead background script approval):
          // `get()` reconciled any lost jobs/cards; finish the abandoned lease back to idle.
          await this.changeOpen(id, loaded, {kind: 'end'}, 'finish').catch(
            () => {},
          );
        } else {
          if (loaded.writing) await loaded.writeQueue;
          this.deps.store.updateThread(id, {interrupted: true});
          this.outdated(id, loaded);
          this.deps.onStatusChanged();
        }
      }
    }
  }

  private setParked(id: string, waiting: boolean): void {
    if (this.parked.has(id) === waiting) return;
    if (waiting) this.parked.add(id);
    else this.parked.delete(id);
    const t = this.live.get(id);
    if (t && !t.session?.running)
      t.status = waiting || t.asking.size ? 'waiting' : 'idle';
    this.deps.onStatusChanged();
  }

  /**
   * Nobody may be there to answer, such as in a bot's routine: after a while the question is answered as skipped, through
   * the inbox like any other answer.
   */
  private expireLater(threadId: string, t: LiveThread, since: number): void {
    const open = openTurn(t);
    const afterMs =
      open && this.deps.approvalTimeout?.(threadId)?.(open.intent);

    if (afterMs === undefined) return;

    for (const requestId of t.turnQuestions) {
      if (this.expiries.has(requestId)) continue;
      const expired: ExpiredQuestion = {requestId, afterMs};
      const timer = setTimeout(
        () => {
          this.expiries.delete(requestId);
          void this.runs
            .put(threadId, {
              messageId: `expired-${requestId}`,
              body: {expired},
              stops: true,
            })
            .then(put => put && this.deps.onWaiting?.(threadId))
            .catch(err => console.error("Couldn't skip a question:", err));
        },
        Math.max(0, since + afterMs - Date.now()),
      );

      timer.unref?.();
      this.expiries.set(requestId, timer);
    }
  }

  /** Another device has the thread now: this copy stops, says nothing more and is forgotten. */
  private lose(threadId: string): void {
    const t = this.live.get(threadId);
    this.tailCache.delete(threadId);
    if (!t) return;
    this.live.delete(threadId);
    this.lastStatus.delete(threadId);
    this.parked.delete(threadId);

    for (const requestId of t.asking) {
      const timer = this.expiries.get(requestId);
      if (timer) clearTimeout(timer);
      this.expiries.delete(requestId);
    }

    const sessions = new Set<Session>();

    for (const [stop, {session}] of Array.from(t.activeBgScripts)) {
      sessions.add(session);
      stop();
    }

    for (const s of sessions) s.stopBackgroundScripts();
    t.activeBgScripts.clear();
    t.approvalSessions.clear();
    t.session?.cancel();
    t.session?.dispose();
    if (t.status !== 'idle') this.deps.onStatusChanged();
    this.deps.onThreadChanged(threadId);
  }

  status(id: string): ThreadStatus {
    return (
      this.live.get(id)?.status ?? (this.parked.has(id) ? 'waiting' : 'idle')
    );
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

    if (existing) {
      this.live.delete(id);
      this.live.set(id, existing);

      if (!existing.fresh && !existing.session?.running && !existing.writing) {
        this.revalidateInBackground(id, existing.version, existing.nextSeq);
      }

      return this.sliceEventTail(existing.events, limit);
    }

    // If a full load is already in flight, reuse it.
    if (this.loading.has(id)) {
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
          // Complete thread with no trimmed turns and no omitted details: populate `live` directly for instant warm hits & sends.
          // Byte-trimmed or projected tails must stay in `tailCache` so `live` never overwrites full history on save.
          if (
            tail.total === tail.events.length &&
            tail.omittedFinishedTurns === 0 &&
            tail.version !== undefined &&
            !hasOmittedDetails(tail.events)
          ) {
            const t: LiveThread = {
              session: null,
              history: null,
              events: tail.events,
              status: 'idle',
              asking: new Set(),
              turnQuestions: new Set(),
              approvalSessions: new Map(),
              activeBgScripts: new Map(),
              stale: false,
              version: tail.version,
              saved: tail.events.length,
              ...unrun(),
              bytes: tail.size ?? 0,
              writeQueue: Promise.resolve(),
              pendingWrites: 0,
              rewindEpoch: 0,
              writing: false,
            };

            this.live.set(id, t);
            if (await this.jobsLost(id, t.events, () => this.nextSeq(t)))
              this.append(id, t, 'notice');
            void this.backfillContextBreakdown(id, t);
            this.evict(id);
          } else if (tail.version !== undefined) {
            // Reconcile any background jobs still marked running after a restart by promoting through get() so the fix persists.
            if (await this.jobsLost(id, tail.events)) {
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
    let start = 0;
    let omittedFinishedTurns = 0;

    if (all.length > limit) {
      start = all.length - limit;

      while (start > 0 && all[start]!.type !== 'turn.started') {
        start--;
      }

      for (let i = 0; i < start; i++) {
        if (all[i]!.type === 'turn.finished') omittedFinishedTurns++;
      }
    }

    const projected = projectEventsForView(start > 0 ? all.slice(start) : all);
    const trimmed = trimTailToByteBudget(projected);
    const hasEarlier = start > 0 || trimmed.events.length < projected.length;

    return {
      events: trimmed.events,
      total: hasEarlier
        ? Math.max(all.length, trimmed.events.length + 1)
        : trimmed.events.length,
      omittedFinishedTurns: omittedFinishedTurns + trimmed.omittedFinishedTurns,
    };
  }

  /** Loads full `input` / `output` / `scriptSteps` for a collapsed tool call whose details were omitted from the tail view. */
  async getToolCallDetail(
    id: string,
    seqs: readonly number[],
  ): Promise<ToolCallDetail | null> {
    if (seqs.length === 0) return null;
    const want = new Set(seqs);
    const existing = this.live.get(id);

    if (existing) {
      const matched = existing.events.filter(e => want.has(e.seq));

      return extractToolCallDetail(matched);
    }

    const rows = await this.deps.store.loadThreadEventsBySeqs(id, seqs);

    return extractToolCallDetail(rows);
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
    const events = t
      ? this.visibleEvents(t)
      : await this.deps.store.peekEvents(id);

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
    if (t?.session?.running) return this.visibleEvents(t);
    // Held and still the file's version: the copy here is the same (or ahead), so the file isn't read and parsed again.
    if (t && t.version === (await this.deps.store.threadVersion(id)))
      return this.visibleEvents(t);

    return this.deps.store.peekEvents(id);
  }

  /** A thread's history without opening it, held here when it's current (as peekEvents), else read from its file. */
  /** Shared ACL-checked history reader for `history.*` and `mem.read_history`. */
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

    return t?.session?.running ? this.visibleEvents(t) : null;
  }

  /** The thread's conversation as it stands, including a running turn that hasn't been saved yet. */
  async data(id: string): Promise<ThreadData> {
    const t = await this.get(id);

    return {
      history: t.session
        ? [...t.session.history]
        : await this.ensureHistory(id, t),
      events: [...this.visibleEvents(t)],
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
    if (t.session?.running || t.status !== 'idle' || t.asking.size > 0)
      throw new Error('Wait for the agent to finish before editing.');

    // Warm cold history before entering the serialized write queue; recheck idle/owner inside the queue with zero
    // async yields between the final check and the cut so a late approval cannot slip in and be cut.
    if (!t.session && t.history === null) await this.ensureHistory(threadId, t);

    let attachments: Attachment[] = [];
    t.pendingWrites++;
    const write = t.writeQueue.then(async () => {
      try {
        if (!t.session && t.history === null)
          await this.ensureHistory(threadId, t);
        if (this.live.get(threadId) !== t) throw new ThreadMovedError(threadId);
        if (t.session?.running || t.status !== 'idle' || t.asking.size > 0)
          throw new Error('Wait for the agent to finish before editing.');

        const turnStarts = t.events.filter(
          (e): e is Extract<CoreEvent, {type: 'turn.started'}> =>
            e.type === 'turn.started',
        );

        const target = turnStarts[turns];
        if (!target) throw new Error('That message was not found.');

        const history = t.session
          ? [...t.session.history]
          : [...(t.history ?? [])];

        const wasOpen = openTurn(t) !== undefined;
        const cut = rewindThreadData({events: t.events, history}, turns);
        const cutSeq = cut.events.at(-1)?.seq ?? -1;
        const prevMaxSeq = t.events.at(-1)?.seq ?? -1;

        // Stop only background scripts launched in discarded turns; keep earlier turns' scripts running without letting
        // synchronous stop callbacks queue a lease release ahead of the rewind write.
        t.rewinding = true;

        try {
          for (const [stop, info] of Array.from(t.activeBgScripts))
            if (info.seq > cutSeq) stop();
        } finally {
          t.rewinding = false;
        }

        if (t.session) {
          t.session.dispose();
          t.session = null;
        }

        t.sandbox = undefined;
        t.stale = false;
        t.open = t.openOptions = t.shownEnd = undefined;
        const keptRequests = new Set(
          cut.events
            .filter(
              (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
                e.type === 'approval.request',
            )
            .map(e => e.requestId),
        );

        for (const reqId of Array.from(t.asking)) {
          if (!keptRequests.has(reqId)) {
            t.asking.delete(reqId);
            t.approvalSessions.delete(reqId);
          }
        }

        t.turnQuestions.clear();
        t.minNextSeq = Math.max(t.minNextSeq ?? -1, prevMaxSeq);

        // Distinguish events belonging to retained earlier-turn script launches (by exact launch seq, never bare
        // provider callId) from events belonging to discarded turns.
        const keptRequestIds = new Set(
          cut.events
            .filter(
              (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
                e.type === 'approval.request',
            )
            .map(e => e.requestId),
        );

        const droppedEvents = t.events.slice(cut.events.length);

        const resolvedLaunchSeq = new Map<string, number | null>();

        for (const ev of droppedEvents) {
          if (
            ev.type === 'approval.resolved' &&
            ev.backgroundLaunchSeq !== undefined
          ) {
            resolvedLaunchSeq.set(ev.requestId, ev.backgroundLaunchSeq);
          }
        }

        // If a retained-prefix request was later resolved in droppedEvents solely for a discarded turn (or with no
        // background recipient at all, `null`), drop that later Allow and close the retained card cleanly so it does
        // not remain open as a dead approval.
        const resolvedInCut = new Set(
          cut.events
            .filter(
              (e): e is Extract<CoreEvent, {type: 'approval.resolved'}> =>
                e.type === 'approval.resolved',
            )
            .map(e => e.requestId),
        );

        const closedRetainedRequests: CoreEvent[] = [];
        let closingSeq = Math.max(t.minNextSeq ?? -1, prevMaxSeq);

        for (const reqId of Array.from(keptRequestIds)) {
          if (resolvedInCut.has(reqId) || !resolvedLaunchSeq.has(reqId))
            continue;
          const eff = resolvedLaunchSeq.get(reqId);

          if (eff === null || (typeof eff === 'number' && eff > cutSeq)) {
            keptRequestIds.delete(reqId);
            closedRetainedRequests.push({
              type: 'approval.resolved',
              sessionId: threadId,
              seq: ++closingSeq,
              requestId: reqId,
              approved: false,
              backgroundLaunchSeq: null,
            });
          }
        }

        if (closedRetainedRequests.length > 0) {
          t.minNextSeq = Math.max(t.minNextSeq ?? -1, closingSeq);
        }

        for (const ev of droppedEvents) {
          if (ev.type === 'approval.request') {
            const effectiveSeq = resolvedLaunchSeq.has(ev.requestId)
              ? resolvedLaunchSeq.get(ev.requestId)
              : ev.backgroundLaunchSeq;

            if (typeof effectiveSeq === 'number' && effectiveSeq <= cutSeq) {
              keptRequestIds.add(ev.requestId);
            }
          }
        }

        const discardedSeqs = (t.discardedSeqs ??= new Set());
        const retainedFromDropped: CoreEvent[] = [];

        for (const ev of droppedEvents) {
          const isRetained =
            (ev.type === 'approval.request' ||
              ev.type === 'approval.resolved') &&
            keptRequestIds.has(ev.requestId);

          if (isRetained) retainedFromDropped.push(ev);
          // Omit every pre-rewind dropped event from queued pre-rewind `append()` writes: discarded events must not
          // replay, and retained events are persisted atomically right here in the `rewind` LogEntry (ahead of any
          // closing rejections) so queued pre-rewind writes cannot replay them out of order while still committing
          // any inbox acknowledgement or release.
          discardedSeqs.add(ev.seq);
        }

        const retainedLateEvents = [
          ...retainedFromDropped,
          ...closedRetainedRequests,
        ];

        t.events = [...cut.events, ...retainedLateEvents];
        t.history = cut.history;
        t.saved = t.events.length;

        t.rewindEpoch++;
        this.lastStatus.delete(threadId);
        this.deps.store.updateThread(threadId, {
          catchUp: {
            turn:
              cut.events.findLast(e => e.type === 'turn.started')?.seq ?? -1,
          },
        });

        attachments = target.attachments ?? [];

        const entry: LogEntry = {
          kind: 'rewind',
          toSeq: cutSeq,
          checkpoint: change(history, cut.history),
          ...(retainedLateEvents.length > 0 && {events: retainedLateEvents}),
        };

        if (this.runs.owner(threadId)) {
          const step = {entries: [...t.deferred, entry]};
          const effectiveRelease = this.deferOrRelease(
            t,
            hasLiveBgWork(t) ? undefined : 'finish',
          );

          const seq = await this.runs.append(threadId, {
            ...step,
            ...(effectiveRelease && {release: effectiveRelease}),
          });

          if (seq === null && effectiveRelease) {
            await this.runs.append(threadId, step);
            t.deferred = [];
            this.deps.onWaiting?.(threadId);

            return;
          }

          t.deferred = [];
          if (seq !== null && effectiveRelease)
            await this.released(threadId, t, seq);

          return;
        }

        if (wasOpen) await this.changeOpen(threadId, t, entry);
        else await this.changeIdle(threadId, t, entry);
      } finally {
        this.finishQueueStep(threadId, t);
      }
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

    return {attachments};
  }

  /** The thread's session if already loaded in memory; null otherwise. */
  liveSession(threadId: string): Session | null {
    return this.live.get(threadId)?.session ?? null;
  }

  /** The thread's cached events if loaded in memory; empty otherwise (for synchronous callbacks). */
  cachedEvents(threadId: string): readonly CoreEvent[] {
    const t = this.live.get(threadId);

    return t ? this.visibleEvents(t) : [];
  }

  private visibleEvents(t: LiveThread): readonly CoreEvent[] {
    return t.holdFrom !== undefined ? t.events.slice(0, t.holdFrom) : t.events;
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
    t.pendingWrites++;
    const write = t.writeQueue.then(async () => {
      try {
        if (
          (await store.runsElsewhere(threadId)) ||
          this.live.get(threadId) !== t ||
          !ready()
        )
          return false;
        if (t.events.some(e => e.type === 'mcp.update' && e.key === key))
          return true;

        const prevMinSeq = t.minNextSeq;
        const event: CoreEvent = {
          type: 'mcp.update',
          ...(card && {card}),
          sessionId: threadId,
          key,
          message,
          seq: this.nextSeq(t),
        };

        const at = t.events.length;
        t.events.push(event);
        t.saved = t.events.length;
        t.minNextSeq = Math.max(t.minNextSeq ?? -1, event.seq);
        t.holdFrom = at;

        const publishFrom = (includeNotice: boolean) => {
          if (t.holdFrom === at) t.holdFrom = undefined;
          if (this.live.get(threadId) !== t || this.quitting) return;

          if (includeNotice && valid()) {
            this.deps.onEvent(event);
            this.deps.onAttention?.(threadId);
          }

          const restStart = includeNotice ? at + 1 : at;

          for (let i = restStart; i < t.events.length; i++) {
            const ev = t.events[i]!;
            this.deps.onEvent(ev);
            this.deps.onThreadEvent?.(threadId, ev);
          }

          if (t.events.length > restStart) this.deps.onStatusChanged();
        };

        try {
          const entry: LogEntry = {kind: 'notice', events: [event]};

          if (this.runs.owner(threadId)) {
            const effectiveRelease = this.deferOrRelease(t, undefined);
            const step = {entries: [...t.deferred, entry]};
            const seq = await this.runs.append(threadId, {
              ...step,
              ...(effectiveRelease && {release: effectiveRelease}),
            });

            if (seq === null && effectiveRelease) {
              await this.runs.append(threadId, step);
              this.deps.onWaiting?.(threadId);
            }

            t.deferred = [];
            if (seq !== null && effectiveRelease)
              await this.released(threadId, t, seq);
          } else {
            await this.changeIdle(threadId, t, entry);
          }
        } catch (err) {
          t.events.splice(at, 1);
          t.saved = Math.max(0, t.saved - 1);
          if (t.minNextSeq === event.seq) t.minNextSeq = prevMinSeq;
          publishFrom(false);
          if (!(err instanceof ThreadMovedError)) throw err;

          return false;
        }

        if (!store.thread(threadId) || this.live.get(threadId) !== t) {
          if (t.holdFrom === at) t.holdFrom = undefined;

          return false;
        }

        publishFrom(true);

        return true;
      } finally {
        this.finishQueueStep(threadId, t);
      }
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
    if (t.stale && t.session && !t.session.running) this.retire(t);
    if (t.session && !t.updating) return t.session;
    const discovery = this.deps.globalSkillDirs?.(threadId);

    const skillDirs = discovery && (await discovery);
    // Another caller may have created the session while discovery was reading the filesystem.
    while (t.updating) await t.updating;
    if (t.stale && t.session && !t.session.running) this.retire(t);
    if (t.session) return t.session;
    const meta = this.deps.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const files = this.outputFiles.get(threadId) ?? new Set<string>();
    const constructedNetwork =
      this.deps.store.thread(threadId)?.network ??
      this.deps.settings.network ??
      'full';

    this.outputFiles.set(threadId, files);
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
    } = this.deps.runtime(meta.workspaceId, threadId, skillDirs, files);

    t.sandbox = sandbox;
    // A user can claim a bot's thread while an approval is pending.
    const ownRules = () => this.deps.ownRules?.(meta.workspaceId, threadId);
    const middleware = this.deps.middleware?.(meta.workspaceId, threadId);

    // The model, policy, limits, memory and tools every Boxy agent runs with, the same as the CLI's.
    const harness = harnessSessionOptions({
      model: {
        model,
        modelId,
        providerOptions,
        modelHarness,
        inputs,
        contextWindow,
      },
      // Agent reviews always stay read-only; bots keep the policy they were given; other threads follow the app's.
      policy: meta.reviewOf
        ? 'read-only'
        : (meta.policy ?? this.deps.settings.policy),
      // A change in settings rebuilds the session (invalidateAll), so it applies from the next turn.
      limits: {
        maxSteps: this.deps.settings.maxSteps,
        maxImages: this.deps.settings.maxImages,
      },
      memory: memoryModel,
      learnedLimits: this.learnedLimits,
      loadTools: () =>
        this.deps.extraTools(meta.workspaceId, threadId, sandbox),
    });

    const history = [...(await this.ensureHistory(threadId, t))];
    const latestNetwork =
      this.deps.store.thread(threadId)?.network ??
      this.deps.settings.network ??
      'full';

    if (
      placement !== 'cloud' &&
      networkNarrowed(constructedNetwork, latestNetwork)
    ) {
      return this.session(threadId);
    }

    const initialContextTokens = lastMeasuredContextTokens(
      t.events,
      history,
      harness.modelId,
    );

    const created: Session = new Session({
      ...harness,
      ...(this.deps.ephemeral && {ephemeral: true}),
      ...(this.deps.reviewProfile && {reviewProfile: REVIEW_PROFILE}),
      id: threadId,
      ...(!this.deps.ephemeral && {workspaceKey: meta.workspaceId}),
      sandbox,
      jobs: this.jobsOf(threadId),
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
          ...rulesForWorkspace(this.deps.settings.rules, meta.workspaceId),
        ],
        // A folder outside the workspace is allowed for this workspace, not every workspace.
        remember: rules => {
          const own = ownRules();
          if (own) return own.remember(rules);
          this.deps.settings.addRules(
            rules.map(r =>
              r.match.kind === 'external'
                ? {...r, match: {...r.match, workspace: meta.workspaceId}}
                : r,
            ),
          );
        },
      },
      history,
      ...(t.open && {open: t.open}),
      pauses: true,
      takeIn: () => this.receive(threadId),
      ...(initialContextTokens !== undefined && {initialContextTokens}),
      loadThreadHistory: this.threadHistoryReader(),
      firstSeq: Math.max(t.events.at(-1)?.seq ?? -1, t.minNextSeq ?? -1) + 1,
      // Read at each turn: the policy and other app-wide settings change without the session being rebuilt.
      runtime: () =>
        changedTurnRuntime(
          turnRuntime(
            this.deps.settings,
            {modelId, contextWindow, placement, effort},
            // Read fresh: the thread's own policy can change while its session lives (see applyPolicy).
            {
              policy: meta.reviewOf
                ? 'read-only'
                : this.deps.store.thread(threadId)?.policy,
              network: meta.network,
            },
          ),
          this.live.get(threadId)?.events ?? [],
        ),
      onEvent: event => this.onSessionEvent(threadId, t, event, created),
      onBgScript: (state, stop) =>
        this.onBgScript(threadId, t, created, state, stop),
      onJoinApproval: requestId => this.onJoinApproval(threadId, t, requestId),
      waitForFolder: (directory, signal, noRemember) =>
        this.waitForOtherSessionFolder(
          t,
          created,
          directory,
          signal,
          noRemember,
        ),
      onFolderCardsChange: active => {
        if (active) {
          if (this.live.get(threadId) !== t) return;
          (t.folderCardSessions ??= new Set()).add(created);
        } else {
          t.folderCardSessions?.delete(created);
          if (t.folderCardSessions?.size === 0)
            t.folderCardSessions = undefined;
        }
      },
      onCheckpoint: checkpoint =>
        this.append(threadId, t, kindOf(checkpoint), {checkpoint}),
      saved: requestId => this.saved(threadId, t, requestId),
      memory: {
        ...(typeof harness.memory === 'object' && harness.memory),
        ...(this.deps.longTerm && {
          longTerm: () =>
            this.deps.longTerm!.render(meta.workspaceId, threadId),
        }),
      },
      onMemory: event => {
        if (this.live.get(threadId) !== t) return;
        if (event.type === MEMORY_EVENT.failed)
          console.warn(`[memory] thread ${threadId}: save failed`, event);
        else console.info(`[memory] thread ${threadId}:`, event);

        if (event.type === MEMORY_EVENT.observed && event.durable.length)
          this.deps.longTerm?.durable(
            meta.workspaceId,
            threadId,
            event.durable,
          );

        if (event.type === MEMORY_EVENT.observed && event.observations) {
          const title = this.deps.store.thread(threadId)?.title ?? meta.title;
          this.deps.longTerm?.sessionSummary?.(
            meta.workspaceId,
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
          this.append(threadId, t, 'summary');
        }
      },
      // An agent review: the reviewer's role, no edit tools, nobody to ask, and no memory.
      ...(meta.reviewOf && reviewerSession),
    });

    // Only local sandboxes enforce the local network mode; cloud sandboxes do not apply it.
    if (placement !== 'cloud') {
      this.sessionNetwork.set(created, constructedNetwork);
      this.sandboxNetwork.set(sandbox, constructedNetwork);
    }

    t.session = created;
    t.open = undefined;

    return t.session;
  }

  /** What the model is sent in this thread: the current system prompt and tools, and the conversation so far. */
  async context(
    threadId: string,
  ): Promise<Omit<ThreadContext, 'pricing' | 'memoryPricing'>> {
    const t = await this.get(threadId);
    const meta = this.deps.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const extra = await this.deps.extraTools(
      meta.workspaceId,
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
  invalidateAll(workspaceId?: string): void {
    for (const [id, t] of this.live) {
      if (
        workspaceId &&
        this.deps.store.thread(id)?.workspaceId !== workspaceId
      )
        continue;
      this.invalidateLive(id, t);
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
      t.session.setPolicy(
        meta?.reviewOf
          ? 'read-only'
          : (meta?.policy ?? this.deps.settings.policy),
      );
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
    if (t) this.invalidateLive(id, t);
  }

  /** How many background commands are running, in every thread: the app asks before quitting stops them. */
  runningJobs(): number {
    let n = 0;
    for (const jobs of this.jobs.values()) n += jobs.running().length;

    return n;
  }

  /** Stops a thread's background commands, e.g. when it's archived. */
  stopJobs(id: string): void {
    this.jobs.get(id)?.stopAll();

    const live = this.live.get(id);

    if (live) {
      const aborted = new Set<Session>();

      for (const [stop, {session}] of Array.from(live.activeBgScripts)) {
        aborted.add(session);
        stop();
      }

      for (const s of aborted) s.stopBackgroundScripts();

      if (live.session && aborted.has(live.session)) {
        if (live.session.running) live.stale = true;
        else this.retire(live);
      }
    }
  }

  discard(id: string): void {
    const busy = (this.live.get(id)?.status ?? 'idle') !== 'idle';
    this.stopJobs(id);
    this.jobs.delete(id);
    this.outputFiles.delete(id);
    this.live.get(id)?.session?.cancel();
    this.live.delete(id);
    this.tailCache.delete(id);
    this.runs.drop(id);
    this.parked.delete(id);
    this.edits.delete(id);
    this.lastStatus.delete(id);
    // The end of its turn may come after it's gone, and is then ignored: say here that it went quiet.
    if (busy) this.deps.onStatusChanged();
  }

  /** The app is about to stop for a restart, not because the user quit: its turns go on by themselves. */
  goOnAfterRestart(): void {
    this.goesOn = true;
  }

  /**
   * Leaves running turns open rather than cancelled, so they can go on, by themselves or when the user says so; stops
   * their commands. Later events and checkpoints are ignored, so stopping doesn't record the turn as cancelled.
   */
  async shutdown(): Promise<void> {
    const running = [...this.live].filter(([, t]) => t.session?.running);
    // A script's question goes with the app, and going on only asks it again: that uses up a try, so it ends.
    const asking = new Set(
      running.flatMap(([id, t]) => (t.asking.size > 0 ? [id] : [])),
    );

    for (const [, t] of running) t.session?.flushPendingCheckpoints();
    for (const [id, t] of running) this.append(id, t, 'reply');
    this.quitting = true;
    for (const timer of this.expiries.values()) clearTimeout(timer);
    for (const [, t] of running) t.session?.cancel();

    // Explicitly stop tracked background scripts across all live sessions (foreground cancel leaves them alive)
    // before stopping detached jobs and releasing ownership.
    for (const [, t] of this.live) {
      const sessions = new Set<Session>();
      if (t.session) sessions.add(t.session);
      for (const s of t.approvalSessions.values()) sessions.add(s);
      for (const info of t.activeBgScripts.values()) sessions.add(info.session);
      for (const stop of Array.from(t.activeBgScripts.keys())) stop();
      for (const s of sessions) s.stopBackgroundScripts();
    }

    // They can't outlive the app; the next launch marks them as ended when it closed.
    for (const jobs of this.jobs.values()) jobs.stopAll();
    this.deps.store.flushAgentSaves();
    await Promise.all([...this.live.values()].map(t => t.writeQueue));
    // A message whose turn hadn't started has nothing to show the user yet, so it's always sent at the next start.
    const cutOff = new Set(running.map(([id]) => id));
    await this.runs.quit(id => {
      if (!this.goesOn && cutOff.has(id)) return 'user';

      return asking.has(id) ? 'again' : 'goes-on';
    });
  }

  /** Waits for all queued saves to finish. */
  async flush(threadId?: string): Promise<void> {
    if (threadId) return this.live.get(threadId)?.writeQueue;
    await Promise.all([...this.live.values()].map(t => t.writeQueue));
  }

  private jobsOf(threadId: string): Jobs {
    let jobs = this.jobs.get(threadId);

    if (!jobs) {
      jobs = new Jobs();
      this.jobs.set(threadId, jobs);
    }

    return jobs;
  }

  /** Whether lost commands were ended in `events`. Another computer's aren't lost until its thread is taken over. */
  private async jobsLost(
    id: string,
    events: CoreEvent[],
    nextSeq = () => (events.at(-1)?.seq ?? -1) + 1,
  ): Promise<boolean> {
    if (!this.runs.owner(id)) {
      const place = this.deps.place ?? this.deps.store.hostId;
      const run = await this.deps.store.runs.run(id);
      if (run && (run.place !== place || isLive(run, Date.now()))) return false;
      if (await this.deps.store.runsElsewhere(id)) return false;
    }

    return this.endLostJobs(id, events, nextSeq);
  }

  /**
   * Background commands the thread's saved events show as running, that aren't running here: they ended when an earlier
   * run of the app closed or crashed. Each gets an ending event, so its row stops showing it as running, and the agent
   * is told at its next turn.
   */
  private endLostJobs(
    threadId: string,
    events: CoreEvent[],
    nextSeq: () => number,
  ): boolean {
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
    let changed = false;

    const lostCallIds = new Set<string>();

    for (const e of open.values()) {
      if (jobs.get(e.jobId)?.running) continue;
      jobs.markLost({id: e.jobId, command: e.command, logFile: e.logFile});
      if (e.callId) lostCallIds.add(e.callId);
      events.push({
        ...e,
        seq: nextSeq(),
        state: 'ended',
        waiting: false,
        endedAt: Date.now(),
      });

      changed = true;
    }

    // Close unresolved approval cards whose background script cannot survive a restart, while preserving
    // legitimate foreground questions of a newer open turn.
    const liveAsking = this.live.get(threadId)?.asking;
    const resolved = new Set<string>();

    for (const e of events) {
      if (e.type === 'approval.resolved') resolved.add(e.requestId);
    }

    const lastStart = events.findLastIndex(e => e.type === 'turn.started');
    const lastFinish = events.findLastIndex(e => e.type === 'turn.finished');
    const turnOpen = lastStart !== -1 && lastFinish < lastStart;

    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (
        e.type !== 'approval.request' ||
        resolved.has(e.requestId) ||
        liveAsking?.has(e.requestId)
      )
        continue;

      const belongsToLostOrClosed =
        !turnOpen ||
        i < lastStart ||
        e.background === true ||
        (e.callId !== undefined && lostCallIds.has(e.callId));

      if (!belongsToLostOrClosed) continue;

      resolved.add(e.requestId);
      events.push({
        type: 'approval.resolved',
        sessionId: threadId,
        seq: nextSeq(),
        requestId: e.requestId,
        approved: false,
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
      turnQuestions: new Set(),
      approvalSessions: new Map(),
      activeBgScripts: new Map(),
      stale: false,
      version: 0,
      saved: 0,
      ...unrun(),
      bytes: 0,
      writeQueue: Promise.resolve(),
      pendingWrites: 0,
      rewindEpoch: 0,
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
      turnQuestions: new Set(),
      approvalSessions: new Map(),
      activeBgScripts: new Map(),
      stale: false,
      version: 0,
      saved: 0,
      ...unrun(),
      bytes: 0,
      writeQueue: Promise.resolve(),
      pendingWrites: 0,
      rewindEpoch: 0,
      writing: true,
    };

    t.pendingWrites++;
    const next = t.writeQueue
      .then(async () => {
        try {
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
        } finally {
          this.finishQueueStep(id, t);
        }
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
  private revalidateInBackground(
    id: string,
    cachedVersion: number,
    cachedSeq?: number,
  ): void {
    if (this.revalidating.has(id)) return;
    this.revalidating.add(id);

    void Promise.all([
      this.deps.store.threadVersion(id),
      // A turn open elsewhere adds steps without the saved thread changing.
      cachedSeq === undefined ? null : this.deps.store.runs.run(id),
    ])
      .then(([latest, run]) => {
        const steps =
          run !== null && run.state !== 'idle' && run.nextSeq !== cachedSeq;

        if (latest === cachedVersion && !steps) return;
        const tail = this.tailCache.get(id);
        if (tail && tail.version === cachedVersion) this.tailCache.delete(id);
        const live = this.live.get(id);

        if (
          live &&
          live.version === cachedVersion &&
          !live.session?.running &&
          !this.runs.owner(id) &&
          !live.writing
        ) {
          live.session?.dispose();
          this.live.delete(id);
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

  /** The thread, reloaded if it is idle and another running copy of the app has saved it since. */
  private async get(id: string): Promise<LiveThread> {
    const existing = this.live.get(id);

    if (existing) {
      if (
        existing.session?.running ||
        existing.writing ||
        existing.fresh ||
        existing.version === (await this.deps.store.threadVersion(id))
      ) {
        // Map order is recency order: move it to the end.
        this.live.delete(id);
        this.live.set(id, existing);

        return existing;
      }
    }

    const inflight = this.loading.get(id);

    if (inflight) return inflight;

    const load = (async (): Promise<LiveThread> => {
      const data = await this.deps.store.openThread(id);
      const {events, history, open, options, run, version, size} = data;
      const mine = this.runs.owner(id) !== undefined;
      const left =
        open !== undefined &&
        !mine &&
        this.left(run) &&
        !(run && isLive(run, Date.now())) &&
        !(await this.deps.store.runsElsewhere(id));

      const shown = left ? closeTurn({history: [], events}, []).events : events;
      const waiting = !mine && run?.state === 'waiting';

      const t: LiveThread = {
        session: null,
        history,
        events: shown,
        status: waiting ? 'waiting' : 'idle',
        stale: false,
        version,
        saved: events.length,
        ...unrun(),
        nextSeq: run?.nextSeq ?? 0,
        asking: new Set(
          open?.asked.flatMap(a => (a.resolved ? [] : [a.requestId])),
        ),
        turnQuestions: new Set(
          open?.asked.flatMap(a => (a.resolved ? [] : [a.requestId])),
        ),
        approvalSessions: new Map(),
        activeBgScripts: new Map(),
        ...(open && {open}),
        ...(options && {openOptions: options}),
        ...(left && {shownEnd: shown.at(-1)!}),
        bytes: size,
        writeQueue: Promise.resolve(),
        pendingWrites: 0,
        rewindEpoch: 0,
        writing: false,
      };

      if (waiting) this.parked.add(id);
      else this.parked.delete(id);
      this.tailCache.delete(id);
      this.live.set(id, t);
      const shownEnd = t.shownEnd;
      if (shownEnd) t.events.pop();
      const lost = await this.jobsLost(id, t.events, () => this.nextSeq(t));

      if (shownEnd) {
        const displayEnd = lost
          ? {...shownEnd, seq: this.nextSeq(t)}
          : shownEnd;

        t.shownEnd = displayEnd;
        t.events.push(displayEnd);
      }

      if (lost) this.append(id, t, 'notice');
      void this.backfillContextBreakdown(id, t);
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
        this.runs.owner(id) !== undefined ||
        t.status !== 'idle' ||
        t.session?.running ||
        t.session?.memorySettled ||
        t.stale ||
        t.writing ||
        this.jobs.get(id)?.running().length ||
        t.activeBgScripts.size > 0 ||
        t.saved < t.events.length - (t.shownEnd ? 1 : 0);

      if (busy) continue;
      t.session?.dispose();
      this.live.delete(id);
      const jobs = this.jobs.get(id);
      if (jobs && !jobs.hasPending()) this.jobs.delete(id);
      excess--;
      bytes -= t.bytes;
    }
  }

  private onBgScript(
    threadId: string,
    t: LiveThread,
    session: Session,
    state: 'start' | 'end' | 'ask' | 'askEnd',
    stop: () => void,
  ): void {
    if (this.quitting || this.live.get(threadId) !== t) return;

    if (state === 'ask') {
      t.askingBgStop = stop;

      return;
    }

    if (state === 'askEnd') {
      if (t.askingBgStop === stop) t.askingBgStop = undefined;

      return;
    }

    if (state === 'start') {
      t.pendingRelease = undefined;
      t.activeBgScripts.set(stop, {session, seq: t.events.at(-1)?.seq ?? -1});

      return;
    }

    if (!t.activeBgScripts.delete(stop)) return;

    if (
      !t.rewinding &&
      !t.session?.running &&
      !hasLiveBgWork(t) &&
      this.runs.owner(threadId)
    ) {
      const parked = openTurn(t) !== undefined;
      this.append(
        threadId,
        t,
        parked ? 'question' : 'end',
        {},
        parked ? 'wait' : 'finish',
      );
    }
  }

  private waitForOtherSessionFolder(
    t: LiveThread,
    caller: Session,
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
  ): Promise<{summary: string; reason: string} | null> | null {
    const others = new Set<Session>();
    if (t.session && t.session !== caller) others.add(t.session);
    for (const s of t.approvalSessions.values())
      if (s !== caller) others.add(s);
    for (const info of t.activeBgScripts.values())
      if (info.session !== caller) others.add(info.session);

    if (t.folderCardSessions) {
      for (const s of t.folderCardSessions) {
        if (!s.hasActiveFolderCards()) t.folderCardSessions.delete(s);
        else if (s !== caller) others.add(s);
      }
    }

    for (const other of others) {
      const wait = other.waitForFolderLocal(
        directory,
        signal,
        noRemember,
        true,
      );

      if (wait) {
        return wait.then(refused => {
          if (refused) return refused;

          return this.waitForOtherSessionFolder(
            t,
            caller,
            directory,
            signal,
            noRemember,
          );
        });
      }
    }

    return null;
  }

  private onJoinApproval(
    threadId: string,
    t: LiveThread,
    requestId: string,
  ): (() => void) | undefined {
    if (this.quitting || this.live.get(threadId) !== t) return undefined;
    const bgStop = t.askingBgStop;
    if (!bgStop || !t.activeBgScripts.has(bgStop)) return undefined;

    const waiters = (t.approvalWaiters ??= new Map());
    let set = waiters.get(requestId);

    if (!set) {
      set = new Set();
      waiters.set(requestId, set);
    }

    set.add(bgStop);

    return () => {
      // Keep the empty set in `approvalWaiters` until `approval.resolved` so resolution records `null`
      // (explicitly no remaining background recipient) instead of falling back to `approval.request`.
      t.approvalWaiters?.get(requestId)?.delete(bgStop);
    };
  }

  private onSessionEvent(
    threadId: string,
    t: LiveThread,
    rawEvent: CoreEvent,
    session: Session | null = t.session,
  ): void {
    if (this.quitting || this.live.get(threadId) !== t || t.rewinding) return;

    if (
      rawEvent.type === 'tool.started' &&
      ARTIFACT_CALL_TOOLS.has(rawEvent.tool) &&
      typeof rawEvent.callId === 'string'
    ) {
      (t.artifactCallIds ??= new Set()).add(rawEvent.callId);
    }

    const normalized = normalizeEventCallIds(rawEvent, t.artifactCallIds);

    // Keep one strictly monotonic thread-level sequence across session rebuilds so interleaved events from an older
    // background script and a newer replacement session never collide or get dropped on log fold.
    const prevSeq = Math.max(t.events.at(-1)?.seq ?? -1, t.minNextSeq ?? -1);
    const seqAdjusted =
      normalized.seq <= prevSeq
        ? {...normalized, seq: prevSeq + 1}
        : normalized;

    const bgStop =
      seqAdjusted.type === 'approval.request' ? t.askingBgStop : undefined;

    const bgInfo = bgStop ? t.activeBgScripts.get(bgStop) : undefined;

    const isBgApproval =
      seqAdjusted.type === 'approval.request' &&
      (bgInfo !== undefined ||
        (!session?.asks(seqAdjusted.requestId) && !t.session?.running));

    let resolvedLaunchSeq: number | null | undefined;

    if (seqAdjusted.type === 'approval.resolved') {
      const waiters = t.approvalWaiters?.get(seqAdjusted.requestId);
      t.approvalWaiters?.delete(seqAdjusted.requestId);

      if (waiters !== undefined) {
        resolvedLaunchSeq = null;

        for (const stop of waiters) {
          const info = t.activeBgScripts.get(stop);

          if (info !== undefined) {
            resolvedLaunchSeq =
              resolvedLaunchSeq === null
                ? info.seq
                : Math.min(resolvedLaunchSeq, info.seq);
          }
        }
      }
    }

    let retainedApprovals: string[] | undefined;

    if (seqAdjusted.type === 'turn.finished' && t.approvalWaiters?.size) {
      const retained: string[] = [];

      for (const [reqId, waiters] of t.approvalWaiters) {
        if (!t.asking.has(reqId)) continue;

        for (const stop of waiters) {
          if (t.activeBgScripts.has(stop)) {
            retained.push(reqId);
            break;
          }
        }
      }

      if (retained.length > 0) retainedApprovals = retained;
    }

    const event: CoreEvent =
      isBgApproval && seqAdjusted.type === 'approval.request'
        ? {
            ...seqAdjusted,
            background: true,
            ...(bgInfo && {backgroundLaunchSeq: bgInfo.seq}),
          }
        : seqAdjusted.type === 'approval.resolved' &&
            resolvedLaunchSeq !== undefined
          ? {
              ...seqAdjusted,
              backgroundLaunchSeq: resolvedLaunchSeq,
            }
          : seqAdjusted.type === 'turn.finished' && retainedApprovals
            ? {
                ...seqAdjusted,
                retainedApprovals,
              }
            : seqAdjusted;

    t.minNextSeq = Math.max(t.minNextSeq ?? -1, event.seq);

    t.events.push(event);

    if (t.holdFrom === undefined) {
      this.deps.onEvent(event);
      this.deps.onThreadEvent?.(threadId, event);
    }

    if (event.type === 'job.updated' && event.state === 'running') {
      const job = this.jobs.get(threadId)?.get(event.jobId);
      const launched = job ? this.sandboxNetwork.get(job.sandbox) : undefined;
      const currentNetwork =
        this.deps.store.thread(threadId)?.network ??
        this.deps.settings.network ??
        'full';

      if (launched !== undefined && networkNarrowed(launched, currentNetwork))
        job?.stop();
    }

    // A background command's output and endings arrive between turns too; they don't make the thread busy.
    if (
      (event.type === 'job.updated' || event.type === 'tool.output') &&
      !t.session?.running
    ) {
      if (event.type === 'job.updated' && event.state !== 'running') {
        this.append(threadId, t, 'notice');
        // A command that failed after its turn ended is news the user should see, like a finished turn.
        if (event.state === 'exited' && event.exitCode !== 0)
          this.deps.onAttention?.(threadId);
      }

      return;
    }

    this.takeHanded(threadId, t, event);

    if (event.type === 'approval.request') {
      t.asking.add(event.requestId);
      if (session) t.approvalSessions.set(event.requestId, session);
      if (session?.asks(event.requestId)) t.turnQuestions.add(event.requestId);
    } else if (event.type === 'approval.resolved') {
      t.asking.delete(event.requestId);
      t.turnQuestions.delete(event.requestId);
      t.approvalSessions.delete(event.requestId);
    } else if (event.type === 'turn.finished') {
      for (const id of t.turnQuestions) {
        if ((t.approvalWaiters?.get(id)?.size ?? 0) > 0) continue;
        t.asking.delete(id);
        t.approvalSessions.delete(id);
      }

      t.turnQuestions.clear();
    }

    // Still waiting while any card is open, whatever else the turn does meanwhile (a background command's output, a
    // parallel call finishing, a subagent working, or the turn finishing while a background script still waits on a
    // card). When no turn is running, resolving the last card returns to idle.
    let status: ThreadStatus = 'idle';

    if (t.asking.size) status = 'waiting';
    else if (event.type !== 'turn.finished' && t.session?.running)
      status = 'running';

    if (event.type === 'turn.started') {
      t.pendingRelease = undefined;
      t.catchUpBefore = this.deps.store.thread(threadId)?.catchUp;
      this.deps.store.updateThread(threadId, {
        updatedAt: Date.now(),
        catchUp: {turn: event.seq},
        interrupted: undefined,
        failed: undefined,
      });

      this.ensureRun(threadId, t);
    }

    // A question is saved before the turn stops there, and an answer before its call runs.
    if (event.type === 'approval.request') {
      const currentNetwork =
        this.deps.store.thread(threadId)?.network ??
        this.deps.settings.network ??
        'full';

      const launched = session ? this.sessionNetwork.get(session) : undefined;
      const unsafeAfterDowngrade =
        session !== null &&
        !session.asks(event.requestId) &&
        launched !== undefined &&
        networkNarrowed(launched, currentNetwork);

      this.append(
        threadId,
        t,
        session?.asks(event.requestId) ? 'question' : 'reply',
      );

      if (unsafeAfterDowngrade) session.stopBackgroundScripts();
    } else if (event.type === 'approval.resolved') {
      this.append(threadId, t, 'answer');
      if (t.stale && !t.session?.running) this.retire(t);
    }

    if (event.type === 'turn.finished') {
      // A withdrawn turn leaves no trace: the session already took its message out of the history.
      if (event.withdrawn) {
        const start = t.events.findLastIndex(e => e.type === 'turn.started');
        t.events.length = Math.max(0, start);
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

      this.end(threadId, t, event);
      if (t.stale) this.retire(t);

      // A cancelled turn was stopped by the user, so general finish observers stay quiet;
      // route real stops to onTurnStopped (for loop triggers) and onTurnCancelled (for board stage-bot cleanup).
      if (event.status !== 'cancelled') this.deps.onTurnFinished(threadId);
      else {
        if (!event.withdrawn) this.deps.onTurnStopped?.(threadId);
        this.deps.onTurnCancelled?.(threadId);
      }

      if (event.withdrawn)
        this.deps.onTurnWithdrawn(threadId, t.events.length === 0);
    }

    // The memory works in the background after a turn; it doesn't make the thread busy.
    if (event.type === 'memory.updated') return;

    if (status !== t.status || event.type === 'turn.started') {
      t.status = status;
      if (t.holdFrom === undefined) this.deps.onStatusChanged();
    }
  }

  /** Loads `t.history` from storage the first time a viewed thread actually needs its model history. */
  private async ensureHistory(id: string, t: LiveThread): Promise<History> {
    if (t.history === null) t.history = await this.deps.store.peekHistory(id);

    return t.history;
  }

  /** Adds what happened since the last save to the thread's log, with the inbox items it came from. */
  private append(
    threadId: string,
    t: LiveThread,
    kind: EntryKind,
    more: Pick<LogEntry, 'checkpoint' | 'toSeq'> = {},
    release?: 'finish' | 'wait',
  ): void {
    if (this.quitting || this.live.get(threadId) !== t) return;
    const events = t.events.slice(t.saved).filter(e => e !== t.shownEnd);

    if (more.checkpoint) this.takeSteered(t);
    const took = t.took.splice(0);
    const empty =
      !more.checkpoint &&
      more.toSeq === undefined &&
      !release &&
      events.length === 0;

    if (empty && took.length === 0) return;
    // The next step mustn't repeat these events while this one is being saved.
    t.saved = t.events.length;
    t.fresh = false;
    const entry: LogEntry = {
      kind,
      ...more,
      ...(events.length > 0 && {events}),
    };

    const last = took.at(-1);
    const entries = empty
      ? took
      : last?.kind === kind
        ? [...took.slice(0, -1), {...last, ...entry}]
        : [...took, entry];

    const epoch = t.rewindEpoch;

    const hasPayload =
      events.length > 0 ||
      took.length > 0 ||
      more.checkpoint !== undefined ||
      more.toSeq !== undefined;

    this.enqueue(threadId, t, async () => {
      try {
        if (t.unsaved !== undefined) return;

        let toSave = entries;

        if (t.rewindEpoch !== epoch && t.discardedSeqs?.size) {
          toSave = [];

          for (const e of entries) {
            const kept = e.events?.filter(ev => !t.discardedSeqs!.has(ev.seq));
            const hadEvents = (e.events?.length ?? 0) > 0;
            const nextEntry: LogEntry = kept?.length
              ? {...e, events: kept}
              : hadEvents
                ? {...e, events: undefined}
                : e;

            if (
              (nextEntry.events?.length ?? 0) > 0 ||
              nextEntry.messageId !== undefined ||
              nextEntry.checkpoint !== undefined ||
              nextEntry.toSeq !== undefined
            ) {
              toSave.push(nextEntry);
            }
          }

          if (toSave.length === 0 && !release) return;
        }

        if (!this.runs.owner(threadId)) {
          if (!hasPayload || toSave.length === 0) return;

          const finishIdle =
            !t.session?.running && !openTurn(t) && kind === 'answer';

          for (const e of toSave) {
            if (finishIdle) await this.changeOpen(threadId, t, e, 'finish');
            else await this.changeIdle(threadId, t, e);
          }

          return;
        }

        let wantRelease = release;

        if (
          !wantRelease &&
          !t.session?.running &&
          kind === 'answer' &&
          !hasLiveBgWork(t)
        ) {
          wantRelease = openTurn(t) ? 'wait' : 'finish';
        }

        const effectiveRelease = this.deferOrRelease(t, wantRelease);

        const step = {entries: [...t.deferred, ...toSave]};
        const seq = await this.runs.append(threadId, {
          ...step,
          ...(effectiveRelease && {release: effectiveRelease}),
        });

        // Something came in as the turn ended: the thread stays here to go on with that.
        if (seq === null) {
          await this.runs.append(threadId, step);
          if (effectiveRelease && !t.session?.running)
            this.deps.onWaiting?.(threadId);
        }

        t.deferred = [];
        if (seq !== null && effectiveRelease)
          await this.released(threadId, t, seq);
      } catch (err) {
        t.unsaved = err;
        throw err;
      }
    });
  }

  /** The turn is over: the end of it lets the thread go, unless something else waits for it. */
  private end(
    threadId: string,
    t: LiveThread,
    event: Extract<CoreEvent, {type: 'turn.finished'}>,
  ): void {
    const untaken = t.handed.splice(0).map(h => h.item);

    // When something stopped the turn, the user decides what happens with messages it didn't get to.
    if (untaken.length > 0 && event.status !== 'completed')
      this.enqueue(threadId, t, async () => {
        for (const {messageId} of untaken)
          await this.runs.patiently(() =>
            this.deps.store.runs.withdraw(
              threadId,
              messageId,
              this.runs.owner(threadId),
            ),
          );

        await this.deps.onUntaken?.(
          threadId,
          untaken.map(i => ({id: i.messageId, message: messageOf(i)!})),
        );
      });

    this.append(
      threadId,
      t,
      'end',
      event.withdrawn ? {toSeq: t.events.at(-1)?.seq ?? -1} : {},
      t.asking.size > 0 || hasLiveBgWork(t) ? undefined : 'finish',
    );
  }

  /** Changes a thread nobody runs. While a turn is open there, the change waits for it to go on. */
  private async changeIdle(
    threadId: string,
    t: LiveThread,
    entry: LogEntry,
  ): Promise<void> {
    const {store} = this.deps;

    if (await store.runs.appendIdle(threadId, t.version, entry)) {
      t.fresh = false;
      t.version = await store.threadVersion(threadId);
      t.bytes = await store.threadSize(threadId);
      t.nextSeq = (await store.runs.run(threadId))?.nextSeq ?? t.nextSeq;

      return;
    }

    const run = await store.runs.run(threadId);
    const same = t.version === (await store.threadVersion(threadId));

    if (run === null && same) {
      // The log starts with the first thing put in it.
      await this.changeOpen(threadId, t, entry, 'finish');
    } else if (
      run !== null &&
      same &&
      !isLive(run, Date.now()) &&
      (run.state === 'waiting' ||
        (run.state === 'running' && (!openTurn(t) || this.left(run))))
    ) {
      await this.changeOpen(
        threadId,
        t,
        entry,
        openTurn(t) ? 'wait' : 'finish',
      );
    } else if (run?.state !== 'idle' && same) t.deferred.push(entry);
    else {
      this.outdated(threadId, t);
      throw new ThreadMovedError(threadId);
    }
  }

  /** Changes a thread by taking it for a moment, whatever it was in the middle of. */
  private async changeOpen(
    threadId: string,
    t: LiveThread,
    entry: LogEntry,
    release: 'finish' | 'wait' = 'finish',
  ): Promise<void> {
    const messageId = randomUUID();
    await this.runs.put(threadId, {messageId, body: null});

    if (!(await this.runs.take(threadId))) {
      await this.deps.store.runs.withdraw(threadId, messageId).catch(() => {});
      throw new ThreadMovedError(threadId);
    }

    const entries = [{kind: 'message' as const, messageId}, entry];
    const seq = await this.runs.append(threadId, {entries, release});
    if (seq !== null) return this.released(threadId, t, seq);
    await this.runs.append(threadId, {entries});
    this.deps.onWaiting?.(threadId);
  }

  /** Waits until the turn's steps so far are saved; rejects when they can't be, which stops the turn. When `requestId` is passed, returns `false` if that approved decision was discarded (e.g. by `rewind`) instead of committed. */
  private async saved(
    threadId: string,
    t: LiveThread,
    requestId?: string,
  ): Promise<boolean> {
    await t.writeQueue;
    if (t.unsaved !== undefined)
      throw new Error("Couldn't save this thread's progress.", {
        cause: t.unsaved,
      });
    if (this.live.get(threadId) !== t) throw new ThreadMovedError(threadId);

    if (requestId !== undefined) {
      return t.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === requestId &&
          e.approved === true,
      );
    }

    return true;
  }

  /** A turn that didn't come through `begin` gets a run of its own. */
  private ensureRun(threadId: string, t: LiveThread): void {
    this.enqueue(threadId, t, async () => {
      if (this.runs.owner(threadId)) return;
      const messageId = randomUUID();
      await this.runs.patiently(() =>
        this.runs.put(threadId, {messageId, body: null}),
      );

      if (await this.runs.take(threadId))
        t.deferred.unshift({kind: 'message', messageId});
      else {
        await this.deps.store.runs.withdraw(threadId, messageId);
        this.lose(threadId);
      }
    });
  }

  /** This copy is older than what's saved, and nothing runs in it: the next use loads the thread again. */
  private outdated(threadId: string, t: LiveThread): void {
    if (this.live.get(threadId) !== t) return;
    if (t.session?.running) return this.lose(threadId);
    t.session?.dispose();
    this.live.delete(threadId);
    if (t.status !== 'idle') this.deps.onStatusChanged();
    this.deps.onThreadChanged(threadId);
  }

  /** Defers a lease release while later writes remain queued on `t.writeQueue` for the same owner. */
  private deferOrRelease(
    t: LiveThread,
    release?: 'finish' | 'wait',
  ): 'finish' | 'wait' | undefined {
    let want =
      release ??
      (t.pendingRelease && !t.session?.running && !hasLiveBgWork(t)
        ? openTurn(t)
          ? 'wait'
          : 'finish'
        : undefined);

    if (want === 'finish' && hasLiveBgWork(t)) want = undefined;

    if (want && t.pendingWrites > 1) {
      t.pendingRelease = want;

      return undefined;
    }

    t.pendingRelease = undefined;

    return want;
  }

  /** Completes a `writeQueue` step and drains any deferred lease release if no further writes remain queued. */
  private finishQueueStep(threadId: string, t: LiveThread): void {
    t.pendingWrites--;

    if (t.pendingWrites === 0) t.discardedSeqs = undefined;

    if (
      t.pendingWrites === 0 &&
      t.pendingRelease &&
      !this.quitting &&
      this.live.get(threadId) === t &&
      this.runs.owner(threadId) &&
      !t.session?.running &&
      !hasLiveBgWork(t)
    ) {
      const release = openTurn(t) ? 'wait' : 'finish';
      t.pendingRelease = undefined;
      this.append(
        threadId,
        t,
        release === 'wait' ? 'question' : 'end',
        {},
        release,
      );
    }
  }

  /** Runs one write after the thread's others. */
  private enqueue(
    threadId: string,
    t: LiveThread,
    write: () => Promise<void>,
  ): void {
    t.pendingWrites++;
    t.writing = true;
    const next = t.writeQueue
      .then(async () => {
        try {
          if (this.live.get(threadId) === t) await write();
        } finally {
          this.finishQueueStep(threadId, t);
        }
      })
      .catch(err => {
        if (!(err instanceof ThreadMovedError))
          console.error(`Couldn't save thread ${threadId}:`, err);
      })
      .finally(() => {
        if (t.writeQueue === next) t.writing = false;
      });

    t.writeQueue = next;
  }

  private invalidateLive(threadId: string, t: LiveThread): void {
    const currentNetwork =
      this.deps.store.thread(threadId)?.network ??
      this.deps.settings.network ??
      'full';

    // Abort any active background scripts and stop any detached shell jobs whose originating sandbox exceeds the
    // thread's narrowed network limits. Jobs within the new limits continue running.
    const candidates = new Set<Session>();
    for (const {session} of t.activeBgScripts.values()) candidates.add(session);
    for (const [requestId, origin] of t.approvalSessions)
      if (!t.turnQuestions.has(requestId)) candidates.add(origin);

    for (const origin of candidates) {
      const launched = this.sessionNetwork.get(origin);
      if (launched === undefined || !networkNarrowed(launched, currentNetwork))
        continue;
      origin.stopBackgroundScripts();
    }

    const jobs = this.jobs.get(threadId);

    if (jobs) {
      for (const job of jobs.running()) {
        const launched = this.sandboxNetwork.get(job.sandbox);
        if (
          launched === undefined ||
          !networkNarrowed(launched, currentNetwork)
        )
          continue;
        job.stop();
      }
    }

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
      t.open = t.session.openTurn;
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

const openTurn = (t: LiveThread): OpenTurn | undefined =>
  t.session ? t.session.openTurn : t.open;

/** Whether any open approval card belongs to a live background script rather than a paused foreground turn. */
const hasLiveBgAsking = (t: LiveThread): boolean => {
  for (const id of t.asking) if (!t.turnQuestions.has(id)) return true;

  return false;
};

const hasLiveBgWork = (t: LiveThread): boolean =>
  hasLiveBgAsking(t) || t.activeBgScripts.size > 0;

const networkRank = (network: string | undefined): number => {
  if (!network || network === 'full') return 2;
  if (network === 'off') return 0;

  return 1;
};

const networkNarrowed = (
  before: string | undefined,
  after: string | undefined,
): boolean => networkRank(after) < networkRank(before);

/** The state of a thread that hasn't been run here since it was loaded. */
const unrun = () => ({
  nextSeq: 0,
  took: [],
  handed: [] as Handed[],
  seen: new Set<string>(),
  deferred: [],
});

/** What a checkpoint adds to the conversation. */
function kindOf({messages, pending}: Checkpoint): EntryKind {
  if (pending.length > 0) return 'tool_result';

  switch (messages.at(-1)?.role) {
    case 'user':
      return 'message';
    case 'tool':
      return 'tool_result';
    default:
      return 'reply';
  }
}

/** The checkpoint that turns one history into another. */
function change(from: readonly unknown[], to: History): Checkpoint {
  let at = 0;
  while (at < to.length && isDeepStrictEqual(from[at], to[at])) at++;

  return {at, messages: to.slice(at), pending: []};
}
