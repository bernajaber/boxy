/**
 * When a failed model call is made again, and how long a single attempt may sit before any response starts.
 *
 * The AI SDK's own retries (3 tries, 2s and 4s apart) don't look at how long a try took and have no response timeout:
 * a provider that holds each request for minutes before answering 503 "high demand" made the user wait three times as
 * long with no feedback. Instead, each attempt has a first-response cap, only quick failures are retried (within a
 * short total window), and each retry surfaces a short reason for the UI's loading row.
 */

import {APICallError} from 'ai';

import {
  contextOverflow,
  isConnectionTimeoutError,
  isTransientStreamError,
  staleThinking,
} from './errors.ts';
import {safetyPolicyError} from './safety.ts';

/** Wait before surfacing a "Waiting for response" status event on attempt 1. */
export const SLOW_WAIT_MS = 20_000;

/** Tries of one model call, the first included. */
export const MAX_MODEL_TRIES = 3;

/**
 * Longest one attempt may wait before the first stream part arrives (headers + first chunk). Long enough for slow
 * reasoning models to start thinking, short enough that a wedged provider doesn't hold the user for 10 minutes.
 */
export const FIRST_RESPONSE_TIMEOUT_MS = 90_000;

/**
 * Longest a stream may stay silent after output has already started arriving before we abort and recover.
 * Long enough for pauses between tool-call chunks or reasoning bursts, short enough that a wedged socket recovers.
 */
export const STREAM_STALL_TIMEOUT_MS = 120_000;

/** At most one automatic retry when a stream stalls silently mid-reply, so a wedged provider doesn't loop for minutes. */
export const MAX_STALL_RETRIES = 1;

/**
 * At most one automatic retry when the provider doesn't start answering in time or a socket times out after waiting
 * past `FAST_FAILURE_MS`, so a wedged request gets a fresh connection without looping for minutes.
 */
export const MAX_TIMEOUT_RETRIES = 1;

/** A try that took longer than this to fail (before any output arrived) isn't made again. */
export const FAST_FAILURE_MS = 30_000;

/** No retry starts this long after the first try did. */
const RETRY_WINDOW_MS = 60_000;

/** Delays before the 2nd and 3rd tries when the provider didn't say how long to wait (as the AI SDK's). */
const BACKOFF_MS = [2_000, 4_000] as const;

export interface ModelRetryDecision {
  retry: boolean;
  delayMs: number;
  /** Short label for the UI loading row, e.g. "503 overloaded". */
  reason?: string;
  /** Cap shown in the UI's `attempt/maxAttempts` counter when lower than `MAX_MODEL_TRIES`. */
  maxAttempts?: number;
}

/**
 * Whether to make a failed call again. `tries` counts those made so far, `attemptMs` is how long the last one ran and
 * `elapsedMs` how long since the first one started.
 */
export function decideModelRetry(
  err: unknown,
  {
    tries,
    attemptMs,
    elapsedMs,
    received = false,
    timedOut = false,
    stalled = false,
    maxAttempts = MAX_MODEL_TRIES,
    backoffMs,
  }: {
    tries: number;
    attemptMs: number;
    elapsedMs: number;
    /** True once any non-silent stream part arrived on this or an earlier attempt of the step. */
    received?: boolean;
    /** True when our first-response timer aborted the attempt before any part arrived. */
    timedOut?: boolean;
    /** True when our mid-stream stall timer aborted the attempt. */
    stalled?: boolean;
    /** Effective attempt cap carried from an earlier bounded retry. */
    maxAttempts?: number;
    /** Optional backoff schedule override (mainly for tests). */
    backoffMs?: readonly number[];
  },
): ModelRetryDecision {
  const no: ModelRetryDecision = {retry: false, delayMs: 0};

  if (tries >= maxAttempts) return no;

  if (safetyPolicyError(err) || contextOverflow(err) || staleThinking(err)) {
    return no;
  }

  const schedule = backoffMs ?? BACKOFF_MS;
  const fallbackDelay = schedule[tries - 1] ?? schedule.at(-1) ?? 0;

  if (timedOut) {
    const cap = Math.min(maxAttempts, MAX_TIMEOUT_RETRIES + 1);
    if (tries >= cap) return no;

    return {
      retry: true,
      delayMs: fallbackDelay,
      reason: 'Response timed out',
      maxAttempts: cap,
    };
  }

  if (stalled) {
    const cap = Math.min(maxAttempts, MAX_STALL_RETRIES + 1);
    if (tries >= cap) return no;

    return {
      retry: true,
      delayMs: fallbackDelay,
      reason: 'Stream stalled',
      maxAttempts: cap,
    };
  }

  const transientStream = isTransientStreamError(err);
  const noHttpErrorStatus =
    !APICallError.isInstance(err) ||
    err.statusCode === undefined ||
    err.statusCode < 300;

  const retryable = APICallError.isInstance(err)
    ? err.isRetryable || noHttpErrorStatus || transientStream
    : transientStream;

  if (!retryable) return no;

  // Before any output arrives, keep the fast-failure and total-window caps so a provider holding requests for >30s
  // before returning 503 isn't retried three times. A dead/timed-out socket (no HTTP error status, e.g. `read ETIMEDOUT`
  // at ~70s) still gets one bounded retry on a fresh connection. Once output has started, always allow bounded recovery.
  if (!received && attemptMs > FAST_FAILURE_MS) {
    const cap = Math.min(maxAttempts, MAX_TIMEOUT_RETRIES + 1);

    if (transientStream && noHttpErrorStatus && tries < cap) {
      return {
        retry: true,
        delayMs: fallbackDelay,
        reason: shortRetryReason(err),
        maxAttempts: cap,
      };
    }

    return no;
  }

  const delayMs = APICallError.isInstance(err)
    ? retryDelay(err, fallbackDelay)
    : fallbackDelay;

  if (!received && elapsedMs + delayMs > RETRY_WINDOW_MS) return no;

  return {retry: true, delayMs, reason: shortRetryReason(err)};
}

/** Short, user-facing label for a retryable provider error, shown beside "Thinking…". */
export function shortRetryReason(err: unknown): string {
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;

    if (status === 429) return '429 rate limited';
    if (status === 503 || status === 529) return `${status} overloaded`;
    if (status === 408 || status === 504 || status === 522 || status === 524)
      return `${status} timed out`;
    if (status !== undefined && status >= 500) return `${status} server error`;
    if (status !== undefined && status < 300) return 'Connection reset';
  }

  if (isConnectionTimeoutError(err)) return 'Connection timed out';
  if (isTransientStreamError(err)) return 'Connection reset';

  return 'Connection error';
}

/** Ephemeral steering reminder appended when continuing a reply that dropped mid-stream. */
export function midStreamContinuationHint(opts: {
  hasText: boolean;
  interruptedTool: boolean;
}): string {
  if (opts.hasText && opts.interruptedTool) {
    return '<system_reminder>The connection to the model provider dropped mid-response while you were streaming a tool call. The text above was already shown to the user, and the interrupted tool call was NOT executed. Continue seamlessly without repeating the text already shown, and reissue the tool call if you still need it.</system_reminder>';
  }

  if (opts.hasText) {
    return '<system_reminder>The connection to the model provider dropped mid-response. The partial text above was already shown to the user. Continue seamlessly from where it left off without repeating what was already written. If the response was already complete, reply with nothing further.</system_reminder>';
  }

  return '<system_reminder>The connection to the model provider dropped while you were streaming a tool call, so it was NOT executed. Reissue the tool call or continue your response.</system_reminder>';
}

/** The wait the provider asked for in `retry-after-ms` or `retry-after`, when it's under a minute; else `backoff`. */
function retryDelay(err: APICallError, backoff: number): number {
  const headers = err.responseHeaders;

  if (!headers) return backoff;

  let ms: number | undefined;
  const afterMs = parseFloat(headers['retry-after-ms'] ?? '');

  if (!Number.isNaN(afterMs)) ms = afterMs;

  const after = headers['retry-after'];

  if (ms === undefined && after) {
    const seconds = parseFloat(after);

    ms = Number.isNaN(seconds)
      ? Date.parse(after) - Date.now()
      : seconds * 1000;
  }

  return ms !== undefined && !Number.isNaN(ms) && ms >= 0 && ms < 60_000
    ? Math.round(ms)
    : backoff;
}
