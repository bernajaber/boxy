import {createHash, randomUUID} from 'node:crypto';

import {
  type ApprovalPolicy,
  type Attachment,
  ClientMsg,
  type CoreEvent,
  type CoreEventInput,
  type ExternalOrigin,
  type MessageIntent,
  type RecalledEntry,
  STEERED,
  type TurnStatus,
  type Usage,
} from '@n8n-werk/protocol';
import type {ModelMessage, ToolResultPart} from 'ai';

import type {Jobs} from '../../execution/jobs.ts';
import {SCRIPT_MODE_SECTION} from '../../harness/script-mode.ts';
import {
  DEFAULT_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  fitImages,
  type ImageLimits,
  userContent,
} from '../../intelligence/attachments.ts';
import {
  announcedContext,
  buildContext,
  type ContextSection,
  renderWorkspace,
  renderNotes,
  renderReminder,
  stateOf,
  withContextState,
  workspaceKeyOf,
} from '../../intelligence/context/context-block.ts';
import {
  type PromptSizes,
  promptSizes,
  toolSizes,
} from '../../intelligence/context/context-breakdown.ts';
import {jobNotes} from '../../intelligence/context/job-notes.ts';
import {
  appendToResults,
  contextWindowNotes,
  NoteLedger,
  type NoteMoment,
  type NoteSource,
  type NoteSubject,
  stepBudgetNotes,
  toldIn,
  withNotes,
  withTold,
} from '../../intelligence/context/notes.ts';
import {
  lastStateScript,
  scriptStateNotes,
  usesState,
} from '../../intelligence/context/script-state-notes.ts';
import {buildSystemPrompt} from '../../intelligence/context/system-prompt.ts';
import {workspaceWatch} from '../../intelligence/context/workspace-watch.ts';
import {modelView, withTime} from '../../intelligence/memory/index.ts';
import {
  marksOf,
  turnStarts,
  withoutCompaction,
} from '../../intelligence/memory/marks.ts';
import type {
  CallInfo,
  ModelHarness,
} from '../../intelligence/models/harness/harness.ts';
import {baseModelHarness} from '../../intelligence/models/harness/registry.ts';
import {withUsage} from '../../intelligence/models/usage/meter.ts';
import {modelToolSet} from '../../intelligence/tool-view.ts';
import {
  DEFAULT_MODEL_INPUTS,
  OUTPUT,
  PART,
  ROLE,
} from '../../shared/constants.ts';
import {untilAborted} from '../../shared/signal.ts';
import {wellFormedDeep} from '../../shared/text.ts';
import type {ToolResultMeta} from '../../shared/tool-result.ts';
import {
  type HistoryAccess,
  type ThreadHistoryReader,
} from '../capabilities/history-tool.ts';
import {
  assembleTools,
  NO_PROVIDER,
  type ToolProvider,
} from '../capabilities/providers.ts';
import {specsOf, type Tool} from '../capabilities/tools/define-tool.ts';
import type {Tools} from '../capabilities/tools/registry.ts';
import {
  type BgScriptRecord,
  runScriptTool,
} from '../capabilities/tools/run-script.ts';
import type {ToolNamespace} from '../capabilities/tools/tool-catalog.ts';
import {
  ApprovalFlow,
  narrowerPolicy,
  PausedError,
  waited,
} from '../policy/approval-flow.ts';
import {ContextBudget} from './context-budget.ts';
import {
  classifyEmptyReply,
  decideEmptyRetry,
  emptyReplyMessage,
  incompleteReplyFailure,
  sleepAbortable,
} from './empty-reply.ts';
import {
  contextOverflow,
  errorSource,
  refusalLimits,
  turnErrorMessage,
} from './errors.ts';
import {
  detectModelReroute,
  hasSafetyLimitMarker,
  HELD_BACK_MESSAGE,
  reroutedMessage,
  safetyPolicyError,
} from './safety.ts';

/** Max consecutive steps where the SDK rejected every tool call before failing the turn. */
const MAX_INVALID_STEPS = 4;
import {
  capToolResultOutputs,
  closeUnansweredCalls,
  dropSignedThinking,
  lastAssistantText,
  lastCalls,
  MAX_SEND_TOOL_RESULT_CHARS,
  unansweredNote,
} from './history.ts';
import {MemoryScheduler} from './memory-scheduler.ts';
import {chain} from './middleware.ts';
import {type ModelStepResult, runModelStep} from './model-step.ts';
import {ReadLoopGuard} from './read-loop-guard.ts';
import type {SessionOptions, TurnOptions} from './session-options.ts';
import {type PendingCall, ToolRunner} from './tool-runner.ts';
import type {ChildOptions, ChildRun, OpenTurn, TurnResult} from './types.ts';

export type {SessionOptions} from './session-options.ts';
export type {TurnResult} from './types.ts';

/**
 * One thread's agent loop: takes the user's turns, calls the model step by step and runs the tools it asks for. The rest
 * lives beside it: asking for approval (policy/approval-flow.ts), running tools (tool-runner.ts), observational memory
 * (memory-scheduler.ts), the context window's budget (context-budget.ts) and what a failed turn says (errors.ts).
 */
export class Session {
  readonly id: string;
  private readonly opts: SessionOptions & {
    policy: ApprovalPolicy;
    maxSteps: number;
  };
  private readonly messages: ModelMessage[] = [];
  private tools: Tools;
  private extra: ToolProvider = NO_PROVIDER;
  /** Stops the current provider's change notifications. */
  private unwatch: (() => void) | undefined;
  private systemPrompt: string | undefined;
  private promptSizes: PromptSizes | undefined;
  private toolsStale = false;
  private abort: AbortController | undefined;
  /** Messages the user steered the running turn with, waiting for the agent's next step. */
  private readonly steers: Steer[] = [];
  /** The first steered message is being read into the conversation, so it can no longer be withdrawn. */
  private takingSteer = false;
  /**
   * The agent is writing its reply: a quick reply waits until it's done, so it doesn't land in the middle of the agent's
   * own words.
   */
  private writing = false;
  private seq: number;
  /** How much of `messages` the last checkpoint covered. */
  private checkpointed: number;
  /** What changed in the workspace between turns, when it's watched. */
  private readonly watch: ReturnType<typeof workspaceWatch> | undefined;
  /** The session's own sources of notes the agent is given as things happen; see context/notes.ts. */
  private readonly noteSources: readonly NoteSource[];
  /** When the last model call ended, which is when the provider's cache was last refreshed. */
  private lastCallAt: number | undefined;
  /** Scoped image limits cache (shared per host when provided via `opts.learnedLimits`, never process-global). */
  private readonly learnedLimits: Map<string, Partial<ImageLimits>>;
  /** Boxy's tool names by the names the model sees, for tools the model harness renamed. */
  private modelNames: Record<string, string> = {};
  private readonly budget: ContextBudget;
  private readonly memory: MemoryScheduler;
  private readonly approvals: ApprovalFlow;
  private readonly runner: ToolRunner;
  /** Child runs working right now, with the policy each asked for, so a change of this session's policy reaches them. */
  private readonly children = new Map<Session, ApprovalPolicy>();
  /**
   * Limits lowered this turn after the provider refused a request that carried images without saying what it takes:
   * half of what was sent, so the step made again carries less.
   */
  private turnLimits: Partial<ImageLimits> = {};
  private stepBudget?: NoteSource;
  /** What the last request carried, so a refusal can be met with less. */
  private lastSent = {images: 0, bytes: 0};
  /**
   * The last turn ended because the provider found the request too large, whatever it was estimated at: the next turn
   * continues from observations, as one over the window does.
   */
  private overflowed = false;
  /** What the running turn's message was for, so its cards can expire when nobody is there to answer them. */
  private turnIntent: MessageIntent | undefined;
  /** The running step's tool results before they join `messages`, so context-window notes include them live. */
  private pendingResults: readonly ToolResultPart[] = [];
  private open: OpenTurn | undefined;
  /** Persistent `run_script` heap (`state`) owned by the session so `reloadTools()` never wipes it. */
  private readonly scriptState: Record<string, unknown> = Object.create(null);
  /** Persistent `run_script` background scripts registry owned by the session so `reloadTools()` never loses running/completed scripts. */
  private readonly bgScripts = new Map<string, BgScriptRecord>();
  /** Aborts any background scripts launched by this session when access is revoked. */
  private readonly bgAbort = new AbortController();
  /** The last script of an earlier session that may have used `state`, which this one starts without. */
  private lostState: string | undefined;

  constructor({
    id,
    history,
    initialContextTokens,
    firstSeq,
    open,
    ...opts
  }: SessionOptions) {
    this.id = id ?? randomUUID();
    this.learnedLimits = opts.learnedLimits ?? new Map();

    this.opts = {policy: 'ask', maxSteps: 200, ...opts};
    this.tools = opts.tools ?? {
      run_script: runScriptTool({
        state: this.scriptState,
        bgScripts: this.bgScripts,
        bgSignal: this.bgAbort.signal,
      }),
    };

    this.seq = firstSeq ?? 0;
    if (history) this.messages.push(...history);
    this.checkpointed = this.messages.length;

    // The helpers share this session's options object, so a policy changed mid-turn reaches them too.
    const emit = (event: CoreEventInput) => this.emit(event);
    this.budget = new ContextBudget({
      messages: this.messages,
      systemPrompt: () => this.systemPrompt,
      contextWindow: () => this.opts.contextWindow,
      maxImages: () => this.imageLimits.images,
      acceptsImages: () =>
        (this.opts.modelInputs ?? DEFAULT_MODEL_INPUTS).image,
    });

    if (typeof initialContextTokens === 'number') {
      if (this.messages.length > 0 && initialContextTokens > 0) {
        this.budget.measure(initialContextTokens, this.messages.length);
      }
    } else if (
      initialContextTokens &&
      initialContextTokens.tokens > 0 &&
      initialContextTokens.messages > 0 &&
      initialContextTokens.messages <= this.messages.length
    ) {
      this.budget.measure(
        initialContextTokens.tokens,
        initialContextTokens.messages,
      );
    }

    this.memory = new MemoryScheduler({
      opts: this.opts,
      messages: this.messages,
      budget: this.budget,
      harness: () => this.harness,
      lastCallAt: () => this.lastCallAt,
      running: () => this.running,
      signal: () => this.abort?.signal,
      emit,
      changedFrom: index => this.changedFrom(index),
      checkpoint: () => this.checkpoint(),
      dropThinking: from => this.dropThinking(from),
      toolByModelName: name => this.toolByModelName(name),
    });

    this.approvals = new ApprovalFlow({
      opts: this.opts,
      emit,
      signal: () => this.abort?.signal,
      steered: () => this.steers.length > 0,
      expireAfterMs: () => this.opts.approvalTimeout?.(this.turnIntent),
      saved: requestId => this.opts.saved?.(requestId),
    });

    this.runner = new ToolRunner({
      id: this.id,
      opts: this.opts,
      approvals: this.approvals,
      tools: () => this.tools,
      jobs: () => this.jobs,
      history: () => this.historyAccess(),
      scriptState: () => this.scriptState,
      bgScripts: () => this.bgScripts,
      bgSignal: () => this.bgAbort.signal,
      turnSignal: () => this.abort?.signal,
      onBgScript: (state, stop) => this.opts.onBgScript?.(state, stop),
      steered: () => this.steers.length > 0,
      emit,
      checkpoint: pending => this.checkpoint(pending),
      saved: () => this.saved(),
      spawn: child => this.spawn(child),
    });

    const watching = this.opts.watchWorkspace ?? Boolean(this.opts.loadTools);
    this.watch = watching
      ? workspaceWatch(
          this.opts.sandbox,
          typeof watching === 'object' ? watching : {},
        )
      : undefined;

    const sources: NoteSource[] = [
      ...(this.watch ? [this.watch.source] : []),
      // Sessions that compact on their own are told compaction is coming instead of told to wrap up, which would end
      // turns that compaction lets carry on.
      contextWindowNotes(() => ({
        tokens: this.budget.nextRequestTokens(this.pendingToolMessage()),
        window: this.opts.contextWindow,
        compactAt: this.memory.compactsAt(),
        compactions: this.memory.compactions(),
      })),
      ...(this.jobs ? [jobNotes(this.jobs)] : []),
      scriptStateNotes(() => this.lostState),
      ...(this.opts.notes ?? []),
    ];

    // Job events outside a turn (output, an ending) go out as this session's, continuing its numbering.
    if (this.jobs) this.jobs.onEvent = event => this.emit(event);

    this.noteSources = sources;
    this.open = open;
    // A turn nobody will go on with: its calls without results were cut off mid-run.
    if (open) this.approvals.restore(open.asked);
    else this.closeCalls(() => 'interrupted');
    this.lostState = lastStateScript(this.messages, open?.pending);
  }

  /** Whether this question is about one of the session's own calls: the turn stops there, and the call hasn't run. */
  asks(requestId: string): boolean {
    return this.approvals.questionsAsked.some(a => a.requestId === requestId);
  }

  /** The turn that stopped at a question or was left by another process, until `resume` goes on with it. */
  get openTurn(): OpenTurn | undefined {
    return this.open;
  }

  /** What was reported so far is saved, or the turn was stopped: a stop doesn't wait for storage that hangs. */
  private saved(): Promise<void> {
    return untilAborted(this.opts.saved?.(), this.abort?.signal);
  }

  /**
   * Goes on with the saved turn. A call whose question was answered runs, or is refused, as the answer says; one that was
   * running when its process died is reported to the model as cut off, never run again.
   */
  async resume(options?: TurnOptions): Promise<void> {
    const {open} = this;
    if (!open) throw new Error('This session has no turn to go on with');
    this.open = undefined;

    await this.runTurn(
      '',
      [],
      open.intent,
      undefined,
      options,
      undefined,
      undefined,
      open,
    );
  }

  /** Answers a question for a user who isn't there: its call is skipped, and the turn can go on. */
  expire(requestId: string, afterMs: number): void {
    this.approvals.respond(requestId, {
      approved: false,
      expired: true,
      note: `Nobody answered in ${waited(afterMs)}`,
    });
  }

  /** How many messages the user steered the turn with aren't part of the conversation yet; the last ones sent. */
  get steersWaiting(): number {
    return this.steers.length;
  }

  get running(): boolean {
    return this.abort !== undefined;
  }

  /**
   * What the agent may do without asking, from its next action: the user picked another policy, maybe mid-turn.
   * Subagents running now follow it too, each still capped at the policy it asked for.
   */
  setPolicy(policy: ApprovalPolicy): void {
    this.opts.policy = policy;
    const top = this.opts.parentPolicy ?? policy;

    for (const [child, asked] of this.children) {
      child.opts.parentPolicy = top;
      child.setPolicy(narrowerPolicy(asked, policy));
    }
  }

  /** The thread's background commands, where this session's sandbox can run them. */
  private get jobs(): Jobs | undefined {
    return this.opts.sandbox.longRunning ? this.opts.jobs : undefined;
  }

  /**
   * Settles once the Observer (and Reflector) writing in the background are done; undefined when they aren't running. An
   * observation lands in this session's history after its turn ended; whoever replaces the session waits for this so
   * it isn't lost.
   */
  get memorySettled(): Promise<void> | undefined {
    return this.memory.observing;
  }

  /** The conversation so far, in a form that can be passed back as `history`. */
  get history(): readonly ModelMessage[] {
    return this.memory.compactionOnly ? this.savedHistory(0) : this.messages;
  }

  private savedHistory(at: number): ModelMessage[] {
    const messages = this.messages.slice(at);
    if (!this.memory.compactionOnly) return messages;
    // Thinking signed against a compacted prompt can't be replayed against the full transcript.
    const first = this.messages.find(m => marksOf(m).resume);
    const resume = marksOf(first).resume;
    if (resume) dropSignedThinking(messages, resume.from - at);

    return messages.map(withoutCompaction);
  }

  /** Entry point for all client messages, regardless of transport. */
  async handle(raw: unknown, options?: TurnOptions): Promise<void> {
    const msg = ClientMsg.parse(raw);

    switch (msg.type) {
      case 'session.message':
        await this.runTurn(
          msg.text,
          msg.attachments ?? [],
          msg.intent,
          msg.edited,
          options,
          msg.external,
          msg.typed,
        );

        return;
      case 'approval.respond':
        this.approvals.respond(msg.requestId, {
          approved: msg.decision === 'approve',
          note: msg.note,
          revised: msg.revised,
          ...(msg.remember ? {remember: msg.remember} : {}),
        });

        return;
      case 'session.cancel':
        this.cancel();

        return;
      case 'job.stop':
        this.opts.jobs?.stop(msg.jobId, 'user');

        return;
      case 'memory.retry':
        this.memory.retry();

        return;
    }
  }

  /** Runs one turn and resolves with how it ended. Aborting `signal` cancels it. */
  async run(text: string, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) throw new Error('Cancelled before it started');
    const onAbort = () => this.cancel();
    signal?.addEventListener('abort', onAbort, {once: true});

    try {
      const result = await this.runTurn(text, []);
      if (!result) throw new Error('The turn stopped at a question');

      return result;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Loads the extra tools and their prompt sections again when the next turn starts, e.g. after MCP servers changed.
   * Never mid-turn: a turn keeps one system prompt and tool list throughout, which keeps the prompt cache warm.
   */
  reloadTools(): void {
    this.toolsStale = true;
  }

  /** Resolves once the observation being written, if any, is done; for hosts and tests that need it settled. */
  async settled(): Promise<void> {
    await this.memory.observing;
  }

  /** Stops listening to tool providers. The session can still run; it just won't hear about changes. */
  dispose(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.memory.dispose();
  }

  /** Aborts any background scripts still running in this session (e.g. after thread access was narrowed). */
  stopBackgroundScripts(): void {
    this.bgAbort.abort();
  }

  /** A child run on this session's engine, e.g. a subagent: same ports, no more permissive than this session. */
  private spawn(opts: ChildOptions): ChildRun {
    const deferred = opts.deferred && [...opts.deferred];
    const shared = this.extra.subagent;
    const asked = opts.policy ?? 'read-only';

    const child = new Session({
      id: opts.id,
      model: opts.model ?? this.opts.model,
      providerOptions:
        opts.providerOptions ??
        (opts.model ? undefined : this.opts.providerOptions),
      // A child on another model mustn't inherit this model's quirks.
      modelHarness:
        opts.modelHarness ?? (opts.model ? undefined : this.opts.modelHarness),
      contextWindow: opts.contextWindow ?? this.opts.contextWindow,
      sandbox: opts.sandbox ?? this.opts.sandbox,
      ...(opts.jobs && {jobs: opts.jobs}),
      policy: narrowerPolicy(asked, this.opts.policy),
      ephemeral: this.opts.ephemeral,
      reviewProfile: this.opts.reviewProfile,
      maxSteps: opts.maxSteps,
      // A subagent's job is often only reading, and it has its own step and time limits; nobody is there to continue it.
      readLoopGuard: false,
      ...(this.opts.maxImages !== undefined && {
        maxImages: this.opts.maxImages,
      }),
      tools: opts.tools,
      memory: 'compaction-only',
      // Keep the child's service catalog separate from the tools providers explicitly share.
      ...((deferred || shared) && {
        loadTools: async () => ({
          tools: shared?.tools ?? {},
          sections: shared?.sections,
          deferred,
        }),
        watchWorkspace: false,
      }),
      role: opts.role,
      cacheKey: opts.cacheKey,
      ...(this.opts.workspaceKey && {workspaceKey: this.opts.workspaceKey}),
      // Images its tools return are stored with this thread's; on another model, what it takes isn't known here.
      ...(!opts.model && {
        readAttachment: this.opts.readAttachment,
        saveImage: this.opts.saveImage,
        modelInputs: this.opts.modelInputs,
      }),
      middleware: this.opts.middleware,
      permissions: this.opts.permissions,
      history: opts.history,
      firstSeq: opts.firstSeq,
      ...(opts.notes && {notes: opts.notes}),
      onEvent: opts.onEvent,
      onCheckpoint: opts.onCheckpoint,
      // The top thread's policy, so nested subagents ask exactly when the thread the user sees would.
      parentPolicy: this.opts.parentPolicy ?? this.opts.policy,
      approvalScope: this.opts.approvalScope ?? this.id,
      askApproval: (gate, callId, signal) =>
        this.approvals.request(gate, callId, signal),
      waitForFolder: (directory, signal, noRemember) =>
        this.approvals.waitForFolder(directory, signal, noRemember),
    });

    return {
      get history() {
        return child.history;
      },
      run: async (text, signal) => {
        this.children.set(child, asked);

        try {
          return await child.run(text, signal);
        } finally {
          this.children.delete(child);
        }
      },
    };
  }

  /**
   * Adds a message to the running turn without stopping it: the model gets it before its next call, once the current
   * calls are done. Questions the agent is waiting on close unanswered, as the message stands in for the answers;
   * otherwise the turn would sit on the card with the message unread. Returns false when no turn is running. Messages
   * the turn ends before taking are dropped; the `turn.steered` event says which ones it took.
   */
  steer(
    text: string,
    attachments: Attachment[] = [],
    intent?: MessageIntent,
  ): boolean {
    if (!this.running) return false;
    if (attachments.length && !this.opts.readAttachment)
      throw new Error("This session can't receive attachments");
    const steer: Steer = {text, attachments, ...(intent && {intent})};
    this.steers.push(steer);
    this.replyQuickly(steer);
    // An agent waiting on a command gets the message now rather than when the wait ends.
    this.jobs?.wake();
    this.approvals.repliedInstead();

    return true;
  }

  /**
   * Asks for a quick reply to a steered message, when the session gives them (bots' chats), so the user isn't left
   * waiting for the agent's current step to end. It sees the conversation and the quick replies already shown.
   */
  private replyQuickly(steer: Steer): void {
    const quickReply = this.opts.quickReply;
    if (!quickReply || steer.intent) return;
    const asking = new AbortController();
    steer.asking = asking;
    const shown = this.steers.flatMap((s): ModelMessage[] =>
      s.shown && s.reply
        ? [
            {role: ROLE.user, content: s.text},
            {role: ROLE.assistant, content: s.reply},
          ]
        : [],
    );

    void quickReply({
      history: [...this.messages, ...shown],
      message: steer.text,
      signal: asking.signal,
    })
      .catch(() => null)
      .then(reply => {
        if (asking.signal.aborted || !this.steers.includes(steer)) return;
        steer.asking = undefined;
        if (!reply) return;
        steer.reply = reply;
        this.showReplies();
      });
  }

  /**
   * Shows the steered messages that have a quick reply, each followed by its reply, in the order they were sent: a
   * message whose reply is ready waits for the ones before it, so the conversation reads in order and the host's queue,
   * which takes them off in that order, stays in step. A message being read into the conversation isn't shown here;
   * the agent answers it itself.
   */
  private showReplies(): void {
    if (this.writing) return;

    for (const [i, steer] of this.steers.entries()) {
      if (steer.shown) continue;
      if (!steer.reply || (i === 0 && this.takingSteer)) return;
      steer.shown = true;
      this.emit({
        type: 'turn.steered',
        at: Date.now(),
        text: steer.text,
        ...(steer.attachments.length ? {attachments: steer.attachments} : {}),
        ...(steer.intent && {intent: steer.intent}),
      });

      this.emit({type: 'turn.replied', at: Date.now(), text: steer.reply});
    }
  }

  /**
   * Steered messages already shown with a quick reply that a turn ended before reading (stopped or failed): they go
   * into the conversation anyway, as the user saw them answered and won't send them again.
   */
  private keepShownSteers(): void {
    for (const steer of this.steers.filter(s => s.shown)) {
      steer.asking?.abort();
      this.messages.push(
        withTime(
          {
            role: ROLE.user,
            content: `${steer.text}${repliedNote(steer.reply)}`,
            providerOptions: STEERED,
          },
          Date.now(),
        ),
      );
    }

    // The others stay among `steersWaiting` until the turn is over, as nobody read them.
    const unread = this.steers.filter(s => !s.shown);
    this.steers.splice(0, this.steers.length, ...unread);
  }

  /**
   * Withdraws a steered message the turn hasn't taken yet, by its place among those waiting. False when it's already
   * been taken or is being taken.
   */
  unsteer(index: number): boolean {
    // Messages shown with a quick reply left the user's queue; the index counts the ones still in it.
    const at = index + this.steers.filter(s => s.shown).length;
    if (index < 0 || at >= this.steers.length) return false;
    if (at === 0 && this.takingSteer) return false;
    this.steers.splice(at, 1)[0]?.asking?.abort();

    return true;
  }

  /** Flushes any pending coalesced tool checkpoints before shutdown marks the journal closed. */
  flushPendingCheckpoints(): void {
    this.runner.flushCheckpoint();
  }

  cancel(): void {
    this.abort?.abort();
    this.approvals.cancelAll();
  }

  /** Whether this session currently holds any open or sealed (still-saving) folder approval card. */
  hasActiveFolderCards(): boolean {
    return this.approvals.hasActiveFolderCards();
  }

  /** Checks only this session's local folder approval cards so sibling sessions on the same thread can serialize. */
  waitForFolderLocal(
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
    crossSession = false,
  ): Promise<{summary: string; reason: string} | null> | null {
    return this.approvals.waitForFolderLocal(
      directory,
      signal,
      noRemember,
      crossSession,
    );
  }

  /** Reserves a place in the transcript for a host event without adding to the model's messages. */
  reserveEventSeq(): number {
    return this.seq++;
  }

  private emit(event: CoreEventInput): void {
    this.opts.onEvent({
      ...event,
      sessionId: this.id,
      seq: this.reserveEventSeq(),
    } as CoreEvent);
  }

  private checkpoint(pending: readonly ToolResultPart[] = []): void {
    if (!this.opts.onCheckpoint) return;
    const at = this.checkpointed;
    this.checkpointed = this.messages.length;
    this.opts.onCheckpoint({
      at,
      messages: this.savedHistory(at),
      pending: [...pending],
    });
  }

  /** The history changed from `index` on: the next checkpoint covers it. */
  private changedFrom(index: number): void {
    this.checkpointed = Math.min(this.checkpointed, index);
  }

  /**
   * What's left to run of a saved turn's last reply; undefined when the model goes next. Calls that were running when
   * their process died get a result that says so, in `pending`.
   */
  private reopen(
    open: OpenTurn,
    pending: ToolResultPart[],
  ): PendingCall[] | undefined {
    for (const requestId of open.lost ?? [])
      this.emit({type: 'approval.resolved', requestId, approved: false});

    const {calls, answered} = lastCalls(this.messages);
    const done = new Set([...answered, ...pending.map(p => p.toolCallId)]);
    const left = calls.filter(c => !done.has(c.toolCallId));
    if (left.length === 0 && pending.length === 0) return undefined;
    const waiting = new Set(
      open.asked.filter(a => !a.resolved).map(a => a.callId),
    );

    const refused = new Set(
      open.asked.flatMap(a =>
        a.resolved && !a.resolved.approved ? [a.callId] : [],
      ),
    );

    const names = this.nameTools({
      sessionId: this.id,
      cacheKey: this.opts.cacheKey ?? this.id,
      step: open.steps,
    }).names;

    return left.flatMap((call): PendingCall[] => {
      const id = call.toolCallId;
      const shown = open.started.includes(id);
      // A turn stops at a question only once nothing else is at work, so what hadn't started by then never did.
      const untouched = waiting.size > 0 && !shown;

      if (waiting.has(id) || refused.has(id) || untouched)
        return [
          {
            toolCallId: id,
            toolName: names[call.toolName] ?? call.toolName,
            modelToolName: call.toolName,
            input: call.input,
            ...(shown && {shown}),
          },
        ];

      if (usesState(call.input)) this.lostState = id;
      const output = unansweredNote(call, 'interrupted');
      if (shown)
        this.emit({
          type: 'tool.finished',
          callId: id,
          ok: false,
          summary: 'Cut off',
          output,
        });

      pending.push({
        type: PART.toolResult,
        toolCallId: id,
        toolName: call.toolName,
        output: {type: OUTPUT.text, value: output},
      });

      return [];
    });
  }

  /** Answers the last reply's calls that have no result, so the history stays valid; the next checkpoint covers it. */
  private closeCalls(why: Parameters<typeof closeUnansweredCalls>[1]): void {
    const changed = closeUnansweredCalls(this.messages, why);
    if (changed !== -1) this.changedFrom(changed);
  }

  /**
   * Takes the thinking out of the history from `from` on, once what it was signed against is no longer what the model
   * is sent; the next checkpoint covers it. Returns whether there was any.
   */
  private dropThinking(
    from: number,
    scope: 'anthropic' | 'all' = 'anthropic',
  ): boolean {
    const changed = dropSignedThinking(this.messages, from, scope);
    if (changed === -1) return false;
    this.changedFrom(changed);

    return true;
  }

  private async runTurn(
    text: string,
    attachments: Attachment[],
    intent?: MessageIntent,
    edited?: true,
    options?: TurnOptions,
    external?: ExternalOrigin,
    typed?: true,
    open?: OpenTurn,
  ): Promise<TurnResult | undefined> {
    if (this.running)
      throw new Error('A turn is already running in this session');
    const read = this.opts.readAttachment;
    if (attachments.length && !read)
      throw new Error("This session can't receive attachments");
    const abort = new AbortController();
    this.abort = abort;
    this.turnIntent = intent;
    const usage: Usage = open
      ? {...open.usage}
      : {inputTokens: 0, outputTokens: 0};

    const startedAt = open?.startedAt ?? Date.now();
    const turnStart = open
      ? (turnStarts(this.messages).at(-1) ?? 0)
      : this.messages.length;

    this.turnLimits = {};
    const maxSteps = options?.maxSteps ?? this.opts.maxSteps;
    this.stepBudget = stepBudgetNotes(maxSteps);
    /** Results of the current step's calls, before they join the history as one tool message. */
    const pending: ToolResultPart[] = [...(open?.pending ?? [])];
    this.pendingResults = pending;

    let condenseFailed = false;
    let step = 0;

    const observeOnFinish =
      options?.observeOnFinish ?? this.memory.settings?.observeOnFinish ?? true;

    // Await finish before finally clears this.abort so cancellation still interrupts draining an in-flight observation.
    const finish = async (
      status: TurnStatus,
      error?: string,
      withdrawn?: boolean,
      errorSource?: 'sandbox' | 'safety',
    ): Promise<TurnResult> => {
      // Only a subsequent turn can use this baseline. Keep mid-turn change detection in ephemeral runs.
      if (!this.opts.ephemeral) await this.watch?.snapshot();

      // One-shot threads drain a mid-turn observation. A child discards it when the run ends.
      if (
        !observeOnFinish &&
        !this.memory.compactionOnly &&
        status !== 'failed' &&
        !abort.signal.aborted
      ) {
        await this.memory.drain(abort.signal);
      }

      if (!observeOnFinish && abort.signal.aborted && status !== 'failed')
        status = 'cancelled';

      if (this.checkpointed < this.messages.length) this.checkpoint();

      const result: TurnResult = {
        status,
        text: lastAssistantText(this.messages.slice(turnStart)),
        usage,
        durationMs: Date.now() - startedAt,
        ...(error ? {error} : {}),
      };

      if (status === 'completed' && hasSafetyLimitMarker(result.text)) {
        this.emit({
          type: 'safety.notice',
          kind: 'held-back',
          message: HELD_BACK_MESSAGE,
        });
      }

      this.emit({
        type: 'turn.finished',
        status,
        ...(error ? {error} : {}),
        ...(errorSource ? {errorSource} : {}),
        usage,
        durationMs: result.durationMs,
        ...(withdrawn ? {withdrawn} : {}),
        ...(this.budget.contextTokens > 0 && this.budget.measuredMessages > 0
          ? {
              measuredContext: {
                tokens: this.budget.contextTokens,
                messages: this.budget.measuredMessages,
              },
            }
          : {}),
      });

      // A full window needs observations to continue from, however small the last measured call was.
      // Skip if `condense` already tried and failed this turn: its retry timer is already scheduled.
      if (
        observeOnFinish &&
        (status === 'completed' ||
          (status === 'context-full' && !condenseFailed))
      )
        this.memory.observe(status === 'context-full');

      return result;
    };

    if (!open) {
      this.approvals.restore([]);
      const runtime = this.opts.runtime?.();
      this.emit({
        type: 'turn.started',
        at: startedAt,
        text,
        ...(attachments.length ? {attachments} : {}),
        ...(intent ? {intent} : {}),
        ...(external ? {external} : {}),
        ...(edited ? {edited: true} : {}),
        ...(typed ? {typed: true} : {}),
        ...(runtime ? {runtime} : {}),
      });
    }

    /**
     * The seq after `turn.started`; still the next one while the agent hasn't said or done anything. A turn gone on with
     * is never taken back.
     */
    let quietSeq = open ? -1 : this.seq;

    try {
      if (!open) {
        const inputs = this.opts.modelInputs ?? DEFAULT_MODEL_INPUTS;
        const content = read
          ? await userContent(text, attachments, read, inputs)
          : text;

        // Dated, so observations can say when things happened.
        // A message the app wrote (commit, continue) is marked, so memory never reads its wording as the user's.
        this.messages.push(
          withTime({role: ROLE.user, content}, startedAt, intent?.kind),
        );

        this.checkpoint();
      } else {
        // Drain a waiting stop or answer before loading MCP tools or condensing memory.
        await this.opts.takeIn?.();
        abort.signal.throwIfAborted();
      }

      const systemPrompt = await this.loadTools();
      const toolParts = toolSizes(specsOf(this.tools));
      this.budget.toolChars =
        (toolParts.tools ?? 0) + (toolParts.skills ?? 0) + (toolParts.mcp ?? 0);

      // Over the window, continuing from observations is the one way to fit, whether or not the cache expired: they're
      // brought up to date first, so they cover everything before this message.
      // A resumed child has the raw transcript but none of the previous run's private summaries.
      const over =
        this.budget.overLimit() > 0 ||
        this.overflowed ||
        (turnStart > 0 &&
          this.memory.compactionOnly &&
          this.memory.atWaitThreshold());

      this.overflowed = false;

      if (over) {
        condenseFailed = !(await this.memory.condense(turnStart, abort.signal));
        if (abort.signal.aborted)
          throw abort.signal.reason ?? new Error('Cancelled');
      }

      const resumed = await this.memory.resume(
        turnStart,
        over ? 'over' : this.memory.crowded() ? 'crowded' : undefined,
      );

      // Only the user's own words (or a task-specific opening prompt from another thread) say what the turn is about:
      // a message the app wrote for them (continue, retry, commit) is the same every time, and would bring up whatever
      // shares its wording.
      // A saved turn's message has had it since its first step.
      if (!open || !announcedContext(this.messages.slice(turnStart))) {
        const beforeContext = this.seq;
        const recallText =
          !intent || (intent.kind === 'thread' && intent.started)
            ? text
            : undefined;

        const context = await this.addContext(turnStart, resumed, recallText);

        // Saying what memory brought up is not the agent saying or doing anything: the turn can still be taken back.
        if (!open) quietSeq += this.seq - beforeContext;
        const prompt = promptSizes(systemPrompt, context);
        this.promptSizes = {
          ...prompt,
          ...toolParts,
          // The skills list and the tool catalog count with the tool definitions they describe.
          skills: prompt.skills + (toolParts.skills ?? 0),
          mcp: prompt.mcp + (toolParts.mcp ?? 0),
        };
      }

      let reopened = open && this.reopen(open, pending);

      // Its last reply was already whole; only the end of the turn was still to be saved.
      if (open && !reopened && this.messages.at(-1)?.role === ROLE.assistant) {
        await this.opts.takeIn?.();
        abort.signal.throwIfAborted();
        if (!(await this.takeSteers())) return await finish('completed');
      }

      if (open && !reopened) await this.addNotes(open.steps - 1);

      /** Empty replies in a row for the current step, and the ephemeral steering hint sent on retry. */
      let emptyRetries = 0;
      /** Consecutive steps where every tool call was rejected by the SDK (e.g. unrepairable JSON). */
      let invalidSteps = 0;
      let retryHint: string | undefined;
      /** Whether this step already recovered from a context overflow the provider reported despite our estimate. */
      let overflowRecovered = false;
      let rerouteNotified = false;
      const readLoop =
        this.opts.readLoopGuard === false
          ? undefined
          : new ReadLoopGuard(
              typeof this.opts.readLoopGuard === 'object'
                ? this.opts.readLoopGuard
                : undefined,
            );

      // A reply with calls still to run is the step the turn stopped in.
      const first = open ? Math.max(0, open.steps - (reopened ? 1 : 0)) : 0;

      for (step = first; step < maxSteps; step++) {
        if (this.opts.takeIn) {
          await this.opts.takeIn();
          abort.signal.throwIfAborted();
          if (!reopened) await this.takeSteers();
        }

        if (step > 0) await this.memory.keepFitting(turnStart);
        const over = this.budget.overLimit();

        if (over > 0) {
          // A synthetic resume ("Continue where you stopped") that still can't fit before the first model call
          // is taken back so repeated clicks don't pile dead turns into the history.
          if (step === 0 && intent?.kind === 'resume') {
            this.messages.length = turnStart;
            this.memory.tookBack();
            this.changedFrom(turnStart);
            this.checkpoint();

            return await finish(
              'context-full',
              this.budget.contextFullMessage(over),
              true,
            );
          }

          // Calls of a saved turn that were still to run never will.
          if (pending.length)
            this.messages.push({role: ROLE.tool, content: pending.splice(0)});
          this.approvals.closeFor(() => true);
          this.closeCalls(() => 'not-run');

          return await finish(
            'context-full',
            this.budget.contextFullMessage(over),
          );
        }

        let calls: PendingCall[] = [];
        let answered = false;
        let empty = false;
        let hadReasoning = false;
        let finishReason: string | undefined;
        let servedModelId: string | undefined;

        await this.saved();

        if (reopened) calls = reopened;
        else {
          try {
            await chain(
              this.opts.middleware ?? [],
              m => m.model,
              {
                sessionId: this.id,
                step,
                usage: {...usage},
                signal: abort.signal,
              },
              async () => {
                const call = () =>
                  this.modelStep(
                    abort.signal,
                    usage,
                    step,
                    false,
                    0,
                    retryHint,
                  );

                // After compaction the prompt includes the child's private summary.
                const privateView =
                  this.memory.compactionOnly && this.memory.compactions() > 0;

                ({
                  calls,
                  answered,
                  empty,
                  hadReasoning,
                  finishReason,
                  servedModelId,
                } = await (privateView
                  ? withUsage({privateContent: true}, call)
                  : call()));
              },
            );
          } catch (err) {
            if (
              !overflowRecovered &&
              !abort.signal.aborted &&
              contextOverflow(err) &&
              this.memory.settings
            ) {
              overflowRecovered = true;
              this.budget.unmeasure();

              if (await this.memory.recoverFromOverflow(turnStart)) {
                step--;
                continue;
              }
            }

            throw err;
          } finally {
            this.writing = false;
          }

          overflowRecovered = false;
          // A reply that was cut short is saved with the end of its turn, so a saved one without calls is always whole.
          if (calls.length || !incompleteReplyFailure(finishReason))
            this.checkpoint();

          const requestedModelId =
            typeof this.opts.model === 'string'
              ? this.opts.model
              : this.opts.model.modelId;

          if (
            !rerouteNotified &&
            servedModelId &&
            detectModelReroute(requestedModelId, servedModelId)
          ) {
            rerouteNotified = true;
            this.emit({
              type: 'safety.notice',
              kind: 'rerouted',
              message: reroutedMessage(requestedModelId, servedModelId),
              requestedModel: requestedModelId,
              servedModel: servedModelId,
            });
          }

          // The model ended its reply without a word or a call (e.g. Gemini `MALFORMED_FUNCTION_CALL`, a transient
          // provider error, or a thinking-only stop): ending the turn there would leave the user with nothing. A message
          // the user sent meanwhile is something to answer; otherwise follow the empty-reply retry policy (backoff for
          // transient errors, ephemeral steering hints for malformed calls or thinking-only stops).
          if (empty) {
            if (await this.takeSteers()) {
              emptyRetries = 0;
              retryHint = undefined;
              continue;
            }

            const decision = decideEmptyRetry(finishReason, emptyRetries, {
              hadReasoning,
            });

            if (decision.retry) {
              emptyRetries++;
              retryHint = decision.hint;

              if (decision.delayMs > 0) {
                await sleepAbortable(decision.delayMs, abort.signal);
              }

              continue;
            }

            const msg = emptyReplyMessage(finishReason, emptyRetries + 1);

            if (classifyEmptyReply(finishReason) === 'safety') {
              this.emit({
                type: 'safety.notice',
                kind: 'blocked',
                message: msg,
                ...(finishReason ? {reason: finishReason} : {}),
              });

              return await finish('failed', msg, false, 'safety');
            }

            return await finish('failed', msg);
          }

          emptyRetries = 0;
          retryHint = undefined;

          // The SDK answered the model's invalid calls itself (e.g. malformed JSON): let the model see the errors and retry,
          // draining any user steers and capping consecutive invalid steps so a stuck model can't burn the step budget.
          if (calls.length === 0 && answered) {
            if (await this.takeSteers()) {
              invalidSteps = 0;
              continue;
            }

            invalidSteps++;

            if (invalidSteps >= MAX_INVALID_STEPS) {
              return await finish(
                'failed',
                `The model produced ${invalidSteps} consecutive invalid tool calls that could not be executed.`,
              );
            }

            continue;
          }

          invalidSteps = 0;

          if (calls.length === 0) {
            // The user steered while the agent was giving its final reply: it answers that before finishing.
            await this.opts.takeIn?.();
            if (await this.takeSteers()) continue;

            // A stream that emitted partial text and then ended with an abnormal finish reason (e.g. token limit,
            // upstream gateway error, or safety block) was cut off mid-reply: fail the turn so the user can Continue
            // instead of silently marking a half-sentence as completed.
            const incomplete = incompleteReplyFailure(finishReason);

            if (incomplete) {
              if (incomplete.kind === 'safety') {
                this.emit({
                  type: 'safety.notice',
                  kind: 'blocked',
                  message: incomplete.message,
                  ...(finishReason ? {reason: finishReason} : {}),
                });

                return await finish(
                  'failed',
                  incomplete.message,
                  false,
                  'safety',
                );
              }

              return await finish('failed', incomplete.message);
            }

            return await finish('completed');
          }
        }

        // Quick replies that came in while the agent was writing show now, before its calls run.
        this.showReplies();
        await this.watch?.beforeTools();

        // Layer 2: one-time pre-execution soft-block for unseen pre-action rules (commit/pr/release or outside systems).
        const baseTold = toldIn(this.messages);
        let stepTold = baseTold;
        const preRecalled: RecalledEntry[] = [];
        const preRecalledIds = new Set<string>();
        const runnableCalls: PendingCall[] = [];
        const blockedResults: ToolResultPart[] = [];

        for (const call of calls) {
          if (call.error || reopened) {
            runnableCalls.push(call);
            continue;
          }

          const pre = await this.collectNotes(
            'pre-step',
            step,
            {calls: [{tool: call.toolName, input: call.input}]},
            false,
            baseTold,
          );

          if (pre.notes.length) {
            stepTold = mergeTold(stepTold, pre.told, baseTold);

            for (const entry of pre.recalled) {
              if (!preRecalledIds.has(entry.id)) {
                preRecalledIds.add(entry.id);
                preRecalled.push(entry);
              }
            }

            this.emit({
              type: 'tool.started',
              callId: call.toolCallId,
              tool: call.toolName,
              at: Date.now(),
              input: call.input,
            });

            const text = [
              'Action paused before execution so you can review relevant memory rules first. ' +
                'Review the rule(s) below, adjust if needed, and retry the call if you still want to proceed.',
              renderNotes(pre.notes),
            ].join('\n\n');

            this.emit({
              type: 'tool.finished',
              callId: call.toolCallId,
              ok: false,
              summary: 'Paused for memory rules',
              output: text,
            });

            blockedResults.push({
              type: PART.toolResult,
              toolCallId: call.toolCallId,
              toolName: call.modelToolName ?? call.toolName,
              output: {type: OUTPUT.text, value: text},
            });
          } else {
            runnableCalls.push(call);
          }
        }

        if (blockedResults.length) {
          pending.push(...blockedResults);
          this.checkpoint(pending);
        }

        const metas = runnableCalls.length
          ? await this.runner.runTools(
              runnableCalls,
              abort.signal,
              usage,
              pending,
            )
          : new Map<string, ToolResultMeta>();

        await this.watch?.afterTools();
        const order = new Map(
          lastCalls(this.messages).calls.map((c, i) => [c.toolCallId, i]),
        );

        reopened = undefined;
        // Every call of this reply is done, so what was answered about them doesn't count for later ones.
        this.approvals.closeFor(() => true);
        this.approvals.restore([]);
        pending.sort(
          (a, b) =>
            (order.get(a.toolCallId) ?? 0) - (order.get(b.toolCallId) ?? 0),
        );

        // Things the agent should know before its next call ride on this step's results, which keeps the history's
        // shape (a user message here would read as a new turn).
        const partById = new Map(pending.map(p => [p.toolCallId, p]));
        const ranStepCalls = runnableCalls.map(c => {
          const outType = partById.get(c.toolCallId)?.output.type;
          const ok =
            outType !== OUTPUT.errorText &&
            outType !== OUTPUT.errorJson &&
            outType !== OUTPUT.executionDenied;

          return {
            tool: c.toolName,
            input: c.input,
            ok,
            ...(metas.has(c.toolCallId) ? {meta: metas.get(c.toolCallId)} : {}),
          };
        });

        const {notes, told, recalled} = await this.collectNotes(
          'step',
          step,
          {calls: ranStepCalls},
          false,
          stepTold,
        );

        const loopAction = readLoop?.record(ranStepCalls);
        if (loopAction?.kind === 'warn') notes.push(loopAction.message);

        const allRecalled = [...preRecalled, ...recalled];
        if (allRecalled.length)
          this.emit({
            type: 'memory.recalled',
            moment: 'step',
            entries: allRecalled,
          });

        appendToResults(pending, notes);
        const results: ModelMessage = {
          role: ROLE.tool,
          content: pending.splice(0),
        };

        const toldChanged = notes.length > 0 || preRecalled.length > 0;
        this.messages.push(toldChanged ? withTold(results, told) : results);
        this.checkpoint();
        const steered = await this.takeSteers();

        if (steered) {
          readLoop?.reset();
        } else if (loopAction?.kind === 'stop') {
          return await finish('step-limit', loopAction.reason);
        }
      }

      return await finish('step-limit');
    } catch (err) {
      if (err instanceof PausedError && !abort.signal.aborted) {
        const results = [...pending];
        const done = new Set(results.map(r => r.toolCallId));
        this.approvals.closeFor(id => done.has(id));
        const {calls} = lastCalls(this.messages);
        this.open = {
          startedAt,
          ...(intent && {intent}),
          usage,
          steps: step + 1,
          pending: results,
          started: calls.flatMap(c =>
            this.runner.shown.has(c.toolCallId) ? [c.toolCallId] : [],
          ),
          asked: this.approvals.questionsAsked,
        };

        this.checkpoint(results);

        return undefined;
      }

      // Stopped before the agent said or did anything: take the turn back, so the user can edit and resend the message.
      // App-written and external channel messages don't belong in the local composer, so those stay.
      if (
        abort.signal.aborted &&
        !intent &&
        !external &&
        this.seq === quietSeq
      ) {
        this.messages.length = turnStart;
        this.memory.tookBack();
        this.changedFrom(turnStart);
        this.checkpoint();

        return await finish('cancelled', undefined, true);
      }

      // Keep the results already in, and tell the model what happened to the rest.
      if (pending.length)
        this.messages.push({role: ROLE.tool, content: pending.splice(0)});
      this.closeCalls(() =>
        abort.signal.aborted ? 'cancelled' : 'interrupted',
      );

      this.keepShownSteers();

      this.checkpoint();
      if (abort.signal.aborted) return await finish('cancelled');

      // Still too large with fewer images (see `modelStep`): what's left is the conversation itself. Ending as context-full
      // has memory observe it, and the next turn continues from the observations.
      if (contextOverflow(err)) {
        this.overflowed = true;
        this.budget.unmeasure();

        return await finish('context-full', turnErrorMessage(err));
      }

      const policy = safetyPolicyError(err);

      if (policy) {
        this.emit({
          type: 'safety.notice',
          kind: 'blocked',
          message: policy.message,
          reason: policy.code,
        });

        return await finish('failed', policy.message, false, 'safety');
      }

      return await finish(
        'failed',
        turnErrorMessage(err),
        false,
        errorSource(err),
      );
    } finally {
      // An unused background summary mustn't hold up the report or write after the child returns.
      if (this.memory.compactionOnly && this.memory.observing) abort.abort();
      this.abort = undefined;
      this.pendingResults = [];
      for (const steer of this.steers.splice(0)) steer.asking?.abort();
    }
  }

  /**
   * Loads the extra tools and builds the system prompt on the first turn and after `reloadTools`; otherwise the turn
   * keeps the ones it has. Returns the system prompt.
   */
  private async loadTools(): Promise<string> {
    if (this.systemPrompt && !this.toolsStale) return this.systemPrompt;
    this.toolsStale = false;
    this.unwatch?.();
    this.extra = await (this.opts.loadTools?.() ?? NO_PROVIDER);
    this.unwatch = this.extra.onChange?.(() => this.reloadTools());
    const defaultBuiltins: Tools = this.opts.tools
      ? this.opts.tools
      : this.extra.tools.run_script
        ? {}
        : {
            run_script: runScriptTool({
              namespaces: this.extra.deferred ?? [],
              ...(this.extra.liveDeferred && {
                liveNamespaces: this.extra.liveDeferred,
              }),
              state: this.scriptState,
              bgScripts: this.bgScripts,
              bgSignal: this.bgAbort.signal,
            }),
          };

    const catalog = this.catalogNamespaces();
    this.tools = assembleTools(this.extra, defaultBuiltins, Boolean(catalog));

    const sections =
      this.tools.run_script &&
      !this.extra.sections?.some(s => s.title === SCRIPT_MODE_SECTION.title)
        ? [...(this.extra.sections ?? []), SCRIPT_MODE_SECTION]
        : this.extra.sections;

    this.systemPrompt = buildSystemPrompt(sections, this.opts.role, {
      catalog: Boolean(catalog && (!this.opts.reviewProfile || catalog.length)),
    });

    return this.systemPrompt;
  }

  /** History access exposed to `run_script` (`history.*`). Always covers this session's messages (including subagents); adds cross-thread reader when configured. */
  private historyAccess(): HistoryAccess {
    const raw = this.opts.loadThreadHistory;
    const reader: ThreadHistoryReader | undefined =
      typeof raw === 'function' ? {loadFull: raw} : raw;

    return {
      messages: () => this.messages,
      ...(reader ? {reader} : {}),
    };
  }

  /** A child can inherit tools without a service catalog. The main session keeps a catalog even when empty. */
  private catalogNamespaces(): ToolNamespace[] | undefined {
    if (this.opts.parentPolicy) return this.extra.deferred;

    return this.opts.loadTools ? (this.extra.deferred ?? []) : undefined;
  }

  /** Deferred namespaces currently reachable via `call_tool`, with live namespaces overriding static ones. */
  private currentDeferred(): readonly ToolNamespace[] {
    const staticNs = this.extra.deferred ?? [];
    const liveNs = this.extra.liveDeferred?.();
    if (!liveNs?.length) return staticNs;
    const byName = new Map(staticNs.map(ns => [ns.name, ns]));
    for (const ns of liveNs) byName.set(ns.name, ns);

    return [...byName.values()];
  }

  /**
   * Starts the user message at `index` with what the model should know about where it works: the whole context when
   * the conversation hasn't had it yet, else a reminder of what changed since it was last given, if anything did.
   * The message keeps what it told the model, so a session resumed later knows what's already been said. Returns the
   * context as it stands.
   */
  private async addContext(
    index: number,
    fresh = false,
    text?: string,
  ): Promise<ContextSection[]> {
    // After a resume, the model no longer sees where it was first told, so it's told everything again.
    const before = fresh
      ? undefined
      : announcedContext(this.messages.slice(0, index));

    // Asked either way, so sources can mark where the turn starts. The whole context says all there is to say, except
    // for sources that speak to the message itself (what memory holds about it). Run in parallel with context building
    // so turn-start I/O (including the shared git status scan on turn 1) overlaps.
    const [{notes, told, recalled}, sections] = await Promise.all([
      this.collectNotes(
        'turn',
        undefined,
        text === undefined ? {} : {text},
        !before,
      ),
      buildContext(
        {
          sandbox: this.opts.sandbox,
          policy: this.opts.policy,
          sections: this.extra.sections,
          namespaces: this.catalogNamespaces(),
          jobs: this.jobs?.running(),
        },
        {snapshots: !before},
      ),
    ]);

    const ephemeral = Boolean(this.opts.ephemeral || this.opts.reviewProfile);
    // Siblings start with the same rules and different file lists, seconds apart, so theirs are cached too.
    // Ephemeral runs share only rules and catalog across independent checkouts.
    const workspace = before
      ? undefined
      : renderWorkspace(sections, {
          cacheRules: Boolean(this.opts.parentPolicy),
          ephemeral,
        });

    let ephemeralKey: string | undefined;

    if (ephemeral && workspace && workspace.prefixChars > 0) {
      // Route matching prefixes together without a thread id or absolute checkout path.
      const hash = createHash('sha256')
        .update(workspace.text.slice(0, workspace.prefixChars))
        .digest('hex');

      ephemeralKey = `ephemeral:${this.opts.parentPolicy ? 'child' : 'parent'}:${hash.slice(0, 24)}`;
      this.opts.cacheKey = ephemeralKey;
    }

    const block = before
      ? renderReminder(before, sections, notes)
      : [workspace?.text, ...(notes.length ? [renderNotes(notes)] : [])].join(
          '\n',
        );

    const message = this.messages[index];
    if (!block || message?.role !== ROLE.user) return sections;
    const content =
      typeof message.content === 'string'
        ? [{type: PART.text, text: message.content}]
        : message.content;

    const marked = withContextState(
      {...message, content: [{type: PART.text, text: block}, ...content]},
      stateOf(sections),
      !before,
      workspace?.prefixChars,
      ephemeral ? ephemeralKey : this.opts.workspaceKey,
    );

    this.messages[index] =
      told && notes.length ? withTold(marked, told) : marked;

    if (recalled.length)
      this.emit({type: 'memory.recalled', moment: 'turn', entries: recalled});

    this.changedFrom(index);
    this.checkpoint();

    return sections;
  }

  /** Adds the notes due to the end of the conversation, for a saved turn that goes on with a model call. */
  private async addNotes(step: number): Promise<void> {
    const at = this.messages.length - 1;
    const message = this.messages[at];
    if (message?.role !== ROLE.tool && message?.role !== ROLE.user) return;
    const {notes, told} = await this.collectNotes('step', step);
    if (!notes.length) return;

    this.messages[at] = withTold(withNotes(message, notes), told);
    this.changedFrom(at);
    this.checkpoint();
  }

  /** The current step's pending tool results as a tool message, for live context-budget accounting. */
  private pendingToolMessage(): readonly ModelMessage[] {
    return this.pendingResults.length
      ? [{role: ROLE.tool, content: [...this.pendingResults]}]
      : [];
  }

  /** The notes due at `moment`, against what the history (or `baseTold`) says was already told. */
  private collectNotes(
    moment: NoteMoment,
    step?: number,
    subject?: NoteSubject,
    whole = false,
    baseTold?: Record<string, string>,
  ) {
    // The providers' sources come and go with their tools, so the ledger is put together when it's asked.
    return new NoteLedger([
      ...this.noteSources,
      ...(this.stepBudget ? [this.stepBudget] : []),
      ...(this.extra.notes ?? []),
    ]).collect(moment, baseTold ?? toldIn(this.messages), step, subject, whole);
  }

  /**
   * Adds the messages the user steered with to the conversation, between two steps. False when there were none, or the
   * turn is being stopped: a stopped turn never reads them, so they go back to the user's queue (or out as the next
   * turn, when the stop was to send one now) rather than vanishing into a turn that ends before answering.
   */
  private async takeSteers(): Promise<boolean> {
    if (this.steers.length === 0 || this.abort?.signal.aborted) return false;
    const read = this.opts.readAttachment;
    const inputs = this.opts.modelInputs ?? DEFAULT_MODEL_INPUTS;

    while (this.steers.length) {
      const steer = this.steers[0]!;
      const {text, attachments, intent} = steer;
      this.takingSteer = true;
      let content: Awaited<ReturnType<typeof userContent>> | string;

      try {
        content = read
          ? await userContent(text, attachments, read, inputs)
          : text;
      } finally {
        this.takingSteer = false;
      }

      this.steers.shift();
      // The agent answers it itself now: a quick reply still on its way would only repeat it.
      steer.asking?.abort();

      if (steer.shown) {
        const note = repliedNote(steer.reply);
        content =
          typeof content === 'string'
            ? `${content}${note}`
            : [...content, {type: 'text', text: note}];
      } else {
        this.emit({
          type: 'turn.steered',
          at: Date.now(),
          text,
          ...(attachments.length ? {attachments} : {}),
          ...(intent && {intent}),
        });

        // A steered message arrives mid-turn after tool results, so models often treat it as passive context and
        // continue calling tools without answering the user.
        if (!intent) {
          content =
            typeof content === 'string'
              ? `${content}${STEER_REMINDER}`
              : [...content, {type: PART.text, text: STEER_REMINDER}];
        }
      }

      this.messages.push(
        withTime(
          {role: ROLE.user, content, providerOptions: STEERED},
          Date.now(),
        ),
      );
    }

    this.checkpoint();

    return true;
  }

  private get harness(): ModelHarness {
    return this.opts.modelHarness ?? baseModelHarness;
  }

  /** A tool by the name the model called it by, which the history keeps. */
  private toolByModelName(name: string): Tool | undefined {
    const own = this.modelNames[name] ?? name;

    return Object.hasOwn(this.tools, own) ? this.tools[own] : undefined;
  }

  /** The tools as the model sees them, and Boxy's names for the ones its harness renamed. */
  private nameTools(call: CallInfo) {
    const named = this.harness.tools(modelToolSet(specsOf(this.tools)), call);
    this.modelNames = named.names;

    return named;
  }

  /**
   * The request for a model call: the system prompt (in a message, so the harness can give it its own cache point), the
   * conversation as the model sees it, and the tools.
   */
  private async request(
    step: number,
    retryHint?: string,
    partialAssistant?: string,
  ) {
    const harness = this.harness;
    const workspaceKey = workspaceKeyOf(this.messages);
    const call: CallInfo = {
      sessionId: this.id,
      cacheKey: this.opts.cacheKey ?? this.id,
      ...(workspaceKey && {workspaceKey}),
      step,
      ...(this.opts.contextWindow
        ? {contextWindow: this.opts.contextWindow}
        : {}),
      ...(this.lastCallAt !== undefined
        ? {idleMs: Date.now() - this.lastCallAt}
        : {}),
    };

    const view = modelView(this.messages);

    let messages = [...view];

    if (this.opts.readAttachment) {
      const fitted = await fitImages(
        view,
        this.opts.readAttachment,
        this.imageLimits,
        this.opts.modelInputs,
      );

      messages = fitted.messages;
      this.lastSent = fitted.sent;
    }

    if (partialAssistant) {
      const last = messages.at(-1);

      messages =
        last?.role === ROLE.assistant && typeof last.content === 'string'
          ? [
              ...messages.slice(0, -1),
              {...last, content: last.content + partialAssistant},
            ]
          : [...messages, {role: ROLE.assistant, content: partialAssistant}];
    }

    if (retryHint) {
      messages = [...messages, {role: ROLE.user, content: retryHint}];
    }

    const {tools, names} = this.nameTools(call);
    const system = harness.systemMessage(
      {
        role: ROLE.system,
        content: harness.system(this.systemPrompt ?? '', call),
      },
      call,
    );

    return {
      names,
      params: {
        model: this.opts.model,
        providerOptions: harness.request({...this.opts.providerOptions}, call),
        system,
        // A string cut mid-character or an oversized tool result in history would fail every request from then on.
        messages: wellFormedDeep(
          capToolResultOutputs(
            harness.messages(messages, call),
            MAX_SEND_TOOL_RESULT_CHARS,
          ),
        ),
        tools,
      },
    };
  }

  /**
   * What one request carries at most: the user's setting and the default bytes, as the model's harness allows, lowered
   * to what the provider said when it refused one.
   */
  private get imageLimits(): ImageLimits {
    const own = this.harness.imageLimits({
      images: this.opts.maxImages ?? DEFAULT_MAX_IMAGES,
      bytes: DEFAULT_IMAGE_BYTES,
    });

    const learned = this.learnedLimits.get(this.modelKey) ?? {};

    return {
      images: Math.min(
        own.images,
        learned.images ?? Infinity,
        this.turnLimits.images ?? Infinity,
      ),
      bytes: Math.min(
        own.bytes,
        learned.bytes ?? Infinity,
        this.turnLimits.bytes ?? Infinity,
      ),
    };
  }

  private get modelKey(): string {
    return this.opts.modelId ?? '';
  }

  /**
   * After the provider refused a request with images for its size: the limits it named are kept for the model, and when
   * it named none below what was sent, this turn sends half as many images and bytes.
   */
  private lowerImageLimits(err: unknown): void {
    const said = refusalLimits(err);
    const sent = this.lastSent;

    if (said.images !== undefined || said.bytes !== undefined) {
      const known = this.learnedLimits.get(this.modelKey) ?? {};
      this.learnedLimits.set(this.modelKey, {
        images: Math.min(known.images ?? Infinity, said.images ?? Infinity),
        bytes: Math.min(known.bytes ?? Infinity, said.bytes ?? Infinity),
      });
    }

    const lower =
      (said.images ?? Infinity) < sent.images ||
      (said.bytes ?? Infinity) < sent.bytes;

    if (!lower)
      this.turnLimits = {
        images: Math.floor(sent.images / 2),
        bytes: Math.floor(sent.bytes / 2),
      };
  }

  /** One model call. Streams text to the client and returns the tool calls the model made. */
  private modelStep(
    signal: AbortSignal,
    usage: Usage,
    step: number,
    retried = false,
    imageRetries = 0,
    retryHint?: string,
    tries = 1,
    firstStart?: number,
  ): Promise<ModelStepResult> {
    const getLastCallAt = () => this.lastCallAt;

    const setLastCallAt = (v: number | undefined) => {
      this.lastCallAt = v;
    };

    const getLastSent = () => this.lastSent;

    const setLastSent = (v: {images: number; bytes: number}) => {
      this.lastSent = v;
    };

    const getWriting = () => this.writing;

    const setWriting = (v: boolean) => {
      this.writing = v;
    };

    return runModelStep(
      {
        opts: this.opts,
        state: {
          get lastCallAt() {
            return getLastCallAt();
          },
          set lastCallAt(v) {
            setLastCallAt(v);
          },
          get lastSent() {
            return getLastSent();
          },
          set lastSent(v) {
            setLastSent(v);
          },
          get writing() {
            return getWriting();
          },
          set writing(v) {
            setWriting(v);
          },
        },
        messages: this.messages,
        budget: this.budget,
        promptSizes: this.promptSizes,
        emit: event => this.emit(event),
        request: (s, hint, partial) => this.request(s, hint, partial),
        currentDeferred: () => this.currentDeferred(),
        dropThinking: (from, scope) => this.dropThinking(from, scope),
        changedFrom: index => this.changedFrom(index),
        lowerImageLimits: err => this.lowerImageLimits(err),
      },
      signal,
      usage,
      step,
      retried,
      imageRetries,
      retryHint,
      tries,
      firstStart,
    );
  }
}

/** A message the user steered the running turn with, waiting for the agent's next step. */
interface Steer {
  text: string;
  attachments: Attachment[];
  /** Who sent it, when it wasn't the user typing it, e.g. another thread; the transcript shows it the same way. */
  intent?: MessageIntent;
  /** The quick reply being written for it, if any (see `SessionOptions.quickReply`). */
  asking?: AbortController;
  /** Its quick reply, once written. */
  reply?: string;
  /** It and its reply are in the conversation the user sees, before the agent has read it. */
  shown?: boolean;
}

/** Merges two `told` maps, unioning comma-separated ID keys so parallel pre-step recalls never overwrite each other. */
function mergeTold(
  base: Record<string, string>,
  next: Record<string, string>,
  original: Record<string, string>,
): Record<string, string> {
  const out = {...base};

  for (const [id, key] of Object.entries(next)) {
    const prev = out[id];

    if (key === original[id] || key === prev) continue;

    if (!prev) {
      out[id] = key;
    } else if (id === 'memory-recall') {
      // Every sibling starts from the same snapshot. Apply only its changes, keeping
      // one digest per rule so a correction followed by an undo cannot loop on retry.
      const unchanged = new Set(original[id]?.split(','));
      const latest = new Map(prev.split(',').map(k => [k.split(':')[0], k]));

      for (const k of key.split(',')) {
        if (unchanged.has(k)) continue;
        const rule = k.split(':')[0];
        latest.delete(rule);
        latest.set(rule, k);
      }

      out[id] = [...latest.values()].slice(-80).join(',');
    } else {
      out[id] = [...new Set([...prev.split(','), ...key.split(',')])]
        .filter(Boolean)
        .join(',');
    }
  }

  return out;
}

/** Tells the agent to answer a mid-turn user message right away rather than silently continuing tool calls. */
const STEER_REMINDER =
  '\n\n<system_reminder>The user just interrupted your running turn with the message above. Your next response MUST include visible text replying directly to the user. If you can already answer them from what you know, reply in plain text without calling any tools. If you must run a tool to act on their message, write a 1–2 sentence reply to them first in the same message before calling the tool.</system_reminder>';

/** Tells the agent what it already said to a message while it was busy, so it carries on rather than repeating it. */
function repliedNote(reply: string | undefined): string {
  return reply
    ? `\n\n<system_reminder>You were busy when this came in, so it was answered at once on your behalf: "${reply}". The user has read that; don't repeat it. Do what it says you'd do, and fold anything still open into your answer.</system_reminder>`
    : '';
}
