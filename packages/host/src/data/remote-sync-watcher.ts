import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
  refuseHostVersion,
} from '@n8n-werk/protocol/host-api/wire';

export type RemoteSyncScope =
  | 'all'
  | 'workspace'
  | 'documents'
  | {threadId: string};

export interface RemoteSyncWatcherOptions {
  /** Base URL of the cloud account server (e.g. `https://app.n8nloop.com`). */
  serverUrl: string;
  /** Bearer session token for the signed-in account. */
  token: string;
  /** Called (debounced) when the cloud server pushes a change from another device or cloud turn. */
  onChange: (scope: RemoteSyncScope) => void;
  /** Called if the cloud server rejects the session with HTTP 401. */
  onUnauthorized?: () => void;
  /** Called if the cloud server rejects the client with HTTP 426 or an incompatible API version. */
  onVersionMismatch?: (message: string) => void;
  /** Client origin id (matching `RemoteStorage.origin`); frames from this origin are ignored. */
  origin?: string;
  /** Debounce window (ms) for coalescing bursty SSE pushes (default: 200). */
  debounceMs?: number;
  /** Initial reconnect delay (ms) after a dropped stream (default: 1000). */
  reconnectDelayMs?: number;
  /** Max reconnect delay (ms) (default: 30000). */
  maxReconnectDelayMs?: number;
  /** Optional custom fetch implementation for tests. */
  fetch?: typeof fetch;
}

/** Lightweight SSE endpoint for cross-device storage change notifications (no AccountHost hydration). */
export const SYNC_EVENTS_PATH = API_ROUTES.syncEvents;

function mergeScopes(
  current: RemoteSyncScope | undefined,
  next: RemoteSyncScope,
): RemoteSyncScope {
  if (!current) return next;
  if (current === 'all' || next === 'all') return 'all';
  if (current === next) return current;

  if (
    typeof current === 'object' &&
    typeof next === 'object' &&
    current.threadId === next.threadId
  ) {
    return current;
  }

  return 'all';
}

/**
 * Maintains a background Server-Sent Events subscription to the cloud server's lightweight `/api/sync/events`
 * stream (falling back to `/api/events` on older servers) so a signed-in desktop host learns about changes
 * made from web/mobile or other devices in real time without polling or pinning a full `AccountHost`.
 */
export class RemoteSyncWatcher {
  private stopped = false;
  private ac?: AbortController;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pendingScope?: RemoteSyncScope;
  private useLegacyPath = false;
  private readonly base: string;
  private readonly debounceMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: RemoteSyncWatcherOptions) {
    this.base = options.serverUrl.replace(/\/+$/, '');
    this.debounceMs = options.debounceMs ?? 200;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  start(): void {
    if (this.stopped) return;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.ac?.abort();
    this.ac = undefined;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }

    this.pendingScope = undefined;
  }

  private scheduleChange(scope: RemoteSyncScope): void {
    if (this.stopped) return;
    this.pendingScope = mergeScopes(this.pendingScope, scope);
    if (this.debounceTimer) return;

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const toDeliver = this.pendingScope ?? 'all';
      this.pendingScope = undefined;
      if (!this.stopped) this.options.onChange(toDeliver);
    }, this.debounceMs);

    this.debounceTimer.unref?.();
  }

  private handleFrame(eventName: string, dataLines: string[]): void {
    const raw = dataLines.join('\n').trim();

    if (raw) {
      try {
        const parsed = JSON.parse(raw) as {
          scope?: string;
          threadId?: string;
          origin?: string;
          name?: string;
        };

        // Suppress self-echoes from this desktop host's own writes.
        if (
          this.options.origin &&
          typeof parsed.origin === 'string' &&
          parsed.origin === this.options.origin
        ) {
          return;
        }

        // Format 1: lightweight `/api/sync/events` frame `{scope, threadId?, origin?}`
        if (parsed.scope === 'workspace') {
          this.scheduleChange('workspace');

          return;
        }

        if (parsed.scope === 'documents') {
          this.scheduleChange('documents');

          return;
        }

        if (parsed.scope === 'thread' && typeof parsed.threadId === 'string') {
          this.scheduleChange({threadId: parsed.threadId});

          return;
        }

        if (parsed.scope === 'all') {
          this.scheduleChange('all');

          return;
        }

        // Format 2: legacy `/api/events` frame `{name: 'appStateChanged' | 'workspace' | 'settings' | 'session', ...}`
        if (parsed.name === 'appStateChanged' || parsed.name === 'workspace') {
          this.scheduleChange('workspace');

          return;
        }

        if (parsed.name === 'settings') {
          this.scheduleChange('documents');

          return;
        }

        if (parsed.name === 'session') {
          this.scheduleChange('all');

          return;
        }

        // Ignore high-frequency streaming token deltas (`name === 'event'`).
        if (parsed.name) return;
      } catch {
        // Non-JSON payload; fall through to legacy `event:` header handling.
      }
    }

    // Legacy SSE `event:` header fallback.
    if (eventName === 'appStateChanged' || eventName === 'workspace') {
      this.scheduleChange('workspace');
    } else if (eventName === 'settings') {
      this.scheduleChange('documents');
    } else if (eventName === 'session' || eventName === 'sync') {
      this.scheduleChange('all');
    }
  }

  private async loop(): Promise<void> {
    let delay = this.reconnectDelayMs;
    let hadConnected = false;

    while (!this.stopped) {
      const ac = new AbortController();
      this.ac = ac;

      try {
        const path = this.useLegacyPath ? API_ROUTES.events : SYNC_EVENTS_PATH;
        const res = await this.fetchImpl(`${this.base}${path}`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${this.options.token}`,
            accept: 'text/event-stream',
            [API_VERSION_HEADER]: String(HOST_API_VERSION),
            ...(this.options.origin && {'x-loop-origin': this.options.origin}),
          },
          signal: ac.signal,
        });

        if (res.status === 401) {
          void res.body?.cancel();
          ac.abort();
          this.stopped = true;
          this.options.onUnauthorized?.();

          return;
        }

        const versionError = refuseHostVersion(
          res.headers?.get?.(API_VERSION_HEADER),
        );

        if (res.status === 426 || versionError) {
          let message = versionError ?? undefined;

          if (!message) {
            const payload = (await res.json().catch(() => null)) as {
              error?: unknown;
            } | null;

            message =
              typeof payload?.error === 'string' && payload.error.trim()
                ? payload.error
                : 'Client or server version mismatch (HTTP 426). Update Boxy to continue syncing.';
          } else {
            void res.body?.cancel();
          }

          ac.abort();
          this.stopped = true;
          this.options.onVersionMismatch?.(message);

          return;
        }

        // Fall back seamlessly to `/api/events` when connected to an older cloud server.
        if (res.status === 404 && !this.useLegacyPath) {
          this.useLegacyPath = true;
          continue;
        }

        if (!res.ok || !res.body) {
          throw new Error(`SSE connect failed (${res.status})`);
        }

        // Connected cleanly: reset backoff and trigger a catch-up sync if we reconnected after a drop.
        if (hadConnected) this.scheduleChange('all');
        hadConnected = true;
        delay = this.reconnectDelayMs;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let currentEvent = '';
        let dataLines: string[] = [];

        try {
          while (!this.stopped) {
            const {done, value} = await reader.read();
            if (done) break;

            buf += decoder.decode(value, {stream: true});
            let nl = buf.indexOf('\n');

            while (nl !== -1) {
              const line = buf.slice(0, nl).replace(/\r$/, '');
              buf = buf.slice(nl + 1);

              if (line.startsWith('event:')) {
                currentEvent = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              } else if (line === '') {
                if (currentEvent || dataLines.length > 0) {
                  this.handleFrame(currentEvent, dataLines);
                }

                currentEvent = '';
                dataLines = [];
              }

              nl = buf.indexOf('\n');
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        // Reconnect with exponential backoff below unless stopped.
      } finally {
        if (this.ac === ac) this.ac = undefined;
      }

      if (this.stopped) return;

      await new Promise<void>(resolve => {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          resolve();
        }, delay);

        this.reconnectTimer.unref?.();
      });

      delay = Math.min(delay * 2, this.maxReconnectDelayMs);
    }
  }
}
