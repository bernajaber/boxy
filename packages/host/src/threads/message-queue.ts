import {randomUUID} from 'node:crypto';

import {Attachment, type CoreEvent, type TurnStatus} from '@n8n-werk/protocol';
import type {StartThreadInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BotQueuePauseReason,
  QueuedMessage,
} from '@n8n-werk/protocol/host-api/types';
import {z} from 'zod';

import {JsonDoc} from '../data/json-doc';
import type {DocumentStore} from '../data/storage';

/** A message as it goes out, with its attachments already saved with the thread. */
export type OutgoingMessage = Pick<
  QueuedMessage,
  'text' | 'attachments' | 'intent' | 'external' | 'typed'
> & {
  /** Set when this message replaced an earlier one via rewind-and-resend. */
  edited?: true;
  /** Carried with the start message even when queued behind a git operation. */
  firstTurn?: Pick<StartThreadInput, 'maxSteps' | 'observeOnFinish'>;
};

export interface BotQueueState {
  paused: boolean;
  reason?: BotQueuePauseReason;
}

export interface MessageQueueDeps {
  running(threadId: string): boolean;
  /** A turn is being prepared in the thread: another can't start, but there is none to steer or stop yet. */
  starting?(threadId: string): boolean;
  /**
   * A git change is waiting to run in the thread's place: messages wait for it even with the thread idle. Asked last,
   * only about a message that would go out now: `resume` is called once it can.
   */
  held(threadId: string): boolean;
  /** True while bot messages should stay queued without blocking human messages (e.g. board stage bot check-in). */
  botHeld?(threadId: string): boolean;
  /** True when the thread's last turn ended in context-full: automated bot messages wait instead of starting dead turns. */
  contextFull?(threadId: string): boolean;
  /** True when the thread is archived (or no longer exists): bot queues never auto-drain into archived threads. */
  archived?(threadId: string): boolean;
  /** Starts a turn with the message; rejects when the thread can't run one. */
  start(threadId: string, message: OutgoingMessage): void | Promise<void>;
  /** Hands the message to the running turn; false when no turn is running. */
  steer(threadId: string, message: OutgoingMessage): boolean;
  /** Withdraws the nth message handed to the running turn, in the order they were; false when it already took it. */
  unsteer(threadId: string, index: number): boolean;
  cancel(threadId: string): void;
  onChanged(
    threadId: string,
    queued: QueuedMessage[],
    botQueue?: BotQueueState,
  ): void;
  /** Where waiting messages are kept between runs of the app; absent where nothing is. */
  documents?: DocumentStore;
  /** How long after thread activity ends before a paused bot queue auto-resumes. Defaults to 45s. */
  stallMs?: number;
  now?: () => number;
}

/** How long a thread must be idle (no turn running, no recent activity) before a paused bot queue auto-resumes. */
const BOT_QUEUE_STALL_MS = 45_000;

/** How often messages that nobody is there to send are tried again. */
const RETRY_MS = 45_000;

const DOC = 'message-queue.json';

/** What each thread's queue keeps between runs of the app, by the thread's id. */
const SavedQueues = z.record(
  z.string(),
  z.object({
    messages: z.array(
      z.looseObject({
        id: z.string(),
        text: z.string(),
        attachments: z.array(Attachment),
      }),
    ),
    botPaused: z.literal(true).optional(),
  }),
);

/** Messages only a bot's own conversation gets, from its triggers, other bots and its threads: nobody typed them. */
const UNATTENDED = new Set<string | undefined>([
  'trigger',
  'bot',
  'bot-reply',
  'task-reply',
]);

export const isUnattended = (m: QueuedMessage): boolean =>
  UNATTENDED.has(m.intent?.kind);

interface ThreadQueue {
  messages: QueuedMessage[];
  /** Left the queue to start a turn that hasn't started yet; it comes back if it can't. */
  starting?: QueuedMessage;
  /** Ids of the messages handed to the running turn, in the order it takes them. */
  steered?: string[];
  /** Back after a restart, with nothing sent in the thread since. */
  restored?: boolean;
  /** Tries again to send what nobody is there to send. */
  retryTimer?: ReturnType<typeof setTimeout>;
  /** The message to send once the turn being stopped for it has ended. */
  sendNext?: string;
  /** User explicitly paused or resumed the bot queue. */
  botManualPaused?: boolean;
  /** User has text/content in the composer input box for this thread. */
  composing?: boolean;
  /** Epoch ms of the last user/thread activity (turn started, turn finished, composing changed). */
  lastActivityAt?: number;
  /** Whether the bot queue is currently paused (because user is working, typing, or manually paused). */
  botPaused?: boolean;
  /** Why the bot queue is paused. */
  botPauseReason?: BotQueuePauseReason;
  /** Timer scheduled to auto-resume the bot queue once thread activity stalls. */
  stallTimer?: ReturnType<typeof setTimeout>;
  /** True while starting a turn from a bot-queued message so its own turn.started doesn't clear botManualPaused. */
  drainingBot?: boolean;
}

/**
 * Messages waiting to go out in a thread.
 *
 * Regular messages (user / thread) go out as the next turn as soon as the running turn completes; one that stopped or
 * failed leaves the rest waiting, so the user decides what happens next. In a bot's own conversation nobody may be
 * there to decide, so what its triggers, other bots and its threads sent goes on after a failed turn by itself.
 *
 * What waits is kept on disk, and is back after a restart (see `restore`).
 *
 * Bot messages (`botQueue: true`, added via `addBotMessage`) sit in a special bot queue on the thread:
 * - They never jump ahead of regular user messages.
 * - If the user is actively working on the thread (turn running, recent activity within `stallMs`, or composing in the
 *   input box), the bot queue is paused by default and auto-resumes when thread activity stalls and the input box is
 *   empty.
 * - Bots can inspect the queue, update messages they created, or remove messages they created.
 */
export class MessageQueue {
  private readonly threads = new Map<string, ThreadQueue>();
  /** The document as last written, or on its way there. */
  private saved = '{}';
  private pendingWrite: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly stallMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: MessageQueueDeps) {
    this.stallMs = deps.stallMs ?? BOT_QUEUE_STALL_MS;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Puts back what was waiting when the app last closed. What the user wrote, or another thread sent, waits for the
   * user, as after a turn they stopped: in a crash it may just have gone out. What nobody is there to send goes out
   * by itself a little later.
   */
  async restore(): Promise<void> {
    const {documents} = this.deps;
    if (!documents) return;

    const saved = await new JsonDoc<z.infer<typeof SavedQueues>>(
      documents,
      DOC,
      {},
      {
        parse: raw => SavedQueues.parse(raw),
        onError: err => void documents.setAside(DOC, String(err)),
      },
    ).read();

    this.saved = JSON.stringify(saved);

    for (const [threadId, kept] of Object.entries(saved)) {
      if (this.deps.archived?.(threadId)) continue;
      const q = this.queue(threadId);
      q.messages = kept.messages.map(m => ({
        ...m,
        steering: false,
        interrupting: undefined,
      }));

      q.restored = true;
      if (kept.botPaused) q.botManualPaused = true;
      this.refreshBotPauseState(threadId);
      this.retryLater(threadId);
    }

    this.save();
    for (const threadId of this.threads.keys()) this.changed(threadId);
  }

  /** Resolves once what waits now would survive a crash. */
  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  list(threadId: string): QueuedMessage[] {
    return this.threads.get(threadId)?.messages ?? [];
  }

  /** All bot-queued messages waiting on `threadId`. */
  listBotMessages(threadId: string): QueuedMessage[] {
    return this.list(threadId).filter(m => m.botQueue);
  }

  /** Every thread that currently has at least one bot-queued message, with its messages and pause state. */
  allBotQueues(): {
    threadId: string;
    messages: QueuedMessage[];
    paused: boolean;
    reason?: BotQueuePauseReason;
  }[] {
    const result: {
      threadId: string;
      messages: QueuedMessage[];
      paused: boolean;
      reason?: BotQueuePauseReason;
    }[] = [];

    for (const [threadId, q] of this.threads) {
      const botMsgs = q.messages.filter(m => m.botQueue);
      if (botMsgs.length === 0) continue;
      const state = this.botQueueState(threadId);
      result.push({
        threadId,
        messages: botMsgs.map(m => ({...m})),
        paused: state.paused,
        ...(state.reason ? {reason: state.reason} : {}),
      });
    }

    return result;
  }

  /** Current pause state of the thread's bot queue. */
  botQueueState(threadId: string): BotQueueState {
    const q = this.threads.get(threadId);
    if (!q || !q.messages.some(m => m.botQueue)) return {paused: false};

    return {
      paused: Boolean(q.botPaused),
      ...(q.botPaused && q.botPauseReason ? {reason: q.botPauseReason} : {}),
    };
  }

  /**
   * Queues a regular message, or sends it at once when the thread is idle with nothing waiting (unless `opts.hold` is
   * set, e.g. for automated bot messages while the thread is full). Returns the queued message's id, or null when it
   * went out at once.
   */
  add(
    threadId: string,
    message: OutgoingMessage,
    opts?: {hold?: boolean},
  ): string | null {
    const regularWaiting = this.list(threadId).some(m => !m.botQueue);
    const id = randomUUID();
    this.queue(threadId).messages.push({
      ...message,
      id,
      steering: false,
      queuedAt: this.now(),
    });

    this.noteActivity(threadId);

    if (!opts?.hold && !regularWaiting && this.free(threadId)) {
      this.send(threadId, id);

      return null;
    }

    this.changed(threadId);
    this.retryLater(threadId);

    return id;
  }

  /**
   * Adds a bot message to the thread's special bot queue.
   * By default, all bot messages enter this queue. If the user is working on the thread (turn running, recent
   * activity, or composing in the input box), the queue is paused with a reason and auto-resumes when thread activity
   * stalls and the input box is empty. If the thread is completely idle and stalled (no recent activity, not composing,
   * not held, not manually paused, no regular messages waiting), it goes out right away (returning null).
   */
  addBotMessage(threadId: string, message: OutgoingMessage): string | null {
    const q = this.queue(threadId);
    const id = randomUUID();
    const item: QueuedMessage = {
      ...message,
      id,
      steering: false,
      botQueue: true,
      queuedAt: this.now(),
    };

    q.messages.push(item);
    this.refreshBotPauseState(threadId);

    if (
      !q.botPaused &&
      !this.deps.botHeld?.(threadId) &&
      !this.deps.contextFull?.(threadId) &&
      !q.messages.some(m => !m.botQueue) &&
      q.messages[0]?.id === id &&
      this.free(threadId)
    ) {
      this.send(threadId, id);

      return null;
    }

    this.changed(threadId);
    this.retryLater(threadId);

    return id;
  }

  /**
   * Updates the text of a bot-queued message created by `botId`.
   * Returns the updated message, or throws if not found / not owned / already in flight.
   */
  updateBotMessage(
    threadId: string,
    messageId: string,
    botId: string,
    text: string,
  ): QueuedMessage {
    const q = this.threads.get(threadId);
    const msg = q?.messages.find(m => m.id === messageId && m.botQueue);
    if (!msg)
      throw new Error(
        `No queued bot message with id ${messageId} in that thread.`,
      );

    if (msg.intent?.kind !== 'task' || msg.intent.fromId !== botId)
      throw new Error('You can only update queued messages that you created.');

    if (msg.steering || msg.interrupting)
      throw new Error(
        'That message is already being sent and cannot be edited.',
      );

    msg.text = text;
    this.changed(threadId);

    return {...msg};
  }

  /**
   * Removes a bot-queued message created by `botId`.
   * Returns true if removed, or throws if not found / not owned / already in flight.
   */
  removeBotMessage(threadId: string, messageId: string, botId: string): void {
    const q = this.threads.get(threadId);
    const msg = q?.messages.find(m => m.id === messageId && m.botQueue);
    if (!msg)
      throw new Error(
        `No queued bot message with id ${messageId} in that thread.`,
      );

    if (msg.intent?.kind !== 'task' || msg.intent.fromId !== botId)
      throw new Error('You can only remove queued messages that you created.');

    if (msg.steering || msg.interrupting)
      throw new Error(
        'That message is already being sent and cannot be removed.',
      );

    q!.messages = q!.messages.filter(m => m.id !== messageId);
    if (q!.sendNext === messageId) q!.sendNext = undefined;

    if (!q!.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q!);
      q!.botPaused = false;
      q!.botPauseReason = undefined;
      q!.botManualPaused = undefined;
    }

    this.changed(threadId);
  }

  /**
   * Removes and returns queued bot messages for `threadId` (optionally filtered to `fromBotIds`)
   * that are not already steering or interrupting a turn. Used to bundle held stage-bot feedback
   * into a single board check-in turn once every stage bot has finished.
   */
  takeBotMessages(
    threadId: string,
    fromBotIds?: ReadonlySet<string>,
  ): QueuedMessage[] {
    const q = this.threads.get(threadId);
    if (!q) return [];

    const taken: QueuedMessage[] = [];
    const kept: QueuedMessage[] = [];

    for (const msg of q.messages) {
      const matchesBot =
        !fromBotIds ||
        (msg.intent?.kind === 'task' && fromBotIds.has(msg.intent.fromId));

      if (msg.botQueue && !msg.steering && !msg.interrupting && matchesBot) {
        taken.push({...msg});
        if (q.sendNext === msg.id) q.sendNext = undefined;
      } else {
        kept.push(msg);
      }
    }

    if (taken.length === 0) return [];

    q.messages = kept;

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    this.changed(threadId);

    return taken;
  }

  /** Manually pauses or resumes the bot queue for a thread. */
  setBotQueuePaused(threadId: string, paused: boolean): void {
    const q = this.queue(threadId);

    if (paused) {
      q.botManualPaused = true;
    } else {
      q.botManualPaused = false;
    }

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!q.botPaused) this.tryDrainBotQueue(threadId);
  }

  /** Updates whether the user currently has text/content in the thread's composer input box. */
  setComposing(threadId: string, composing: boolean): void {
    const q = this.threads.get(threadId);
    if (!q && !composing) return;
    const queue = this.queue(threadId);
    if (Boolean(queue.composing) === composing) return;
    queue.composing = composing;

    if (composing) {
      queue.lastActivityAt = this.now();
      if (queue.botManualPaused === false) queue.botManualPaused = undefined;
    }

    const hadBotMsgs = queue.messages.some(m => m.botQueue);
    if (!hadBotMsgs) return;

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!queue.botPaused) this.tryDrainBotQueue(threadId);
  }

  /** Records user/thread activity (e.g. a user sent a message or opened/interacted with the thread). */
  noteActivity(threadId: string): void {
    const q = this.queue(threadId);
    q.lastActivityAt = this.now();
    q.restored = undefined;
    if (q.botManualPaused === false) q.botManualPaused = undefined;

    if (q.messages.some(m => m.botQueue)) {
      this.refreshBotPauseState(threadId);
      this.changed(threadId);
    }
  }

  /**
   * Sends the message as the next turn, stopping the running one first. A message still waiting to steer the turn can
   * go out this way too: if the turn takes it before it stops, it's gone from the queue and nothing more is sent.
   */
  sendNow(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    const message = q?.messages.find(m => m.id === id);
    if (!q || !message || message.interrupting) return;
    if (this.deps.running(threadId)) {
      q.sendNext = id;
      message.interrupting = true;
      this.changed(threadId);
      this.deps.cancel(threadId);
    } else if (this.free(threadId)) this.send(threadId, id);
  }

  /** Sends the first waiting message once the git change that held the thread's messages has run. */
  resume(threadId: string): void {
    // After a restart the messages wait for the user, not for the git change.
    if (!this.free(threadId) || this.threads.get(threadId)?.restored) return;
    const next = this.nextDrainable(threadId);
    if (!next) return;
    this.send(threadId, next.id);
  }

  /** Hands the message to the running turn; with no turn running, it simply goes out. */
  steer(threadId: string, id: string): void {
    const message = this.list(threadId).find(m => m.id === id);
    if (!message || message.steering) return;

    if (!this.deps.running(threadId) && this.deps.held(threadId)) return;

    if (!this.deps.running(threadId) || !this.deps.steer(threadId, message)) {
      this.sendNow(threadId, id);

      return;
    }

    message.steering = true;
    (this.queue(threadId).steered ??= []).push(id);
    this.changed(threadId);
  }

  /** Takes back a message handed to the running turn, if the turn hasn't read it yet; it goes back to waiting. */
  unsteer(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    const message = q?.messages.find(m => m.id === id);
    const index = q?.steered?.indexOf(id) ?? -1;
    if (!message || index === -1 || !this.deps.unsteer(threadId, index)) return;
    q?.steered?.splice(index, 1);
    message.steering = false;
    this.changed(threadId);
  }

  /** Drops a waiting message; one already handed to the running turn can't be taken back. */
  remove(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    if (!q?.messages.some(m => m.id === id && !m.steering && !m.interrupting))
      return;
    q.messages = q.messages.filter(m => m.id !== id);
    if (q.sendNext === id) q.sendNext = undefined;

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    this.changed(threadId);
  }

  clear(threadId: string): void {
    const q = this.threads.get(threadId);
    if (q) this.clearTimers(q);
    this.threads.delete(threadId);
    this.save();
  }

  /** Sends nothing more; what waits stays kept for the next start. */
  dispose(): void {
    this.disposed = true;
    for (const q of this.threads.values()) this.clearTimers(q);
  }

  onEvent(event: CoreEvent): void {
    const threadId = event.sessionId;
    const q = this.threads.get(threadId);

    if (event.type === 'turn.started') {
      // Track that this thread is active even before any bot message arrives.
      const queue = this.queue(threadId);
      queue.lastActivityAt = this.now();
      queue.restored = undefined;

      // New turn activity clears a previous manual resume override unless this turn was started by a bot queue drain.
      if (queue.botManualPaused === false && !queue.drainingBot) {
        queue.botManualPaused = undefined;
      }

      queue.drainingBot = false;

      if (queue.messages.some(m => m.botQueue)) {
        this.refreshBotPauseState(threadId);
        this.changed(threadId);
      }

      return;
    }

    if (!q) return;

    if (event.type === 'turn.steered') {
      // The session takes steered messages in the order they were handed over.
      const taken = q.steered?.shift();
      q.messages = q.messages.filter(m => m.id !== taken);
      this.changed(threadId);
    }

    // The session reports the end of a turn just before it stops running, so the next one starts after.
    if (event.type === 'turn.finished')
      setImmediate(() => this.turnFinished(threadId, event.status));
  }

  private turnFinished(threadId: string, status: TurnStatus): void {
    const q = this.threads.get(threadId);
    if (!q || this.disposed) return;

    q.lastActivityAt = this.now();

    // Steered messages the turn ended before taking go back to waiting.
    for (const m of q.messages) {
      m.steering = false;
      m.interrupting = false;
    }

    q.steered = undefined;
    const sendNext = q.sendNext;
    q.sendNext = undefined;

    if (q.messages.some(m => m.botQueue)) {
      this.refreshBotPauseState(threadId);
    }

    const next = sendNext
      ? q.messages.find(m => m.id === sendNext)
      : status === 'completed'
        ? this.nextDrainable(threadId)
        : undefined;

    // A git change waiting for this turn goes first; the message follows once it has run.
    if (next && this.free(threadId)) this.send(threadId, next.id);
    else this.changed(threadId);

    clearTimeout(q.retryTimer);
    q.retryTimer = undefined;
    // A turn the user stopped holds a bot's events, but not the bot queue, which has a pause of its own.
    if (status !== 'cancelled' || q.messages.some(m => m.botQueue))
      this.retryLater(threadId);
  }

  /** Whether a turn could start in the thread now. Asked last, as `held` is. */
  private free(threadId: string): boolean {
    return (
      !this.disposed &&
      !this.threads.get(threadId)?.starting &&
      !this.deps.running(threadId) &&
      !this.deps.starting?.(threadId) &&
      !this.deps.held(threadId)
    );
  }

  /** Tries to send what nobody is there to send in a while, and again as long as any of it waits. */
  private retryLater(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q || q.retryTimer || this.disposed) return;
    if (!q.messages.some(m => m.botQueue || isUnattended(m))) return;

    q.retryTimer = setTimeout(() => {
      q.retryTimer = undefined;
      this.tryDrainBotQueue(threadId);
      this.retryLater(threadId);
    }, RETRY_MS);

    q.retryTimer.unref?.();
  }

  /**
   * Returns the next message eligible to auto-send: regular messages always go first; bot-queued messages only go
   * when the bot queue is not paused.
   */
  private nextDrainable(threadId: string): QueuedMessage | undefined {
    const q = this.threads.get(threadId);
    if (!q) return undefined;
    const regular = q.messages.find(m => !m.botQueue);
    if (regular) return regular;
    if (q.botPaused || this.deps.botHeld?.(threadId)) return undefined;

    return q.messages.find(m => m.botQueue);
  }

  private tryDrainBotQueue(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q) return;

    if (this.deps.archived?.(threadId)) {
      this.clear(threadId);

      return;
    }

    if (q.botPaused || this.deps.botHeld?.(threadId)) return;
    if (this.deps.contextFull?.(threadId)) return;
    // Regular user messages take priority over the bot queue, but don't hold up what nobody is there to send.
    const next =
      q.messages.find(isUnattended) ??
      (q.messages.every(m => m.botQueue) ? q.messages[0] : undefined);

    if (next && this.free(threadId)) this.send(threadId, next.id);
  }

  /**
   * Computes whether the bot queue should be paused based on:
   * 1. Manual pause (`botManualPaused === true`)
   * 2. User typing in the composer (`composing === true`)
   * 3. Thread actively working (`running` or activity within `stallMs`) unless user explicitly resumed (`botManualPaused === false`)
   *
   * Schedules a stall timer to auto-resume when activity stalls and the composer is empty.
   */
  private refreshBotPauseState(threadId: string): void {
    const q = this.threads.get(threadId);

    if (!q || !q.messages.some(m => m.botQueue)) {
      if (q) {
        this.clearStallTimer(q);
        q.botPaused = false;
        q.botPauseReason = undefined;
      }

      return;
    }

    this.clearStallTimer(q);

    if (q.botManualPaused === true) {
      q.botPaused = true;
      q.botPauseReason = 'manual';

      return;
    }

    // If the user explicitly clicked Resume, honor it immediately even if they had draft text or recent activity.
    if (q.botManualPaused === false) {
      q.botPaused = false;
      q.botPauseReason = undefined;

      return;
    }

    if (q.composing) {
      q.botPaused = true;
      q.botPauseReason = 'typing';

      return;
    }

    const isRunning = this.deps.running(threadId);

    if (isRunning) {
      q.botPaused = true;
      q.botPauseReason = 'working';

      return;
    }

    const elapsed =
      q.lastActivityAt !== undefined ? this.now() - q.lastActivityAt : Infinity;

    if (elapsed < this.stallMs) {
      q.botPaused = true;
      q.botPauseReason = 'working';
      const remaining = Math.max(1, this.stallMs - elapsed);
      q.stallTimer = setTimeout(() => {
        q.stallTimer = undefined;
        this.onStall(threadId);
      }, remaining);

      q.stallTimer.unref?.();

      return;
    }

    q.botPaused = false;
    q.botPauseReason = undefined;
  }

  private onStall(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q || !q.messages.some(m => m.botQueue)) return;

    if (this.deps.archived?.(threadId)) {
      this.clear(threadId);

      return;
    }

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
    if (!q.botPaused) this.tryDrainBotQueue(threadId);
  }

  private clearTimers(q: ThreadQueue): void {
    this.clearStallTimer(q);
    clearTimeout(q.retryTimer);
  }

  private clearStallTimer(q: ThreadQueue): void {
    if (q.stallTimer) {
      clearTimeout(q.stallTimer);
      q.stallTimer = undefined;
    }
  }

  private send(threadId: string, id: string): void {
    const q = this.queue(threadId);
    const message = q.messages.find(m => m.id === id);
    if (!message) return;
    const prevManualPaused = q.botManualPaused;
    q.messages = q.messages.filter(m => m.id !== id);

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    void this.start(threadId, q, message, prevManualPaused);
    this.changed(threadId);
  }

  private async start(
    threadId: string,
    q: ThreadQueue,
    message: QueuedMessage,
    prevManualPaused: boolean | undefined,
  ): Promise<void> {
    q.starting = message;
    q.drainingBot = Boolean(message.botQueue);

    try {
      await this.deps.start(threadId, message);
      // A turn that starts while the app closes isn't recorded, so its message stays kept.
      if (this.disposed) return;
      q.starting = undefined;
      this.save();
    } catch (err) {
      console.error("Couldn't send a queued message:", err);
      if (this.disposed) return;
      q.starting = undefined;
      q.drainingBot = false;
      // Dropped meanwhile, e.g. with its thread.
      if (this.threads.get(threadId) !== q) return;
      // It stays first in line, for the user to try again.
      q.messages.unshift(message);

      if (message.botQueue) {
        // Unless the user paused it meanwhile.
        q.botManualPaused ??= prevManualPaused;
        this.refreshBotPauseState(threadId);
      }

      this.changed(threadId);
      this.retryLater(threadId);
    }
  }

  private queue(threadId: string): ThreadQueue {
    let q = this.threads.get(threadId);

    if (!q) {
      q = {messages: []};
      this.threads.set(threadId, q);
    }

    return q;
  }

  private save(): void {
    const {documents} = this.deps;
    if (!documents) return;

    const kept: Record<string, {messages: QueuedMessage[]; botPaused?: true}> =
      {};

    for (const [threadId, q] of this.threads) {
      const messages = [...(q.starting ? [q.starting] : []), ...q.messages];
      if (messages.length)
        kept[threadId] = {
          messages,
          ...(q.botManualPaused && {botPaused: true}),
        };
    }

    const text = JSON.stringify(kept);
    if (text === this.saved) return;
    this.saved = text;
    this.pendingWrite = this.pendingWrite
      .then(() => documents.write(DOC, text))
      .catch(err => {
        // The next change writes it again.
        this.saved = '';
        console.error("Couldn't save queued messages:", err);
      });
  }

  private changed(threadId: string): void {
    this.save();
    this.deps.onChanged(
      threadId,
      [...this.list(threadId)].map(m => ({...m})),
      this.botQueueState(threadId),
    );
  }
}
