import type {CoreEventInput} from '@n8n-werk/protocol';
import {
  APICallError,
  type LanguageModel,
  type ModelMessage,
  RetryError,
} from 'ai';

import type {Sandbox} from '../../execution/sandbox.ts';
import {textLength} from '../../intelligence/context/context-breakdown.ts';
import {
  changedFiles,
  hashFiles,
  latestObservation,
  latestResume,
  type MemoryEvent,
  type MemoryModel,
  observe,
  resumeFrom,
  touchedFiles,
  withObservation,
  withResume,
} from '../../intelligence/memory/index.ts';
import {turnStarts} from '../../intelligence/memory/marks.ts';
import type {
  MemoryPolicy,
  ModelHarness,
} from '../../intelligence/models/harness/harness.ts';
import type {ProviderOptions} from '../../intelligence/models/model-config.ts';
import {withUsage} from '../../intelligence/models/usage/meter.ts';
import {MEMORY_EVENT, ROLE} from '../../shared/constants.ts';
import {errorMessage} from '../../shared/errors.ts';
import {estimateTokens} from '../../shared/units.ts';
import type {Tool} from '../capabilities/tools/define-tool.ts';
import type {ContextBudget} from './context-budget.ts';

/**
 * When to write observations and resume from them, over the model harness's policy; see memory/index.ts. Without a
 * known context window, the shares never apply: turns aren't observed (unless one would overrun), the log is never
 * reflected, and an expired cache always resumes from what observations there are.
 */
interface MemoryOptions extends Partial<MemoryPolicy> {
  /** The model the Observer and Reflector run on; the session's own by default. A cheap, fast one is best. */
  model?: MemoryModel;
  /** Long-term memory as rendered for the prompt, shown to the Observer so it doesn't suggest keeping it again. */
  longTerm?: () => Promise<string | undefined>;
  /** Whether to run post-turn observation when a turn finishes (default true; mid-turn compaction still runs). */
  observeOnFinish?: boolean;
}

/** A child gets the window policy, but no observer configuration or long-term memory ports. */
export type MemoryMode = boolean | MemoryOptions | 'compaction-only';

/**
 * The policy before the model harness adjusts it. Every provider is taken to cache the prompt, and to keep it 5
 * minutes after the last call, unless a harness layer knows better.
 */
const MEMORY_DEFAULTS: MemoryPolicy = {
  // Half of observeAtShare: when the cache expires, at most this much history isn't observed yet and is sent whole.
  observeNewShare: 0.1,
  observeMidTurnAtShare: 0.6,
  waitAtShare: 0.8,
  observeAtShare: 0.2,
  reflectAtShare: 0.15,
  reflectToShare: 0.09,
  workingSetShare: 0.01,
  cacheTtlMs: 5 * 60_000,
  retryMs: 30_000,
};

type MemorySettings = MemoryPolicy & {
  model: MemoryModel;
  observeOnFinish?: boolean;
};

/** Most Observer calls for one observation after a turn; see `observe`. */
const MAX_OBSERVER_BATCHES = 5;

/** Failed observations in a row after which a too-full turn stops waiting for the Observer; see `keepFitting`. */
const MAX_FORCED_FAILURES = 2;

/** Most of the smaller window one Observer call reads; see `writeObservation`. */
const OBSERVER_BATCH_SHARE = 0.5;

/**
 * Fewest tokens one Observer call is sent on a retry, however often it has failed: a smaller batch takes so little
 * time that what's left is the model's speed, not the batch.
 */
const MIN_RETRY_BATCH_TOKENS = 8_000;

/** Most one observation may take, all its Observer and Reflector calls together; past it, it fails. */
const OBSERVATION_TIMEOUT_MS = 5 * 60_000;

/**
 * Share of the context window kept verbatim at the tail of a running turn when mid-turn compaction observes it, so the
 * model doesn't lose the files it just read and immediately re-read them in a loop.
 */
const MID_TURN_KEEP_SHARE = 0.15;

/**
 * Share of the context window a mid-turn observation must actually cover before leaving a verbatim tail is worth it;
 * when a single huge step fills the window, there is no earlier boundary that frees meaningful room, so observe all of
 * it instead.
 */
const MID_TURN_MIN_COVER_SHARE = 0.2;

/** Failures in a row after which a failed observation isn't tried again until a turn ends; see `scheduleRetry`. */
const MAX_OBSERVER_RETRIES = 3;

const PERMANENT_OBSERVER_STATUSES = new Set([400, 401, 403, 404, 422]);

/** Permanent 4xx rejections (bad request/auth/model) will fail identically on retry, so skip automatic retries. */
function isPermanentObserverError(err: unknown): boolean {
  const unwrapped = RetryError.isInstance(err) ? err.lastError : err;

  return (
    APICallError.isInstance(unwrapped) &&
    unwrapped.statusCode !== undefined &&
    PERMANENT_OBSERVER_STATUSES.has(unwrapped.statusCode)
  );
}

/**
 * After the Reflector fails, how long observations go without asking it again, so each one isn't held up by another
 * try likely to fail the same way. The log grows meanwhile, up to `REFLECT_CEILING_SHARE`; one that fails past that
 * isn't tried again at all until the rest is over.
 */
const REFLECT_COOLDOWN_MS = 5 * 60_000;

/** Share of the smaller window past which the log is reflected once more even during the cooldown: too long to carry around. */
const REFLECT_CEILING_SHARE = 0.25;

/** The least of the window a turn adds after continuing from observations before an overflow is worth covering again. */
const OVERFLOW_MIN_NEW_SHARE = 0.05;

/** The log size, in tokens, past which it's shortened even while reflection is put off. */
const reflectCeiling = (window: number, memory: MemorySettings) =>
  Math.floor(window * Math.max(memory.reflectAtShare, REFLECT_CEILING_SHARE));

/** The session options the memory reads. */
interface MemorySchedulerOptions {
  model: LanguageModel;
  modelId?: string;
  providerOptions?: ProviderOptions;
  sandbox: Sandbox;
  contextWindow?: number;
  loadTools?: unknown;
  memory?: MemoryMode;
  onMemory?: (event: MemoryEvent) => void;
}

/** What the scheduler needs of the session it keeps fitting. */
export interface MemoryHost {
  readonly opts: MemorySchedulerOptions;
  readonly messages: ModelMessage[];
  readonly budget: ContextBudget;
  harness(): ModelHarness;
  /** When the last model call ended, which is when the provider's cache was last refreshed. */
  lastCallAt(): number | undefined;
  running(): boolean;
  signal(): AbortSignal | undefined;
  emit(event: CoreEventInput): void;
  /** The history changed from `index` on; the next checkpoint must cover it. */
  changedFrom(index: number): void;
  checkpoint(): void;
  dropThinking(from: number): boolean;
  toolByModelName(name: string): Tool | undefined;
}

/**
 * Observational memory for one session: writes observations of a long thread in the background (Observer and
 * Reflector), retries them when they fail, and continues the conversation from them when the prompt cache expired or
 * the window is filling up.
 */
export class MemoryScheduler {
  /** The observation being written, if any. */
  observing: Promise<void> | undefined;
  /**
   * Observations that failed in a row. Past `MAX_FORCED_FAILURES`, a turn that's too full stops waiting on new ones and
   * goes on without, so a broken memory model can't hold every step up for the Observer's whole timeout.
   */
  private observeFailures = 0;
  /** Counts the times turns were taken back, so an observation written meanwhile knows its messages may be gone. */
  private takenBack = 0;
  /** The retry of a failed observation, scheduled; see `observe`. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Until when the Reflector rests after failing, as a time rather than a timer: nothing to clear. See `REFLECT_COOLDOWN_MS`. */
  private reflectPausedUntil = 0;
  /** The same after failing on a log past `REFLECT_CEILING_SHARE`, when nothing cuts the rest short. */
  private ceilingPausedUntil = 0;

  constructor(private readonly host: MemoryHost) {}

  get compactionOnly(): boolean {
    return this.host.opts.memory === 'compaction-only';
  }

  private get onMemory() {
    return this.compactionOnly ? undefined : this.host.opts.onMemory;
  }

  /**
   * The share of the window at which this session compacts on its own (`waitAtShare`), or undefined when it doesn't:
   * memory is off, no window is known, or the Observer keeps failing. The agent is then told compaction is coming
   * rather than told to wrap up.
   */
  compactsAt(): number | undefined {
    const memory = this.settings;
    if (!memory || !this.host.opts.contextWindow) return undefined;
    if (this.observeFailures >= MAX_FORCED_FAILURES) return undefined;

    return memory.waitAtShare;
  }

  atWaitThreshold(memory = this.settings): boolean {
    return !!memory && this.host.budget.windowShare() >= memory.waitAtShare;
  }

  /** Where the conversation last continued from observations, so a note can be given again after each compaction. */
  compactions(): number {
    return latestResume(this.host.messages)?.from ?? 0;
  }

  /** The memory settings, or undefined when it's off. */
  get settings(): MemorySettings | undefined {
    const {opts} = this.host;
    const opt = opts.memory ?? Boolean(opts.loadTools);
    if (opt === false) return undefined;
    const own = {
      model: opts.model,
      providerOptions: opts.providerOptions,
      ...(opts.contextWindow && {contextWindow: opts.contextWindow}),
    };

    const harness = this.host.harness();
    const policy = harness.memory(
      {...MEMORY_DEFAULTS},
      {contextWindow: opts.contextWindow},
    );

    if (opt === 'compaction-only')
      return {
        ...policy,
        model: {...own, ...harness.compactionLimits},
        observeOnFinish: false,
      };

    return {...policy, model: own, ...(opt === true ? {} : opt)};
  }

  /** A turn was taken back: observations being written of it are dropped. */
  tookBack(): void {
    this.takenBack++;
  }

  /** Waits for an in-flight observation to finish, or stops waiting if `signal` aborts. */
  async drain(signal?: AbortSignal): Promise<void> {
    const inFlight = this.observing;
    if (!inFlight || signal?.aborted) return;

    await new Promise<void>(resolve => {
      const done = () => {
        signal?.removeEventListener('abort', done);
        resolve();
      };

      signal?.addEventListener('abort', done, {once: true});
      void inFlight.finally(done);
    });
  }

  /** Stops the scheduled retry, if any. */
  dispose(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.reflectPausedUntil = 0;
    this.ceilingPausedUntil = 0;
  }

  /**
   * Whether a conversation this big takes `observeAtShare` of the window: below that, a small one costs little to cache
   * again, and observations would lose detail for nothing. Always, with no window known.
   */
  private worthResuming(sent: number, memory: MemorySettings): boolean {
    const window = this.host.opts.contextWindow;

    return !window || sent >= window * memory.observeAtShare;
  }

  /**
   * The window the memory's sizes are shares of: the thread model's, or the memory model's when that's smaller, as the
   * Observer and Reflector must be able to read what they're given. Undefined when neither is known.
   */
  private memoryWindow(memory: MemorySettings): number | undefined {
    const windows = [
      this.host.opts.contextWindow,
      memory.model.contextWindow,
    ].filter((w): w is number => Boolean(w));

    return windows.length ? Math.min(...windows) : undefined;
  }

  /**
   * Whether the conversation, as the next request sends it, takes `observeMidTurnAtShare` of the window: a turn started
   * like that would be told to observe at its first step, so it starts from observations already written instead.
   */
  crowded(): boolean {
    const memory = this.settings;

    return (
      Boolean(memory && this.host.opts.contextWindow) &&
      this.host.budget.windowShare() >= memory!.observeMidTurnAtShare
    );
  }

  /**
   * Starts the turn at `turnStart` from the newest observation instead of the whole history, when the cache has expired
   * since the last model call, so sending the history again would mean caching all of it again. The last call is this
   * session's, or after a restart the one the observation recorded. Returns whether it did.
   *
   * `full` starts from observations even with the cache fresh: `over` when the conversation no longer fits the window
   * (observations were brought up to date for it), `crowded` when it takes most of it; see `crowded`. Caching the
   * shorter conversation once costs less than sending the long one with every step of the turn.
   */
  async resume(turnStart: number, full?: 'over' | 'crowded'): Promise<boolean> {
    const memory = this.settings;
    if (!memory) return false;
    const {messages, budget, opts} = this.host;
    const overLimit = full === 'over';
    let found = latestObservation(messages.slice(0, turnStart));
    if (!found) return false;

    // Crowded but already continuing from this observation: starting from it again frees nothing.
    if (
      full === 'crowded' &&
      (latestResume(messages)?.from ?? 0) >=
        (resumeFrom(messages, found.observation.covers) ?? 0)
    )
      full = undefined;
    const lastCallAt = this.host.lastCallAt();
    const idleMs = Date.now() - Math.max(lastCallAt ?? 0, found.observation.at);

    // Written while the thread ran on another model, and no call on this one yet: nothing of it is cached here.
    const {cacheModel} = found.observation;
    const switched =
      lastCallAt === undefined &&
      Boolean(cacheModel) &&
      cacheModel !== opts.modelId;

    if (idleMs <= memory.cacheTtlMs && !full && !switched) return false;
    // The whole conversation as it's sent now; a small one costs little to cache again, and observations would lose
    // detail for nothing.
    const sent = budget.sentTokens(turnStart);
    const tokensBefore = budget.contextTokens > 0 ? budget.contextTokens : sent;
    if (
      !overLimit &&
      !this.worthResuming(Math.max(budget.contextTokens, sent), memory)
    )
      return false;

    // An observation still being written covers more; resuming from the one before would leave it unused. Merely
    // crowded, the turn doesn't hold up for it: the next turn starts from it.
    if (this.observing && full !== 'crowded') {
      await this.observing;
      found = latestObservation(messages.slice(0, turnStart)) ?? found;
    }

    const from = resumeFrom(messages, found.observation.covers);
    if (from === undefined || (latestResume(messages)?.from ?? 0) >= from)
      return false;
    const changed = await changedFiles(
      opts.sandbox,
      found.observation.files,
    ).catch(() => []);

    // The steps since the observation are sent again, now after the observations instead of the history they followed.
    this.host.dropThinking(from);
    messages[turnStart] = withResume(messages[turnStart]!, {
      from,
      observation: found.index,
      changed,
    });

    this.host.changedFrom(turnStart);
    this.host.checkpoint();
    this.onMemory?.({
      type: MEMORY_EVENT.resumed,
      from,
      observation: found.index,
      idleMs,
      changed,
    });

    this.host.emit({
      type: 'memory.updated',
      phase: 'resumed',
      ...(full && {reason: 'limit' as const}),
      tokensBefore,
      tokensAfter: found.observation.tokens,
    });

    budget.unmeasure();

    return true;
  }

  /**
   * After a turn on a long thread, has the Observer add what happened since the last observation to the log, and the
   * Reflector condense it if it grew too big. In the background; the next turn can start meanwhile.
   */
  observe(
    force = false,
    covers = this.host.messages.length,
    retry = false,
    skipDurable = false,
  ): void {
    const memory = this.settings;
    if (!memory || this.observing) return;
    // Only the in-turn paths (including overflow recovery) ask for a non-durable observation.
    const turn = this.compactionOnly ? this.host.signal() : undefined;
    if (this.compactionOnly && (!skipDurable || !turn || turn.aborted)) return;
    const {messages, budget, opts} = this.host;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    // Observations are of use once a resume may start from them, so not before the thread is big enough for one; that
    // takes knowing the window.
    if (
      !force &&
      (!opts.contextWindow ||
        !this.worthResuming(budget.sentTokens(covers), memory))
    )
      return;
    const previous = latestObservation(messages)?.observation;
    if (previous?.covers === covers) return;
    // After the first observation, wait until enough has happened since to be worth writing up, as a share of the
    // smaller window: the Observer must be able to read it.
    const window = this.memoryWindow(memory);

    // A retry catches up on what the failed one couldn't, whatever its size.
    if (!force && !retry && previous && window) {
      const fresh = estimateTokens(
        textLength(messages.slice(previous.covers, covers)),
      );

      if (fresh < window * memory.observeNewShare) return;
    }

    const startedAt = Date.now();
    const pending = covers - (previous?.covers ?? 0);
    this.host.emit({
      type: 'memory.updated',
      phase: 'observing',
      messages: pending,
      ...(force && {forced: true}),
    });

    const failed = (error: string, takenBack = false, retryable = true) => {
      if (turn?.aborted) return;
      if (!takenBack) this.observeFailures++;
      const durationMs = Date.now() - startedAt;
      const retrying =
        retryable &&
        !this.compactionOnly &&
        !takenBack &&
        this.observeFailures <= MAX_OBSERVER_RETRIES;

      this.host.emit({
        type: 'memory.updated',
        phase: 'failed',
        // Provider errors can quote the private observer request.
        ...(!this.compactionOnly && {error}),
        durationMs,
        messages: pending,
        failures: this.observeFailures,
        ...(retrying && {retrying: true}),
      });

      this.onMemory?.({
        type: MEMORY_EVENT.failed,
        error,
        durationMs,
        messages: pending,
        failures: this.observeFailures,
      });

      if (retrying) this.scheduleRetry();
    };

    // After a turn, a backlog too big for a few Observer calls is caught up over the next turns (or in chunks by
    // `condense`, so each chunk checkpoints its progress instead of risking a single timeout losing all of it).
    // After a failure, one call at a time, so each try is short and its work kept.
    const write = () =>
      this.writeObservation(
        memory,
        covers,
        this.observeFailures > 0 ? 1 : MAX_OBSERVER_BATCHES,
        startedAt,
        skipDurable,
        turn,
      );

    this.observing = (turn ? withUsage({privateContent: true}, write) : write())
      .then(written => {
        if (written) this.observeFailures = 0;
        else failed('The turn it covered was taken back meanwhile', true);
      })
      .catch(err =>
        failed(errorMessage(err), false, !isPermanentObserverError(err)),
      )
      .finally(() => {
        this.observing = undefined;
      });
  }

  /**
   * Tries a failed observation again on demand, resetting the consecutive failure count so automatic retries and
   * forced mid-turn waits work again if this attempt also fails.
   */
  retry(): void {
    if (this.observing || this.host.running()) return;
    this.observeFailures = 0;
    this.observe(false, this.host.messages.length, true);
  }

  /**
   * Tries a failed observation again after a pause, between turns: the next turn's end would be too late when the
   * backlog it leaves is what makes the turn slow. A running turn tries again itself, in `keepFitting` and at its end.
   */
  private scheduleRetry(): void {
    const memory = this.settings;
    if (!memory || this.observeFailures > MAX_OBSERVER_RETRIES) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.host.running())
        this.observe(false, this.host.messages.length, true);
    }, memory.retryMs);

    this.retryTimer.unref?.();
  }

  /**
   * Between the steps of a long turn, keeps it inside the context window: past `observeMidTurnAtShare` the Observer writes up
   * the turn so far in the background, past `waitAtShare` (or over the window) the turn waits for that, and once
   * observations of part of this turn are ready, it continues from them and the steps since.
   */
  async keepFitting(turnStart: number): Promise<void> {
    const memory = this.settings;
    if (!memory || !this.host.opts.contextWindow) return;
    const {budget} = this.host;
    const tooFull = () =>
      this.atWaitThreshold(memory) || budget.overLimit() > 0;

    // Delay cache-busting mid-turn resume until we're actually near waitAtShare,
    // while still pre-computing observations in the background at observeMidTurnAtShare so resume is instant.
    if (tooFull()) {
      await this.continueMidTurn(turnStart);
    }

    if (tooFull() && this.observing) {
      await this.observing;
      await this.continueMidTurn(turnStart);
    }

    // The Observer keeps failing: going on without it beats waiting out its timeout at every step.
    if (this.observeFailures >= MAX_FORCED_FAILURES) return;

    if (tooFull()) {
      if (this.worthBlockingMidTurn(turnStart, memory)) {
        this.observe(true, this.midTurnCovers(turnStart), false, true);
        await this.observing;
        await this.continueMidTurn(turnStart);
      }
    } else if (
      // While an observation runs, `observe` does nothing: no need to work out what the next one would cover.
      !this.observing &&
      budget.windowShare() >= memory.observeMidTurnAtShare
    ) {
      const covers = this.midTurnCovers(turnStart);
      const {messages} = this.host;
      const previous = latestObservation(messages)?.observation;
      // Where what this turn has written up or continued from ends; not past `turnStart` when nothing is yet.
      const since = Math.max(
        previous?.covers ?? 0,
        latestResume(messages)?.from ?? 0,
      );

      const window = this.memoryWindow(memory);
      const enoughNew =
        since <= turnStart ||
        !window ||
        estimateTokens(textLength(messages.slice(since, covers))) >=
          window * memory.observeNewShare;

      if (enoughNew) {
        this.observe(true, covers, false, true);
      }
    }
  }

  /** Tokens added since the turn last continued from observations; undefined when it hasn't yet. */
  private addedSinceResume(turnStart: number): number | undefined {
    const {messages} = this.host;
    const from = latestResume(messages)?.from ?? 0;

    return from > turnStart
      ? estimateTokens(textLength(messages.slice(from)))
      : undefined;
  }

  /**
   * Whether waiting for an observation frees enough room to be worth it. Compacting only what a step or two added
   * would lose the prompt cache at every step for nothing, so after the turn's first compaction there has to be enough
   * new to cover. Over the window, that's more than the overage, or a log the Reflector can still shorten: otherwise the
   * turn ends as out of context instead of paying for compactions that can't make it fit.
   */
  private worthBlockingMidTurn(
    turnStart: number,
    memory: MemorySettings,
  ): boolean {
    const added = this.addedSinceResume(turnStart);
    const window = this.memoryWindow(memory);
    if (added === undefined || !window) return true;
    const over = this.host.budget.overLimit();
    if (over <= 0) return added >= window * memory.observeNewShare;
    if (added > over) return true;
    const log = latestObservation(this.host.messages)?.observation;

    return (
      log !== undefined &&
      Date.now() >= this.ceilingPausedUntil &&
      Math.max(log.tokens, estimateTokens(log.observations.length)) >
        reflectCeiling(window, memory)
    );
  }

  /**
   * Recovery when a provider rejects a request for context overflow despite the budget estimate: forces a
   * full observation (no verbatim tail) and resumes from it, either mid-turn or at the turn boundary. Returns whether
   * the conversation was shortened so the caller can retry the step once. Not when the turn just continued from
   * observations: with little added since, covering that wouldn't make it fit.
   */
  async recoverFromOverflow(turnStart: number): Promise<boolean> {
    const memory = this.settings;
    if (!memory) return false;
    const {messages} = this.host;

    if (this.observing) {
      await this.observing;
      if (await this.continueMidTurn(turnStart)) return true;
    }

    const last = messages.length;

    if (last > turnStart + 1 && messages[last - 1]?.role === ROLE.tool) {
      const added = this.addedSinceResume(turnStart);
      const window = this.memoryWindow(memory);
      if (
        added !== undefined &&
        window &&
        added < window * OVERFLOW_MIN_NEW_SHARE
      )
        return false;

      this.observe(true, this.midTurnCovers(turnStart, true), false, true);
      await this.observing;

      return this.continueMidTurn(turnStart);
    }

    if (turnStart > 0) {
      await this.condense(turnStart);

      return this.resume(turnStart, 'over');
    }

    return false;
  }

  /**
   * Where a mid-turn observation should stop so the tail of the turn stays verbatim across the resume: the latest tool
   * result that leaves up to `MID_TURN_KEEP_SHARE` of the window untouched, provided what's before it still covers at
   * least `MID_TURN_MIN_COVER_SHARE` of the window since the last observation or resume and `fixed + observations + tail`
   * fits under `waitAtShare`. Falls back to the full turn when `forceFull`, already over the window, or no earlier
   * boundary fits.
   */
  private midTurnCovers(turnStart: number, forceFull = false): number {
    const {messages, opts, budget} = this.host;
    const total = messages.length;
    const window = opts.contextWindow;
    if (!window || forceFull || budget.overLimit() > 0) return total;

    const floor = Math.max(
      turnStart + 1,
      latestObservation(messages)?.observation.covers ?? 0,
      latestResume(messages)?.from ?? 0,
    );

    const keepBudget = window * MID_TURN_KEEP_SHARE;
    const minCover = window * MID_TURN_MIN_COVER_SHARE;

    // Walk back across completed steps (ending on a tool-result message) while the tail fits in `keepBudget`.
    let tailTokens = 0;
    let chosen: number | undefined;
    let chosenTailTokens = 0;

    for (let i = total - 1; i > floor; i--) {
      const msg = messages[i];
      if (!msg) continue;
      tailTokens += estimateTokens(textLength([msg]));
      if (tailTokens > keepBudget) break;

      if (messages[i - 1]?.role === ROLE.tool) {
        chosen = i;
        chosenTailTokens = tailTokens;
      }
    }

    if (chosen === undefined) return total;
    const memory = this.settings;
    const fixedTokens = budget.sentTokens(0);
    const obsTokens = latestObservation(messages)?.observation.tokens ?? 0;

    if (
      memory &&
      fixedTokens + obsTokens + chosenTailTokens >=
        window * memory.observeMidTurnAtShare
    )
      return total;

    const coveredTokens = estimateTokens(
      textLength(messages.slice(floor, chosen)),
    );

    return coveredTokens >= minCover ? chosen : total;
  }

  /**
   * Continues the running turn from the newest observation, when it covers part of this turn that the model is still
   * sent in full: the model gets the observations, then the steps after them. Returns whether it did.
   */
  private async continueMidTurn(turnStart: number): Promise<boolean> {
    const {messages, budget, opts} = this.host;
    const found = latestObservation(messages);
    if (!found) return false;
    const {covers} = found.observation;
    const carrier = messages[covers - 1];
    if (
      covers <= turnStart ||
      carrier?.role !== ROLE.tool ||
      found.index !== covers - 1
    )
      return false;
    if ((latestResume(messages)?.from ?? 0) >= covers) return false;
    const tokensBefore = budget.nextRequestTokens();
    const changed = await changedFiles(
      opts.sandbox,
      found.observation.files,
    ).catch(() => []);

    // The steps taken while the observation was written are sent again, now after it instead of the turn so far.
    this.host.dropThinking(covers);
    messages[covers - 1] = withResume(carrier, {
      from: covers,
      observation: found.index,
      changed,
    });

    this.host.changedFrom(covers - 1);
    this.host.checkpoint();
    budget.unmeasure();
    this.onMemory?.({
      type: MEMORY_EVENT.resumed,
      from: covers,
      observation: found.index,
      idleMs: 0,
      changed,
    });

    this.host.emit({
      type: 'memory.updated',
      phase: 'resumed',
      reason: 'limit',
      midTurn: true,
      tokensBefore,
      tokensAfter: budget.nextRequestTokens(),
    });

    return true;
  }

  /**
   * Waits for observations of everything before `turnStart`, writing them in chunks until `turnStart` is covered,
   * `signal` aborts, or an observation makes no progress. Returns whether `turnStart` is covered.
   */
  async condense(turnStart: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    await this.observing;

    while (true) {
      if (signal?.aborted) return false;

      const covered =
        latestObservation(this.host.messages.slice(0, turnStart))?.observation
          .covers ?? 0;

      if (covered >= turnStart) return true;
      this.observe(true, turnStart, false, true);
      await this.observing;

      const after =
        latestObservation(this.host.messages.slice(0, turnStart))?.observation
          .covers ?? 0;

      if (after <= covered) return false;
    }
  }

  /** Writes the observation of the first `covers` messages; false when there was nothing left to write it on. */
  private async writeObservation(
    memory: MemorySettings,
    upTo: number,
    maxBatches?: number,
    startedAt = Date.now(),
    skipDurable = false,
    turn?: AbortSignal,
  ): Promise<boolean> {
    const {messages, opts} = this.host;
    if (!messages[upTo - 1]) return false;
    const takenBack = this.takenBack;
    const before = messages.slice(0, upTo);
    // The turn's last call, which the cache's age counts from; the Observer's own calls don't refresh it.
    const lastCallAt = this.host.lastCallAt() ?? Date.now();
    const previous = latestObservation(before)?.observation;
    const start = previous?.covers ?? 0;
    const window = this.memoryWindow(memory);
    const preTouched = touchedFiles(
      before,
      name => this.host.toolByModelName(name)?.spec,
    );

    const [longTerm, preFiles] = await Promise.all([
      !skipDurable && typeof opts.memory === 'object'
        ? opts.memory.longTerm?.().catch(() => undefined)
        : Promise.resolve(undefined),
      hashFiles(opts.sandbox, preTouched),
    ]);

    // A retry after a failure, which on a slow memory model is most often this observation running out of time: each
    // try reads half what the one before did, and leaves the rewrite for later, so it's short and its work is kept.
    const retrying = this.observeFailures > 0;
    // Only in the background: blocking compaction must reach the running turn to free its space, which a smaller
    // batch may stop short of.
    const shrinkBy = skipDurable
      ? 0
      : Math.min(this.observeFailures, MAX_OBSERVER_RETRIES);

    // During blocking in-turn / overflow compaction (`skipDurable: true`), defer reflection
    // unless the log has crossed the emergency ceiling so a 120–210s Reflector call never
    // stalls a running coding turn. Post-turn background observations still reflect normally.
    const reflectDeferred =
      skipDurable || retrying || Date.now() < this.reflectPausedUntil;

    const reflectPaused = Date.now() < this.ceilingPausedUntil;
    const batchTokens =
      window &&
      Math.max(
        Math.min(MIN_RETRY_BATCH_TOKENS, window * OBSERVER_BATCH_SHARE),
        Math.floor((window * OBSERVER_BATCH_SHARE) / 2 ** shrinkBy),
      );

    const timeout = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
    const result = await observe({
      ...(longTerm && {longTerm}),
      ...(skipDurable && {skipDurable}),
      compactionOnly: this.compactionOnly,
      memory: memory.model,
      previous,
      messages: before.slice(start),
      priorTurns: turnStarts(before.slice(0, start)).length,
      ...(window && {
        ...(!reflectPaused && {
          reflectAboveTokens: reflectDeferred
            ? reflectCeiling(window, memory)
            : Math.floor(window * memory.reflectAtShare),
        }),
        reflectToTokens: Math.floor(window * memory.reflectToShare),
        continueReflecting: !reflectDeferred,
        workingSetTokens: Math.floor(window * memory.workingSetShare),
      }),
      ...(maxBatches !== undefined && {maxBatches}),
      // Batches the size of the smaller window, not the memory model's alone: one call over a huge backlog is slow and
      // the first to time out.
      ...(batchTokens && {batchTokens: Math.floor(batchTokens)}),
      signal: turn ? AbortSignal.any([turn, timeout]) : timeout,
    }).catch((err: unknown) => {
      // The signal's own "The operation was aborted due to timeout" doesn't say what timed out.
      if (timeout.aborted && !turn?.aborted)
        throw new Error(
          `The memory model didn't finish within ${OBSERVATION_TIMEOUT_MS / 60_000} minutes`,
          {cause: err},
        );
      throw err;
    });

    if (turn?.aborted) return false;

    const covers = start + result.count;

    // A failed or non-shrinking rewrite when over the emergency ceiling still leaves an observation
    // to keep; the Reflector rests before it's asked again so mid-turn compaction cannot spin on an
    // unshrinkable block.
    const stillOverCeiling =
      window !== undefined && result.tokens > reflectCeiling(window, memory);

    if (
      result.reflectError !== undefined ||
      (!reflectPaused && !result.reflected && stillOverCeiling)
    ) {
      this.reflectPausedUntil = Date.now() + REFLECT_COOLDOWN_MS;
      if (stillOverCeiling) this.ceilingPausedUntil = this.reflectPausedUntil;
    } else if (result.reflected) this.reflectPausedUntil = 0;

    // Use the file hashes captured before `observe()` ran so edits made while the Observer
    // was in flight are accurately flagged by `changedFiles()` on resume.
    // For partial observations, any covered file pushed past the 40-file cap by the uncovered
    // tail is missing from `preFiles`; hash those covered paths rather than dropping them.
    const files =
      covers === upTo
        ? preFiles
        : await (async () => {
            const coveredPaths = touchedFiles(
              messages.slice(0, covers),
              name => this.host.toolByModelName(name)?.spec,
            );

            const filtered: Record<string, string> = {};
            const missing: string[] = [];

            for (const filePath of coveredPaths) {
              if (filePath in preFiles)
                filtered[filePath] = preFiles[filePath]!;
              else missing.push(filePath);
            }

            if (missing.length > 0) {
              Object.assign(filtered, await hashFiles(opts.sandbox, missing));
            }

            return filtered;
          })();

    // The turn it covers was taken back meanwhile. Compared by count, not identity: messages are replaced in place
    // (thinking dropped, resume marks) without being taken back.
    if (
      turn?.aborted ||
      this.takenBack !== takenBack ||
      messages.length < covers
    )
      return false;
    const current = messages[covers - 1]!;
    const {
      reflected,
      reflectError,
      usage,
      durable,
      count: _,
      ...memoryState
    } = result;

    const model = memory.model.id;
    const cacheModel = opts.modelId;
    messages[covers - 1] = withObservation(current, {
      ...memoryState,
      covers,
      at: lastCallAt,
      files,
      reflected,
      usage,
      ...(model && {model}),
      ...(cacheModel && {cacheModel}),
      ...(this.compactionOnly && {compactionOnly: true}),
    });

    this.host.changedFrom(covers - 1);
    // A running turn's next checkpoint covers it, with that turn's pending results.
    if (!this.host.running()) this.host.checkpoint();
    this.host.emit({
      type: 'memory.updated',
      phase: 'observed',
      reflected,
      tokensBefore: previous?.tokens ?? 0,
      tokensAfter: memoryState.tokens,
      step: usage,
      ...(model && {model}),
      durationMs: Date.now() - startedAt,
      messages: result.count,
    });

    this.onMemory?.({
      type: MEMORY_EVENT.observed,
      durationMs: Date.now() - startedAt,
      covers,
      tokens: memoryState.tokens,
      reflected,
      ...(reflectError !== undefined && {reflectError}),
      usage,
      durable,
      ...(memoryState.observations && {observations: memoryState.observations}),
    });

    return true;
  }
}
