import {randomUUID} from 'node:crypto';

import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import type {StartThreadInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BotQueuePauseReason,
  QueuedMessage,
} from '@n8n-werk/protocol/host-api/types';
import type {TelemetryEventMap} from '@n8n-werk/telemetry';

export type MessageSource = TelemetryEventMap['message_sent']['source'];
export type MessageDelivery = TelemetryEventMap['message_sent']['delivery'];
export type MessageInputMethod =
  TelemetryEventMap['message_sent']['input_method'];
export type MessageThreadType =
  TelemetryEventMap['message_sent']['thread_type'];

/** A message as it goes out, with its attachments already saved with the thread. */
export type OutgoingMessage = Pick<
  QueuedMessage,
  'text' | 'attachments' | 'intent' | 'external' | 'typed'
> & {
  /** Set for a message that waited in the queue, which was saved under it. */
  id?: string;
  /** Set when this message replaced an earlier one via rewind-and-resend. */
  edited?: true;
  /** Carried with the start message even when queued behind a git operation. */
  firstTurn?: Pick<StartThreadInput, 'maxSteps' | 'observeOnFinish'>;
  /** Explicit telemetry source when not uniquely determined by intent/external (e.g. 'cli', 'system', 'agent'). */
  telemetrySource?: MessageSource;
  /** Internal: set when the message creates a new thread, for immediate-dispatch telemetry. */
  telemetryIsNewThread?: boolean;
};

export interface BotQueueState {
  paused: boolean;
  reason?: BotQueuePauseReason;
}

export interface MessageQueueDeps {
  running(threadId: string): boolean;
  /** A git change is waiting to run in the thread's place: messages wait for it even with the thread idle. */
  held(threadId: string): boolean;
  /** A turn is being prepared in the thread, which doesn't count as running yet: messages wait for it. */
  starting?(threadId: string): boolean;
  /** True while bot messages should stay queued without blocking human messages (e.g. board stage bot check-in). */
  botHeld?(threadId: string): boolean;
  /** True when the thread's last turn ended in context-full: automated bot messages wait instead of starting dead turns. */
  contextFull?(threadId: string): boolean;
  /** True when the thread is archived (or no longer exists): bot queues never auto-drain into archived threads. */
  archived?(threadId: string): boolean;
  /** Starts a turn with the message; throws or rejects when the thread can't run one. */
  start(
    threadId: string,
    message: OutgoingMessage,
    opts?: {fromQueue?: boolean},
  ): void | Promise<void>;
  /** Saves a waiting message, again when it changed, so it's still there after a restart. */
  keep?(threadId: string, message: QueuedMessage): Promise<void>;
  /** Forgets a saved message the user or a bot took out of the queue. */
  drop?(threadId: string, id: string): Promise<void>;
  /** Hands the message to the running turn, which says so with `taken`, or gives it back with `putBack`. */
  steer(threadId: string, message: QueuedMessage): Promise<void>;
  /** Takes back a message handed to the running turn; false when the turn already took it. */
  unsteer(threadId: string, id: string): Promise<boolean>;
  cancel(threadId: string): void;
  onChanged(
    threadId: string,
    queued: QueuedMessage[],
    botQueue?: BotQueueState,
  ): void;
  /** How long after thread activity ends before a paused bot queue auto-resumes. Defaults to 45s. */
  stallMs?: number;
  now?: () => number;
}

/** How long a thread must be idle (no turn running, no recent activity) before a paused bot queue auto-resumes. */
const BOT_QUEUE_STALL_MS = 45_000;

interface ThreadQueue {
  messages: QueuedMessage[];
  /** What is saved of each waiting message, by id. */
  kept: Map<string, string>;
  saving: Promise<void>;
  /** The message to send once the turn being stopped for it has ended. */
  sendNext?: string;
  /** A message has left the queue and its turn has yet to start or fail. */
  sending?: boolean;
  /**
   * Messages only a start keeps here: they came while one was under way, or their own failed. They go out without the
   * user, unlike those a stopped or failed turn left waiting.
   */
  due: Set<string>;
  /** What the user chose for messages sent while a turn was starting, done once that turn can take it. */
  wanted: Map<string, 'steer' | 'interrupt'>;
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
 * failed leaves the rest waiting, so the user decides what happens next. While a turn is starting they wait as well; if
 * it can't start, the first of them is tried once. A message whose own start fails goes back first in line, and is tried
 * again only with the next message or by the user.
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
  private readonly stallMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: MessageQueueDeps) {
    this.stallMs = deps.stallMs ?? BOT_QUEUE_STALL_MS;
    this.now = deps.now ?? Date.now;
  }

  list(threadId: string): QueuedMessage[] {
    return this.threads.get(threadId)?.messages ?? [];
  }

  /** The threads with messages waiting. */
  threadIds(): string[] {
    return [...this.threads].flatMap(([id, q]) =>
      q.messages.length ? [id] : [],
    );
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
   * set, e.g. for automated bot messages while the thread is full). `opts.first` puts it ahead of what waits. Returns
   * the queued message's id, or null when it went out at once.
   */
  add(
    threadId: string,
    message: OutgoingMessage,
    opts?: {hold?: boolean; first?: boolean},
  ): string | null {
    const q = this.queue(threadId);
    const first = q.messages.find(m => !m.botQueue);

    const goes =
      !opts?.hold &&
      !this.deps.running(threadId) &&
      (!first || q.due.has(first.id));

    const id = randomUUID();
    const queued = {
      ...message,
      id,
      steering: false,
      queuedAt: this.now(),
    };

    this.noteActivity(threadId);
    if (opts?.first) q.messages.unshift(queued);
    else q.messages.push(queued);

    if (goes && !first && !this.waits(threadId)) {
      this.send(threadId, id, {fromQueue: false});

      return null;
    }

    if (goes) q.due.add(id);
    this.changed(threadId);
    this.release(threadId);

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

    const goes =
      !q.botPaused &&
      !this.deps.running(threadId) &&
      !this.deps.botHeld?.(threadId) &&
      !this.deps.contextFull?.(threadId) &&
      !q.messages.some(m => !m.botQueue);

    if (goes && q.messages[0]?.id === id && !this.waits(threadId)) {
      this.send(threadId, id, {fromQueue: false});

      return null;
    }

    if (goes) q.due.add(id);
    this.changed(threadId);
    this.release(threadId);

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
  sendNow(threadId: string, id: string): 'interrupt' | 'send' | 'queue' {
    const q = this.threads.get(threadId);
    const message = q?.messages.find(m => m.id === id);
    if (!q || !message || message.interrupting) return 'queue';

    if (this.deps.running(threadId)) {
      q.sendNext = id;
      message.interrupting = true;
      this.changed(threadId);
      this.deps.cancel(threadId);

      return 'interrupt';
    }

    if (!this.waits(threadId)) {
      this.send(threadId, id);

      return 'send';
    }

    if (this.starting(threadId)) q.wanted.set(id, 'interrupt');

    return 'queue';
  }

  /** Sends the first waiting message once the git change that held the thread's messages has run. */
  resume(threadId: string): void {
    if (this.deps.running(threadId)) return;
    const next = this.nextDrainable(threadId);
    if (!next) return;
    if (this.waits(threadId)) this.queue(threadId).due.add(next.id);
    else this.send(threadId, next.id);
  }

  /** Sends the first waiting message if only a start, now over without a turn, kept it here. */
  release(threadId: string): void {
    if (this.deps.running(threadId) || this.waits(threadId)) return;
    const {messages, wanted, due} = this.queue(threadId);
    // One the user asked to send goes first, whatever else waits.
    const asked = messages.find(m => wanted.has(m.id));
    if (asked) return this.send(threadId, asked.id);
    const next = this.nextDrainable(threadId);
    if (!next || !due.has(next.id)) return;
    if (next.botQueue) this.tryDrainBotQueue(threadId);
    else this.send(threadId, next.id);
  }

  /** Whether a turn is about to start in the thread, from the moment its message leaves the queue. */
  starting(threadId: string): boolean {
    return Boolean(
      this.threads.get(threadId)?.sending || this.deps.starting?.(threadId),
    );
  }

  /** Whether messages have to wait even though no turn is running. */
  private waits(threadId: string): boolean {
    return this.starting(threadId) || this.deps.held(threadId);
  }

  /** Hands the message to the running turn; with no turn running, it simply goes out. */
  steer(
    threadId: string,
    id: string,
  ): 'steer' | 'interrupt' | 'send' | 'queue' {
    const message = this.list(threadId).find(m => m.id === id);
    if (!message || message.steering) return 'queue';

    if (this.waits(threadId) && !this.deps.running(threadId)) {
      if (this.starting(threadId)) this.queue(threadId).wanted.set(id, 'steer');

      return 'queue';
    }

    if (!this.deps.running(threadId)) {
      return this.sendNow(threadId, id);
    }

    message.steering = true;
    this.changed(threadId);
    void this.queue(threadId)
      .saving.then(() => this.deps.steer(threadId, message))
      .catch(err => {
        console.error("Couldn't steer the agent with a message:", err);
        this.putBack(threadId, [message]);
      });

    return 'steer';
  }

  /** The conversation took the message in, as a turn of its own or into the running one. */
  taken(threadId: string, id: string): void {
    const q = this.threads.get(threadId);
    if (!q?.messages.some(m => m.id === id)) return;
    q.messages = q.messages.filter(m => m.id !== id);
    q.kept.delete(id);
    this.changed(threadId);
  }

  /** Messages the running turn ended without taking go back to waiting, first in line. */
  putBack(threadId: string, messages: readonly QueuedMessage[]): void {
    const q = this.queue(threadId);
    const known = new Map(q.messages.map(m => [m.id, m]));

    for (const m of messages) {
      q.kept.delete(m.id);
      const waiting = known.get(m.id);
      if (waiting) waiting.steering = false;
    }

    q.messages.unshift(
      ...messages.filter(m => !known.has(m.id)).map(m => ({...m})),
    );

    this.refreshBotPauseState(threadId);
    this.changed(threadId);

    if (messages.some(m => m.id === q.sendNext))
      setImmediate(() => {
        if (this.deps.running(threadId) || this.deps.held(threadId)) return;
        const id = q.sendNext;
        q.sendNext = undefined;
        if (id) this.sendNow(threadId, id);
      });
  }

  /** Takes back a message handed to the running turn, if the turn hasn't read it yet; it goes back to waiting. */
  unsteer(threadId: string, id: string): void {
    const message = this.list(threadId).find(m => m.id === id);
    if (!message?.steering) return;
    void this.deps
      .unsteer(threadId, id)
      .then(back => back && this.putBack(threadId, [message]))
      .catch(err => console.error("Couldn't take a message back:", err));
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
    if (!q) return;
    this.clearStallTimer(q);
    q.messages = [];
    this.save(threadId, q);
    this.threads.delete(threadId);
  }

  /** Puts back messages that waited when the app closed. They wait for the user, or for the next turn to end. */
  restore(threadId: string, messages: QueuedMessage[]): void {
    const q = this.queue(threadId);
    const known = new Set(q.messages.map(m => m.id));
    const back = messages.filter(m => !known.has(m.id));
    if (back.length === 0) return;
    for (const m of back) q.kept.set(m.id, savedForm(m));
    q.messages = [
      ...back.map(m => ({...m, steering: false, interrupting: false})),
      ...q.messages,
    ];

    this.refreshBotPauseState(threadId);
    this.changed(threadId);
  }

  /** Saves what changed in the queue since the last time, in order. */
  private save(threadId: string, q: ThreadQueue): void {
    const {keep, drop} = this.deps;
    if (!keep || !drop) return;

    q.saving = q.saving
      .then(async () => {
        const current = q.messages;
        const now = new Set(current.map(m => m.id));

        for (const m of current) {
          const form = savedForm(m);
          if (q.kept.get(m.id) === form) continue;
          const copy = JSON.parse(form) as QueuedMessage;

          // One that can't be saved doesn't keep the others from it.
          try {
            await keep(threadId, copy);
            q.kept.set(m.id, form);
          } catch (err) {
            console.error("Couldn't save a queued message:", err);
          }
        }

        for (const id of q.kept.keys()) {
          if (now.has(id)) continue;
          await drop(threadId, id);
          q.kept.delete(id);
        }
      })
      .catch(err => console.error("Couldn't save the message queue:", err));
  }

  /**
   * Resolves whether the thread has the message for good: saved, or already on its way to the agent. One that couldn't
   * be saved and still waits is taken out, so it's never sent after its sender was told it failed.
   */
  async accepted(threadId: string, id: string): Promise<boolean> {
    const q = this.threads.get(threadId);
    if (!q || !this.deps.keep) return true;
    let saved: Promise<void>;

    do {
      saved = q.saving;
      await saved;
    } while (saved !== q.saving);

    const message = q.messages.find(m => m.id === id);
    if (!message || message.steering || message.interrupting) return true;
    if (q.kept.has(id)) return true;
    this.remove(threadId, id);
    // The save may have gone through all the same.
    await this.deps
      .drop?.(threadId, id)
      .catch(err => console.error("Couldn't drop an unsaved message:", err));

    return false;
  }

  /** Resolves once the queues are saved as they are now. */
  async flush(threadId?: string): Promise<void> {
    if (threadId !== undefined) {
      const q = this.threads.get(threadId);
      if (!q) return;
      this.save(threadId, q);
      await q.saving;

      return;
    }

    for (const [id, q] of this.threads) this.save(id, q);
    await Promise.all([...this.threads.values()].map(q => q.saving));
  }

  dispose(): void {
    for (const q of this.threads.values()) this.clearStallTimer(q);
    this.threads.clear();
  }

  onEvent(event: CoreEvent): void {
    const threadId = event.sessionId;
    const q = this.threads.get(threadId);

    if (event.type === 'turn.started') {
      // Track that this thread is active even before any bot message arrives.
      const queue = this.queue(threadId);
      queue.lastActivityAt = this.now();
      // From here how the turn ends decides what happens to what waits.
      queue.due.clear();
      if (queue.wanted.size)
        setImmediate(() => this.applyWanted(threadId, 'steer'));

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

    // Stopped any earlier, the turn would be taken back as if it was never sent.
    if (
      q.wanted.size &&
      (event.type === 'assistant.delta' ||
        event.type === 'tool.started' ||
        event.type === 'approval.request')
    )
      setImmediate(() => this.applyWanted(threadId, 'interrupt'));

    // The session reports the end of a turn just before it stops running, so the next one starts after.
    if (event.type === 'turn.finished')
      setImmediate(() => this.turnFinished(threadId, event.status));
  }

  /** Does what the user chose for messages sent while the turn now running was starting. */
  private applyWanted(threadId: string, mode: 'steer' | 'interrupt'): void {
    const q = this.threads.get(threadId);
    if (!q || !this.deps.running(threadId)) return;

    for (const {id} of q.messages) {
      if (q.wanted.get(id) !== mode) continue;
      // The turn is already stopping for an earlier message; this one stops the turn that one starts.
      if (mode === 'interrupt' && q.sendNext) return;
      q.wanted.delete(id);
      if (mode === 'steer') this.steer(threadId, id);
      else this.sendNow(threadId, id);
    }
  }

  private turnFinished(threadId: string, status: TurnStatus): void {
    const q = this.threads.get(threadId);
    if (!q) return;

    q.lastActivityAt = this.now();

    for (const m of q.messages) m.interrupting = false;

    // The turn it was handed to has yet to give it back.
    if (q.messages.some(m => m.id === q.sendNext && m.steering)) return;
    const sendNext = q.sendNext;
    q.sendNext = undefined;
    if (!sendNext) q.wanted.clear();

    if (q.messages.some(m => m.botQueue)) {
      this.refreshBotPauseState(threadId);
    }

    const next = sendNext
      ? q.messages.find(m => m.id === sendNext)
      : status === 'completed'
        ? this.nextDrainable(threadId)
        : undefined;

    // A git change waiting for this turn goes first; the message follows once it has run.
    if (next && !this.deps.running(threadId) && !this.waits(threadId))
      return this.send(threadId, next.id);

    // Another turn is starting already: this one waits for that as if it had come meanwhile.
    if (next && this.starting(threadId)) {
      if (sendNext) q.wanted.set(next.id, 'interrupt');
      else q.due.add(next.id);
    }

    this.changed(threadId);
  }

  /**
   * Returns the next message eligible to auto-send: regular messages always go first; bot-queued messages only go
   * when the bot queue is not paused.
   */
  private nextDrainable(threadId: string): QueuedMessage | undefined {
    const q = this.threads.get(threadId);
    if (!q) return undefined;
    const regular = q.messages.find(m => !m.botQueue && !m.steering);
    if (regular) return regular;
    if (q.botPaused || this.deps.botHeld?.(threadId)) return undefined;

    return q.messages.find(m => m.botQueue && !m.steering);
  }

  private tryDrainBotQueue(threadId: string): void {
    const q = this.threads.get(threadId);
    if (!q || q.botPaused || this.deps.botHeld?.(threadId)) return;

    if (this.deps.archived?.(threadId)) {
      this.clear(threadId);

      return;
    }

    if (this.deps.running(threadId) || this.deps.contextFull?.(threadId))
      return;
    // Regular user messages take priority.
    if (q.messages.some(m => !m.botQueue)) return;
    const next = q.messages.find(m => m.botQueue);
    if (!next) return;
    if (this.waits(threadId)) q.due.add(next.id);
    else this.send(threadId, next.id);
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

  private clearStallTimer(q: ThreadQueue): void {
    if (q.stallTimer) {
      clearTimeout(q.stallTimer);
      q.stallTimer = undefined;
    }
  }

  private send(
    threadId: string,
    id: string,
    opts?: {fromQueue?: boolean},
  ): void {
    const q = this.queue(threadId);
    const message = q.messages.find(m => m.id === id);
    if (!message) return;
    const prevManualPaused = q.botManualPaused;
    q.messages = q.messages.filter(m => m.id !== id);
    q.due.delete(id);
    q.wanted.delete(id);
    q.sending = true;

    if (!q.messages.some(m => m.botQueue)) {
      this.clearStallTimer(q);
      q.botPaused = false;
      q.botPauseReason = undefined;
      q.botManualPaused = undefined;
    }

    // Sending saves it again under the same id, for real this time.
    q.kept.delete(id);

    const failed = (err: unknown) => {
      q.drainingBot = false;
      q.sending = false;
      // It stays first in line, for the user or the next message to try again.
      q.messages.unshift(message);
      if (!this.deps.running(threadId)) q.due.add(id);
      // What the user chose for the others was meant for this start, not for whichever turn comes next.
      q.wanted.clear();

      if (message.botQueue) {
        q.botManualPaused = prevManualPaused;
        this.refreshBotPauseState(threadId);
      }

      console.error("Couldn't send a queued message:", err);
    };

    const done = () => {
      q.sending = false;
      this.release(threadId);
    };

    q.drainingBot = Boolean(message.botQueue);

    try {
      // Only one that waited may have a save to wait for; any other goes out at once.
      const started =
        this.deps.keep && opts?.fromQueue !== false
          ? q.saving.then(() => this.deps.start(threadId, message, opts))
          : this.deps.start(threadId, message, opts);

      if (started)
        void started.then(done, err => {
          failed(err);
          this.changed(threadId);
        });
      else done();
    } catch (err) {
      failed(err);
    }

    this.changed(threadId);
  }

  private queue(threadId: string): ThreadQueue {
    let q = this.threads.get(threadId);

    if (!q) {
      q = {
        messages: [],
        kept: new Map(),
        saving: Promise.resolve(),
        due: new Set(),
        wanted: new Map(),
      };

      this.threads.set(threadId, q);
    }

    return q;
  }

  private changed(threadId: string): void {
    const q = this.threads.get(threadId);
    if (q) this.save(threadId, q);
    this.deps.onChanged(
      threadId,
      [...this.list(threadId)].map(m => ({...m})),
      this.botQueueState(threadId),
    );
  }
}

const savedForm = ({
  steering: _steering,
  interrupting: _interrupting,
  ...message
}: QueuedMessage): string => JSON.stringify({...message, steering: false});
