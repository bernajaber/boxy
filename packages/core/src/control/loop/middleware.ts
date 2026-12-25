import type {ApprovalPolicy, Usage} from '@n8n-werk/protocol';

import type {Gate, ToolResult} from '../capabilities/tools/define-tool.ts';

/** One model call about to run. */
interface ModelCallInfo {
  sessionId: string;
  /** The step within the turn, from 0. */
  step: number;
  /** Tokens the turn used so far, before this call. */
  usage: Readonly<Usage>;
  signal: AbortSignal;
}

/** One tool call about to run, after its input was checked. */
export interface ToolCallInfo {
  sessionId: string;
  callId: string;
  toolName: string;
  input: unknown;
  signal: AbortSignal;
  /** The active approval policy for this session, populated during authorization. */
  policy?: ApprovalPolicy;
  /** Saved permission rule matching the tool's own action, if any, so middleware can avoid redundant work. */
  savedRule?: 'allow' | 'deny';
}

/**
 * Wraps the engine's calls: tracing, cost tracking, budgets, redaction, extra approval rules. Each hook gets the call and
 * a `next` that runs the rest of the chain; the first middleware in the list is the outermost. Child runs (subagents)
 * get their parent's middleware.
 */
export interface Middleware {
  name?: string;
  /** Around each model call. Throwing fails the turn; e.g. a budget that's been spent. */
  model?: (call: ModelCallInfo, next: () => Promise<void>) => Promise<void>;
  /** Around each tool run, after approval. */
  tool?: (
    call: ToolCallInfo,
    next: () => Promise<ToolResult>,
  ) => Promise<ToolResult>;
  /**
   * Sees the tool's own approval decision and may replace it. Meant for tightening (asking where the tool wouldn't,
   * denying); the engine never lets a middleware loosen a "deny" into "ask" or "allow".
   */
  gate?: (
    call: ToolCallInfo,
    gate: Gate | null,
  ) => Promise<Gate | null> | Gate | null;
}

/** Runs `core` inside every middleware's hook named `hook`, the first middleware outermost. */
export function chain<C, R>(
  middleware: readonly Middleware[],
  pick: (
    m: Middleware,
  ) => ((call: C, next: () => Promise<R>) => Promise<R>) | undefined,
  call: C,
  core: () => Promise<R>,
): Promise<R> {
  const run = (i: number): Promise<R> => {
    for (let j = i; j < middleware.length; j++) {
      const hook = pick(middleware[j]!);
      if (hook) return hook.call(middleware[j], call, () => run(j + 1));
    }

    return core();
  };

  return run(0);
}

/** Applies the middleware's gate hooks in order. A tool's "deny" stays a deny. Throws once the call's signal aborts. */
export async function applyGates(
  middleware: readonly Middleware[],
  call: ToolCallInfo,
  gate: Gate | null,
): Promise<Gate | null> {
  let current = gate;

  for (const m of middleware) {
    if (!m.gate) continue;
    call.signal.throwIfAborted();
    const next = await m.gate(call, current);
    if (current?.decision === 'deny' && next?.decision !== 'deny') continue;
    current = next;
  }

  return current;
}

/** Stops the turn before a model call once it has used `maxTokens` input and output tokens. */
export function tokenBudget(maxTokens: number): Middleware {
  return {
    name: 'token-budget',
    model: async (call, next) => {
      const spent = call.usage.inputTokens + call.usage.outputTokens;
      if (spent >= maxTokens)
        throw new Error(`Token budget of ${maxTokens} spent (${spent} used)`);
      await next();
    },
  };
}
