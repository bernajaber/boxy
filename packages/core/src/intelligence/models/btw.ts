import {type LanguageModel, type ModelMessage, streamText} from 'ai';

import {
  capToolResultOutputs,
  closeUnansweredCalls,
  dropSignedThinking,
  MAX_SEND_TOOL_RESULT_CHARS,
} from '../../control/loop/history.ts';
import {ROLE} from '../../shared/constants.ts';
import {withTimeout} from '../../shared/signal.ts';
import {wellFormedDeep} from '../../shared/text.ts';
import {
  type AttachmentReader,
  DEFAULT_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  fitImages,
  type ModelInputs,
} from '../attachments.ts';
import {modelView} from '../memory/index.ts';
import type {ModelHarness} from './harness/harness.ts';
import {type ProviderOptions, subscriptionKindOf} from './model-config.ts';
import {withUsage} from './usage/meter.ts';

const BTW_SYSTEM = `You are answering a quick side question (/btw) from the user while they work in this conversation.

- Answer from the conversation context directly and concisely.
- You have no tools and cannot read files, run commands, or make edits for this question. If answering would require checking something not in the conversation, say so briefly.
- Do not repeat or continue the main task; only answer the side question.
- Keep your answer focused and easy to scan.`;

const BTW_USER_PREFIX =
  '[Side question (/btw) - ephemeral, not part of the main conversation. Answer concisely from context only; you have no tools.]\n\n';

/**
 * Prepares a read-only snapshot of a thread's conversation history for a single-shot `/btw` call:
 * clones the model view, closes any in-flight tool calls (when the main turn is mid-step) so providers
 * accept the message sequence, strips Anthropic thinking signatures (since the system prompt and tool
 * list differ), and appends the side question.
 */
export function buildBtwMessages(
  history: readonly ModelMessage[],
  question: string,
): ModelMessage[] {
  const messages = modelView(history).map(m =>
    Array.isArray(m.content) ? {...m, content: [...m.content]} : {...m},
  ) as ModelMessage[];

  closeUnansweredCalls(messages, () => 'not-run');
  dropSignedThinking(messages);
  messages.push({
    role: ROLE.user,
    content: `${BTW_USER_PREFIX}${question}`,
  });

  return wellFormedDeep(messages);
}

/**
 * Streams a single-turn, tool-less answer to a `/btw` side question against a thread's conversation
 * snapshot. Never mutates `history`.
 */
const UNAVAILABLE_ATTACHMENT: AttachmentReader = () =>
  Promise.reject(new Error('Attachment reader unavailable.'));

export async function streamBtwAnswer(opts: {
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  harness?: ModelHarness;
  cacheKey?: string;
  history: readonly ModelMessage[];
  question: string;
  readAttachment?: AttachmentReader;
  maxImages?: number;
  modelInputs?: ModelInputs;
  onDelta: (text: string) => void;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const base = buildBtwMessages(opts.history, opts.question);
  const defaultLimits = {
    images: opts.maxImages ?? DEFAULT_MAX_IMAGES,
    bytes: DEFAULT_IMAGE_BYTES,
  };

  const limits = opts.harness
    ? opts.harness.imageLimits(defaultLimits)
    : defaultLimits;

  // Resolve `rokura-attachment:` refs before harness transforms (e.g. moveToolMedia) and SDK serialization.
  // Without a reader, drop all refs to text notes so raw refs never reach the AI SDK's base64/URL loaders.
  const {messages: fitted} = opts.readAttachment
    ? await fitImages(base, opts.readAttachment, limits, opts.modelInputs)
    : await fitImages(
        base,
        UNAVAILABLE_ATTACHMENT,
        {images: 0, bytes: 0},
        opts.modelInputs,
      );

  const call = {
    sessionId: opts.cacheKey ?? 'btw',
    cacheKey: opts.cacheKey ?? 'btw',
    step: 0,
    oneShot: true,
  };

  const transformed = wellFormedDeep(
    capToolResultOutputs(
      opts.harness ? opts.harness.messages(fitted, call) : fitted,
      MAX_SEND_TOOL_RESULT_CHARS,
    ),
  );

  const providerOptions = opts.harness
    ? opts.harness.request({...opts.providerOptions}, call)
    : opts.providerOptions;

  const timeoutMs =
    subscriptionKindOf(opts.model) === 'claude-cli' ? 180_000 : 60_000;

  return withUsage({feature: 'btw'}, async () => {
    const result = streamText({
      model: opts.model,
      providerOptions,
      system: BTW_SYSTEM,
      messages: transformed,
      maxOutputTokens: 2048,
      abortSignal: withTimeout(opts.abortSignal, timeoutMs),
    });

    let written = '';

    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        written += part.text;
        opts.onDelta(part.text);
      } else if (part.type === 'error') {
        throw part.error instanceof Error
          ? part.error
          : new Error(String(part.error));
      }
    }

    return written;
  });
}
