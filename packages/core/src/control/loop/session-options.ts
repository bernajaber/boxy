import type {
  ApprovalPolicy,
  CoreEvent,
  MessageIntent,
  TurnRuntime,
} from '@n8n-werk/protocol';
import type {LanguageModel, ModelMessage} from 'ai';

import type {Jobs} from '../../execution/jobs.ts';
import type {Sandbox} from '../../execution/sandbox.ts';
import type {
  AttachmentReader,
  ImageLimits,
  ModelInputs,
} from '../../intelligence/attachments.ts';
import type {NoteSource} from '../../intelligence/context/notes.ts';
import type {AgentRole} from '../../intelligence/context/system-prompt.ts';
import type {MemoryEvent} from '../../intelligence/memory/index.ts';
import type {ModelHarness} from '../../intelligence/models/harness/harness.ts';
import type {ProviderOptions} from '../../intelligence/models/model-config.ts';
import type {ThreadHistoryReader} from '../capabilities/history-tool.ts';
import type {ToolProvider} from '../capabilities/providers.ts';
import type {ToolImage} from '../capabilities/tools/define-tool.ts';
import type {Tools} from '../capabilities/tools/registry.ts';
import type {AskApproval} from '../policy/approval-flow.ts';
import type {Permissions} from '../policy/permission-rules.ts';
import type {ReviewProfile} from '../review-profile.ts';
import type {MemoryMode} from './memory-scheduler.ts';
import type {Middleware} from './middleware.ts';
import type {ReadLoopOptions} from './read-loop-guard.ts';
import type {Checkpoint, OpenTurn} from './types.ts';

/** Overrides for a single message, never inherited by later turns or subagents. */
export interface TurnOptions {
  maxSteps?: number;
  /** Whether to run post-turn memory observation after this turn (mid-turn compaction still runs). */
  observeOnFinish?: boolean;
}

export interface SessionOptions {
  model: LanguageModel;
  /**
   * The model's id, e.g. "anthropic/claude-sonnet-4-5". Observations record it, so a thread continued on another model,
   * whose prompt cache holds nothing of it, resumes from them.
   */
  modelId?: string;
  /** Provider-specific request options, e.g. the reasoning effort. */
  providerOptions?: ProviderOptions;
  /** Shapes each call for `model`: prompt, tools, messages, request options. From `resolveModel`; the base harness by default. */
  modelHarness?: ModelHarness;
  sandbox: Sandbox;
  /** Notifies the host when a background `run_script` starts or finishes in this session. */
  onBgScript?: (
    state: 'start' | 'end' | 'ask' | 'askEnd',
    stop: () => void,
  ) => void;
  /** Notifies the host when a waiter registers on a shared folder approval card; returns a cleanup called if that waiter cancels. */
  onJoinApproval?: (requestId: string) => (() => void) | void;
  /** Waits for a parent flow's sealed or permission-incompatible folder card before a child rechecks rules or prompts. */
  waitForFolder?: (
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
  ) => Promise<{summary: string; reason: string} | null> | null;
  /**
   * Notifies the host when this session transitions between having no active (open or sealed) shared folder approval
   * cards and having at least one, so cross-session folder indexing can drop settled sessions immediately.
   */
  onFolderCardsChange?: (active: boolean) => void;
  /**
   * The thread's background commands, kept by the host across the sessions it builds for the thread. Without it (or on
   * a sandbox that isn't `longRunning`), commands end with their call. Read-only subagents never get it; full subagents
   * get their own child-scoped `Jobs`, stopped when they finish.
   */
  jobs?: Jobs;
  policy?: ApprovalPolicy;
  /** Ephemeral one-off run (no persistent project id): share prompt caches by workspace prefix hash. */
  ephemeral?: boolean;
  reviewProfile?: ReviewProfile;
  /** Maximum model calls per user turn. */
  maxSteps?: number;
  /**
   * Circuit breaker for turns stuck in a read-only loop, above all re-reading lines already read: it nudges the model,
   * then ends the turn as `step-limit` so the user can continue or steer it. On with default thresholds; pass `false`
   * to disable or an object to override thresholds. Always off for subagents.
   */
  readLoopGuard?: boolean | ReadLoopOptions;
  /**
   * The most images and PDFs one request sends; older ones are swapped for a note naming where they came from. 50 by
   * default, and lowered to what the model's provider allows. Subagents get the same.
   */
  maxImages?: number;
  /**
   * Host-scoped cache of provider-reported image limits by model key, so threads within the same host/account share
   * learned limits without leaking across tenants in multi-tenant processes.
   */
  learnedLimits?: Map<string, Partial<ImageLimits>>;
  id?: string;
  /** Conversation to resume, as previously read from `history`. */
  history?: ModelMessage[];
  /** Provider-measured context size covering `history` from the last saved call, when still valid. */
  initialContextTokens?: number | {tokens: number; messages: number};
  /** The turn `history` stops in the middle of, for `resume` to go on with. Without it, calls left open are closed. */
  open?: OpenTurn;
  /** `seq` of the first event, so a resumed session continues its numbering. */
  firstSeq?: number;
  /** The built-in tools to offer; all of them by default. */
  tools?: Tools;
  /**
   * Tools beyond the built-in ones (subagents, skills, MCP, the host's), loaded when the first turn starts and again at
   * the start of the turn after `reloadTools` or a provider's `onChange`.
   */
  loadTools?: () => Promise<ToolProvider>;
  /** Who the agent is and how it works; the main agent's by default. */
  role?: AgentRole;
  /** Groups model calls that share a prompt prefix, for providers that route on it; the session id by default. */
  cacheKey?: string;
  /** The cache key a project's threads and their subagents share, on providers that keep a cache per key. */
  workspaceKey?: string;
  /**
   * How the next turn runs, recorded on its `turn.started`. Asked once per turn; returns undefined when nothing changed
   * since the thread's last stamp, so unchanged turns aren't stamped again.
   */
  runtime?: () => TurnRuntime | undefined;
  /** Reads attached files. Without it, messages with attachments are refused. */
  readAttachment?: AttachmentReader;
  /** What the model accepts beyond text; other attachments reach it as text or as a note naming the file. */
  modelInputs?: ModelInputs;
  /**
   * Stores an image a tool returned with the thread's attachments, for `readAttachment` to read back by the id it
   * returns, possibly downscaled and so with another type. Without it, the model is told the image was left out.
   */
  saveImage?: (image: ToolImage) => Promise<{id: string; mediaType: string}>;
  /** The model's context window in tokens, so the agent can be told when the conversation nears it. */
  contextWindow?: number;
  /**
   * Answers a message the user steers the running turn with at once, as a chat does, rather than when the agent's
   * current step ends: a quick model's few lines from the conversation so far, or null to say nothing. The reply shows
   * as the agent's own (`turn.replied`), and the agent is told what it said when it reads the message. Bots' chats only.
   */
  quickReply?: (input: {
    history: readonly ModelMessage[];
    message: string;
    signal: AbortSignal;
  }) => Promise<string | null>;
  /**
   * Tell the agent which files changed between its turns, and during a turn between its steps, which the user or
   * another program did. On by default for sessions with extra tools (the main agent's), off for subagents.
   * `intervalMs` is the least time between checks during a turn.
   */
  watchWorkspace?: boolean | {intervalMs: number};
  /**
   * Observational memory: condense long threads while their prompt cache is warm, and resume from that after the cache
   * expires. On by default for sessions with extra tools. Subagents only compact within the current run.
   */
  memory?: MemoryMode;
  /** Sources of notes beyond the session's own, asked alongside them; e.g. a subagent's time limit. */
  notes?: readonly NoteSource[];
  /** What the memory did and what it cost, e.g. for logging. */
  onMemory?: (event: MemoryEvent) => void;
  /** Wraps model calls, tool runs and approval decisions, first one outermost. Subagents get the same. */
  middleware?: Middleware[];
  /** Saved allow and deny rules, checked after the policy and middleware. Subagents get the same. */
  permissions?: Permissions;
  /**
   * Max ms a single model attempt may sit without emitting any response part before aborting. Defaults to
   * `MODEL_SILENCE_TIMEOUT_MS`. Mostly overridden in tests.
   */
  firstResponseTimeoutMs?: number;
  /**
   * Max ms a stream may stay silent after output has started arriving before aborting and recovering. Defaults to
   * `MODEL_SILENCE_TIMEOUT_MS`; 0 disables. Mostly overridden in tests.
   */
  streamStallTimeoutMs?: number;
  /**
   * Backoff delays (ms) between automatic model retries when the provider does not send a Retry-After header.
   * Mostly overridden in tests.
   */
  retryBackoffMs?: readonly number[];
  onEvent: (event: CoreEvent) => void;
  /**
   * Called each time the conversation moves on: the user's message, each model reply, each tool result. A host that
   * saves it before returning loses at most the step in progress if the app dies.
   */
  onCheckpoint?: (checkpoint: Checkpoint) => void;
  /**
   * Resolves once everything reported so far is saved, and rejects when it can't be. The next model call or tool waits
   * for it, so no step builds on one that a crash could still lose.
   */
  saved?: (requestId?: string) => Promise<boolean | void>;
  /**
   * Takes in what was sent to the running turn from anywhere (`steer`, `handle`), asked before each model call, so a
   * message, an answer or a stop from another device reaches the turn at its next step.
   */
  takeIn?: () => Promise<void>;
  /**
   * Stops the turn when one of its own calls needs the user's answer, rather than waiting for it here: `resume` goes on
   * once the answer is in, in this process or another. For hosts that save the turn as it goes.
   */
  pauses?: boolean;
  /** For a subagent, the policy of the thread that started it; see PolicyContext.parentPolicy. */
  parentPolicy?: ApprovalPolicy;
  /** Top-level thread id that owns the approval UI, inherited by spawned subagents. */
  approvalScope?: string;
  /**
   * Asks about gated calls on this session's behalf instead of emitting its own approval events. A subagent's events
   * don't reach the client, so its questions go to the parent, whose card the user can see and answer.
   */
  askApproval?: AskApproval;
  /**
   * Loads another thread's saved message history so `history.*({threadId})` inside `run_script` can inspect past threads returned by
   * `memory(action: "search")`. Accepts either a simple full-history loader or a `ThreadHistoryReader` with windowed
   * SQL turn reads for giant threads.
   */
  loadThreadHistory?:
    | ((threadId: string) => Promise<readonly ModelMessage[] | null>)
    | ThreadHistoryReader;
  /**
   * How long a card (an approval or a question) of a turn started by `intent` waits for an answer before its call is
   * skipped, or undefined to wait for as long as it takes. For runs nobody watches, e.g. a bot's routine, which would
   * otherwise wait for ever. Asked when each card is shown.
   */
  approvalTimeout?: (intent: MessageIntent | undefined) => number | undefined;
}
