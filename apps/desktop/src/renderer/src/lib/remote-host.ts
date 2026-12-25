import {HttpHostTransport} from '@n8n-werk/protocol/host-api/http-transport';
import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';
import {
  invokeChannels,
  pushChannels,
} from '@n8n-werk/protocol/host-api/ipc-channels';
import {
  type WorkspaceChanges,
  type WorkspaceUpdate,
  workspaceClient,
} from '@n8n-werk/protocol/host-api/workspace-delta';

type Listener = (payload: unknown) => void;

export interface RemoteHostOptions {
  /** The host's address, e.g. `http://n8n-loop.tailnet:4317`; empty for the page's own origin. */
  base: string;
  /** Optional bearer token; omit in browser clients that authenticate via the HttpOnly session cookie. */
  token?: string;
  /** The host returned 401 (revoked session, or its data was reset). */
  onUnauthorized: () => void;
  /** The host no longer serves this version of the app; it has to be updated (or the page reloaded) first. */
  onOutdated?: (message: string) => void;
  /** The event stream reconnected after a drop, so callers can resync any active state. */
  onReconnect?: () => void;
  /** Whether the server disabled telemetry via process environment variables. */
  telemetryDisabled?: boolean;
}

/**
 * The host API over HTTP to a cloud host: each call is a `POST /api/call`, and pushes arrive on one server-sent event
 * stream that reopens itself when it drops. Delegates HTTP/SSE transport to the shared `HttpHostTransport`.
 */
export function remoteHost({
  base,
  token,
  onUnauthorized,
  onOutdated,
  onReconnect,
  telemetryDisabled,
}: RemoteHostOptions): N8nWerkApi {
  const listeners = new Map<string, Set<Listener>>();

  const emit = (name: string, payload: unknown) => {
    for (const listener of listeners.get(name) ?? []) {
      try {
        listener(payload);
      } catch (err) {
        console.error(`A ${name} listener failed:`, err);
      }
    }
  };

  const transport = new HttpHostTransport({
    base,
    token,
    onUnauthorized,
    onOutdated,
    hangOnUnauthorized: true,
    onDisconnect: err => {
      console.warn('Lost the connection to the host; retrying.', err);
    },
    onReconnect: () => {
      void workspace
        .get()
        .then(ws => emit('workspaceChanged', ws))
        .catch(() => {});

      void transport
        .call('getSettings', [])
        .then(s => emit('settingsChanged', s))
        .catch(() => {});

      emit('catalogChanged', undefined);
      emit('mcpChanged', undefined);
      emit('botsChanged', undefined);
      emit('todosChanged', undefined);
      emit('scratchpadChanged', {});
      onReconnect?.();
    },
  });

  const workspace = workspaceClient(
    cursor =>
      transport.call('getWorkspaceChanges', [
        cursor,
      ]) as Promise<WorkspaceChanges>,
  );

  transport.startEvents((name, value) => {
    if (name === 'workspaceChanged') {
      void workspace
        .received(value as WorkspaceUpdate)
        .then(ws => emit(name, ws))
        .catch(() => {});
    } else {
      emit(name, value);
    }
  });

  const api: Record<string, unknown> = {
    platform: 'web',
    // A cloud host isn't on this machine: no dialogs, terminals or file paths.
    capabilities: {local: false},
    pathForFile: () => '',
    ...(telemetryDisabled ? {telemetryDisabled: true} : {}),
  };

  for (const name of Object.keys(invokeChannels)) {
    api[name] = (...args: unknown[]) => transport.call(name, args);
  }

  api.getWorkspace = () => workspace.get();

  for (const name of Object.keys(pushChannels)) {
    api[`on${name[0]!.toUpperCase()}${name.slice(1)}`] = (
      listener: Listener,
    ) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);

      return () => set.delete(listener);
    };
  }

  return api as unknown as N8nWerkApi;
}
