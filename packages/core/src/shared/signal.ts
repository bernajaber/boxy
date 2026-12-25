/**
 * A signal that aborts when the caller's does or after `ms`, whichever comes first. A caller's signal is for cancelling,
 * not a replacement for the deadline, so a background call handed one still can't hang forever.
 */
export function withTimeout(
  signal: AbortSignal | undefined,
  ms: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(ms);

  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * What `wait` settles to, or a rejection as soon as the signal aborts: for waits that don't take a signal themselves.
 * What `wait` was doing goes on, so it must not act on its own once the signal has aborted.
 */
export async function unlessAborted<T>(
  wait: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, {once: true});
  });

  try {
    if (signal.aborted) onAbort();

    const settled = await Promise.race([aborted, wait]);
    // It can abort between the two settling and this going on.
    signal.throwIfAborted();

    return settled;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
