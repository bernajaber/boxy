import {realpathSync} from 'node:fs';

const CASE_INSENSITIVE_FS =
  process.platform === 'darwin' || process.platform === 'win32';

/** One key per file for a resolved path (resolves symlinks when present and folds case on darwin/win32). */
export function fileKey(resolved: string): string {
  let canonical = resolved;

  try {
    canonical = realpathSync.native(resolved);
  } catch {
    // File may not exist yet (e.g. write_file creating a new file); fall back to the resolved path.
  }

  return CASE_INSENSITIVE_FS ? canonical.toLowerCase() : canonical;
}

/** Settles when the last call in line for a file is done. Shared by all sessions, as threads can work in one folder. */
const lines = new Map<string, Promise<unknown>>();

/**
 * Runs `work` once every earlier call on the same file is done. An edit reads a file, changes its copy and writes it
 * back, so of two at once, one would undo the other while both report success; and a read would see a half-written file.
 * A call that is stopped before its turn does nothing.
 */
export async function withFileLock<T>(
  resolved: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const key = fileKey(resolved);
  const before = lines.get(key);
  let release!: () => void;
  const done = new Promise<void>(resolve => (release = resolve));
  // A call that gives up its place still leaves the ones behind it waiting for those ahead.
  const line = Promise.all([before, done]);
  lines.set(key, line);

  void line.then(() => {
    if (lines.get(key) === line) lines.delete(key);
  });

  try {
    await unlessAborted(before, signal);

    return await work();
  } finally {
    release();
  }
}

/** Waits for a promise that never rejects, or throws as soon as the signal aborts. */
async function unlessAborted(
  promise: Promise<unknown> | undefined,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<void>(resolve => (onAbort = resolve));
  signal.addEventListener('abort', onAbort, {once: true});
  await Promise.race([promise, aborted]);
  signal.removeEventListener('abort', onAbort);
  signal.throwIfAborted();
}
