import type {CoreEventInput, Usage} from '@n8n-werk/protocol';
import {type ModelMessage, streamText} from 'ai';

import {
  contextBreakdown,
  type PromptSizes,
} from '../../intelligence/context/context-breakdown.ts';
import {modelView} from '../../intelligence/memory/index.ts';
import {subscriptionKindOf} from '../../intelligence/models/model-config.ts';
import {type Metered, metered} from '../../intelligence/models/usage/meter.ts';
import {PART, ROLE} from '../../shared/constants.ts';
import {errorMessage} from '../../shared/errors.ts';
import type {ToolNamespace} from '../capabilities/tools/tool-catalog.ts';
import type {ContextBudget} from './context-budget.ts';
import {sleepAbortable} from './empty-reply.ts';
import {contextOverflow, ModelCallError, staleThinking} from './errors.ts';
import {
  capToolResultOutputs,
  MAX_SDK_TOOL_RESULT_CHARS,
  truncateMiddle,
} from './history.ts';
import {
  decideModelRetry,
  FIRST_RESPONSE_TIMEOUT_MS,
  MAX_MODEL_TRIES,
  midStreamContinuationHint,
  SLOW_WAIT_MS,
  STREAM_STALL_TIMEOUT_MS,
} from './model-retry.ts';
import {createRepairToolCall} from './repair-tool-call.ts';
import {isSafetyFinishReason} from './safety.ts';
import type {SessionOptions} from './session-options.ts';
import type {PendingCall} from './tool-runner.ts';
import {ToolTextGuard} from './tool-text.ts';

/**
 * Stream parts that don't mean the model just sent new output: the SDK emits them
 * itself (including closing events flushed when a stalled stream errors out).
 */
const SILENT_PARTS = new Set([
  'start',
  'start-step',
  'text-end',
  'reasoning-end',
  'tool-input-end',
  'finish-step',
  'finish',
  'error',
  'abort',
]);

/** Times one step is made again after the provider refused its images, each time with fewer. */
const MAX_IMAGE_RETRIES = 2;

/** Consecutive whitespace chars in a single streamed tool-call input before we abort a degenerate loop. */
const MAX_TOOL_INPUT_WS_RUN = 2_000;

/** Total chars in a single streamed tool-call input before we abort a runaway payload. */
const MAX_TOOL_INPUT_CHARS = 2_000_000;

interface ToolInputStats {
  total: number;
  wsRun: number;
  trailingSlash: boolean;
}

/** Updates whitespace-run and total-size counters for a streamed JSON `tool-input-delta` chunk. */
function trackToolInputDelta(stats: ToolInputStats, delta: string): boolean {
  stats.total += delta.length;

  for (let i = 0; i < delta.length; i++) {
    const ch = delta[i]!;

    if (stats.trailingSlash) {
      stats.trailingSlash = false;

      if (ch === 'n' || ch === 'r' || ch === 't') {
        stats.wsRun += 2;
      } else {
        stats.wsRun = 0;
      }
    } else if (ch === '\\') {
      stats.trailingSlash = true;
    } else if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      stats.wsRun++;
    } else {
      stats.wsRun = 0;
    }

    if (stats.wsRun > MAX_TOOL_INPUT_WS_RUN) return true;
  }

  return stats.total > MAX_TOOL_INPUT_CHARS;
}

export interface ModelStepResult {
  calls: PendingCall[];
  answered: boolean;
  /** No usable completion. A rejected text call may have a clean prefix in history. */
  empty: boolean;
  /** Whether the model emitted reasoning tokens before ending empty. */
  hadReasoning: boolean;
  /** Provider stop reason or the local reason for rejecting a step. */
  finishReason?: string;
  /** Model id reported by the provider in response metadata, when present. */
  servedModelId?: string;
}

interface ModelStepState {
  lastCallAt: number | undefined;
  lastSent: {images: number; bytes: number};
  writing: boolean;
}

export interface ModelStepContext {
  opts: SessionOptions;
  state: ModelStepState;
  messages: ModelMessage[];
  budget: ContextBudget;
  promptSizes: PromptSizes | undefined;
  emit: (event: CoreEventInput) => void;
  request: (
    step: number,
    retryHint?: string,
    partialAssistant?: string,
  ) => Promise<{
    params: Parameters<typeof streamText>[0];
    names: Record<string, string>;
  }>;
  currentDeferred: () => readonly ToolNamespace[];
  dropThinking: (from: number, scope?: 'anthropic' | 'all') => boolean;
  changedFrom: (index: number) => void;
  lowerImageLimits: (err: unknown) => void;
}

/** Appends plain assistant text, merging into a trailing plain-string assistant message to avoid consecutive assistant turns. */
function appendAssistantText(
  messages: ModelMessage[],
  text: string,
  changedFrom: (index: number) => void,
): void {
  const last = messages.at(-1);

  if (last?.role === ROLE.assistant && typeof last.content === 'string') {
    const idx = messages.length - 1;
    messages[idx] = {...last, content: last.content + text};
    changedFrom(idx);
  } else {
    messages.push({role: ROLE.assistant, content: text});
  }
}

/**
 * Merges partial assistant text emitted before a mid-stream drop into the retry's `responseMessages` so the saved
 * conversation never ends up with consecutive assistant messages (which strict providers reject on later turns).
 * Preserves any leading signed `reasoning` blocks in array content.
 */
function mergeContinuationMessages(
  priorText: string,
  responseMessages: ModelMessage[],
): ModelMessage[] {
  if (!priorText) return responseMessages;

  const idx = responseMessages.findIndex(m => m.role === ROLE.assistant);

  if (idx === -1) {
    return [{role: ROLE.assistant, content: priorText}, ...responseMessages];
  }

  const msg = responseMessages[idx]! as Extract<
    ModelMessage,
    {role: 'assistant'}
  >;

  let merged: ModelMessage;

  if (typeof msg.content === 'string') {
    merged = {...msg, content: priorText + msg.content};
  } else if (Array.isArray(msg.content)) {
    const parts = [...msg.content];
    const textIdx = parts.findIndex(p => p.type === 'text');

    if (textIdx !== -1) {
      const existing = parts[textIdx] as {type: 'text'; text: string};
      parts[textIdx] = {...existing, text: priorText + existing.text};
    } else {
      let insertAt = 0;

      while (insertAt < parts.length && parts[insertAt]?.type === 'reasoning') {
        insertAt++;
      }

      parts.splice(insertAt, 0, {type: 'text', text: priorText});
    }

    merged = {...msg, content: parts} as ModelMessage;
  } else {
    return [{role: ROLE.assistant, content: priorText}, ...responseMessages];
  }

  return [
    ...responseMessages.slice(0, idx),
    merged,
    ...responseMessages.slice(idx + 1),
  ];
}

/** One model call. Streams text to the client and returns the tool calls the model made. */
export async function runModelStep(
  ctx: ModelStepContext,
  signal: AbortSignal,
  usage: Usage,
  step: number,
  retried = false,
  imageRetries = 0,
  retryHint?: string,
  tries = 1,
  firstStart?: number,
  priorWritten = '',
  maxAttempts = MAX_MODEL_TRIES,
): Promise<ModelStepResult> {
  const {params, names} = await ctx.request(
    step,
    retryHint,
    priorWritten.trim() ? priorWritten : undefined,
  );

  const callStart = Date.now();
  const overallStart = firstStart ?? callStart;
  const subKind = subscriptionKindOf(params.model);
  // claude-cli spends time in acquireTurn (cap 6), CLI+MCP spawn, and history replay before upstream HTTP starts;
  // its own startTimeoutMs (90s) bounds hung spawns and silent upstreams, so give the outer timer headroom.
  const responseCapMs =
    ctx.opts.firstResponseTimeoutMs ??
    (subKind === 'claude-cli'
      ? Math.max(FIRST_RESPONSE_TIMEOUT_MS, 240_000)
      : FIRST_RESPONSE_TIMEOUT_MS);

  const stallCapMs = ctx.opts.streamStallTimeoutMs ?? STREAM_STALL_TIMEOUT_MS;

  const responseAbort = new AbortController();
  let timedOutOnFirstResponse = false;
  let timedOutOnStall = false;
  let responseTimer: ReturnType<typeof setTimeout> | undefined =
    responseCapMs > 0
      ? setTimeout(() => {
          timedOutOnFirstResponse = true;
          responseAbort.abort();
        }, responseCapMs)
      : undefined;

  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  // Only emit an attempt-1 `waiting` status once the wait is noticeably slow, so fast turns stay quiet.
  let slowWaitTimer: ReturnType<typeof setTimeout> | undefined =
    tries === 1 && (responseCapMs === 0 || responseCapMs > SLOW_WAIT_MS)
      ? setTimeout(() => {
          slowWaitTimer = undefined;

          if (!signal.aborted && !timedOutOnFirstResponse) {
            ctx.emit({
              type: 'model.status',
              phase: 'waiting',
              attempt: 1,
              maxAttempts,
              at: callStart,
            });
          }
        }, SLOW_WAIT_MS)
      : undefined;

  const clearResponseTimer = () => {
    if (responseTimer !== undefined) {
      clearTimeout(responseTimer);
      responseTimer = undefined;
    }

    if (slowWaitTimer !== undefined) {
      clearTimeout(slowWaitTimer);
      slowWaitTimer = undefined;
    }
  };

  const clearStallTimer = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  // Lazily reschedule the stall timer instead of clearing/re-arming on every streamed token.
  let lastStallActivityAt = 0;

  const scheduleStallCheck = (delayMs: number) => {
    stallTimer = setTimeout(() => {
      stallTimer = undefined;
      const elapsed = Date.now() - lastStallActivityAt;

      if (elapsed >= stallCapMs) {
        timedOutOnStall = true;
        responseAbort.abort();
      } else {
        scheduleStallCheck(stallCapMs - elapsed);
      }
    }, delayMs);
  };

  const resetStallTimer = () => {
    if (stallCapMs <= 0) return;
    lastStallActivityAt = Date.now();
    if (!stallTimer) scheduleStallCheck(stallCapMs);
  };

  const callSignal = AbortSignal.any([signal, responseAbort.signal]);

  const result = streamText({
    ...params,
    maxRetries: 0,
    repairToolCall: createRepairToolCall({
      deferred: () => ctx.currentDeferred(),
      names,
    }),
    abortSignal: callSignal,
  });

  const calls: PendingCall[] = [];
  // Call IDs that emitted `tool.started` during `tool-input-start`, so every started call gets a matching
  // `tool.finished` even when the SDK rejects it or the stream aborts before `ToolRunner` runs.
  const startedIds = new Set<string>();

  const finishDangling = (
    exclude: ReadonlySet<string>,
    summary: string,
    outputFor: (id: string) => string,
  ) => {
    for (const id of startedIds) {
      if (exclude.has(id)) continue;
      ctx.emit({
        type: 'tool.finished',
        callId: id,
        ok: false,
        summary,
        output: outputFor(id),
      });
    }
  };

  let streamError: unknown;
  let degenerateToolInput = false;
  const toolInputStats = new Map<string, ToolInputStats>();
  // What the model has written so far, kept if the user stops it mid-reply.
  const guard = new ToolTextGuard(priorWritten);
  let written = '';

  const write = (text: string) => {
    if (!text) return;
    written += text;
    ctx.state.writing = true;
    ctx.emit({type: 'assistant.delta', text});
  };

  let hadReasoning = false;
  // When the reply last moved, so a failed call can say whether the model ever answered.
  let lastPartAt: number | undefined;
  let finishReason: string | undefined;
  let servedModelId: string | undefined;
  // What the call cost, as the meter priced it at the model's rates (see `meteringMiddleware`).
  let cost: Metered['cost'] = null;
  // Usage reported on `finish`, applied to `ctx.budget` once `ctx.messages` reflects what was kept.
  let measuredInput = 0;
  let measuredOutput = 0;

  try {
    for await (const part of result.fullStream) {
      if (!SILENT_PARTS.has(part.type)) {
        lastPartAt = Date.now();
        clearResponseTimer();
        resetStallTimer();
      }

      // Adjacent text blocks form one visible reply. Flush before a real call
      // or the end of the step, not between arbitrary provider text blocks.
      if (
        part.type === 'tool-input-start' ||
        part.type === PART.toolCall ||
        part.type === 'finish-step'
      ) {
        write(guard.finish());

        if (guard.leaked) {
          responseAbort.abort();
          break;
        }
      }

      switch (part.type) {
        case 'reasoning-delta':
          if (part.text) hadReasoning = true;
          break;
        case 'text-delta':
          write(guard.push(part.text));
          break;
        // The model started writing a call. Its input can take a while (a whole canvas, say), so the client learns of
        // the call now, without input, and gets it again with its input when it runs.
        case 'tool-input-start':
          startedIds.add(part.id);
          ctx.emit({
            type: 'tool.started',
            callId: part.id,
            tool: names[part.toolName] ?? part.toolName,
            at: Date.now(),
          });

          break;

        case 'tool-input-delta': {
          let stats = toolInputStats.get(part.id);

          if (!stats) {
            stats = {total: 0, wsRun: 0, trailingSlash: false};
            toolInputStats.set(part.id, stats);
          }

          if (trackToolInputDelta(stats, part.delta)) {
            degenerateToolInput = true;
          }

          break;
        }

        case PART.toolCall:
          calls.push({
            toolCallId: part.toolCallId,
            toolName: names[part.toolName] ?? part.toolName,
            ...(names[part.toolName] ? {modelToolName: part.toolName} : {}),
            input: part.input,
            error: part.invalid ? errorMessage(part.error) : undefined,
          });

          break;

        case 'finish-step':
          cost = metered(part.providerMetadata)?.cost ?? null;
          if (part.response?.modelId) servedModelId = part.response.modelId;
          break;

        case 'finish': {
          finishReason = isSafetyFinishReason(part.finishReason)
            ? part.rawFinishReason && isSafetyFinishReason(part.rawFinishReason)
              ? part.rawFinishReason
              : part.finishReason
            : (part.rawFinishReason ?? part.finishReason);

          if ((part.totalUsage.outputTokenDetails?.reasoningTokens ?? 0) > 0) {
            hadReasoning = true;
          }

          const input = part.totalUsage.inputTokens ?? 0;
          const output = part.totalUsage.outputTokens ?? 0;
          const reasoning =
            part.totalUsage.outputTokenDetails?.reasoningTokens ?? 0;

          // Providers drop prior-turn reasoning on the next user turn, but can retain it during same-turn tool continuations.
          const keptOutput =
            calls.length > 0 ? output : Math.max(0, output - reasoning);

          usage.inputTokens += input;
          usage.outputTokens += output;
          ctx.state.lastCallAt = Date.now();

          // Each call resends the whole conversation, so this call's input plus its kept reply is the context size.
          if (input > 0) {
            measuredInput = input;
            measuredOutput = keptOutput;
            ctx.emit({
              type: 'context.updated',
              contextTokens: input + keptOutput,
              breakdown: contextBreakdown(
                ctx.promptSizes ?? {system: 0, rules: 0},
                modelView(ctx.messages),
                input,
                keptOutput,
              ),
              step: {
                inputTokens: input,
                outputTokens: output,
                cacheReadTokens:
                  part.totalUsage.inputTokenDetails?.cacheReadTokens ?? 0,
                cacheWriteTokens:
                  part.totalUsage.inputTokenDetails?.cacheWriteTokens ?? 0,
                ...(part.totalUsage.outputTokenDetails?.reasoningTokens
                  ? {
                      reasoningTokens:
                        part.totalUsage.outputTokenDetails.reasoningTokens,
                    }
                  : {}),
                ...(cost ? {cost: cost.total} : {}),
                ...(cost?.estimated ? {costEstimated: true} : {}),
                ...(subKind ? {subscription: true} : {}),
              },
            });
          }

          break;
        }

        case 'error':
          streamError ??= part.error;
          break;
      }

      if (guard.leaked || degenerateToolInput) {
        responseAbort.abort();
        break;
      }
    }
  } catch (err) {
    if (!signal.aborted) streamError ??= err;
  } finally {
    clearResponseTimer();
    clearStallTimer();
  }

  if (!signal.aborted && !streamError) write(guard.finish());
  const accumulated = priorWritten + written;

  if (signal.aborted) {
    finishDangling(new Set(), 'Cancelled', () => 'Cancelled');
    // The user saw this text, so the model should too: continuing the turn then picks up mid-sentence.
    if (accumulated.trim())
      appendAssistantText(ctx.messages, accumulated, ctx.changedFrom);
    throw new Error('aborted');
  }

  if (guard.leaked || degenerateToolInput) {
    // Discard the SDK messages and pending calls together. Keep only the
    // prefix already shown, so a retry can continue from it.
    finishDangling(new Set(), 'Invalid tool call', () =>
      guard.leaked
        ? 'Tool syntax in assistant text.'
        : 'Aborted degenerate tool call input (excessive whitespace or size).',
    );

    ctx.budget.unmeasure();
    const hasText = !!accumulated.trim();
    if (hasText)
      appendAssistantText(ctx.messages, accumulated, ctx.changedFrom);

    // A real runaway call after prose already has a usable answer. A leaked
    // header instead means that the answer was interrupted mid-generation.
    const retry = guard.leaked || !hasText;
    const reason = guard.leaked ? 'TOOL_IN_TEXT' : 'MALFORMED_FUNCTION_CALL';

    return {
      calls: [],
      answered: false,
      empty: retry,
      hadReasoning,
      finishReason: retry ? reason : 'stop',
    };
  }

  if (timedOutOnFirstResponse && lastPartAt === undefined) {
    streamError ??= new Error('First response timed out');
  } else if (timedOutOnStall) {
    streamError ??= new Error('Stream stalled mid-response');
  }

  const retryStep = async (opts: {
    delayMs: number;
    reason?: string;
    maxAttempts?: number;
    interruptedTool: boolean;
  }): Promise<ModelStepResult> => {
    const nextAttempt = tries + 1;
    const nextMaxAttempts = Math.min(
      maxAttempts,
      opts.maxAttempts ?? maxAttempts,
    );

    if (opts.interruptedTool) {
      finishDangling(
        new Set(),
        'Interrupted — retrying',
        () => 'Stream interrupted before tool call completed; retrying.',
      );
    }

    ctx.budget.unmeasure();

    if (opts.delayMs > 0) {
      ctx.emit({
        type: 'model.status',
        phase: 'retrying',
        attempt: nextAttempt,
        maxAttempts: nextMaxAttempts,
        ...(opts.reason && {reason: opts.reason}),
        delayMs: opts.delayMs,
        at: Date.now(),
      });

      try {
        await sleepAbortable(opts.delayMs, signal);
      } catch (err) {
        if (signal.aborted && accumulated.trim()) {
          appendAssistantText(ctx.messages, accumulated, ctx.changedFrom);
        }

        throw err;
      }

      if (signal.aborted) {
        if (accumulated.trim()) {
          appendAssistantText(ctx.messages, accumulated, ctx.changedFrom);
        }

        throw new Error('aborted');
      }
    }

    ctx.emit({
      type: 'model.status',
      phase: 'waiting',
      attempt: nextAttempt,
      maxAttempts: nextMaxAttempts,
      ...(opts.reason && {reason: opts.reason}),
      at: Date.now(),
    });

    const hasText = Boolean(accumulated.trim());
    const nextHint =
      hasText || opts.interruptedTool
        ? midStreamContinuationHint({
            hasText,
            interruptedTool: opts.interruptedTool,
          })
        : retryHint;

    return runModelStep(
      ctx,
      signal,
      usage,
      step,
      retried,
      imageRetries,
      nextHint,
      nextAttempt,
      overallStart,
      accumulated,
      nextMaxAttempts,
    );
  };

  if (streamError) {
    // The prompt changed under thinking the history still held (new tools, another model, an updated system prompt).
    // Refused before anything was written, so the call is made again without it, once.
    if (
      !retried &&
      !accumulated &&
      calls.length === 0 &&
      staleThinking(streamError) &&
      ctx.dropThinking(0, 'all')
    ) {
      ctx.budget.unmeasure();

      return runModelStep(
        ctx,
        signal,
        usage,
        step,
        true,
        imageRetries,
        retryHint,
      );
    }

    // Too large with images in it: made again with fewer, never unchanged. Without images, it's the conversation
    // itself, and the turn ends for memory to take it in (see `runTurn`).
    if (
      imageRetries < MAX_IMAGE_RETRIES &&
      !accumulated &&
      calls.length === 0 &&
      ctx.state.lastSent.images > 0 &&
      contextOverflow(streamError)
    ) {
      ctx.lowerImageLimits(streamError);
      ctx.budget.unmeasure();

      return runModelStep(
        ctx,
        signal,
        usage,
        step,
        retried,
        imageRetries + 1,
        retryHint,
      );
    }

    // Transient provider failure (before output or mid-stream) or mid-stream stall: retry with backoff and tell the UI.
    const now = Date.now();
    const received = lastPartAt !== undefined || Boolean(priorWritten);
    const decision = decideModelRetry(streamError, {
      tries,
      attemptMs: now - callStart,
      elapsedMs: now - overallStart,
      received,
      timedOut: timedOutOnFirstResponse && lastPartAt === undefined,
      stalled: timedOutOnStall,
      maxAttempts,
      backoffMs: ctx.opts.retryBackoffMs,
    });

    if (decision.retry) {
      return retryStep({
        delayMs: decision.delayMs,
        reason: decision.reason,
        maxAttempts: decision.maxAttempts,
        interruptedTool: startedIds.size > 0,
      });
    }

    finishDangling(new Set(), 'Interrupted', () => errorMessage(streamError));

    // Preserve partial text the user already saw so a manual Continue or next turn sees it too.
    if (accumulated.trim()) {
      appendAssistantText(ctx.messages, accumulated, ctx.changedFrom);
    }

    throw new ModelCallError(streamError, {
      ms: now - overallStart,
      received,
      quietMs: now - (lastPartAt ?? callStart),
      tries,
      ...(subKind ? {subscription: true} : {}),
      ...(timedOutOnFirstResponse && lastPartAt === undefined
        ? {firstResponseTimeoutMs: responseCapMs}
        : {}),
      ...(timedOutOnStall ? {streamStallTimeoutMs: stallCapMs} : {}),
    });
  }

  // Some gateways (e.g. OpenRouter/Vertex) signal a mid-stream reset with `finishReason === 'error'` instead of
  // dropping the socket. When partial output already arrived, recover using the same bounded continuation path.
  if (
    calls.length === 0 &&
    finishReason?.toLowerCase() === 'error' &&
    accumulated.trim() &&
    tries < maxAttempts
  ) {
    const schedule = ctx.opts.retryBackoffMs ?? [2_000, 4_000];
    const delayMs = schedule[tries - 1] ?? schedule.at(-1) ?? 0;

    return retryStep({
      delayMs,
      reason: 'Provider error',
      interruptedTool: startedIds.size > 0,
    });
  }

  const responseMessages = capToolResultOutputs(
    await result.responseMessages,
    MAX_SDK_TOOL_RESULT_CHARS,
  );

  // Only hidden thinking, if anything: kept out of the history, so the step can be made again cleanly. Measure only
  // `measuredInput` (not the discarded output tokens) at the current `ctx.messages.length`.
  if (!written.trim() && calls.length === 0) {
    finishDangling(
      new Set(),
      'Rejected tool call',
      () => 'Tool call was not completed.',
    );

    // If a mid-stream retry returned nothing because the prior partial text was already complete, keep it.
    if (priorWritten.trim()) {
      appendAssistantText(ctx.messages, priorWritten, ctx.changedFrom);
      if (measuredInput > 0)
        ctx.budget.measure(
          measuredInput + measuredOutput,
          ctx.messages.length,
          ctx.opts.readAttachment ? ctx.state.lastSent.images : undefined,
        );

      return {
        calls: [],
        answered: false,
        empty: false,
        hadReasoning,
        finishReason,
        ...(servedModelId ? {servedModelId} : {}),
      };
    }

    if (measuredInput > 0)
      ctx.budget.measure(
        measuredInput,
        ctx.messages.length,
        ctx.opts.readAttachment ? ctx.state.lastSent.images : undefined,
      );

    return {
      calls,
      answered: false,
      empty: true,
      hadReasoning,
      finishReason,
      ...(servedModelId ? {servedModelId} : {}),
    };
  }

  const trailing = ctx.messages.at(-1);
  let savedPrefix = '';

  if (
    trailing?.role === ROLE.assistant &&
    typeof trailing.content === 'string'
  ) {
    savedPrefix = trailing.content;
    ctx.messages.pop();
    ctx.changedFrom(ctx.messages.length);
  }

  ctx.messages.push(
    ...mergeContinuationMessages(savedPrefix + priorWritten, responseMessages),
  );

  if (measuredInput > 0)
    ctx.budget.measure(
      measuredInput + measuredOutput,
      ctx.messages.length,
      ctx.opts.readAttachment ? ctx.state.lastSent.images : undefined,
    );

  // The SDK already answers some invalid calls itself; don't answer those twice, and close any `tool.started`
  // emitted during streaming so UI/journal event streams stay balanced.
  const answered = new Map<string, string>();

  for (const m of responseMessages) {
    if (m.role !== ROLE.tool) continue;

    for (const p of m.content) {
      if (p.type !== PART.toolResult) continue;
      const text =
        p.output.type === 'text' || p.output.type === 'error-text'
          ? p.output.value
          : p.output.type === 'execution-denied'
            ? (p.output.reason ?? 'Execution denied')
            : JSON.stringify(p.output.value);

      answered.set(p.toolCallId, text);
    }
  }

  const remaining = calls.filter(c => !answered.has(c.toolCallId));
  const remainingIds = new Set(remaining.map(c => c.toolCallId));
  const callsById = new Map(calls.map(c => [c.toolCallId, c]));

  finishDangling(remainingIds, 'Invalid tool call', id =>
    truncateMiddle(
      callsById.get(id)?.error ?? answered.get(id) ?? 'Invalid tool call',
      MAX_SDK_TOOL_RESULT_CHARS,
    ),
  );

  return {
    calls: remaining,
    answered: answered.size > 0,
    empty: false,
    hadReasoning,
    finishReason,
    ...(servedModelId ? {servedModelId} : {}),
  };
}
