import {SPAWN_AGENT} from '@n8n-werk/protocol';
import type {ModelMessage, ToolResultPart} from 'ai';

import {OUTPUT, PART, ROLE} from '../../shared/constants.ts';
import {safeSlice} from '../../shared/text.ts';

/** Cap on SDK-generated tool-result errors (e.g. AI_InvalidToolInputError) kept in history and events. */
export const MAX_SDK_TOOL_RESULT_CHARS = 4_000;

/** Hard send-time ceiling on any tool-result string (well under OpenAI's 10 MiB per-output limit). */
export const MAX_SEND_TOOL_RESULT_CHARS = 1_000_000;

/**
 * Truncates `text` to at most `maxChars` characters by keeping both head and tail so error classes at the start
 * and parse-error details at the end survive.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.floor(maxChars * 0.25);
  const omitted = text.length - headLen - tailLen;

  return `${safeSlice(text, 0, headLen)}\n[... ${omitted} characters omitted ...]\n${safeSlice(text, -tailLen)}`;
}

/**
 * Returns `messages` with any `tool-result` text/error-text output exceeding `maxChars` truncated in the middle.
 * Copies only messages/parts that actually changed, so the common case returns the same array.
 */
export function capToolResultOutputs(
  messages: ModelMessage[],
  maxChars: number,
): ModelMessage[] {
  let out: ModelMessage[] | undefined;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== ROLE.tool) continue;

    let partsOut: typeof m.content | undefined;

    for (let j = 0; j < m.content.length; j++) {
      const p = m.content[j]!;
      if (p.type !== PART.toolResult) continue;
      if (p.output.type !== OUTPUT.text && p.output.type !== OUTPUT.errorText)
        continue;
      if (p.output.value.length <= maxChars) continue;

      partsOut ??= [...m.content];
      partsOut[j] = {
        ...p,
        output: {
          ...p.output,
          value: truncateMiddle(p.output.value, maxChars),
        },
      };
    }

    if (partsOut) {
      out ??= [...messages];
      out[i] = {...m, content: partsOut};
    }
  }

  return out ?? messages;
}

/** A tool call as the model made it. */
export interface CallRef {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/**
 * Why a call never got its result:
 * - `interrupted`: the app quit or crashed while it ran, so whether it took effect is unknown.
 * - `not-run`: the app stopped before it ran, e.g. while it waited for approval.
 * - `cancelled`: the user stopped the turn while it ran.
 */
export type Unanswered = 'interrupted' | 'not-run' | 'cancelled';

/**
 * The id of the subagent a `spawn_agent` call starts: its call id, made safe to use as a file name. Recovery works it
 * out the same way to tell the model which subagent it can resume.
 */
export function agentIdFor(callId: string): string {
  return callId.replace(/[^\w-]/g, '_').slice(0, 100);
}

/** What the model is told about a call that never got its result. */
export function unansweredNote(call: CallRef, why: Unanswered): string {
  if (call.toolName === SPAWN_AGENT) {
    const input = call.input as {resume?: unknown} | undefined;
    const id =
      typeof input?.resume === 'string'
        ? input.resume
        : agentIdFor(call.toolCallId);

    const stopped =
      why === 'cancelled'
        ? 'The user stopped this subagent before it finished.'
        : 'Boxy stopped while this subagent was working.';

    return `${stopped} Its progress was saved: call ${SPAWN_AGENT} with resume: "${id}" to continue it, or to get its report if it had finished.`;
  }

  switch (why) {
    case 'interrupted':
      return 'Interrupted: Boxy stopped while this call was running, so whether it took effect is unknown. Check the current state (e.g. read the file, or run a read-only command) before retrying it.';
    case 'not-run':
      return 'Not run: Boxy stopped before this call ran.';
    case 'cancelled':
      return 'Cancelled: the user stopped the agent before this call finished. Whether it took effect is unknown.';
  }
}

/** The calls of the last assistant message, and which of them have results in the tool messages after it. */
export function lastCalls(messages: readonly ModelMessage[]): {
  calls: CallRef[];
  answered: Set<string>;
} {
  const at = messages.findLastIndex(m => m.role === ROLE.assistant);
  const assistant = messages[at];
  const calls: CallRef[] =
    assistant?.role === ROLE.assistant && Array.isArray(assistant.content)
      ? assistant.content.flatMap(p =>
          p.type === PART.toolCall
            ? [{toolCallId: p.toolCallId, toolName: p.toolName, input: p.input}]
            : [],
        )
      : [];

  const answered = new Set<string>();

  for (const m of messages.slice(at + 1)) {
    if (m.role !== ROLE.tool) continue;
    for (const p of m.content)
      if (p.type === PART.toolResult) answered.add(p.toolCallId);
  }

  return {calls, answered};
}

/**
 * Gives every call of the last assistant message that has no result one saying why, so the history is valid again
 * (each call needs a result) and the model knows what happened rather than the call silently disappearing. Results go in
 * the tool message right after the call, or a new one. Returns the index of the first message it added or changed, or -1
 * when every call already had its result.
 */
export function closeUnansweredCalls(
  messages: ModelMessage[],
  why: (call: CallRef) => Unanswered,
): number {
  const {calls, answered} = lastCalls(messages);
  const missing = calls.filter(c => !answered.has(c.toolCallId));
  if (missing.length === 0) return -1;
  const results: ToolResultPart[] = missing.map(call => ({
    type: PART.toolResult,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output: {type: OUTPUT.text, value: unansweredNote(call, why(call))},
  }));

  const at = messages.findLastIndex(m => m.role === ROLE.assistant);
  let end = at + 1;
  while (messages[end]?.role === ROLE.tool) end++;
  const last = messages[end - 1];

  if (end > at + 1 && last?.role === ROLE.tool) {
    messages[end - 1] = {...last, content: [...last.content, ...results]};

    return end - 1;
  }

  messages.splice(at + 1, 0, {role: ROLE.tool, content: results});

  return at + 1;
}

/** What a reply that held nothing but thinking is left with, as a message can't be empty. */
const ONLY_THOUGHT = '(no reply)';

type OptionsMap = Record<string, Record<string, unknown> | undefined>;

/** Whether a reasoning part carries provider-signed thinking metadata that can become stale across turns or models. */
function isSignedReasoning(options: OptionsMap | undefined): boolean {
  if (!options) return false;

  return Boolean(
    options.anthropic ||
    options.google?.thoughtSignature !== undefined ||
    options.vertex?.thoughtSignature !== undefined ||
    options.openrouter?.reasoning_details !== undefined,
  );
}

/**
 * Removes provider-signed thinking fields (`google.thoughtSignature`, `vertex.thoughtSignature`,
 * `openrouter.reasoning_details`) from a `providerOptions` bag. Returns the same reference when unchanged.
 */
function stripSignedOptions<T extends OptionsMap | undefined>(
  options: T,
): {value: T; changed: boolean} {
  if (!options) return {value: options, changed: false};

  const hasGoogle = options.google?.thoughtSignature !== undefined;
  const hasVertex = options.vertex?.thoughtSignature !== undefined;
  const hasOpenRouter = options.openrouter?.reasoning_details !== undefined;

  if (!hasGoogle && !hasVertex && !hasOpenRouter) {
    return {value: options, changed: false};
  }

  const next: OptionsMap = {...options};

  if (hasGoogle && next.google) {
    const {thoughtSignature: _drop, ...rest} = next.google;
    if (Object.keys(rest).length > 0) next.google = rest;
    else delete next.google;
  }

  if (hasVertex && next.vertex) {
    const {thoughtSignature: _drop, ...rest} = next.vertex;
    if (Object.keys(rest).length > 0) next.vertex = rest;
    else delete next.vertex;
  }

  if (hasOpenRouter && next.openrouter) {
    const {reasoning_details: _drop, ...rest} = next.openrouter;
    if (Object.keys(rest).length > 0) next.openrouter = rest;
    else delete next.openrouter;
  }

  return {
    value: (Object.keys(next).length > 0 ? next : undefined) as T,
    changed: true,
  };
}

export type SignedThinkingScope = 'anthropic' | 'all';

/**
 * Takes provider-signed thinking out of the assistant messages from `from` on.
 * - `scope: 'anthropic'` (default, used during memory compaction/resume): removes only Anthropic thinking blocks whose
 *   signature binds them to the prompt prefix that compaction replaced, preserving Gemini `thoughtSignature` and
 *   OpenRouter `reasoning_details` needed by active turns.
 * - `scope: 'all'` (used after a provider rejects a stale signature, e.g. on model switch): also removes Gemini
 *   `thoughtSignature` (on reasoning, text, and tool-call parts) and OpenRouter `reasoning_details`.
 * Messages stay where they are, so the indexes the memory marks hold remain right. Returns the index of the first
 * message it changed, or -1 when there was nothing to take out.
 */
export function dropSignedThinking(
  messages: ModelMessage[],
  from = 0,
  scope: SignedThinkingScope = 'anthropic',
): number {
  let first = -1;

  for (let i = Math.max(0, from); i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== ROLE.assistant) continue;

    if (scope === 'anthropic') {
      if (typeof message.content === 'string') continue;
      const kept = message.content.filter(
        p => !(p.type === PART.reasoning && p.providerOptions?.anthropic),
      );

      if (kept.length === message.content.length) continue;
      messages[i] = {
        ...message,
        content: kept.length ? kept : [{type: PART.text, text: ONLY_THOUGHT}],
      };

      if (first === -1) first = i;
      continue;
    }

    const msgOpts = stripSignedOptions(
      message.providerOptions as OptionsMap | undefined,
    );

    if (typeof message.content === 'string') {
      if (!msgOpts.changed) continue;
      const {providerOptions: _old, ...rest} = message;
      messages[i] = msgOpts.value
        ? {
            ...rest,
            providerOptions: msgOpts.value as typeof message.providerOptions,
          }
        : rest;

      if (first === -1) first = i;
      continue;
    }

    let contentChanged = false;
    const kept: typeof message.content = [];

    for (const part of message.content) {
      if (!('providerOptions' in part)) {
        kept.push(part);
        continue;
      }

      const partOpts = part.providerOptions as OptionsMap | undefined;

      if (part.type === PART.reasoning && isSignedReasoning(partOpts)) {
        contentChanged = true;
        continue;
      }

      const stripped = stripSignedOptions(partOpts);

      if (stripped.changed) {
        contentChanged = true;
        const {providerOptions: _old, ...rest} = part;
        kept.push(
          (stripped.value
            ? {...rest, providerOptions: stripped.value}
            : rest) as (typeof message.content)[number],
        );
      } else {
        kept.push(part);
      }
    }

    if (!msgOpts.changed && !contentChanged) continue;
    const {providerOptions: _old, ...rest} = message;
    messages[i] = {
      ...rest,
      ...(msgOpts.value
        ? {providerOptions: msgOpts.value as typeof message.providerOptions}
        : {}),
      content: kept.length ? kept : [{type: PART.text, text: ONLY_THOUGHT}],
    };

    if (first === -1) first = i;
  }

  return first;
}

/** Applies a checkpoint to a saved history: what it covers replaces whatever the history held from there on. */
export function applyCheckpoint(
  history: ModelMessage[],
  checkpoint: {at: number; messages: ModelMessage[]},
): void {
  if (checkpoint.at > history.length)
    throw new Error("A checkpoint is missing; the history can't be rebuilt.");
  history.splice(
    checkpoint.at,
    history.length - checkpoint.at,
    ...checkpoint.messages,
  );
}

/** A retry can split the final answer across adjacent assistant messages. */
export function lastAssistantText(messages: readonly ModelMessage[]): string {
  const end = messages.findLastIndex(m => m.role === ROLE.assistant);
  const last = messages[end];
  if (last?.role !== ROLE.assistant) return '';
  let text =
    typeof last.content === 'string'
      ? last.content
      : last.content
          .flatMap(p => (p.type === PART.text ? [p.text] : []))
          .join('');

  // Rejected steps save plain text only. Never cross a tool or user message.
  for (let i = end - 1; i >= 0; i--) {
    const prefix = messages[i];
    if (prefix?.role !== ROLE.assistant || typeof prefix.content !== 'string')
      break;
    text = prefix.content + text;
  }

  return typeof last.content === 'string' ? text : text.trim();
}
