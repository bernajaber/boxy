import {APICallError, RetryError} from 'ai';

import {errorMessage} from '../../shared/errors.ts';
import {safetyPolicyError} from './safety.ts';

/** Errors a sandbox raises about itself carry `source: 'sandbox'`; provider safety blocks carry `'safety'`. */
export function errorSource(err: unknown): 'sandbox' | 'safety' | undefined {
  if ((err as {source?: unknown} | null)?.source === 'sandbox') {
    return 'sandbox';
  }

  if (safetyPolicyError(err)) return 'safety';

  return undefined;
}

/**
 * Whether the provider refused the request over signed thinking sent back to it: Anthropic's 400 for a thinking block
 * whose signature no longer matches what comes before it, or Gemini's / OpenRouter's invalid or corrupted thought
 * signature errors (which may arrive as HTTP 400 or as a streamed error).
 */
export function staleThinking(err: unknown): boolean {
  if (err instanceof ModelCallError) err = err.cause;
  if (RetryError.isInstance(err)) err = err.lastError;

  if (
    APICallError.isInstance(err) &&
    err.statusCode !== undefined &&
    err.statusCode >= 500
  ) {
    return false;
  }

  const text = APICallError.isInstance(err)
    ? `${providerMessage(err)} ${err.responseBody ?? ''}`
    : errorMessage(err);

  if (
    /thinking/i.test(text) &&
    /signature|bound to a different conversation/i.test(text)
  ) {
    return true;
  }

  return (
    /thought[_ ]?signature/i.test(text) ||
    /reasoning[_ ]?details.*preserved/i.test(text)
  );
}

/**
 * What providers say when a request doesn't fit: OpenAI's and OpenRouter's "maximum context length", Anthropic's
 * "prompt is too long" and "too many images", Gemini's "exceeds the maximum number of tokens", vLLM's and Ollama's
 * variants.
 */
const OVERFLOW =
  /context[ _-]?(length|window)|maximum context|prompt is too long|input is too long|too many (tokens|images)|too much media|exceeds? the (maximum|max|context)|maximum number of tokens|reduce the length|request too large|payload too large|image content cannot exceed/i;

/** Whether the provider refused the request for being too large for the model: more tokens or images than it takes. */
export function contextOverflow(err: unknown): boolean {
  if (err instanceof ModelCallError) err = err.cause;
  if (RetryError.isInstance(err)) err = err.lastError;
  if (!APICallError.isInstance(err)) return false;
  if (err.statusCode === 413) return true;
  const data = err.data as {error?: {code?: unknown}} | undefined;
  if (data?.error?.code === 'context_length_exceeded') return true;

  return (
    (err.statusCode === undefined || err.statusCode < 500) &&
    OVERFLOW.test(`${providerMessage(err)} ${err.responseBody ?? ''}`)
  );
}

const SIZE_UNITS: Record<string, number> = {
  kb: 1e3,
  kib: 1024,
  mb: 1e6,
  mib: 1024 ** 2,
  gb: 1e9,
  gib: 1024 ** 3,
};

/** A size the provider names as its limit: OpenRouter's "Downloaded image content cannot exceed 30MB". */
const BYTES_LIMIT =
  /(?:cannot exceed|exceeds?|maximum(?: size)?(?: of| is)?|max(?:imum)?:?|limit(?: of| is)?|up to|at most)\s*(\d+(?:\.\d+)?)\s*(kb|kib|mb|mib|gb|gib)\b/i;

/** A number of images the provider names as its limit: "too many images … Max: 100", "at most 500 images". */
const IMAGES_LIMIT =
  /(?:max(?:imum)?(?: number)?(?: of| is)?:?|at most|up to|limit(?: of| is)?:?|no more than|>)\s*(\d+)\b/i;

/**
 * The limits a provider named when it refused a request for its images, with a tenth taken off the bytes for what its
 * count includes and ours doesn't (headers, encoding). Empty when it named none.
 */
export function refusalLimits(err: unknown): {images?: number; bytes?: number} {
  if (err instanceof ModelCallError) err = err.cause;
  if (RetryError.isInstance(err)) err = err.lastError;
  if (!APICallError.isInstance(err)) return {};
  const said = `${providerMessage(err)} ${err.responseBody ?? ''}`;
  const limits: {images?: number; bytes?: number} = {};
  const size = BYTES_LIMIT.exec(said);
  if (size?.[1] && size[2])
    limits.bytes = Math.floor(
      Number(size[1]) * (SIZE_UNITS[size[2].toLowerCase()] ?? 1) * 0.9,
    );

  if (/image/i.test(said)) {
    const count = IMAGES_LIMIT.exec(
      said.replace(new RegExp(BYTES_LIMIT.source, 'gi'), ''),
    );

    if (count?.[1] && Number(count[1]) > 0) limits.images = Number(count[1]);
  }

  return limits;
}

/** How a failed model call went: how long it ran, and whether the model had sent anything and when it last did. */
export interface CallTiming {
  ms: number;
  /** Whether any of the reply had arrived. */
  received: boolean;
  /** Time since the last part of the reply arrived (or since the call started, when nothing did). */
  quietMs: number;
  /** How many attempts were made when the session handled retries itself. */
  tries?: number;
  /** Set when our own first-response timeout aborted the attempt before any part arrived. */
  firstResponseTimeoutMs?: number;
  /** Set when our mid-stream stall timeout aborted the attempt after output stopped arriving. */
  streamStallTimeoutMs?: number;
  /** True when the model connects via a Claude or ChatGPT subscription rather than an API key. */
  subscription?: boolean;
}

/** A model call's error, with how the call went, so the turn's error can say whether the model ever answered. */
export class ModelCallError extends Error {
  constructor(
    override readonly cause: unknown,
    readonly timing: CallTiming,
  ) {
    super(errorMessage(cause), {cause});
    this.name = 'ModelCallError';
  }
}

/** "45s", "5m", "5m 12s". */
function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);

  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
}

/** The error and its causes, outermost first. */
function causes(err: unknown): unknown[] {
  const chain: unknown[] = [];

  for (let e = err; e !== undefined && e !== null && chain.length < 6;) {
    chain.push(e);
    const next = (e as {cause?: unknown}).cause;
    if (next === e) break;
    e = next;
  }

  return chain;
}

const codeOf = (e: unknown): string | undefined => {
  const code = (e as {code?: unknown} | null)?.code;

  return typeof code === 'string' ? code : undefined;
};

/**
 * What went wrong on the network, from the codes and messages Node's fetch (undici) and sockets give. `phase` is true
 * when the reason already says whether the model had answered.
 */
function networkReason(
  chain: unknown[],
): {text: string; phase?: boolean} | undefined {
  const codes = new Set(chain.map(codeOf).filter(Boolean));
  const text = chain.map(e => errorMessage(e)).join(' ');
  const host = chain
    .map(e => (e as {hostname?: unknown} | null)?.hostname)
    .find((h): h is string => typeof h === 'string');

  const at = host ? ` (${host})` : '';

  if (codes.has('UND_ERR_HEADERS_TIMEOUT') || /headers timeout/i.test(text))
    return {
      text: 'Timed out: the model provider never started answering',
      phase: true,
    };
  if (codes.has('UND_ERR_BODY_TIMEOUT') || /body timeout/i.test(text))
    return {
      text: 'Timed out: the model provider stopped sending mid-answer',
      phase: true,
    };
  if (
    codes.has('ETIMEDOUT') &&
    (/\bread\b/i.test(text) ||
      chain.some(e => (e as {syscall?: unknown} | null)?.syscall === 'read'))
  )
    return {text: 'The connection to the model provider timed out'};
  if (
    codes.has('UND_ERR_CONNECT_TIMEOUT') ||
    codes.has('ETIMEDOUT') ||
    /connect timeout/i.test(text)
  )
    return {text: `Timed out connecting to the model provider${at}`};
  if (
    codes.has('ENOTFOUND') ||
    codes.has('EAI_AGAIN') ||
    codes.has('ECONNREFUSED') ||
    codes.has('ENETUNREACH')
  )
    return {text: `Couldn't reach the model provider${at}; check your network`};
  if (
    codes.has('UND_ERR_SOCKET') ||
    codes.has('ECONNRESET') ||
    codes.has('EPIPE') ||
    /\bterminated\b|other side closed|socket hang up/i.test(text)
  )
    return {text: 'The model provider closed the connection'};

  return undefined;
}

const TRANSIENT_STREAM_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
]);

const TIMEOUT_STREAM_CODES = new Set([
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ETIMEDOUT',
]);

/** Whether a transient stream/socket failure is specifically a timeout rather than a reset. */
export function isConnectionTimeoutError(err: unknown): boolean {
  const chain = causes(err);

  for (const e of chain) {
    const code = codeOf(e);
    if (code && TIMEOUT_STREAM_CODES.has(code)) return true;
  }

  const text = chain.map(e => errorMessage(e)).join(' ');

  return /body timeout|connect timeout|ETIMEDOUT/i.test(text);
}

const TRANSIENT_STREAM_PATTERN =
  /\bterminated\b|other side closed|socket hang up|body timeout|connect timeout|premature close|unexpected end of|stream\s+(?:was\s+)?(?:reset|closed|aborted|interrupted)/i;

/**
 * Whether an error looks like a transient connection or mid-stream drop (socket reset, premature close, body timeout,
 * etc.) rather than a permanent API error. Deliberately excludes `UND_ERR_HEADERS_TIMEOUT` so a provider that sat
 * silent until undici's headers timeout is not retried three times.
 */
export function isTransientStreamError(err: unknown): boolean {
  const chain = causes(err);
  const codes = new Set(chain.map(codeOf).filter(Boolean));
  if (codes.has('UND_ERR_HEADERS_TIMEOUT')) return false;

  for (const code of codes) {
    if (code && TRANSIENT_STREAM_CODES.has(code)) return true;
  }

  const text = chain.map(e => errorMessage(e)).join(' ');
  if (/headers timeout/i.test(text)) return false;

  return TRANSIENT_STREAM_PATTERN.test(text);
}

/** Where the call was when it failed: "after 5m with no reply", "after 6m; the reply stopped 5m before". */
function timingText(t: CallTiming | undefined, phase = false): string {
  if (!t) return '';
  if (phase) return ` after ${duration(t.ms)}`;
  if (!t.received) return ` after ${duration(t.ms)} with no reply`;
  // A reply that broke off right away says nothing about waiting.
  if (t.quietMs < 5_000) return ` after ${duration(t.ms)}, mid-reply`;

  return ` after ${duration(t.ms)}; nothing had arrived for the last ${duration(t.quietMs)}`;
}

/** The innermost cause's message, on one line and short, when it adds to `known`. */
function rootDetail(chain: unknown[], known: string): string {
  const last = chain.at(-1);
  const code = codeOf(last);
  const text = errorMessage(last).replace(/\s+/g, ' ').trim().slice(0, 200);
  const detail = code && !text.includes(code) ? `${text} [${code}]` : text;

  return detail && !known.includes(text) ? detail : '';
}

/** The provider's own message from an error response, when the body carries one. */
function providerMessage(err: APICallError): string {
  const data = err.data as
    | {error?: {message?: unknown}; message?: unknown}
    | undefined;

  const fromData = data?.error?.message ?? data?.message;

  if (typeof fromData === 'string' && fromData.trim()) return fromData.trim();

  return err.message;
}

/**
 * What a failed turn shows. The AI SDK's own messages are about its internals ("Failed to process successful response"
 * means the provider answered 200 but the stream broke or couldn't be parsed), so model call errors get a plain reason,
 * how long the call ran and whether the model had answered, and the underlying cause, kept short.
 */
export function turnErrorMessage(err: unknown): string {
  let timing: CallTiming | undefined;

  if (err instanceof ModelCallError) {
    timing = err.timing;
    err = err.cause;
  }

  // After retries the SDK wraps the last attempt's error.
  const retries = RetryError.isInstance(err)
    ? err.errors.length
    : (timing?.tries ?? 0);

  if (RetryError.isInstance(err)) err = err.lastError;

  const policy = safetyPolicyError(err);
  if (policy) return policy.message;

  if (timing?.firstResponseTimeoutMs !== undefined) {
    const tries = retries > 1 ? ` (tried ${retries} times)` : '';

    return `The model provider did not respond within ${duration(timing.firstResponseTimeoutMs)}${tries}. The model may be overloaded - try again or switch models.`;
  }

  if (timing?.streamStallTimeoutMs !== undefined) {
    const tries = retries > 1 ? ` (tried ${retries} times)` : '';

    return `The model provider stopped sending mid-reply for ${duration(timing.streamStallTimeoutMs)}${tries}. Try again or switch models.`;
  }

  const chain = causes(err);
  const network = networkReason(chain);
  const when = timingText(timing, network?.phase);
  const tries = retries > 1 ? ` (tried ${retries} times)` : '';
  const sentence = (text: string, detail = '') =>
    `${text}${when}${tries}.${detail ? ` ${detail}` : ''}`;

  if (network) {
    const reason = sentence(network.text);
    const detail = rootDetail(chain, reason);

    return detail ? `${reason} (${detail})` : reason;
  }

  if (!APICallError.isInstance(err)) {
    // A plain error from the model call (a stream that broke, say) still gets its timing.
    return timing
      ? sentence('The model call failed', errorMessage(err))
      : errorMessage(err);
  }

  const status = err.statusCode;

  if (status === undefined || status < 300) {
    const reason = sentence(
      'The connection to the model provider dropped mid-response',
    );

    const detail = rootDetail(chain.slice(1), reason);

    return detail ? `${reason} (${detail})` : reason;
  }

  return statusMessage(
    status,
    providerMessage(err),
    sentence,
    timing?.subscription,
  );
}

/** What an error response from the provider means, by its status. */
function statusMessage(
  status: number,
  said: string,
  sentence: (text: string, detail?: string) => string,
  subscription = false,
): string {
  if (status === 401 || status === 403) {
    return subscription
      ? `Your subscription session wasn't accepted (${status}). Reconnect your subscription in Settings → Models.`
      : `The provider rejected the API key (${status}). Check it in Settings.`;
  }

  if (status === 402 || status === 429)
    return `The provider is rate-limiting or out of credits (${status}): ${said}`;
  if (status === 408 || status === 504 || status === 522 || status === 524)
    return sentence(`The model provider timed out (${status})`, said);
  if (status === 413 || OVERFLOW.test(said) || /context|too long/i.test(said))
    return `The request was too large for the model (${status}): ${said}`;
  if (status >= 500)
    return sentence(
      `The provider had an error (${status})`,
      `${said}${/[.!?]$/.test(said) ? '' : '.'} Try again in a moment.`,
    );

  return `The provider refused the request (${status}): ${said}`;
}
