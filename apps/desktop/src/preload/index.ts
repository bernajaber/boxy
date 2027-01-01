import {
  type AppStateUpdate,
  appStateClient,
} from '@n8n-werk/protocol/host-api/app-state-delta';
import {hostTerminalCall} from '@n8n-werk/protocol/host-api/capabilities';
import {
  encodeHostError,
  hostErrorInfo,
} from '@n8n-werk/protocol/host-api/errors';
import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';
import {
  invokeChannels,
  pushChannels,
} from '@n8n-werk/protocol/host-api/ipc-channels';
import {RpcPeer} from '@n8n-werk/protocol/host-api/port-rpc';
import {
  contextBridge,
  type IpcRendererEvent,
  ipcRenderer,
  webUtils,
} from 'electron';

import {
  DISTRIBUTION_ARG_PREFIX,
  HOST_PORT_CHANNEL,
  HOST_PORT_REQUEST,
  INTERVIEW_ENABLED_ARG,
  MAIN_CALLS,
  MOVING_DATA_ARG,
  OS_DISTRO_ARG_PREFIX,
  OS_VERSION_ARG_PREFIX,
  PACKAGED_ARG,
  SERVER_ARG,
  TELEMETRY_DISABLED_ARG,
} from '../shared/main-calls';

function readArgValue(prefix: string): string | undefined {
  const match = process.argv.find(arg => arg.startsWith(prefix));

  return match ? match.slice(prefix.length) || undefined : undefined;
}

const api: Record<string, unknown> = {
  platform: process.platform,
  osVersion: readArgValue(OS_VERSION_ARG_PREFIX),
  osDistro: readArgValue(OS_DISTRO_ARG_PREFIX),
  distribution: readArgValue(DISTRIBUTION_ARG_PREFIX),
  // The desktop app's host runs on the user's machine: in main, or in the local server main started.
  capabilities: {local: true},
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  movingData: process.argv.includes(MOVING_DATA_ARG),
  isPackaged: process.argv.includes(PACKAGED_ARG),
  telemetryDisabled: process.argv.includes(TELEMETRY_DISABLED_ARG),
  interviewEnabled: process.argv.includes(INTERVIEW_ENABLED_ARG),
};

type Listener = (payload: unknown) => void;

/**
 * Hands a push to its listeners; session events come batched into arrays (packages/host/src/event-batcher.ts), and the
 * workspace as changes, which listeners get applied (packages/protocol/src/host-api/app-state-delta.ts).
 */
function deliver(name: string, payload: unknown, listener: Listener): void {
  if (name === 'appStateChanged')
    void appState.received(payload as AppStateUpdate).then(listener);
  else if (name === 'event' && Array.isArray(payload))
    for (const p of payload) listener(p);
  else listener(payload);
}

/**
 * With the local server on, the host runs in its own process and this page talks to it over a port main hands over;
 * only main's own calls (terminals, the browser, find, dev data, updates) still go through main.
 */
const server = process.argv.includes(SERVER_ARG);
const mainCalls = new Set<string>(MAIN_CALLS);
const serverListeners = new Map<string, Set<Listener>>();
/** Longest a renderer waits for its initial host port before surfacing a startup error. */
const CONNECT_TIMEOUT_MS = process.argv.includes(MOVING_DATA_ARG)
  ? 60_000
  : 20_000;

interface PendingConnection {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let peer: RpcPeer | undefined;
let connectError: Error | undefined;
let whenConnected: PendingConnection[] = [];

if (server) {
  ipcRenderer.on(
    HOST_PORT_CHANNEL,
    (e: IpcRendererEvent, payload?: unknown) => {
      const [port] = e.ports;

      if (!port) {
        const message =
          payload &&
          typeof payload === 'object' &&
          'error' in payload &&
          typeof (payload as {error?: unknown}).error === 'string'
            ? (payload as {error: string}).error
            : 'The local server failed to start.';

        const err = new Error(message);
        connectError = err;
        const waiting = whenConnected;
        whenConnected = [];

        for (const w of waiting) {
          clearTimeout(w.timer);
          w.reject(err);
        }

        return;
      }

      // A new port means the server was replaced; calls still waiting on the old one fail rather than hang.
      peer?.close();
      connectError = undefined;
      const next = new RpcPeer(
        {post: message => port.postMessage(message)},
        undefined,
        (name, pushPayload) => {
          for (const listener of Array.from(serverListeners.get(name) ?? [])) {
            try {
              deliver(name, pushPayload, listener);
            } catch (err) {
              console.error(err);
            }
          }

          if (name === 'appStateChanged') {
            for (const listener of Array.from(
              serverListeners.get('workspaceUpdate') ?? [],
            )) {
              try {
                listener(pushPayload);
              } catch (err) {
                console.error(err);
              }
            }
          }

          if (name === 'event') {
            for (const listener of Array.from(
              serverListeners.get('eventBatch') ?? [],
            )) {
              try {
                listener(pushPayload);
              } catch (err) {
                console.error(err);
              }
            }
          }
        },
      );

      port.onmessage = message => next.receive(message.data);
      // The server's process ended: main reloads the page once there's another.
      port.addEventListener('close', () => next.close());
      peer = next;
      const waiting = whenConnected;
      whenConnected = [];

      for (const w of waiting) {
        clearTimeout(w.timer);
        w.resolve();
      }
    },
  );

  ipcRenderer.send(HOST_PORT_REQUEST);
}

/** The context bridge hands the page only an error's message, so a host error's code rides along on it. */
function bridgeError(err: unknown): never {
  const info = hostErrorInfo(err);
  if (!info) throw err;
  throw new Error(encodeHostError((err as Error).message, info));
}

function callServer(name: string, args: unknown[]): Promise<unknown> {
  return callServerRaw(name, args).catch(bridgeError);
}

function callServerRaw(name: string, args: unknown[]): Promise<unknown> {
  if (peer) return peer.call(name, args);
  if (connectError) return Promise.reject(connectError);

  // Calls made before the port arrives wait for it, in order, with a timeout so startup never hangs forever.
  return new Promise<void>((resolve, reject) => {
    const entry: PendingConnection = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const idx = whenConnected.indexOf(entry);
        if (idx >= 0) whenConnected.splice(idx, 1);
        reject(new Error('Timed out waiting for the local server to start.'));
      }, CONNECT_TIMEOUT_MS),
    };

    whenConnected.push(entry);
  }).then(() => (peer as RpcPeer).call(name, args));
}

for (const [name, channel] of Object.entries(invokeChannels)) {
  api[name] = !server
    ? (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)
    : !mainCalls.has(name)
      ? (...args: unknown[]) => callServer(name, args)
      : // This computer's terminals are main's; a cloud machine's are the server's.
        (...args: unknown[]) =>
          hostTerminalCall(name, args)
            ? callServer(name, args)
            : ipcRenderer.invoke(channel, ...args);
}

const appState = appStateClient(cursor =>
  (api.getAppStateChanges as (c: unknown) => Promise<never>)(cursor),
);

api.getAppState = () => appState.get();

// Forward raw AppStateUpdate deltas across contextBridge so the renderer can apply them in its own V8 world
// without structured-cloning the full Workspace on every push.
api.onAppStateUpdate = (listener: Listener) => {
  const channel = pushChannels.appStateChanged;
  const handler = (_e: IpcRendererEvent, payload: unknown) => listener(payload);
  ipcRenderer.on(channel, handler);
  let fromServer = serverListeners.get('workspaceUpdate');
  if (!fromServer)
    serverListeners.set('workspaceUpdate', (fromServer = new Set()));
  fromServer.add(listener);

  return () => {
    ipcRenderer.removeListener(channel, handler);
    serverListeners.get('workspaceUpdate')?.delete(listener);
  };
};

// Forward raw CoreEvent[] batches across contextBridge once per 16ms frame so the renderer fans out in its own V8
// world instead of crossing contextBridge N * listeners times.
api.onEventBatch = (listener: Listener) => {
  const channel = pushChannels.event;
  const handler = (_e: IpcRendererEvent, payload: unknown) => listener(payload);
  ipcRenderer.on(channel, handler);
  let fromServer = serverListeners.get('eventBatch');
  if (!fromServer) serverListeners.set('eventBatch', (fromServer = new Set()));
  fromServer.add(listener);

  return () => {
    ipcRenderer.removeListener(channel, handler);
    serverListeners.get('eventBatch')?.delete(listener);
  };
};

for (const [name, channel] of Object.entries(pushChannels)) {
  api[`on${name[0]!.toUpperCase()}${name.slice(1)}`] = (listener: Listener) => {
    // Main pushes what it owns (terminals, tabs, the browser, updates); with the server on, the host's come on the port.
    const handler = (_e: IpcRendererEvent, payload: unknown) =>
      deliver(name, payload, listener);

    ipcRenderer.on(channel, handler);
    let fromServer = serverListeners.get(name);
    if (!fromServer) serverListeners.set(name, (fromServer = new Set()));
    fromServer.add(listener);

    return () => {
      ipcRenderer.removeListener(channel, handler);
      serverListeners.get(name)?.delete(listener);
    };
  };
}

contextBridge.exposeInMainWorld('n8nWerk', api as N8nWerkApi);
// Legacy alias for older previews, scripts, and tests.
contextBridge.exposeInMainWorld('n8nLoop', api as N8nWerkApi);
