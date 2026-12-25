/**
 * Errors that say what went wrong, not just how to word it: a stable `code` the UI can act on (show setup steps, a
 * retry), and `detail` for the raw output behind it (a CLI's stderr), kept out of the message. Every transport carries
 * both: the port and HTTP envelopes as fields, Electron IPC and the context bridge (which keep only an error's message)
 * as a trailer on the message that `decodeHostError` takes off again.
 */

export interface HostErrorInfo {
  code: string;
  detail?: string;
}

export class HostError extends Error {
  readonly code: string;
  readonly detail?: string;

  constructor(message: string, info: HostErrorInfo) {
    super(message);
    this.name = 'HostError';
    this.code = info.code;
    if (info.detail) this.detail = info.detail;
  }
}

/** The code and detail of `err`, when it carries them (a `HostError`, or one rebuilt from a transport). */
export function hostErrorInfo(err: unknown): HostErrorInfo | undefined {
  // Only ours: Node's own errors (ENOENT, ERR_…) have a `code` too, and it isn't one the UI knows.
  if (!(err instanceof HostError)) return undefined;

  return err.detail ? {code: err.code, detail: err.detail} : {code: err.code};
}

/** Git itself failed at a change, so an agent can look into it. Without it, the host refused before git ran. */
export const GIT_FAILED = 'git.failed';

const TRAILER = '\n\u2063loop-error:';

/** `message`, with `info` appended for transports that keep only the message. */
export function encodeHostError(message: string, info?: HostErrorInfo): string {
  return info ? `${message}${TRAILER}${JSON.stringify(info)}` : message;
}

/** Splits a message from `encodeHostError` back into the readable message and its info. */
export function decodeHostError(message: string): {
  message: string;
  info?: HostErrorInfo;
} {
  const at = message.lastIndexOf(TRAILER);
  if (at < 0) return {message};
  const text = message.slice(0, at);

  try {
    const parsed = JSON.parse(message.slice(at + TRAILER.length)) as {
      code?: unknown;
      detail?: unknown;
    };

    if (typeof parsed.code !== 'string') return {message: text};

    return {
      message: text,
      info:
        typeof parsed.detail === 'string'
          ? {code: parsed.code, detail: parsed.detail}
          : {code: parsed.code},
    };
  } catch {
    return {message: text};
  }
}

/** An Error for a transport to throw on: a `HostError` when the other side sent a code, else a plain one. */
export function rebuildHostError(message: string, info?: HostErrorInfo): Error {
  return info ? new HostError(message, info) : new Error(message);
}
