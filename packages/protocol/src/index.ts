import {z} from 'zod';

import {AppProposal} from './app.ts';
import {MemoryProposalRef, RecalledEntry} from './long-term-memory.ts';
import {McpSignInClient, McpUpdateCard} from './mcp.ts';
import {MAX_REMEMBERED_RULES, PermissionRule} from './permissions.ts';
import {MAX_QUESTIONS, Question, QuestionAnswer} from './question.ts';
import {
  ApprovalPolicy,
  MessageWhileRunning,
  NetworkAccess,
} from './settings.ts';

export * from './app.ts';
export * from './commands.ts';
export * from './mcp.ts';
export * from './long-term-memory.ts';
export * from './memory.ts';
export * from './permissions.ts';
export * from './question.ts';
export * from './scratchpad.ts';
export type * from './sandbox.ts';
export * from './schema.ts';
export * from './settings.ts';
export * from './skills.ts';

export const PendingAction = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('exec'),
    command: z.string(),
    /** What the command would do, in a few plain words, shown as the card title when present. */
    summary: z.string().max(300).optional(),
    reason: z.string().optional(),
    /** Run without the sandbox, with the user's full permissions, because the sandbox blocked it. */
    outsideSandbox: z.boolean().optional(),
    /** Let through unasked because it only reads, so it runs with the sandbox refusing writes to the workspace too. */
    readOnly: z.boolean().optional(),
  }),
  z.object({kind: z.literal('write'), path: z.string(), preview: z.string()}),
  z.object({
    kind: z.literal('mcp'),
    server: z.string(),
    tool: z.string(),
    input: z.unknown(),
    /** Known OAuth provider identity of the live connection (never the raw URL, which may carry secrets). */
    client: McpSignInClient.optional(),
    /** What the call would do, in one plain sentence, when one was written for the card. */
    summary: z.string().max(300).optional(),
    /** Host-verified context of a one-time reply. The actual text lives in input[textField]. */
    followReply: z
      .object({
        subject: z.string(),
        item: z.string(),
        prompt: z.string(),
        textField: z.string(),
        effect: z.string().optional(),
      })
      .optional(),
    /** Why this action needs approval, when flagged by the auto policy. */
    reason: z.string().max(300).optional(),
  }),
  /**
   * Reaching a folder outside the workspace: `path` is what the tool asked for, `directory` the folder approving it opens
   * up, for file tools and for writes by shell commands, until the thread's sandbox is closed.
   */
  z.object({
    kind: z.literal('external'),
    path: z.string(),
    directory: z.string(),
  }),
  /** A change to Boxy itself; always asked about, whatever the approval policy. */
  z.object({kind: z.literal('app'), proposal: AppProposal}),
  /**
   * Questions the agent asks the user; always asked, whatever the approval policy. Clients approve with the action
   * revised to carry `answers`, one per question (null where left unanswered), or `skipped` when the user declined.
   */
  z.object({
    kind: z.literal('question'),
    questions: z.array(Question).min(1).max(MAX_QUESTIONS),
    answers: z.array(QuestionAnswer.nullable()).max(MAX_QUESTIONS).optional(),
    skipped: z.boolean().optional(),
  }),
]);
export type PendingAction = z.infer<typeof PendingAction>;

export const Usage = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
});
export type Usage = z.infer<typeof Usage>;

/** How the latest model call fills the context window. Parts sum to `contextTokens`. */
export const ContextBreakdown = z.object({
  system: z.number().int().nonnegative(),
  tools: z.number().int().nonnegative(),
  /** Project instruction files such as AGENTS.md. */
  rules: z.number().int().nonnegative(),
  conversation: z.number().int().nonnegative(),
  /** The skills list and `load_skill`. Absent on threads saved before skills were counted. */
  skills: z.number().int().nonnegative().optional(),
  /** MCP tool definitions and their prompt section. Absent on older threads. */
  mcp: z.number().int().nonnegative().optional(),
  /** `mcp` split by server, largest first. */
  mcpServers: z
    .array(
      z.object({server: z.string(), tokens: z.number().int().nonnegative()}),
    )
    .optional(),
});
export type ContextBreakdown = z.infer<typeof ContextBreakdown>;

/** A file the user attached to a message. The host stores its bytes; messages and history only carry this. */
/** One model call's token use. `inputTokens` includes the cached ones: read from the cache, or written to it for later calls. */
export const StepUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  /** Of `outputTokens`, how many the model spent thinking, when its provider says. */
  reasoningTokens: z.number().int().nonnegative().optional(),
  /**
   * What the call (or calls) cost in USD, priced when they ran at the rates of the model that made them: the same
   * figure the usage ledger holds. Absent for calls from before costs were recorded, and for models without prices.
   */
  cost: z.number().nonnegative().optional(),
  /** Some of `cost` is a lower bound: a price the catalog doesn't list was taken from another (see `CallCost`). */
  costEstimated: z.boolean().optional(),
  /** Covered by a subscription plan (Claude / ChatGPT): `cost` is what it would have cost at API rates, not a charge. */
  subscription: z.boolean().optional(),
});
export type StepUsage = z.infer<typeof StepUsage>;

/**
 * One model call's token use, as its provider reported it. `input` counts every input token, cached or not; `output`
 * counts every output token, thinking included.
 */
export const CallUsage = z.object({
  input: z.number().int().nonnegative(),
  /** Of `input`, the tokens neither read from nor written to the cache. */
  noCache: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  /** Of `cacheWrite`, the tokens written to an hour-long cache, when the provider says (Anthropic). */
  cacheWrite1h: z.number().int().nonnegative().optional(),
  output: z.number().int().nonnegative(),
  /** Of `output`, the thinking tokens, when the provider says. */
  reasoning: z.number().int().nonnegative().optional(),
});
export type CallUsage = z.infer<typeof CallUsage>;

/** USD per million tokens, as models.dev lists them for one model. */
const PriceRates = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
  /** Thinking tokens, when billed apart from other output. */
  reasoning: z.number().nonnegative().optional(),
});

export const ModelPrice = PriceRates.extend({
  /**
   * Rates for calls whose input is over `above` tokens, when the model charges more for long contexts; lowest first.
   * A rate a tier doesn't list is the base one.
   */
  tiers: z
    .array(PriceRates.partial().extend({above: z.number().int().positive()}))
    .optional(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

/** What a call cost in USD, by part. `cacheWrite` covers both cache lengths. */
export const CallCost = z.object({
  input: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  output: z.number().nonnegative(),
  total: z.number().nonnegative(),
  /**
   * A lower bound: some tokens had no listed price and were priced at another, e.g. cache reads at the input rate, or
   * hour-long cache writes at the 5-minute rate models.dev lists.
   */
  estimated: z.boolean(),
});
export type CallCost = z.infer<typeof CallCost>;

/** What a model call was made for, so the usage page can say where spend went. */
export const UsageFeature = z.enum([
  'agent',
  'subagent',
  'memory.observer',
  'memory.reflector',
  'memory.review',
  'memory.classify',
  'memory.dream',
  'skills',
  'title',
  'review-guide',
  'bot-draft',
  'action-summary',
  'auto-approval',
  'bot-status',
  'bot-reply',
  'btw',
  'prompt-suggestion',
  'connection-test',
  'other',
]);
export type UsageFeature = z.infer<typeof UsageFeature>;

/**
 * One line of the usage ledger: a model call, or for calls imported from before the ledger, a day's calls summed.
 * Written once, when the call ends, with the price it was charged at, and never changed: switching, forking or
 * deleting a thread doesn't change what was spent.
 */
export const UsageRecord = z.object({
  v: z.literal(1),
  /** When the call ended (ms since epoch). */
  at: z.number(),
  /** Measured call times in epoch ms. Only streaming calls can report a first token. */
  startedAt: z.number().int().nonnegative().optional(),
  firstTokenAt: z.number().int().nonnegative().optional(),
  finishedAt: z.number().int().nonnegative().optional(),
  feature: UsageFeature,
  threadId: z.string().optional(),
  workspaceId: z.string().optional(),
  /** The subagent that made it, when one did. */
  agentId: z.string().optional(),
  /**
   * The bot it was for: its conversation, a thread it started for itself, or its own upkeep (status lines, quick
   * replies, action summaries). Kept when the bot is deleted or the user takes one of its threads over.
   */
  botId: z.string().optional(),
  /** The model's id in settings, e.g. "anthropic/claude-sonnet-5-5"; the id the provider was sent is `apiModel`. */
  modelId: z.string(),
  modelName: z.string(),
  providerId: z.string(),
  apiModel: z.string(),
  /** `aborted`: stopped before the provider reported usage; `error`: failed. Neither has usage. */
  status: z.enum(['ok', 'aborted', 'error']),
  /** Null when the call ended before its provider reported what it used. */
  usage: CallUsage.nullable(),
  /** The rates it was priced at; null when the model has none listed (e.g. custom models). */
  price: ModelPrice.nullable(),
  cost: CallCost.nullable(),
  /** Covered by a subscription plan (Claude / ChatGPT): `cost` is what it would have cost at the model's API rates. */
  subscription: z.boolean().optional(),
  /** How many calls this line sums; 1 when absent. Only imported lines sum several. */
  calls: z.number().int().positive().optional(),
  /** Imported from a thread's log: its date may be the thread's, and it was priced at the thread's model then. */
  approximate: z.boolean().optional(),
});
export type UsageRecord = z.infer<typeof UsageRecord>;

export const Attachment = z.object({
  /** Names the stored file, so it can't contain path separators. */
  id: z.string().regex(/^[\w-]{1,100}(\.[\w]{1,10})?$/),
  name: z.string().max(500),
  mediaType: z.string().max(200),
  size: z.number().int().nonnegative(),
  /** Where the original file was, when it came from disk. */
  path: z.string().max(4096).optional(),
});
export type Attachment = z.infer<typeof Attachment>;

export const MAX_ATTACHMENTS = 10;

/**
 * What a message the app wrote on the user's behalf is for, so clients can show it as such. Only the app sets it,
 * never typed text, so a user's own message never turns into a card by looking like one. The model sees just the text.
 */
export const MessageIntent = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('commit'),
    paths: z.array(z.string().max(4096)).max(10_000),
    /** The agent was also asked to push once it committed. */
    push: z.boolean().optional(),
  }),
  /** Asking the agent to resolve merge or rebase conflicts in a checkout. */
  z.object({
    kind: z.literal('resolve'),
    paths: z.array(z.string().max(4096)).max(10_000),
    /** What hit conflicts, when known. */
    operation: z.enum(['merge', 'rebase']).optional(),
  }),
  /**
   * Picking up a turn that was interrupted, e.g. because the app quit or crashed while it ran; `after: "context-full"`
   * when it stopped because the conversation outgrew the context window, and continues from observations; `after: "stopped"`
   * when the user stopped it and chose to continue; `after: "failed"` when it failed, e.g. the provider's stream broke.
   */
  z.object({
    kind: z.literal('resume'),
    after: z.enum(['context-full', 'stopped', 'failed']).optional(),
  }),
  /**
   * A routine sent it on its schedule, a bot's or a thread's own; nobody typed it. `reminder` marks a thread's one-off
   * reminder, so clients can say so.
   */
  z.object({
    kind: z.literal('routine'),
    routineId: z.string().max(200),
    reminder: z.boolean().optional(),
  }),
  /** One of a bot's triggers sent it when something happened; nobody typed it. `summary` is what happened, in a line. */
  z.object({
    kind: z.literal('trigger'),
    triggerId: z.string().max(200),
    /** Durable inbox receipt: only a matching persisted turn acknowledges this delivery. */
    deliveryId: z.string().max(200).optional(),
    event: z.string().max(200),
    summary: z.string().max(500),
  }),
  /**
   * Another bot handed it work. `chain` is every bot the request passed through, the sender last, so a bot can't be
   * asked back into a chain it's already in.
   */
  z.object({
    kind: z.literal('bot'),
    fromId: z.string().max(200),
    fromName: z.string().max(200),
    chain: z.array(z.string().max(200)).max(20),
    /** How many answers the request has already come back with, so two bots can't trade messages without end. */
    round: z.number().int().min(0).max(100).optional(),
  }),
  /**
   * Another bot's answer to work this bot handed it, arriving as a message of its own once that bot is done. `chain` is
   * the bots the request went through before this one, as it was when this bot asked.
   */
  z.object({
    kind: z.literal('bot-reply'),
    fromId: z.string().max(200),
    fromName: z.string().max(200),
    chain: z.array(z.string().max(200)).max(20),
    round: z.number().int().min(0).max(100).optional(),
    /** It couldn't finish: what the sender reads is why, not an answer. */
    failed: z.boolean().optional(),
  }),
  /** A bot handed this thread work too long for its conversation; the thread's answer goes back to it when done. */
  z.object({
    kind: z.literal('task'),
    fromId: z.string().max(200),
    fromName: z.string().max(200),
  }),
  /**
   * Another of the user's threads sent it with werk_threads, once the user approved; nobody typed it here. When
   * `started` is true, this is the opening prompt of a newly created thread (the model sees just the prompt text, and
   * clients show a handoff card linking back to the parent). Otherwise the text starts "[From the thread …]" and
   * clients show a follow-up line.
   */
  z.object({
    kind: z.literal('thread'),
    threadId: z.string().max(200),
    title: z.string().max(200),
    started: z.boolean().optional(),
  }),
  /** A thread this bot handed work to is done: its answer, as a message of its own. */
  z.object({
    kind: z.literal('task-reply'),
    threadId: z.string().max(200),
    title: z.string().max(200),
    /** It couldn't finish: what the bot reads is why, not an answer. */
    failed: z.boolean().optional(),
  }),
  /**
   * The workspace board moved this thread to a stage (or sent it back from a later stage), or started a new board card.
   * The text carries the user's task (for new cards) and/or "[Board: …]" followed by the stage's instructions so the
   * model knows what to do; clients show the user's prompt cleanly and tuck stage boilerplate into a stage milestone.
   */
  z.object({
    kind: z.literal('board'),
    stageId: z.string().max(60),
    stageName: z.string().max(60),
    fromStageName: z.string().max(60).optional(),
    sentBack: z.boolean().optional(),
    reason: z.string().max(2000).optional(),
    /** True when this message hands control back to the card after all stage bots checked in. */
    checkIn: z.boolean().optional(),
    /** True when stage bot review ended with one or more failed/stopped bots while draining other feedback. */
    checkInFailed: z.boolean().optional(),
    /** Snapshot of the board pipeline, bots per stage, and current position when this message was sent. */
    boardState: z
      .object({
        currentStageId: z.string().max(60),
        status: z.string().max(40),
        stages: z
          .array(
            z.object({
              id: z.string().max(60),
              name: z.string().max(60),
              bots: z.array(z.string().max(80)).max(20),
            }),
          )
          .max(12),
      })
      .optional(),
    /** The user's task prompt when a new card is created on the board, separate from stage boilerplate. */
    userPrompt: z.string().max(50_000).optional(),
  }),
]);
export type MessageIntent = z.infer<typeof MessageIntent>;

/** Marks a message delivered by an external channel mod (e.g. Telegram) so the local composer never reclaims it. */
export const ExternalOrigin = z.object({
  modId: z.string().min(1).max(64),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type ExternalOrigin = z.infer<typeof ExternalOrigin>;

// Client -> Core

export const ClientMsg = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('session.message'),
      text: z.string(),
      attachments: z.array(Attachment).max(MAX_ATTACHMENTS).optional(),
      intent: MessageIntent.optional(),
      external: ExternalOrigin.optional(),
      /** Set when this message replaced an earlier one via rewind-and-resend. */
      edited: z.literal(true).optional(),
      /** Set only when the user wrote the text themselves in the app's composer (see `turn.started`). */
      typed: z.literal(true).optional(),
    })
    .refine(
      m => m.text.trim() || m.attachments?.length,
      'A message needs text or an attachment.',
    ),
  z.object({
    type: z.literal('approval.respond'),
    requestId: z.string(),
    decision: z.enum(['approve', 'reject']),
    note: z.string().optional(),
    /** The action as the user changed it before approving, for actions that allow it (app proposals). */
    revised: PendingAction.optional(),
    /** Rules to save with an approval, so matching actions run without asking from now on. */
    remember: z.array(PermissionRule).max(MAX_REMEMBERED_RULES).optional(),
  }),
  z.object({type: z.literal('session.cancel')}),
  /** Stops a command running in the background. Stopping the turn doesn't; this does. */
  z.object({type: z.literal('job.stop'), jobId: z.string()}),
  /** Tries a failed observational memory save again on demand. */
  z.object({type: z.literal('memory.retry')}),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

// Core -> Client. Every event carries a per-session, monotonically increasing
// `seq` so clients can resume a stream after reconnecting.

const base = {sessionId: z.string(), seq: z.number().int().nonnegative()};

/**
 * How a turn ended. `interrupted` means it never got to finish, because the app quit or crashed while it ran; the work up
 * to its last saved step is kept, and it can be continued. `cancelled` means the user stopped it. `context-full` means
 * the next model call wouldn't fit the thread's context window, so it wasn't made.
 */
export const TurnStatus = z.enum([
  'completed',
  'failed',
  'cancelled',
  'step-limit',
  'interrupted',
  'context-full',
]);
export type TurnStatus = z.infer<typeof TurnStatus>;

/** Ties a subagent's progress to the `spawn_agent` call in the parent that runs it. */
const agentBase = {
  ...base,
  /** The parent's tool call running the subagent. */
  callId: z.string(),
  /** The subagent's own id; stays the same when a later call resumes it. */
  agentId: z.string(),
};

/**
 * How a turn was set up to run: the model and the settings that decide what the agent may do. Recorded on
 * `turn.started` when it differs from the thread's previous stamp, so a thread shows what each turn ran with even after
 * the settings change. Never holds keys or endpoints.
 */
export const TurnRuntime = z.object({
  model: z.object({
    /** The app's id for the model, e.g. "anthropic/claude-sonnet-4-5". */
    id: z.string(),
    name: z.string(),
    providerName: z.string(),
  }),
  /** The chosen reasoning level, or null when the model has none. */
  effort: z.string().nullable(),
  /** What the thread could send per call: the model's window, capped by the model's and thread's limits. */
  contextWindow: z.number().int().positive().optional(),
  policy: ApprovalPolicy,
  network: NetworkAccess,
  placement: z.enum(['local', 'cloud']),
  /** The app ids of the models picked for subagents, the memory's Observer and quick jobs; null for the default. */
  subagentModel: z.string().nullable(),
  observerModel: z.string().nullable(),
  smallModel: z.string().nullable(),
  memoryWatch: z.enum(['on', 'shadow', 'off']),
  messageWhileRunning: MessageWhileRunning,
});
export type TurnRuntime = z.infer<typeof TurnRuntime>;

/** A file edit performed inside a compound tool such as `run_script` or `spawn_agent`, recorded on `tool.finished`. */
export const ToolFileEdit = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('edit'),
    path: z.string(),
    oldString: z.string(),
    newString: z.string(),
    replaceAll: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('write'),
    path: z.string(),
    /** Number of lines written, for diff stats before git diffs load. */
    lines: z.number().int().nonnegative(),
  }),
]);
export type ToolFileEdit = z.infer<typeof ToolFileEdit>;

/** Bounded UI-only snapshot of an operation at script completion. */
export const ScriptStep = z.object({
  tool: z.string(),
  subject: z.string(),
  count: z.number().optional(),
  status: z.enum(['ok', 'error', 'running', 'denied']),
  output: z.string().optional(),
  exitCode: z.number().optional(),
});
export type ScriptStep = z.infer<typeof ScriptStep>;

/** Unbounded privacy-safe summary of a catalog call made inside `run_script`. */
export const ScriptCatalogCall = z.object({
  target: z.string(),
  status: z.enum(['ok', 'error', 'denied']),
});
export type ScriptCatalogCall = z.infer<typeof ScriptCatalogCall>;

/** Execution telemetry summary for `run_script`, independent of the 64-step UI transcript cap. */
export const ScriptTelemetry = z.object({
  stepCount: z.number().int().nonnegative(),
  catalogCalls: z.array(ScriptCatalogCall),
});
export type ScriptTelemetry = z.infer<typeof ScriptTelemetry>;

export const CoreEvent = z.discriminatedUnion('type', [
  /** Carries the user's message so a transcript can be rebuilt from events alone. */
  z.object({
    ...base,
    type: z.literal('turn.started'),
    /** When the turn started, in ms since the epoch. Absent in threads saved before it was recorded. */
    at: z.number().int().nonnegative().optional(),
    text: z.string(),
    attachments: z.array(Attachment).optional(),
    intent: MessageIntent.optional(),
    external: ExternalOrigin.optional(),
    /** Set when the user edited a past message and rewound the thread from this turn. */
    edited: z.literal(true).optional(),
    /**
     * Set only when the user wrote the message themselves in the app's composer. Absent for every prompt something
     * else wrote (another thread or agent, a bot, a schedule, a ticket or task launch, a button of the app, an outside
     * channel) and in threads saved before it was recorded: what such a turn may not do on the user's word alone.
     */
    typed: z.literal(true).optional(),
    /** How this turn ran, when that changed since the thread's previous stamp (see `TurnRuntime`). */
    runtime: TurnRuntime.optional(),
  }),
  /**
   * The user steered the running turn: their message joined the conversation between two of the agent's steps, without
   * starting a new turn. Its history message is marked with `STEERED`.
   */
  z.object({
    ...base,
    type: z.literal('turn.steered'),
    at: z.number().int().nonnegative(),
    text: z.string(),
    attachments: z.array(Attachment).optional(),
    /** Who sent it, when it wasn't the user typing it (another thread), as on `turn.started`. */
    intent: MessageIntent.optional(),
  }),
  /**
   * A chat's quick answer to a message the user sent while the agent was busy, written by a quick model so the reply
   * comes at once rather than when the agent's current step ends (see SessionOptions.quickReply). Shown as the agent's
   * own message; the agent is told it was sent when it reads the message it answers.
   */
  z.object({
    ...base,
    type: z.literal('turn.replied'),
    at: z.number().int().nonnegative(),
    text: z.string(),
  }),
  /** A passive subscription update, shown only in the transcript. The message includes its source. */
  z.object({
    ...base,
    type: z.literal('mcp.update'),
    card: McpUpdateCard.optional(),
    key: z.string(),
    message: z.string(),
  }),
  /**
   * Observational memory changed what the agent's context is made of: the Observer started or finished writing
   * observations (`reflected` when the Reflector condensed the log), or a turn continued from observations instead of
   * the earlier messages (`reason: "limit"` when that was to fit the context window, not because the cache expired;
   * `midTurn` when a running turn continued from observations of its own work so far). Sizes are in tokens.
   * When `observed`, `step` is what the Observer's and Reflector's calls used, so it counts towards the thread's cost
   * (not its context), priced at `model`'s rates: the id of the model they ran on, absent for the thread's own.
   */
  z.object({
    ...base,
    type: z.literal('memory.updated'),
    phase: z.enum(['observing', 'observed', 'resumed', 'failed']),
    reason: z.literal('limit').optional(),
    midTurn: z.boolean().optional(),
    reflected: z.boolean().optional(),
    tokensBefore: z.number().optional(),
    tokensAfter: z.number().optional(),
    step: StepUsage.optional(),
    model: z.string().optional(),
    /** When `failed`, why: kept with the thread, so a stuck save can be diagnosed later. */
    error: z.string().optional(),
    /** When `observed` or `failed`, how long the Observer and Reflector took. */
    durationMs: z.number().optional(),
    /** How many messages it was writing up (`observing`, `failed`) or wrote up (`observed`). */
    messages: z.number().optional(),
    /** When `observing`, that a turn too full to go on is waiting for it. */
    forced: z.boolean().optional(),
    /** When `failed`, failures in a row, this one included. */
    failures: z.number().optional(),
    /** When `failed`, whether an automatic retry is scheduled before the next turn. */
    retrying: z.boolean().optional(),
  }),
  /**
   * Long-term memory entries were brought up for the agent because the turn's work touched them: on the user's
   * message (`turn`), or after a step whose commands or tools did (`step`). Each is told once in a thread.
   */
  z.object({
    ...base,
    type: z.literal('memory.recalled'),
    moment: z.enum(['turn', 'step']),
    entries: z.array(RecalledEntry).min(1).max(10),
  }),
  z.object({...base, type: z.literal('assistant.delta'), text: z.string()}),
  /**
   * Transient status for the current model call while the user is waiting: e.g. a retry after a quick 503/429.
   * Shown beside the working label until the reply starts or the turn ends.
   */
  z.object({
    ...base,
    type: z.literal('model.status'),
    phase: z.enum(['waiting', 'retrying']),
    /** Current attempt (1-based) and total attempts allowed. */
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    /** Short reason from the failed attempt, e.g. "503 overloaded" or "429 rate limited". */
    reason: z.string().optional(),
    /** Milliseconds until the next attempt starts, when `phase === 'waiting'`. */
    delayMs: z.number().int().nonnegative().optional(),
    /** Epoch ms when this status was emitted, so a live countdown stays accurate. */
    at: z.number().int().nonnegative(),
  }),
  z.object({
    ...base,
    type: z.literal('tool.started'),
    callId: z.string(),
    tool: z.string(),
    /** Underlying wrapper tool name when `display()` rewrote `tool` (e.g. `'call_tool'`). */
    via: z.string().optional(),
    /** When the call started, in ms since the epoch. Absent in threads saved before it was recorded. */
    at: z.number().int().nonnegative().optional(),
    /**
     * Absent while the model is still writing the call; the same call is started again with its input when it runs.
     */
    input: z.unknown().optional(),
    /** True when oversized input was omitted from the tail view and can be loaded on demand via `getToolCallDetail`. */
    detailsOmitted: z.literal(true).optional(),
    /** Saved event seqs holding the full details for this tool call when `detailsOmitted` is true. */
    detailSeqs: z.array(z.number().int().nonnegative()).optional(),
  }),
  z.object({
    ...base,
    type: z.literal('tool.output'),
    callId: z.string(),
    chunk: z.string(),
  }),
  z.object({
    ...base,
    type: z.literal('tool.finished'),
    callId: z.string(),
    /** Execution span of `run` in epoch ms (excludes streamed input and pre-run approval, includes approvals requested during `run`). Absent if the tool never ran. */
    startedAt: z.number().int().nonnegative().optional(),
    finishedAt: z.number().int().nonnegative().optional(),
    ok: z.boolean(),
    /** Set when authorization refused the tool call (interactive denial or saved deny rule). */
    denied: z.literal(true).optional(),
    summary: z.string(),
    /** Exit status of a completed foreground command, independent of tool success. */
    exitCode: z.number().int().optional(),
    /** The result the model saw, possibly truncated. Absent when the tool never ran. */
    output: z.string().optional(),
    /** File edits made inside a compound tool such as `run_script` or `spawn_agent`, in order. */
    fileEdits: z.array(ToolFileEdit).optional(),
    scriptSteps: z.array(ScriptStep).optional(),
    /** Full step and catalog call counts for `run_script`, independent of `scriptSteps` truncation. */
    scriptTelemetry: ScriptTelemetry.optional(),
    /** The memory proposal the call made, waiting for the user on a card that outlasts the turn. */
    memoryProposal: MemoryProposalRef.optional(),
    /** True when oversized output or scriptSteps were omitted from the tail view and can be loaded on demand via `getToolCallDetail`. */
    detailsOmitted: z.literal(true).optional(),
    /** Saved event seqs holding the full details for this tool call when `detailsOmitted` is true. */
    detailSeqs: z.array(z.number().int().nonnegative()).optional(),
  }),
  /**
   * A command that runs in the background changed state: it started (the call returned while it kept running), the agent
   * began or stopped waiting on it, or it ended. Its output keeps arriving as `tool.output` of the call that started it,
   * after that call finished; the ending event carries the tail of it, which outlasts the saved thread.
   */
  z.object({
    ...base,
    type: z.literal('job.updated'),
    callId: z.string(),
    jobId: z.string(),
    command: z.string(),
    /** When the command started, in ms since the epoch. */
    startedAt: z.number(),
    /** `ended`: the app closed or crashed while it ran, so how it would have ended isn't known. */
    state: z.enum(['running', 'exited', 'stopped', 'ended']),
    exitCode: z.number().int().nullable().optional(),
    stoppedBy: z.enum(['user', 'agent']).optional(),
    endedAt: z.number().optional(),
    /** The agent is waiting for it to end or print more. */
    waiting: z.boolean().optional(),
    /** The end of the output, on the event that ends it. */
    output: z.string().optional(),
    /** The file holding all of its output. */
    logFile: z.string().optional(),
  }),
  /** How many tokens the conversation occupies in the model's context window, after each model call. */
  z.object({
    ...base,
    type: z.literal('context.updated'),
    contextTokens: z.number().int().nonnegative(),
    breakdown: ContextBreakdown.optional(),
    /** What this model call used, as the provider reported it, including how much of the prompt came from its cache. */
    step: StepUsage.optional(),
  }),
  z.object({
    ...base,
    type: z.literal('approval.request'),
    requestId: z.string(),
    /** The tool call waiting for the answer. */
    callId: z.string().optional(),
    /** True when asked by a background script/job rather than the foreground turn itself. */
    background: z.literal(true).optional(),
    /** Sequence number of the launching background `run_script` `tool.started` event, for durable rewind attribution. */
    backgroundLaunchSeq: z.number().int().nonnegative().optional(),
    action: PendingAction,
    /** Rules the client can offer to save with an approval ("don't ask again"); absent when the action can't be remembered. */
    suggest: z.array(PermissionRule).max(MAX_REMEMBERED_RULES).optional(),
  }),
  z.object({
    ...base,
    type: z.literal('approval.resolved'),
    requestId: z.string(),
    approved: z.boolean(),
    /** The action that was approved, when the user changed it from the one requested. */
    action: PendingAction.optional(),
    /** Nobody answered in time while nobody was watching the run (a bot's routine): the call was skipped, not refused. */
    expired: z.literal(true).optional(),
    /** Earliest relying background-script launch sequence authorized by this decision (`null` when all background waiters left before the answer). */
    backgroundLaunchSeq: z.number().int().nonnegative().nullable().optional(),
  }),
  /**
   * A change to Boxy's own setup ran without a card, because the user lets it (an auto-approve setting or a saved
   * rule). Clients can still show what it did, as they show one the user approved.
   */
  z.object({
    ...base,
    type: z.literal('approval.granted'),
    /** The tool call it let run. */
    callId: z.string(),
    action: PendingAction,
  }),
  /**
   * The model's provider applied a safety safeguard to this step: refused the reply (`blocked`), silently served a
   * different model (`rerouted`), or the model itself flagged a policy hold-back with the `Safety limit:` prefix
   * (`held-back`).
   */
  z.object({
    ...base,
    type: z.literal('safety.notice'),
    kind: z.enum(['blocked', 'rerouted', 'held-back']),
    message: z.string(),
    reason: z.string().optional(),
    requestedModel: z.string().optional(),
    servedModel: z.string().optional(),
  }),
  z.object({
    ...base,
    type: z.literal('turn.finished'),
    status: TurnStatus,
    error: z.string().optional(),
    /**
     * Where a failed turn's error came from, when it wasn't a normal model error: `sandbox` means the place the thread
     * runs (e.g. a cloud sandbox's provider refused its key); `safety` means the provider's safety filter blocked it
     * (already surfaced via `safety.notice`).
     */
    errorSource: z.enum(['sandbox', 'safety']).optional(),
    /** The turn's tokens, including those its subagents used. */
    usage: Usage,
    /** How long the turn ran, in milliseconds. Absent in threads saved before it was recorded. */
    durationMs: z.number().nonnegative().optional(),
    /**
     * The user stopped the turn before the agent did anything, so it was taken back: the message left the history, and
     * clients drop the turn and give the message back to the user. Only on `cancelled` turns.
     */
    withdrawn: z.boolean().optional(),
    /**
     * Request IDs of open shared folder approvals that still have a surviving background script recipient when this
     * turn finishes, so live and reloaded transcripts keep them pending and actionable.
     */
    retainedApprovals: z.array(z.string()).optional(),
    /** Provider-measured context size and the history length it covers, for restoring the budget on reload. */
    measuredContext: z
      .object({
        tokens: z.number().nonnegative(),
        messages: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  /**
   * A subagent started working on a task for a `spawn_agent` call. Its own transcript is saved apart from the thread's;
   * the parent only carries these summaries of it.
   */
  z.object({
    ...agentBase,
    type: z.literal('agent.started'),
    /** The kind of subagent, e.g. "general". */
    agent: z.string(),
    /** A few words saying what it's doing, for one-line displays. */
    description: z.string(),
    task: z.string(),
    /** It continues an earlier, interrupted run rather than starting fresh. */
    resumed: z.boolean().optional(),
    /** The model it runs on, by name, e.g. "Claude Sonnet 4.5". Absent when the host didn't say. */
    model: z.string().optional(),
  }),
  /** One of a subagent's tool calls started (`running`) or finished. */
  z.object({
    ...agentBase,
    type: z.literal('agent.tool'),
    toolCallId: z.string(),
    tool: z.string(),
    /** Underlying wrapper tool name when `display()` rewrote `tool` (e.g. `'call_tool'`). */
    via: z.string().optional(),
    /** What the call was about, e.g. its path or command; set when it starts. */
    subject: z.string().optional(),
    status: z.enum(['running', 'ok', 'error']),
    /** Set when authorization refused the subagent's tool call. */
    denied: z.literal(true).optional(),
    /** Execution span of `run` in epoch ms (excludes pre-run approval wait). */
    startedAt: z.number().int().nonnegative().optional(),
    finishedAt: z.number().int().nonnegative().optional(),
    summary: z.string().optional(),
    /** File edits made by this call when it finished. */
    fileEdits: z.array(ToolFileEdit).optional(),
    /** Full step and catalog call counts when the subagent ran `run_script`. */
    scriptTelemetry: ScriptTelemetry.optional(),
  }),
  /** One of a subagent's model calls, so its tokens count towards the thread's cost. Not part of the thread's context. */
  z.object({...agentBase, type: z.literal('agent.step'), step: StepUsage}),
  z.object({
    ...agentBase,
    type: z.literal('agent.finished'),
    status: TurnStatus,
    usage: Usage,
    durationMs: z.number().nonnegative(),
  }),
]);
export type CoreEvent = z.infer<typeof CoreEvent>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** A CoreEvent before the session stamps it with `sessionId` and `seq`. */
export type CoreEventInput = DistributiveOmit<CoreEvent, 'sessionId' | 'seq'>;

/** The parent's view of a subagent's work. */
export type AgentEvent = Extract<CoreEvent, {type: `agent.${string}`}>;

/** An agent event as a tool reports it, before the session adds its own call's id. */
export type AgentEventInput = DistributiveOmit<
  AgentEvent,
  'sessionId' | 'seq' | 'callId'
>;

/**
 * Provider options that mark a user message added to a running turn by steering, so it isn't counted as a turn of its
 * own. Providers only read their own key, so the model never sees it.
 */
export const STEERED = {rokura: {steered: true}} as const;

/** Whether a history message is one the user steered a running turn with, rather than one that started a turn. */
export function isSteered(message: {
  role: string;
  providerOptions?: unknown;
}): boolean {
  const options = message.providerOptions as
    | {rokura?: {steered?: unknown}}
    | undefined;

  return message.role === 'user' && options?.rokura?.steered === true;
}

/** The tool that hands a task to a subagent. */
export const SPAWN_AGENT = 'spawn_agent';

/** The argument that best identifies a tool call, such as its command or path, for one-line displays. */
export function toolCallSubject(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const o = input as Record<string, unknown>;
  const subject = o.command ?? o.path ?? o.pattern ?? o.glob;

  return typeof subject === 'string' ? subject : undefined;
}

export {RESUME_MESSAGE} from './resume.ts';
