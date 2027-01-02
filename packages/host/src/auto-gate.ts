import {createHash} from 'node:crypto';

import {
  type AutoApprovalAction,
  type AutoApprovalDecision,
  type Middleware,
  classifyAutoAction,
  isDangerous,
  isSafe,
} from '@n8n-werk/core';

import type {AppContext} from './app-context';
import {botForThread} from './composition/bots';
import {decisionThreadModel} from './thread-model';

const MAX_CACHE_ENTRIES = 200;

type SmallModel = Pick<
  NonNullable<ReturnType<typeof decisionThreadModel>>,
  'model' | 'providerOptions'
> | null;

export interface AutoGateDeps {
  /** Whether this thread belongs to a bot (botGate owns MCP/browser permissions for bots). */
  isBot?: () => boolean;
  resolveSmall: () => SmallModel;
  classify?: typeof classifyAutoAction;
}

function cacheSet(
  cache: Map<string, AutoApprovalDecision>,
  key: string,
  value: AutoApprovalDecision,
): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

  cache.set(key, value);
}

/**
 * Small-LLM safety gate for the "auto" approval policy.
 *
 * Only runs when `call.policy === 'auto'` and no saved permission rule already applies.
 * Deterministic fast paths (read-only/safe commands, workspace writes, read-only MCP/browser tools)
 * and hard boundaries (outside-sandbox, outside-workspace, app settings, deny decisions) are never sent to the model.
 * On timeout, error, or missing model, falls back safely (keeps the tool's own regex gate for exec, asks for MCP).
 */
export function createAutoGate(deps: AutoGateDeps): Middleware {
  const cache = new Map<string, AutoApprovalDecision>();
  const classify = deps.classify ?? classifyAutoAction;

  return {
    name: 'auto-approval',
    async gate(call, gate) {
      if (!gate || call.policy !== 'auto') return gate;
      if (call.savedRule || gate.decision === 'deny') return gate;

      let target: AutoApprovalAction;

      if (gate.action.kind === 'exec') {
        if (gate.action.outsideSandbox) return gate;
        const cmd = gate.action.command.trim();
        if (!cmd || isSafe(cmd) || isDangerous(cmd)) return gate;
        target = {kind: 'exec', command: cmd};
      } else if (gate.action.kind === 'mcp') {
        if (deps.isBot?.() || gate.readOnly) return gate;
        target = {
          kind: 'mcp',
          server: gate.action.server,
          tool: gate.action.tool,
          input: gate.action.input,
        };
      } else {
        return gate;
      }

      const cacheKey = createHash('sha256')
        .update(JSON.stringify(target))
        .digest('hex');

      const cached = cache.get(cacheKey);
      if (cached) return applyDecision(gate, cached);

      const small = deps.resolveSmall();
      if (!small) return fallback(gate);

      try {
        const result = await classify({
          model: small.model,
          providerOptions: small.providerOptions,
          action: target,
          abortSignal: call.signal,
        });

        cacheSet(cache, cacheKey, result);

        return applyDecision(gate, result);
      } catch {
        // Fail safe on timeout or provider error: keep the deterministic exec gate (DANGEROUS_COMMANDS -> ask),
        // and ask for non-read-only MCP/browser calls.
        return fallback(gate);
      }
    },
  };
}

function applyDecision<
  G extends {decision: string; action: Record<string, unknown>},
>(gate: G, result: AutoApprovalDecision): G {
  if (result.decision === 'allow') {
    if (
      gate.decision === 'ask' &&
      gate.action.kind === 'exec' &&
      typeof gate.action.command === 'string' &&
      isDangerous(gate.action.command)
    ) {
      return gate;
    }

    return {...gate, decision: 'allow'};
  }

  return {
    ...gate,
    decision: 'ask',
    action: result.reason
      ? {...gate.action, reason: result.reason}
      : gate.action,
  };
}

function fallback<G extends {decision: string; action: {kind: string}}>(
  gate: G,
): G {
  if (gate.action.kind === 'mcp') return {...gate, decision: 'ask'};

  return gate;
}

/** Wires `createAutoGate` into a host thread using its configured decision model (or small model). */
export function autoGate(
  ctx: AppContext,
  workspaceId: string,
  threadId: string,
): Middleware {
  return createAutoGate({
    isBot: () => Boolean(botForThread(ctx, workspaceId, threadId)),
    resolveSmall: () => decisionThreadModel(ctx, threadId),
  });
}
