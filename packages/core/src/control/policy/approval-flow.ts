import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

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
import {untilAborted} from '../../shared/signal.ts';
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
      /** The user wrote a message instead of answering. */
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
  /** Nobody answered in time; the call is skipped rather than refused. */
  expired?: true;
}

/** A question a saved turn asked about one of its own calls, and the answer to it, if there is one yet. */
export interface AskedQuestion {
  requestId: string;
  callId: string;
  action: PendingAction;
  /** Said in the transcript already, so it isn't said again. */
  resolved?: {
    approved: boolean;
    action?: PendingAction;
    note?: string;
    expired?: true;
  };
  /** The answer that came while the turn was put away. */
  answer?: ApprovalDecision;
}

/** The turn stops here: a call needs the user's answer, which may come at any time, to any process. */
export class PausedError extends Error {
  constructor() {
    super('Waiting for the user');
  }
}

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
  /** Notifies the host when a waiter registers on a shared folder approval card; returns a cleanup called if that waiter cancels. */
  onJoinApproval?: (requestId: string) => (() => void) | void;
  /** Waits for a parent flow's sealed or permission-incompatible folder card before a child rechecks rules or prompts. */
  waitForFolder?: (
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
  ) => Promise<Refusal | null> | null;
  /** Notifies the host when this flow's active folder cards set transitions between empty and non-empty. */
  onFolderCardsChange?: (active: boolean) => void;
  /** Stops the turn at a question about one of its own calls, for `resume` to go on with once it's answered. */
  pauses?: boolean;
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
  /** Resolves once what was reported so far is saved (or `false` if `requestId`'s approval was discarded before commit), and rejects when it can't be. */
  saved?(requestId?: string): Promise<boolean | void> | undefined;
}

/** Why a call may not run: a one-line summary for UIs and the reason the model is given. */
export interface Refusal {
  summary: string;
  reason: string;
}

/** Whether a call may run, and the action the user (or a rule) approved for it, for tools that run only that. */
export type Authorization = {refused: Refusal} | {approved?: PendingAction};

/** An open card asking to reach a folder outside the workspace, shared by every call that needs the folder. */
interface FolderCard {
  requestId: string;
  /** Whether this open card is one-time only (`noRemember: true`) or allows remembering a rule (`false`). */
  noRemember: boolean;
  outcome: Promise<ApprovalOutcome>;
  /** Resolves to `true` once the sealed card's durable save succeeds, or `false` if that save fails. */
  settled: Promise<boolean>;
  /** Calls waiting for the answer; the last one to stop closes the card. */
  waiting: number;
  /** Active background-script waiters on this card; foreground Stop preserves the card while > 0. */
  bgWaiting: number;
  close: AbortController;
  /** True once the card has been answered/resolved; late callers wait on `settled` before rechecking authorization. */
  sealed?: boolean;
}

/** How long a card waited, in words: "30 minutes". */
export function waited(ms: number): string {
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
        "Not run (superseded): the user didn't answer; they sent you a message instead. Go by what they said, and ask again only if you still need to.",
    };
  }

  const note = decision.note ? ` User's note: ${decision.note}` : '';

  return {
    summary: 'Rejected by user',
    reason: `The user rejected this action.${note} Don't ask for it again, or for the same change another way, unless the user asks you to; if you can't go on without it, stop and say what's left undone.`,
  };
}

/**
 * Whether the user would answer to the same thing. What a card says about it doesn't count: a model may word that anew
 * each time. Compared as saved, where what is undefined is gone.
 */
const isSameAction = (a: PendingAction, b: PendingAction): boolean => {
  const asked = (action: PendingAction) =>
    JSON.parse(
      JSON.stringify({...action, reason: undefined, summary: undefined}),
    );

  return isDeepStrictEqual(asked(a), asked(b));
};

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!a) return b;
  if (!b || a === b) return a;

  return AbortSignal.any([a, b]);
}

/**
 * The approval pipeline for one session's tool calls: folders outside the workspace, the tool's own gate, middleware,
 * saved permission rules and finally the user, asked through the client (or through the parent session).
 */
export class ApprovalFlow {
  /** Questions waiting for the client, by request id. */
  private readonly waiting = new Map<
    string,
    {
      resolve: (d: ApprovalDecision) => void;
      gate: Gate;
      keepOnForegroundCancel?: () => boolean;
    }
  >();
  /** This session's own ask_user cards still waiting, by request id: each closes its card unanswered. */
  private readonly questions = new Map<string, () => void>();
  /** What the turn's last reply asked, when it stops at its questions. */
  private asked: AskedQuestion[] = [];
  /** Folder cards still open, by folder. Subagents ask through their parent, so theirs are here too. */
  private readonly folderCards = new Map<string, FolderCard>();

  constructor(private readonly host: ApprovalHost) {}

  /** The active approval policy for this session, used for scheduling decisions. */
  get policy(): ApprovalPolicy {
    return this.host.opts.policy;
  }

  /** The parent session's approval policy when running as a subagent. */
  get parentPolicy(): ApprovalPolicy | undefined {
    return this.host.opts.parentPolicy;
  }

  /** The questions asked so far about the last reply's calls. */
  get questionsAsked(): AskedQuestion[] {
    return [...this.asked];
  }

  /** Goes by these questions, so the calls they're about aren't asked about twice. */
  restore(asked: readonly AskedQuestion[]): void {
    this.asked = [...asked];
  }

  /** The client answered `requestId`. */
  respond(requestId: string, decision: ApprovalDecision): void {
    const entry = this.waiting.get(requestId);
    this.waiting.delete(requestId);
    this.questions.delete(requestId);
    if (entry) return entry.resolve(decision);
    const asked = this.asked.find(a => a.requestId === requestId);
    if (asked && !asked.answer) asked.answer = decision;
  }

  /**
   * The user wrote to the agent instead of answering: the cards of its own calls close unanswered, so the turn goes on
   * and the agent reads the message. A question from inside a running script or subagent still waits.
   */
  repliedInstead(): void {
    for (const close of this.questions.values()) close();
  }

  /** Refuses foreground questions still waiting when the turn is cancelled, leaving live background cards open. */
  cancelAll(): void {
    for (const [id, entry] of Array.from(this.waiting.entries())) {
      if (entry.keepOnForegroundCancel?.()) continue;
      this.waiting.delete(id);
      this.questions.delete(id);
      entry.resolve({approved: false, note: 'Cancelled by user'});
    }
  }

  /**
   * Decides whether a parsed call may run: reaching outside the workspace, then the tool's own gate, then middleware,
   * then the saved rules, asking the user where one says to.
   */
  async authorize(
    def: Tool,
    input: unknown,
    info: ToolCallInfo,
    /** The call comes from inside a running one, such as a script, which can't be left and come back to. */
    nested = false,
    onWait?: <T>(wait: () => Promise<T>) => Promise<T>,
    /** Background script folder approvals are one-time Allow/Reject (no remembered grant) once the launching turn ends. */
    noRememberExternal: boolean | (() => boolean) = false,
    /** Synchronous wrapper run only at actual card admission (e.g. background script provenance). */
    onAdmit?: <T>(fn: () => T) => T,
    /** True when the call originates from a background script (survives unrelated foreground Stop). */
    background = false,
  ): Promise<Authorization> {
    const {opts} = this.host;
    // Deciding never touches the sandbox's write side.
    const asked = nested
      ? undefined
      : this.asked.findLast(
          a => a.callId === info.callId && a.action.kind !== 'external',
        );

    const policyCtx: PolicyContext = {
      policy: opts.policy,
      ...(opts.parentPolicy && {parentPolicy: opts.parentPolicy}),
      workspace: opts.sandbox,
      signal: info.signal,
      ...(asked?.action.kind === 'app' && {shown: asked.action}),
    };

    const requestSignal = background
      ? info.signal
      : combineSignals(this.host.signal(), info.signal);

    const refused = await this.allowOutside(
      def,
      input,
      info.callId,
      !nested,
      requestSignal,
      onWait,
      noRememberExternal,
      onAdmit,
      background,
    );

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
      if (asked) this.close(asked, false);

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

    // What the user answered stands, also when it would no longer be asked, or not in the same way.
    const answer = asked?.answer ?? asked?.resolved;
    const same = asked && gate && isSameAction(asked.action, gate.action);

    if (asked && answer && !answer.approved && !same) {
      this.close(asked, false);

      return {refused: rejection({...answer, approved: false})};
    }

    if (asked && !same && gate?.decision === 'ask') {
      // It asks something else now, so this is no answer to the call, also if it comes to ask the first thing again.
      this.close(asked, false);
      this.asked.splice(this.asked.indexOf(asked), 1);
    } else if (asked && !(answer && same) && gate?.decision !== 'ask')
      this.close(asked, true);

    if (gate?.decision === 'ask' || (gate && answer && same)) {
      const decision = await this.request(
        gate,
        info.callId,
        requestSignal,
        !nested,
        onWait,
        onAdmit,
        background,
      );

      return decision.approved
        ? {approved: decision.action}
        : {refused: rejection(decision)};
    }

    // Tools that run only what the user approved (Boxy settings changes) take a rule's or the user's standing
    // approval (e.g. memory's auto-approve setting) as the user's.
    if (!gate || (gate === gated && gate.decision !== 'allow')) return {};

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
    callId: string,
    own: boolean,
    signal?: AbortSignal,
    onWait?: <T>(wait: () => Promise<T>) => Promise<T>,
    noRememberExternal: boolean | (() => boolean) = false,
    onAdmit?: <T>(fn: () => T) => T,
    background = false,
  ): Promise<Refusal | null> {
    const {opts} = this.host;
    const isNoRemember = () =>
      typeof noRememberExternal === 'function'
        ? noRememberExternal()
        : noRememberExternal;

    for (const {path, directory} of this.rawOutsidePaths(def, input)) {
      if (signal?.aborted) {
        return {summary: 'Cancelled', reason: 'The call was cancelled.'};
      }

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

      // If a prior card for this folder is sealed (still saving) or has incompatible permission choices (e.g. a
      // one-time late background card vs a rememberable timely request) on this flow, a parent flow, or another live
      // session on the same thread, wait for that card to settle before reading permission rules or opening a fresh
      // card. Wrap only actual waits in `onWait` so script execution timeouts pause while waiting, without arming
      // background provenance (`onAdmit`) before admission.
      for (;;) {
        const pendingWait = this.waitForFolder(
          directory,
          signal,
          isNoRemember(),
        );

        if (!pendingWait) break;
        const waited = await (onWait ? onWait(() => pendingWait) : pendingWait);
        if (waited) return waited;
      }

      const action: PendingAction = {kind: 'external', path, directory};
      const asked = own ? this.folderAsked(directory) : undefined;
      const ruled = opts.permissions
        ? checkRules(opts.permissions.rules(), action)
        : null;

      if (ruled === 'deny') {
        if (asked) this.close(asked, false);

        return {
          summary: 'Blocked by a deny rule',
          reason: "The user's saved permission rules don't allow this action.",
        };
      }

      const asks =
        (ruled ?? decideExternal(opts.policy, opts.parentPolicy)) === 'ask';

      if (asks || asked?.answer || asked?.resolved) {
        const decision = await this.request(
          {
            decision: 'ask',
            action,
            ...(isNoRemember() && {noRemember: true}),
          },
          callId,
          signal,
          own,
          onWait,
          onAdmit,
          background,
          isNoRemember,
        );

        if (!decision.approved) {
          if (decision.expired || decision.replied) return rejection(decision);
          const note = decision.note ? ` User's note: ${decision.note}` : '';

          return {
            summary: 'Rejected by user',
            reason: `The user didn't allow access to ${directory}, outside the workspace.${note}`,
          };
        }
      } else if (asked) this.close(asked, true);

      if (signal?.aborted) {
        return {summary: 'Cancelled', reason: 'The call was cancelled.'};
      }

      opts.sandbox.allowFolder?.(directory);
    }

    return null;
  }

  /**
   * Asks the client about a gated call. Resolves with the action to run, which the user may have changed. `own`: the
   * call is this session's, so a message the user sends the turn can stand in for the answer, and the answer may come
   * after another process took the turn over.
   */
  request(
    gate: Gate,
    callId: string,
    signal: AbortSignal | undefined = this.host.signal(),
    own = false,
    onWait?: <T>(wait: () => Promise<T>) => Promise<T>,
    onAdmit?: <T>(fn: () => T) => T,
    background = false,
    resolveNoRemember?: () => boolean,
  ): Promise<ApprovalOutcome> {
    const {opts} = this.host;
    if (signal?.aborted)
      return Promise.resolve({approved: false, note: 'Cancelled'});
    const before = own ? this.askedBefore(gate, callId) : undefined;
    if (before === 'waiting') return Promise.reject(new PausedError());
    if (before) return Promise.resolve(before);

    if (
      !opts.askApproval &&
      gate.action.kind === 'external' &&
      !(own && opts.pauses)
    ) {
      return this.shareFolderCard(
        gate,
        gate.action.directory,
        callId,
        signal,
        onWait,
        onAdmit,
        background,
        resolveNoRemember,
      );
    }

    const wait = () => {
      const admit = () =>
        opts.askApproval
          ? opts.askApproval(gate, callId, signal)
          : this.showCard(
              gate,
              callId,
              signal,
              own,
              undefined,
              undefined,
              background ? () => true : undefined,
            );

      return onAdmit ? onAdmit(admit) : admit();
    };

    return onWait ? onWait(wait) : wait();
  }

  /** Whether this flow currently holds any open or sealed (still-saving) folder approval card. */
  hasActiveFolderCards(): boolean {
    return this.folderCards.size > 0;
  }

  /**
   * Checks ONLY this flow's local `folderCards` (never delegating to parent/host) so cross-session thread admission
   * can serialize without recursion. When `crossSession` is true, any active (open or sealed) card blocks so two
   * sessions of the same thread never show competing prompts for the same folder.
   */
  waitForFolderLocal(
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
    crossSession = false,
  ): Promise<Refusal | null> | null {
    const pending = this.folderCards.get(directory);
    const incompatible =
      pending !== undefined &&
      (crossSession ||
        (noRemember !== undefined && pending.noRemember !== noRemember));

    if (!pending || (!pending.sealed && !incompatible)) return null;

    if (signal?.aborted) {
      return Promise.resolve({
        summary: 'Cancelled',
        reason: 'The call was cancelled.',
      });
    }

    return (async (): Promise<Refusal | null> => {
      let saved = true;
      await untilAborted(
        pending.settled.then(ok => {
          saved = ok;
        }),
        signal,
      );

      if (signal?.aborted) {
        return {summary: 'Cancelled', reason: 'The call was cancelled.'};
      }

      if (!saved) {
        return {
          summary: 'Approval could not be saved',
          reason:
            'The earlier folder approval could not be saved, so access was not granted.',
        };
      }

      return this.waitForFolderLocal(
        directory,
        signal,
        noRemember,
        crossSession,
      );
    })();
  }

  /**
   * Waits for any sealed (answered-but-still-saving) or permission-incompatible open folder card on this flow, its
   * delegating parent flow, or another live session on the same thread so callers neither read just-remembered rules
   * nor open a competing card before the active card settles and persists, and never proceed if that save fails.
   * Returns `null` synchronously when no blocking card is pending so callers do not yield before checking rules.
   */
  waitForFolder(
    directory: string,
    signal?: AbortSignal,
    noRemember?: boolean,
  ): Promise<Refusal | null> | null {
    const parentWait = this.host.opts.waitForFolder?.(
      directory,
      signal,
      noRemember,
    );

    if (parentWait) {
      return parentWait.then(refused => {
        if (refused) return refused;

        return this.waitForFolder(directory, signal, noRemember);
      });
    }

    const localWait = this.waitForFolderLocal(directory, signal, noRemember);
    if (!localWait) return null;

    return localWait.then(refused => {
      if (refused) return refused;

      return this.waitForFolder(directory, signal, noRemember);
    });
  }

  /**
   * Asks to reach a folder, or waits on the card already asking for it: compatible calls running at the same time get
   * one card and one answer, while callers with different permission choices (one-time vs rememberable) or on another
   * live session wait for the active card to settle and then recheck access. A call that stops leaves the card to the
   * others still waiting.
   */
  private shareFolderCard(
    gate: Gate,
    directory: string,
    callId: string,
    signal: AbortSignal | undefined,
    onWait?: <T>(wait: () => Promise<T>) => Promise<T>,
    onAdmit?: <T>(fn: () => T) => T,
    background = false,
    resolveNoRemember?: () => boolean,
  ): Promise<ApprovalOutcome> {
    const noRemember = resolveNoRemember
      ? resolveNoRemember()
      : Boolean(gate.noRemember);

    const effectiveGate: Gate =
      noRemember === Boolean(gate.noRemember)
        ? gate
        : noRemember
          ? {...gate, noRemember: true}
          : {...gate, noRemember: undefined};

    const pendingWait = this.waitForFolder(directory, signal, noRemember);

    if (pendingWait) {
      const waited = onWait ? onWait(() => pendingWait) : pendingWait;

      return waited.then(refused => {
        if (refused) return {approved: false, note: refused.reason};
        if (signal?.aborted) return {approved: false, note: 'Cancelled'};

        const ruled = this.host.opts.permissions
          ? checkRules(this.host.opts.permissions.rules(), effectiveGate.action)
          : null;

        if (ruled === 'allow')
          return {approved: true, action: effectiveGate.action};

        if (ruled === 'deny') {
          return {
            approved: false,
            note: "The user's saved permission rules don't allow this action.",
          };
        }

        return this.shareFolderCard(
          effectiveGate,
          directory,
          callId,
          signal,
          onWait,
          onAdmit,
          background,
          resolveNoRemember,
        );
      });
    }

    const existing = this.folderCards.get(directory);

    const enter = (): Promise<ApprovalOutcome> => {
      const card =
        existing ?? this.openFolderCard(effectiveGate, directory, callId);

      const leaveWaiter = this.host.opts.onJoinApproval?.(card.requestId);

      card.waiting++;
      if (background) card.bgWaiting++;

      return new Promise((resolve, reject) => {
        const leave = () => {
          leaveWaiter?.();
          if (background) card.bgWaiting--;
          if (--card.waiting === 0) card.close.abort();
          resolve({approved: false, note: 'Cancelled'});
        };

        signal?.addEventListener('abort', leave, {once: true});

        card.outcome
          .finally(() => signal?.removeEventListener('abort', leave))
          .then(resolve, reject);
      });
    };

    const admitted = () => (onAdmit ? onAdmit(enter) : enter());

    return onWait ? onWait(admitted) : admitted();
  }

  private openFolderCard(
    gate: Gate,
    directory: string,
    callId: string,
  ): FolderCard {
    const close = new AbortController();
    const requestId = randomUUID();
    let resolveSettled!: (saved: boolean) => void;
    const settled = new Promise<boolean>(resolve => {
      resolveSettled = resolve;
    });

    const card: FolderCard = {
      requestId,
      noRemember: Boolean(gate.noRemember),
      outcome: Promise.resolve({approved: false}),
      settled,
      waiting: 0,
      bgWaiting: 0,
      close,
    };

    const seal = () => {
      if (card.sealed) return;
      card.sealed = true;

      const finish = (saved: boolean) => {
        if (this.folderCards.get(directory) === card) {
          this.folderCards.delete(directory);

          if (this.folderCards.size === 0) {
            this.host.opts.onFolderCardsChange?.(false);
          }
        }

        resolveSettled(saved);
      };

      Promise.resolve(this.host.saved?.()).then(
        () => finish(true),
        () => finish(false),
      );
    };

    const wasEmpty = this.folderCards.size === 0;
    this.folderCards.set(directory, card);
    if (wasEmpty) this.host.opts.onFolderCardsChange?.(true);

    card.outcome = this.showCard(
      gate,
      callId,
      close.signal,
      false,
      requestId,
      seal,
      () => card.bgWaiting > 0,
    ).finally(seal);

    return card;
  }

  /** Shows a card and resolves with its answer. */
  private showCard(
    gate: Gate,
    callId: string,
    signal: AbortSignal | undefined,
    own = false,
    requestId = randomUUID(),
    onSeal?: () => void,
    keepOnForegroundCancel?: () => boolean,
  ): Promise<ApprovalOutcome> {
    const {opts} = this.host;
    // The user already wrote to the agent, which hasn't read it yet: that comes before anything it would ask.
    if (own && this.host.steered?.())
      return Promise.resolve({approved: false, replied: true});
    const suggest =
      opts.permissions?.remember && !gate.noRemember
        ? suggestRules(gate.action)
        : [];

    const emit = (event: CoreEventInput) => this.host.emit(event);

    if (own && opts.pauses) {
      this.asked.push({
        requestId,
        callId,
        action: JSON.parse(JSON.stringify(gate.action)) as PendingAction,
      });

      emit({
        type: 'approval.request',
        requestId,
        callId,
        action: gate.action,
        ...(suggest.length ? {suggest} : {}),
      });

      return Promise.reject(new PausedError());
    }

    const expireAfter = this.host.expireAfterMs?.();

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      // A stopped turn or subagent mustn't stay waiting on a card nobody answers.
      const onAbort = () => {
        clearTimeout(timer);
        this.questions.delete(requestId);
        if (!this.waiting.delete(requestId)) return;
        emit({type: 'approval.resolved', requestId, approved: false});
        onSeal?.();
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

          onSeal?.();

          resolve({
            approved: false,
            expired: true,
            note: `Nobody answered in ${waited(expireAfter)}`,
          });
        }, expireAfter);
      }

      if (own) {
        this.questions.set(requestId, () => {
          clearTimeout(timer);
          this.questions.delete(requestId);
          if (!this.waiting.delete(requestId)) return;
          signal?.removeEventListener('abort', onAbort);
          emit({type: 'approval.resolved', requestId, approved: false});
          onSeal?.();
          resolve({approved: false, replied: true});
        });
      }

      this.waiting.set(requestId, {
        gate,
        ...(keepOnForegroundCancel && {keepOnForegroundCancel}),
        resolve: decision => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.questions.delete(requestId);
          const outcome = this.decided(gate, requestId, decision);
          onSeal?.();
          if (outcome.approved)
            this.onceSaved(outcome, signal, requestId).then(resolve, reject);
          else resolve(outcome);
        },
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

  /** The question of this reply about reaching `directory`, which all its calls share. */
  private folderAsked(directory: string): AskedQuestion | undefined {
    return this.asked.find(
      a => a.action.kind === 'external' && a.action.directory === directory,
    );
  }

  /** Closes the questions of calls that are done, whatever became of them. */
  closeFor(done: (callId: string) => boolean): void {
    for (const asked of this.asked)
      if (done(asked.callId)) this.close(asked, false);
  }

  /** The question no longer decides anything: its card closes, unless it has. */
  private close(asked: AskedQuestion, approved: boolean): void {
    if (asked.resolved) return;
    asked.resolved = {approved};
    this.host.emit({
      type: 'approval.resolved',
      requestId: asked.requestId,
      approved,
    });
  }

  /** What came of the same question when the turn asked it before it was taken over; undefined to ask now. */
  private askedBefore(
    gate: Gate,
    callId: string,
  ): ApprovalOutcome | 'waiting' | undefined {
    const asked = JSON.parse(JSON.stringify(gate.action)) as PendingAction;
    // Calls of one reply that need the same folder share its card and its answer, as in `shareFolderCard`.
    const shared = asked.kind === 'external';
    const at = this.asked.findIndex(a =>
      shared
        ? a.action.kind === 'external' && a.action.directory === asked.directory
        : a.callId === callId && isSameAction(a.action, asked),
    );

    if (at === -1) return undefined;
    const known = this.asked[at]!;
    if (
      this.host.opts.pauses &&
      !known.resolved &&
      !known.answer &&
      !this.host.steered?.()
    )
      return 'waiting';

    const {requestId, resolved, answer} = known;
    if (!shared || !(resolved || answer)) this.asked.splice(at, 1);

    if (resolved)
      return resolved.approved
        ? {approved: true, action: resolved.action ?? gate.action}
        : {
            approved: false,
            ...(resolved.note && {note: resolved.note}),
            ...(resolved.expired && {expired: resolved.expired}),
          };

    if (answer) {
      const outcome = this.decided(gate, requestId, answer);
      known.resolved = {
        approved: outcome.approved,
        ...(outcome.approved
          ? {action: outcome.action}
          : {
              ...(outcome.note && {note: outcome.note}),
              ...(outcome.expired && {expired: outcome.expired}),
            }),
      };

      return outcome;
    }

    this.host.emit({type: 'approval.resolved', requestId, approved: false});

    return undefined;
  }

  /** An approved call starts once its approval is saved, so a crash can't make it look as if it never ran. */
  private async onceSaved(
    outcome: ApprovalOutcome,
    signal: AbortSignal | undefined,
    requestId?: string,
  ): Promise<ApprovalOutcome> {
    let discarded = false;
    await untilAborted(
      this.host.saved?.(requestId)?.then(ok => {
        if (ok === false) discarded = true;
      }),
      signal,
    );

    return signal?.aborted || discarded
      ? {approved: false, note: 'Cancelled'}
      : outcome;
  }

  private decided(
    gate: Gate,
    requestId: string,
    {approved, note, revised, remember, expired}: ApprovalDecision,
  ): ApprovalOutcome {
    const resolved = (rest: {
      approved: boolean;
      action?: PendingAction;
      expired?: true;
    }) => this.host.emit({type: 'approval.resolved', requestId, ...rest});

    if (!approved) {
      resolved({approved, ...(expired && {expired})});

      return {approved, note, ...(expired && {expired})};
    }

    let action = gate.action;

    if (revised && gate.revise) {
      try {
        action = gate.revise(revised);
      } catch (err) {
        resolved({approved: false});

        return {
          approved: false,
          note: `The changed request was invalid: ${errorMessage(err)}`,
        };
      }
    }

    const remembered =
      !gate.noRemember && remember?.length ? remember : undefined;

    if (remembered) this.host.opts.permissions?.remember?.(remembered);
    resolved({approved, ...(action !== gate.action && {action})});
    if (remembered) this.cascadeRememberedRules(remembered);

    return {approved, action};
  }

  /**
   * When the user saves "Always allow" rules on one card, auto-approve any sibling requests already waiting
   * whose actions are now covered by the saved rules (respecting deny rules and `noRemember` gates).
   */
  private cascadeRememberedRules(remembered: readonly PermissionRule[]): void {
    const existing = this.host.opts.permissions?.rules() ?? [];
    const rules = [...existing, ...remembered];
    if (!rules.length) return;

    for (const [id, entry] of Array.from(this.waiting.entries())) {
      if (
        entry.gate.noRemember ||
        entry.gate.action.kind === 'question' ||
        entry.gate.action.kind === 'app'
      )
        continue;

      if (checkRules(rules, entry.gate.action) === 'allow') {
        this.respond(id, {approved: true});
      }
    }
  }
}
