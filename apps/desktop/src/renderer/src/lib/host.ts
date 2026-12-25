import type {CoreEvent} from '@n8n-werk/protocol';
import type {
  LocalApi,
  PortableApi,
  N8nWerkApi,
} from '@n8n-werk/protocol/host-api/ipc';
import {previewHttpUrl} from '@n8n-werk/protocol/host-api/preview';
import type {Placement, Workspace} from '@n8n-werk/protocol/host-api/types';
import {
  type WorkspaceUpdate,
  workspaceClient,
} from '@n8n-werk/protocol/host-api/workspace-delta';

interface RendererWorkspaceBridge {
  api: N8nWerkApi;
  client: ReturnType<typeof workspaceClient>;
  listeners: Set<(ws: Workspace) => void>;
  off: () => void;
}

let rendererWorkspace: RendererWorkspaceBridge | null = null;

interface RendererEventBridge {
  api: N8nWerkApi;
  listeners: Set<(event: CoreEvent) => void>;
  off: () => void;
}

let rendererEvents: RendererEventBridge | null = null;

function getRendererEvents(): RendererEventBridge | null {
  const api = bridgeApi() as
    | (N8nWerkApi & {
        onEventBatch?: (
          listener: (payload: CoreEvent | CoreEvent[]) => void,
        ) => () => void;
      })
    | undefined;

  if (!api?.onEventBatch) {
    rendererEvents?.off();
    rendererEvents = null;

    return null;
  }

  if (rendererEvents?.api === api) return rendererEvents;
  rendererEvents?.off();

  const listeners = new Set<(event: CoreEvent) => void>();

  const dispatch = (event: CoreEvent) => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch (err) {
        console.error(err);
      }
    }
  };

  const off = api.onEventBatch(payload => {
    if (Array.isArray(payload)) {
      for (const event of payload) dispatch(event);
    } else if (payload) {
      dispatch(payload);
    }
  });

  rendererEvents = {api, listeners, off};

  return rendererEvents;
}

function bridgeApi(): N8nWerkApi {
  return window.n8nWerk ?? window.n8nLoop!;
}

function getRendererWorkspace(): RendererWorkspaceBridge | null {
  const api = bridgeApi() as
    | (N8nWerkApi & {
        onWorkspaceUpdate?: (
          listener: (update: WorkspaceUpdate) => void,
        ) => () => void;
      })
    | undefined;

  if (!api?.onWorkspaceUpdate || !api.getWorkspaceChanges) {
    rendererWorkspace?.off();
    rendererWorkspace = null;

    return null;
  }

  if (rendererWorkspace?.api === api) return rendererWorkspace;
  rendererWorkspace?.off();

  const client = workspaceClient(cursor => api.getWorkspaceChanges(cursor));
  const listeners = new Set<(ws: Workspace) => void>();
  const off = api.onWorkspaceUpdate(update => {
    void client.received(update).then(ws => {
      for (const listener of Array.from(listeners)) {
        try {
          listener(ws);
        } catch (err) {
          console.error(err);
        }
      }
    });
  });

  rendererWorkspace = {api, client, listeners, off};

  return rendererWorkspace;
}

/** Puts a host in place of the desktop preload's, e.g. the web client's connection to a remote host. */
export function installHost(api: N8nWerkApi): void {
  window.n8nWerk = api;
  window.n8nLoop = api;
}

/**
 * The renderer's only way to reach the host. `host` has the calls every host serves, local or remote. `local()` has
 * the ones that need the user's own machine (native dialogs, terminals, dropped-file paths, dev tools) and returns
 * undefined when the host can't serve them, so features built on it check for it and hide themselves.
 *
 * Both read `window.n8nWerk` (falling back to `window.n8nLoop`) when called, never while modules load: previews and tests install their mock after.
 */
export const host: PortableApi = new Proxy({} as PortableApi, {
  get: (_, key) => {
    if (key === 'getWorkspace') {
      const bridge = getRendererWorkspace();
      if (bridge) return () => bridge.client.get();
    }

    if (key === 'onWorkspaceChanged') {
      const bridge = getRendererWorkspace();

      if (bridge) {
        return (listener: (ws: Workspace) => void) => {
          bridge.listeners.add(listener);

          return () => {
            bridge.listeners.delete(listener);
          };
        };
      }
    }

    if (key === 'onEvent') {
      const bridge = getRendererEvents();

      if (bridge) {
        return (listener: (event: CoreEvent) => void) => {
          bridge.listeners.add(listener);

          return () => {
            bridge.listeners.delete(listener);
          };
        };
      }
    }

    const raw = bridgeApi();
    const value = Reflect.get(raw, key);
    if (typeof value !== 'function') return value;

    // Opening a thread shows it at once, before main has switched and sent its session (see useAppState).
    if (key === 'openThread')
      return (...args: unknown[]) => {
        window.dispatchEvent(
          new CustomEvent<string>(OPEN_THREAD_EVENT, {
            detail: args[0] as string,
          }),
        );

        return Reflect.apply(value, raw, args);
      };

    // Let the app show the requested workspace page while the host saves the selection.
    if (key === 'openOverview' || key === 'openBoard')
      return (projectId: string) => {
        const request = Reflect.apply(value as PortableApi[typeof key], raw, [
          projectId,
        ]);

        window.dispatchEvent(
          new CustomEvent<ProjectPageRequest>(
            key === 'openOverview' ? OPEN_OVERVIEW_EVENT : OPEN_BOARD_EVENT,
            {detail: {projectId, request}},
          ),
        );

        return request;
      };

    if (key !== 'newThread') return value;

    // Starting a thread on the draft already open pushes no new session, so tell the app to leave its pages itself.
    return (...args: unknown[]) => {
      window.dispatchEvent(new Event(NEW_THREAD_EVENT));

      return Reflect.apply(value, raw, args);
    };
  },
});

/** Fired on every `host.newThread` call, before it reaches the host. */
export const NEW_THREAD_EVENT = 'n8n-werk:new-thread';

/** Fired on every `host.openThread` call, before it reaches the host; `detail` is the thread's id. */
export const OPEN_THREAD_EVENT = 'n8n-werk:open-thread';

/** The detail of the Overview and Board events, fired as each request starts. */
export interface ProjectPageRequest {
  projectId: string;
  request: Promise<void>;
}

export const OPEN_OVERVIEW_EVENT = 'n8n-werk:open-overview';
export const OPEN_BOARD_EVENT = 'n8n-werk:open-board';

/** Fired when a remote host's event stream reconnects after a drop, so missed events can be caught up. */
export const HOST_RECONNECTED_EVENT = 'n8n-werk:host-reconnected';

export const local = (): LocalApi | undefined => {
  const raw = bridgeApi();

  return raw.capabilities?.local ? raw : undefined;
};

/**
 * Turns a `rokura-preview://` URL into one this browser can load. The Electron app registers `rokura-preview:`
 * directly; the web client loads the same files through the cloud server's `/_preview/` route.
 */
export const previewSrc = (url: string): string =>
  local() ? url : previewHttpUrl(url);

/** The calls for terminal tabs and their shells. */
export type TerminalApi = Pick<
  PortableApi,
  | 'getTabs'
  | 'openTerminalTab'
  | 'restartTab'
  | 'renameTab'
  | 'closeTab'
  | 'adoptTabs'
  | 'terminalSnapshot'
  | 'terminalWrite'
  | 'terminalResize'
  | 'terminalClear'
  | 'onTerminalData'
  | 'onTerminalExit'
  | 'onTabsChanged'
>;

/**
 * Terminals where a checkout is: any host opens them on a project's cloud machine; only a host on the user's own
 * computer (the desktop app) opens them there. Undefined where there can be none, so the terminal is hidden.
 */
export const terminals = (placement?: Placement): TerminalApi | undefined => {
  const raw = bridgeApi();

  return placement === 'cloud' || raw.capabilities?.local ? raw : undefined;
};
