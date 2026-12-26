import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';

export const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

/** A model reply that calls the given tools, each `[toolName, input, id]`. */
export function callsStep(...calls: [string, object, string][]) {
  return {stream: simulateReadableStream({chunks: callChunks(...calls)})};
}

export function callChunks(
  ...calls: [string, object, string][]
): LanguageModelV4StreamPart[] {
  return [
    ...calls.map(([toolName, input, id]): LanguageModelV4StreamPart => ({
      type: 'tool-call',
      toolCallId: id,
      toolName,
      input: JSON.stringify(input),
    })),
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ];
}

export function textStep(text: string) {
  return {stream: simulateReadableStream({chunks: textChunks(text)})};
}

export function textChunks(text: string): LanguageModelV4StreamPart[] {
  return [
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: text},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ];
}

/**
 * The same reply with Anthropic thinking before it, signed `signature`; pass `callsStep(...)` or `textStep(...)`'s
 * chunks through `chunks`.
 */
export function thinkingStep(
  signature: string,
  ...chunks: LanguageModelV4StreamPart[]
) {
  return {
    stream: simulateReadableStream({
      chunks: [
        {type: 'reasoning-start', id: 'r'},
        {type: 'reasoning-delta', id: 'r', delta: `thinking ${signature}`},
        {
          type: 'reasoning-delta',
          id: 'r',
          delta: '',
          providerMetadata: {anthropic: {signature}},
        },
        {type: 'reasoning-end', id: 'r'},
        ...chunks,
      ] satisfies LanguageModelV4StreamPart[],
    }),
  };
}

export function tempSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-test-'));

  return {dir, sandbox: new LocalSandbox({root: dir, isolation: 'none'})};
}

/** Waits for a process to end. */
export async function gone(pid: number): Promise<void> {
  for (const end = Date.now() + 20_000; Date.now() < end; await delay(20)) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
  }

  throw new Error(`Process ${pid} is still running.`);
}
