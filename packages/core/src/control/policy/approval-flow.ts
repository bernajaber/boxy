import {randomUUID} from 'node:crypto';

import type {
  ApprovalPolicy,
  CoreEventInput,
  PendingAction,
  PermissionRule,
} from '@n8n-werk/protocol';

import type {Sandbox} from '../../execution/sandbox.ts';
import {
  isLexicalToolOutput,
  isToolOutput,
} from '../../execution/tool-output.ts';
import {errorMessage} from '../../shared/errors.ts';
import type {
  Gate,
  PolicyContext,
  Tool,
} from '../capabilities/tools/define-tool.ts';
import {
  applyGates,
  type Middleware,
  type ToolCallInfo,
} from '../loop/middleware.ts';
import {decideExternal} from './approval-policy.ts';
import {
  checkRules,
  type Permissions,
  suggestRules,
} from './permission-rules.ts';

/** How the user (or whoever asks for them) answered a gated call: the action to run, which they may have changed. */
export type ApprovalOutcome =
  | {
      approved: false;
      note?: string;
      replied?: boolean;
      /** Nobody answered within the turn's `expireAfterMs`: skipped rather than refused. */
      expired?: boolean;
    }
  | {approved: true; action: PendingAction};

/** The client's answer to an `approval.request`. */
export interface ApprovalDecision {
  approved: boolean;
  note?: string;
  revised?: PendingAction;
  remember?: PermissionRule[];
}

/** Cards waiting for an answer, by request id. */
export type Cards = Map<string, (decision: ApprovalDecision) => void>;

/** Asks about a gated call on a session's behalf, e.g. a subagent's parent. */
export type AskApproval = (
  gate: Gate,
  callId: string,
  signal?: AbortSignal,
) => Promise<ApprovalOutcome>;

/** How far each policy lets the agent go, so a child run never gets more than its parent. */
const POLICY_RANK: Record<ApprovalPolicy, number> = {
  'read-only': 0,
  ask: 1,
  auto: 2,
  yolo: 3,
};

export function narrowerPolicy(
  a: ApprovalPolicy,
  b: ApprovalPolicy,
): ApprovalPolicy {
  return POLICY_RANK[a] <= POLICY_RANK[b] ? a : b;
}

/** The session options approvals read. `policy` is read on each call, as the user may change it mid-turn. */
interface ApprovalOptions {
  policy: ApprovalPolicy;
  parentPolicy?: ApprovalPolicy;
  sandbox: Sandbox;
  middleware?: Middleware[];
  permissions?: Permissions;
  askApproval?: AskApproval;
  cards?: Cards;
}

export interface ApprovalHost {
  readonly opts: ApprovalOptions;
  emit(event: CoreEventInput): void;
  /** The running turn's signal, for questions asked without one of their own. */
  signal(): AbortSignal | undefined;
  /** The user has sent the running turn a message it hasn't taken yet. */
  steered?(): boolean;
  /**
   * How long a card of the running turn may wait before it's skipped as unanswered, or undefined to wait for as long as
   * it takes. Read when the card is shown.
   */
  expireAfterMs?(): number | undefined;
}

/** Why a call may not run: a one-line summary for UIs and the reason the model is given. */
export interface Refusal {
  summary: string;
  reason: string;
}

/** Whether a call may run, and the action the user (or a rule) approved for it, for tools that run only that. */
export type Authorization = {refused: Refusal} | {approved?: PendingAction};

/** How long a card waited, in words: "30 minutes". */
function waited(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 1) return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  const seconds = Math.max(1, Math.round(ms / 1000));

  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

/** Why the model is told a call didn't run when the user didn't approve it. */
function rejection(
  decision: Extract<ApprovalOutcome, {approved: false}>,
): Refusal {
  if (decision.expired) {
    return {
      summary: 'Skipped, nobody answered',
      reason: `${decision.note ?? 'Nobody answered in time'}; skipped. Say in your reply that this needs the user, and what was left undone because of it. Don't ask for it again in this turn.`,
    };
  }

  if (decision.replied) {
    return {
      summary: 'Not answered',
      reason:
        "The user didn't answer these questions; they sent you a message instead. Go by what they said, and ask again only if you still need the answers.",
    };
  }

  const note = decision.note ? ` User's note: ${decision.note}` : '';

  return {
    summary: 'Rejected by user',
    reason: `The user rejected this action.${note} Don't ask for it again, or for the same change another way, unless the user asks you to; if you can't go on without it, stop and say what's left undone.`,
  };
}

/**
 * The approval pipeline for one session's tool calls: folders outside the workspace, the tool's own gate, middleware,
 * saved permission rules and finally the user, asked through the client (or through the parent session).
 */
export class ApprovalFlow {
  private readonly waiting: Cards;
  /** This session's own ask_user cards still waiting, by request id: each closes its card unanswered. */
  private readonly questions = new Map<string, () => void>();

  constructor(private readonly host: ApprovalHost) {
    this.waiting = host.opts.cards ?? new Map();
  }

  /** The active approval policy for this session, used for scheduling decisions. */
  get policy(): ApprovalPolicy {
    return this.host.opts.policy;
  }

  /** The parent session's approval policy when running as a subagent. */
  get parentPolicy(): ApprovalPolicy | undefined {
    return this.host.opts.parentPolicy;
  }

  /** The client answered `requestId`. */
  respond(requestId: string, decision: ApprovalDecision): void {
    this.waiting.get(requestId)?.(decision);
    this.waiting.delete(requestId);
    this.questions.delete(requestId);
  }

  /**
   * The user wrote to the agent instead of answering its questions: their cards close unanswered, so the turn goes on
   * and the agent reads the message. Approvals of actions still wait; only the user can decide those.
   */
  repliedInstead(): void {
    for (const close of this.questions.values()) close();
  }

  /** Refuses every question still waiting, e.g. when the turn is cancelled. Their expiry timers fire as no-ops. */
  cancelAll(): void {
    for (const resolve of this.waiting.values())
      resolve({approved: false, note: 'Cancelled by user'});
    this.waiting.clear();
    this.questions.clear();
  }

  /**
   * Decides whether a parsed call may run: reaching outside the workspace, then the tool's own gate, then middleware,
   * then the saved rules, asking the user where one says to. Once `info.signal` aborts, it allows nothing more.
   */
  async authorize(
    def: Tool,
    input: unknown,
    info: ToolCallInfo,
  ): Promise<Authorization> {
    const {opts} = this.host;
    // Deciding never touches the sandbox's write side.
    const policyCtx: PolicyContext = {
      policy: opts.policy,
      ...(opts.parentPolicy && {parentPolicy: opts.parentPolicy}),
      workspace: opts.sandbox,
      signal: info.signal,
    };

    const refused = await this.allowOutside(def, input, info);
    if (refused) return {refused};

    const middleware = opts.middleware ?? [];
    const own = def.policy.approval
      ? await def.policy.approval(input, policyCtx)
      : null;

    const rules = opts.permissions?.rules() ?? [];
    const ownRuled = own && rules.length ? checkRules(rules, own.action) : null;
    const ownEscalated =
      own &&
      opts.policy !== 'read-only' &&
      opts.sandbox.canEscalate &&
      own.action.kind === 'exec' &&
      !own.action.outsideSandbox &&
      ownRuled !== 'deny' &&
      rules.length > 0 &&
      checkRules(rules, {...own.action, outsideSandbox: true}) === 'allow';

    const savedRule = ownRuled ?? (ownEscalated ? 'allow' : undefined);

    const gateInfo: ToolCallInfo = {
      ...info,
      policy: opts.policy,
      ...(savedRule && {savedRule}),
    };

    const gated = middleware.length
      ? await applyGates(middleware, gateInfo, own)
      : own;

    // Saved rules come last: a deny rule refuses what the policy allows, an allow rule skips a question it would ask.
    const ruled =
      gated && rules.length ? checkRules(rules, gated.action) : null;

    // A saved "outside the sandbox" allow rule for this command skips the doomed sandboxed first run too, as long as
    // the policy itself isn't read-only and no deny rule blocks it.
    const autoEscalated =
      gated &&
      opts.policy !== 'read-only' &&
      opts.sandbox.canEscalate &&
      gated.action.kind === 'exec' &&
      !gated.action.outsideSandbox &&
      ruled !== 'deny' &&
      rules.length > 0 &&
      checkRules(rules, {...gated.action, outsideSandbox: true}) === 'allow';

    const resolvedAction = autoEscalated
      ? {...gated.action, outsideSandbox: true}
      : gated?.action;

    const gate: Gate | null =
      gated && ruled === 'deny'
        ? {...gated, decision: 'deny'}
        : gated && autoEscalated
          ? {
              ...gated,
              action: resolvedAction!,
              decision:
                gated.decision === 'ask' && !gated.noRemember
                  ? 'allow'
                  : gated.decision,
            }
          : gated &&
              ruled === 'allow' &&
              gated.decision === 'ask' &&
              !gated.noRemember
            ? {...gated, decision: 'allow'}
            : gated;

    if (gate?.decision === 'deny') {
      const byRule = ruled === 'deny';

      return {
        refused: {
          summary: byRule
            ? 'Blocked by a deny rule'
            : gate.refusal && opts.policy !== 'read-only'
              ? 'Action not allowed'
              : 'Blocked by read-only policy',
          reason: byRule
            ? "The user's saved permission rules don't allow this action."
            : (gate.refusal ??
              `The "${opts.policy}" approval policy does not allow this action.`),
        },
      };
    }

    if (gate?.decision === 'ask') {
      const decision = await this.request(gate, info.callId, info.signal, true);

      return decision.approved
        ? {approved: decision.action}
        : {refused: rejection(decision)};
    }

    // Tools that run only what the user approved (n8n Werk settings changes) take a rule's or the user's standing
    // approval (e.g. memory's auto-approve setting) as the user's.
    if (!gate || (gate === gated && gate.decision !== 'allow')) return {};

    info.signal.throwIfAborted();

    // Said, so the transcript can show the change as it shows one approved on a card.
    if (gate.action.kind === 'app')
      this.host.emit({
        type: 'approval.granted',
        callId: info.callId,
        action: gate.action,
      });

    return {approved: gate.action};
  }

  /**
   * The paths a call reaches outside the workspace and the folders it allowed so far, with the folder each needs.
   * For non-writing tools, lexically exempts `TOOL_OUTPUT_DIR` so spilled reads can run concurrently; `allowOutside`
   * still verifies the real path via `isToolOutput` to block symlink traversal. Writes never get this exemption so
   * they always run serially when targeting outside paths.
   */
  outsidePaths(def: Tool, input: unknown): {path: string; directory: string}[] {
    const raw = this.rawOutsidePaths(def, input);
    if (def.policy.writes) return raw;

    return raw.filter(({path}) => !isLexicalToolOutput(path));
  }

  private rawOutsidePaths(
    def: Tool,
    input: unknown,
  ): {path: string; directory: string}[] {
    const {sandbox} = this.host.opts;
    if (!sandbox.outsideFolder || !def.policy.paths) return [];

    return def.policy.paths(input).flatMap(path => {
      const directory = sandbox.outsideFolder!(path);

      return directory ? [{path, directory}] : [];
    });
  }

  /**
   * Asks to reach a folder outside the workspace when the call needs one, and lets the sandbox reach it once allowed.
   * Returns why the call can't run, or null when it can.
   */
  private async allowOutside(
    def: Tool,
    input: unknown,
    {callId, signal}: ToolCallInfo,
  ): Promise<Refusal | null> {
    const {opts} = this.host;

    for (const {path, directory} of this.rawOutsidePaths(def, input)) {
      const files = opts.sandbox.toolOutputFiles;
      if (!def.policy.writes && (await isToolOutput(path, files))) continue;

      // A folder grant (automatic under yolo) would expose every thread's outputs.
      if (
        files &&
        (isLexicalToolOutput(path) || isLexicalToolOutput(directory))
      ) {
        return {
          summary: 'Saved output unavailable',
          reason:
            'Only this sandbox’s saved output files can be read, and they are read-only.',
        };
      }

      const action: PendingAction = {kind: 'external', path, directory};
      const ruled = opts.permissions
        ? checkRules(opts.permissions.rules(), action)
        : null;

      if (ruled === 'deny')
        return {
          summary: 'Blocked by a deny rule',
          reason: "The user's saved permission rules don't allow this action.",
        };

      if ((ruled ?? decideExternal(opts.policy, opts.parentPolicy)) === 'ask') {
        const decision = await this.request(
          {decision: 'ask', action},
          callId,
          signal,
        );

        if (!decision.approved) {
          if (decision.expired) return rejection(decision);
          const note = decision.note ? ` User's note: ${decision.note}` : '';

          return {
            summary: 'Rejected by user',
            reason: `The user didn't allow access to ${directory}, outside the workspace.${note}`,
          };
        }
      }

      signal.throwIfAborted();
      opts.sandbox.allowFolder?.(directory);
    }

    return null;
  }

  /**
   * Asks the client about a gated call. Resolves with the action to run, which the user may have changed. `own`: the
   * call is this session's, so a message the user sends the turn can stand in for answering its questions.
   */
  request(
    gate: Gate,
    callId: string,
    signal: AbortSignal | undefined = this.host.signal(),
    own = false,
  ): Promise<ApprovalOutcome> {
    const {opts} = this.host;
    if (signal?.aborted)
      return Promise.resolve({approved: false, note: 'Cancelled'});
    if (opts.askApproval) return opts.askApproval(gate, callId, signal);
    const question = own && gate.action.kind === 'question';

    // The user already wrote to the agent, which hasn't read it yet: the questions may be answered there.
    if (question && this.host.steered?.())
      return Promise.resolve({approved: false, replied: true});
    const requestId = randomUUID();
    const suggest =
      opts.permissions?.remember && !gate.noRemember
        ? suggestRules(gate.action)
        : [];

    const emit = (event: CoreEventInput) => this.host.emit(event);

    const expireAfter = this.host.expireAfterMs?.();

    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      // A stopped turn or subagent mustn't stay waiting on a card nobody answers.
      const onAbort = () => {
        clearTimeout(timer);
        this.questions.delete(requestId);
        if (!this.waiting.delete(requestId)) return;
        emit({type: 'approval.resolved', requestId, approved: false});
        resolve({approved: false, note: 'Cancelled'});
      };

      signal?.addEventListener('abort', onAbort, {once: true});

      // Nobody is watching this run (e.g. a bot's routine): rather than wait for ever, the call is skipped and the turn
      // goes on, so the agent can finish and say what needs the user.
      if (expireAfter !== undefined) {
        timer = setTimeout(() => {
          this.questions.delete(requestId);
          if (!this.waiting.delete(requestId)) return;
          signal?.removeEventListener('abort', onAbort);
          emit({
            type: 'approval.resolved',
            requestId,
            approved: false,
            expired: true,
          });

          resolve({
            approved: false,
            expired: true,
            note: `Nobody answered in ${waited(expireAfter)}`,
          });
        }, expireAfter);
      }

      if (question) {
        this.questions.set(requestId, () => {
          clearTimeout(timer);
          this.questions.delete(requestId);
          if (!this.waiting.delete(requestId)) return;
          signal?.removeEventListener('abort', onAbort);
          emit({type: 'approval.resolved', requestId, approved: false});
          resolve({approved: false, replied: true});
        });
      }

      this.waiting.set(requestId, ({approved, note, revised, remember}) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.questions.delete(requestId);

        if (!approved) {
          emit({type: 'approval.resolved', requestId, approved});

          return resolve({approved, note});
        }

        let action = gate.action;

        if (revised && gate.revise) {
          try {
            action = gate.revise(revised);
          } catch (err) {
            emit({type: 'approval.resolved', requestId, approved: false});

            return resolve({
              approved: false,
              note: `The changed request was invalid: ${errorMessage(err)}`,
            });
          }
        }

        if (!gate.noRemember && remember?.length)
          opts.permissions?.remember?.(remember);

        const changed = action !== gate.action;
        emit({
          type: 'approval.resolved',
          requestId,
          approved,
          ...(changed ? {action} : {}),
        });

        resolve({approved, action});
      });

      emit({
        type: 'approval.request',
        requestId,
        callId,
        action: gate.action,
        ...(suggest.length ? {suggest} : {}),
      });
    });
  }
}
