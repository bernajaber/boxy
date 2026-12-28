import {API_ROUTES} from '../constants/index.ts';
import {type HostErrorInfo, rebuildHostError} from './errors.ts';
import {
  API_VERSION_HEADER,
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
  OUTDATED_CLIENT_MESSAGE,
  refuseHostVersion,
} from './wire.ts';

/** Longest wait between attempts to reopen the event stream. */
export const SSE_MAX_RETRY_MS = 15_000;

/** If the event stream sends zero bytes for this long (server pings every 25s), assume a half-open socket and reconnect. */
export const SSE_STALL_MS = 60_000;

export interface HttpHostEndpoint {
  /** Base URL (e.g. `https://host.example.com`), or empty string for same-origin browser requests. */
  base: string;
  /** Optional bearer token for `/api/call` and `/api/events`; omit in browsers using the HttpOnly session cookie. */
  token?: string;
  /** Custom fetch implementation (defaults to global `fetch`). */
  fetch?: typeof globalThis.fetch;
}

export interface HttpHostTransportOptions extends HttpHostEndpoint {
  /** The host no longer knows the token (revoked or reset). */
  onUnauthorized?: () => void;
  /** The host no longer serves this version of the app (HTTP 426). */
  onOutdated?: (message: string) => void;
  /** The event stream reconnected after a drop, so callers can resync any active state. */
  onReconnect?: () => void;
  /** Called when the event stream disconnects before retrying. */
  onDisconnect?: (err: unknown) => void;
  /**
   * When true, a 401 on `call()` invokes `onUnauthorized()` and returns a never-settling promise instead of throwing
   * (useful in browser UI where `onUnauthorized` immediately switches to the sign-in screen).
   */
  hangOnUnauthorized?: boolean;
  /** Override SSE stall timeout (ms) for tests. */
  stallMs?: number;
  /** Override initial SSE retry delay (ms) for tests. */
  initialRetryMs?: number;
  /** Override max SSE retry delay (ms) for tests. */
  maxRetryMs?: number;
}

export interface RemoteCallOptions {
  signal?: AbortSignal;
  onUnauthorized?: () => void;
  onOutdated?: (message: string) => void;
  hangOnUnauthorized?: boolean;
}

interface CallEnvelope {
  ok?: boolean;
  value?: unknown;
  error?: string;
  errorInfo?: HostErrorInfo;
}

function authHeaders(token?: string): Record<string, string> {
  return {
    ...(token ? {authorization: `Bearer ${token}`} : {}),
    [API_VERSION_HEADER]: String(HOST_API_VERSION),
  };
}

/** Trims trailing `undefined` arguments so JSON doesn't turn absent optional params into `null`. */
function trimTrailingUndefined(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;

  return args.slice(0, end);
}

/**
 * Makes a single typed RPC call against a remote host's `POST /api/call` endpoint, handling wire encoding,
 * `{ok, value, error}` unwrapping, 401 unauthorized, and 426 outdated-client responses.
 */
export async function callRemoteHost<T = unknown>(
  endpoint: HttpHostEndpoint,
  name: string,
  args: unknown[] = [],
  options: RemoteCallOptions = {},
): Promise<T> {
  const fetchFn = endpoint.fetch ?? globalThis.fetch;
  const sent = trimTrailingUndefined(args);

  const res = await fetchFn(`${endpoint.base}${API_ROUTES.call}`, {
    method: 'POST',
    ...(endpoint.token ? {} : {credentials: 'same-origin' as const}),
    headers: {
      ...authHeaders(endpoint.token),
      'content-type': 'application/json',
    },
    body: JSON.stringify({name, args: encodeWire(sent)}),
    signal: options.signal,
  });

  if (res.status === 401) {
    options.onUnauthorized?.();

    if (options.hangOnUnauthorized) {
      return new Promise<T>(() => {});
    }

    throw new Error('Account session expired. Please sign in again.');
  }

  if (res.status === 426) {
    void res.body?.cancel();
    options.onOutdated?.(OUTDATED_CLIENT_MESSAGE);
    throw new Error(OUTDATED_CLIENT_MESSAGE);
  }

  const hostOutdated = refuseHostVersion(
    res.headers?.get?.(API_VERSION_HEADER),
  );

  if (hostOutdated) {
    void res.body?.cancel();
    options.onOutdated?.(hostOutdated);
    throw new Error(hostOutdated);
  }

  const body = (await res.json().catch(() => ({}))) as CallEnvelope;

  if (!res.ok) {
    throw new Error(body.error || `Remote host error (${res.status}).`);
  }

  if (body.ok === false) {
    throw rebuildHostError(body.error ?? 'The call failed.', body.errorInfo);
  }

  // Support envelopes with `ok: true`; if a server omits `ok` on 200, treat `value` as the payload.
  const raw = 'value' in body ? body.value : undefined;

  return (decodeWire(raw) ?? undefined) as T;
}

/**
 * Shared HTTP + SSE transport for talking to a remote Boxy host (`/api/call` + `/api/events`).
 * Used by both Electron main (`RemoteAccountBridge`) and the web renderer (`remoteHost`) so version checks,
 * wire encoding, stall detection, reconnect resync, and SSE parsing never drift apart.
 */
export class HttpHostTransport {
  private sseAbort: AbortController | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly opts: HttpHostTransportOptions) {}

  call<T = unknown>(
    name: string,
    args: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    return callRemoteHost<T>(this.opts, name, args, {
      signal,
      onUnauthorized: this.opts.onUnauthorized,
      onOutdated: this.opts.onOutdated,
      hangOnUnauthorized: this.opts.hangOnUnauthorized,
    });
  }

  /** Opens `/api/events` and delivers decoded pushes to `onPush`, reconnecting with backoff on drop or stall. */
  startEvents(onPush: (name: string, payload: unknown) => void): void {
    this.stopped = false;
    void this.runEventLoop(onPush);
  }

  stop(): void {
    this.stopped = true;

    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }

    this.sseAbort?.abort();
    this.sseAbort = undefined;
  }

  private async runEventLoop(
    onPush: (name: string, payload: unknown) => void,
  ): Promise<void> {
    const fetchFn = this.opts.fetch ?? globalThis.fetch;
    const stallMs = this.opts.stallMs ?? SSE_STALL_MS;
    const maxRetryMs = this.opts.maxRetryMs ?? SSE_MAX_RETRY_MS;
    let retry = this.opts.initialRetryMs ?? 500;
    let wasConnected = false;

    while (!this.stopped) {
      const ac = new AbortController();
      this.sseAbort = ac;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        const res = await fetchFn(`${this.opts.base}${API_ROUTES.events}`, {
          ...(this.opts.token ? {} : {credentials: 'same-origin' as const}),
          headers: authHeaders(this.opts.token),
          signal: ac.signal,
        });

        if (res.status === 401) {
          this.opts.onUnauthorized?.();

          return;
        }

        if (res.status === 426) {
          void res.body?.cancel();
          this.opts.onOutdated?.(OUTDATED_CLIENT_MESSAGE);

          return;
        }

        const hostOutdated = refuseHostVersion(
          res.headers?.get?.(API_VERSION_HEADER),
        );

        if (hostOutdated) {
          void res.body?.cancel();
          this.opts.onOutdated?.(hostOutdated);

          return;
        }

        if (!res.ok || !res.body) {
          throw new Error(`SSE status ${res.status}`);
        }

        retry = this.opts.initialRetryMs ?? 500;

        if (wasConnected) {
          this.opts.onReconnect?.();
        }

        wasConnected = true;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let eventName = '';
        let dataLines: string[] = [];

        const flush = () => {
          if (dataLines.length === 0) {
            eventName = '';

            return;
          }

          const raw = dataLines.join('\n');
          const fallbackName = eventName || 'message';
          eventName = '';
          dataLines = [];

          try {
            const parsed = JSON.parse(raw) as {
              name?: string;
              payload?: unknown;
            };

            if (typeof parsed.name === 'string') {
              const decoded = decodeWire(parsed.payload);

              if (parsed.name === 'event' && Array.isArray(decoded)) {
                for (const event of decoded) onPush('event', event);
              } else {
                onPush(parsed.name, decoded);
              }
            } else {
              onPush(fallbackName, decodeWire(parsed));
            }
          } catch {
            // Ignore malformed keepalive / event frames.
          }
        };

        while (!this.stopped) {
          const read = reader.read();
          const stall = new Promise<never>((_, reject) => {
            stallTimer = setTimeout(() => {
              ac.abort();
              reject(new Error('SSE stream stalled'));
            }, stallMs);
          });

          const {done, value} = await Promise.race([read, stall]).finally(
            () => {
              if (stallTimer !== undefined) {
                clearTimeout(stallTimer);
                stallTimer = undefined;
              }
            },
          );

          if (done) break;
          buf += decoder.decode(value, {stream: true});

          let idx = buf.indexOf('\n');

          while (idx !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);

            if (line === '') {
              flush();
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }

            idx = buf.indexOf('\n');
          }
        }
      } catch (err) {
        if (this.stopped) return;
        this.opts.onDisconnect?.(err);
      } finally {
        if (stallTimer !== undefined) {
          clearTimeout(stallTimer);
          stallTimer = undefined;
        }
      }

      if (this.stopped) return;

      await new Promise<void>(resolve => {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          resolve();
        }, retry);
      });

      retry = Math.min(retry * 2, maxRetryMs);
    }
  }
}
