import {memoryMarks} from '@n8n-werk/protocol';
import type {
  ContextMessage,
  ThreadContext,
} from '@n8n-werk/protocol/host-api/types';

/** How full the window was at a turn's last call, formatted, or null when the provider didn't report it. */
export function windowAt(
  context: ThreadContext | null,
  usageIndex: number,
): string | null {
  const tokens = context?.usage[usageIndex]?.at(-1)?.inputTokens;

  return tokens ? compact(tokens) : null;
}

/**
 * Where the model got a fresh observation log in place of the earlier messages, within messages [from, to): the log's
 * size, formatted; whether it's the first time in the thread (later ones swap in an updated, longer log); and whether it
 * happened mid-turn, after some of the turn's calls had already run on the full history. Null when it didn't.
 */
export function observationsAt(
  context: ThreadContext | null,
  from: number,
  to: number,
): {tokens: string | null; first: boolean; midTurn: boolean} | null {
  const messages = context?.messages ?? [];
  let found: {at: number; observation: number} | null = null;

  for (let i = from; i < to && i < messages.length; i++) {
    const resume = memoryMarks(messages[i]).resume;
    if (resume) found = {at: i, observation: resume.observation};
  }

  if (!found) return null;
  const tokens = memoryMarks(messages[found.observation]).observation?.tokens;

  return {
    tokens: tokens ? compact(tokens) : null,
    first: !messages.slice(0, from).some(m => memoryMarks(m).resume),
    midTurn: found.at !== from,
  };
}

const OPEN = /^<(context|system_reminder)>\n/;

/** Whether a text part is a block Boxy added (the context the conversation starts with, or a reminder). */
function isBlock(text: string): boolean {
  return OPEN.test(text);
}

/** What the user typed in a message, without the blocks Boxy added. */
export function typedText(message: ContextMessage): string {
  if (typeof message.content === 'string')
    return isBlock(message.content) ? '' : message.content;

  return message.content
    .map(p =>
      p.type === 'text'
        ? isBlock(String(p.text ?? ''))
          ? ''
          : String(p.text ?? '')
        : `[${p.type}]`,
    )
    .filter(Boolean)
    .join(' ');
}

/** The model's own words in a message, without its tool calls. */
export function replyText(message: ContextMessage): string {
  if (typeof message.content === 'string') return message.content;

  return message.content
    .flatMap(p => (p.type === 'text' ? [String(p.text ?? '')] : []))
    .join('\n');
}

/** The tools a model reply called; a deferred tool run through call_tool by its own name. */
export function callsOf(message: ContextMessage): string[] {
  if (typeof message.content === 'string') return [];

  return message.content.flatMap((p): string[] => {
    if (p.type !== 'tool-call') return [];
    const input = (p as {input?: {tool?: unknown}}).input;

    return [
      p.toolName === 'call_tool' && typeof input?.tool === 'string'
        ? input.tool
        : String(p.toolName),
    ];
  });
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? '';
}

/** Rough token count from characters, the same ~4 chars per token the context meter assumes. */
export function tokens(chars: number): number {
  return Math.round(chars / 4);
}

export function compact(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;

  return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`;
}

/** Whole percent of `total`, or "<1%" for a sliver that would otherwise read as nothing. */
export function percent(part: number, total: number): string {
  if (total <= 0) return '0%';
  const p = (part / total) * 100;

  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
}
