import {
  decodeHostError,
  GIT_FAILED,
  type HostErrorInfo,
  hostErrorInfo,
} from '@n8n-werk/protocol/host-api/errors';

const unwrap = (err: unknown): string => {
  const msg = err instanceof Error ? err.message : String(err);

  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
};

/** The message from a failed `window.n8nWerk` call, without Electron's "Error invoking remote method" wrapper. */
export function ipcErrorMessage(err: unknown): string {
  return decodeHostError(unwrap(err)).message;
}

/**
 * The message from a failed `window.n8nWerk` call, with the code and detail the host gave it, if any: from the
 * error itself (a remote host's HTTP transport rebuilds it), or from the trailer Electron IPC carries it in.
 */
export function ipcError(err: unknown): {
  message: string;
  info?: HostErrorInfo;
} {
  const decoded = decodeHostError(unwrap(err));
  const info = hostErrorInfo(err) ?? decoded.info;

  return info ? {message: decoded.message, info} : decoded;
}

/** Whether git itself failed. Anything else is the host refusing, e.g. as a thread is working there: only to be shown. */
export const isGitFailure = (err: unknown): boolean =>
  ipcError(err).info?.code === GIT_FAILED;
