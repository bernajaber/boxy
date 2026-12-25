/**
 * The local server: the host, run in an Electron utility process instead of in main, when the `server` feature flag is
 * on. Main starts it (`src/main/server-process.ts`) and sends `start`; windows get a port each and call the host over
 * it directly. What needs Electron (dialogs, notifications, `nativeImage`, the built-in browser, hidden windows) is
 * asked of main over this process's own channel.
 *
 * Nothing here imports Electron: utility processes only have Node, and `packages/host` never needs more.
 */
import {appendFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {inspect} from 'node:util';

import {
  bootHost,
  type BrowserControl,
  type DesktopShell,
  type Host,
  hostId,
  hostTelemetry,
  type HostSocket,
  type ImageCodec,
  type PageInspector,
  type Place,
  plainCipher,
  type PortClient,
  serveHostSocket,
  servePort,
} from '@n8n-werk/host/desktop';
import {
  isRpcMessage,
  RpcPeer,
  type RpcPort,
} from '@n8n-werk/protocol/host-api/port-rpc';
import {localSandboxes} from '@n8n-werk/sandbox';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import {
  CLIENT_MESSAGE,
  type MainBridgeCall,
  type ServerCall,
  type ServerPush,
  type ServerStart,
} from '../shared/bridge';

const parent = process.parentPort;
let host: Host | undefined;
/** Where a `loop` started meanwhile reaches this host. */
let socket: HostSocket | undefined;
declare const __RELEASE_BUILD__: boolean | undefined;

let telemetry: TelemetryClient | undefined;
let focused = false;
const clients = new Set<PortClient>();

const main = new RpcPeer(
  {post: message => parent.postMessage(message)},
  (name, args) => answer(name as ServerCall, args),
  (name, payload) => onPush(name, payload),
);

function ask<T>(name: MainBridgeCall, ...args: unknown[]): Promise<T> {
  return main.call(name, args) as Promise<T>;
}

function tell(name: ServerPush, payload?: unknown): void {
  main.push(name, payload);
}

/** Bytes come back from main as a plain Uint8Array; the host works with Buffers. */
function buffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const images: ImageCodec = {
  downscale: async (bytes, mediaType, fit) => {
    const small = await ask<{
      bytes: Uint8Array;
      mediaType: 'image/png' | 'image/jpeg';
    }>('downscale', bytes, mediaType, fit);

    return {bytes: buffer(small.bytes), mediaType: small.mediaType};
  },
  dataUrl: (file, edge) => ask<string | null>('dataUrl', file, edge),
};

function browserFor(threadId: string): BrowserControl {
  const call = <T>(method: keyof BrowserControl, ...args: unknown[]) =>
    ask<T>('browser', threadId, method, args);

  return {
    open: url => call('open', url),
    read: selector => call('read', selector),
    click: target => call('click', target),
    type: (target, text, submit) => call('type', target, text, submit),
    go: where => call('go', where),
    waitFor: (selector, timeoutMs) => call('waitFor', selector, timeoutMs),
    evaluate: (script, frame) =>
      frame === undefined
        ? call('evaluate', script)
        : call('evaluate', script, frame),
    frames: () => call('frames'),
    screenshot: async () => {
      const png = await call<Uint8Array | null>('screenshot');

      return png ? buffer(png) : null;
    },
  };
}

const inspectPage: PageInspector = opts => ask('inspectPage', opts);

const desktop: DesktopShell = {
  openPath: path => ask('openPath', path),
  trashItem: path => ask('trashItem', path),
  showItemInFolder: path => tell('showItemInFolder', path),
  openExternal: url => ask('openExternal', url),
  pickFolders: defaultPath => ask('pickFolders', defaultPath),
  pickSaveFile: (defaultPath, filter, title) =>
    ask('pickSaveFile', defaultPath, filter, title),
  pickOpenFile: filter => ask('pickOpenFile', filter),
  takeDevHubImport: () => ask('takeDevHubImport'),
  notify: note => tell('notify', note),
  agentsWorking: working => tell('agentsWorking', working),
  openInBrowser: path => ask('openInBrowser', path),
  inspectPage,
  browser: {forThread: browserFor},
};

let starting = false;

async function start(config: ServerStart): Promise<void> {
  if (host || starting) return;
  starting = true;
  focused = config.focused;

  const isReleaseBuild =
    typeof __RELEASE_BUILD__ === 'boolean' ? __RELEASE_BUILD__ : false;

  telemetry = hostTelemetry({
    runtime: 'desktop-server',
    isProduction: Boolean(config.isPackaged) && isReleaseBuild,
    isPackaged: Boolean(config.isPackaged),
    appVersion: config.app?.version,
    dataDir: config.dataDir,
  });

  const installId = hostId(config.dataDir);
  telemetry.setDefaultDistinctId(installId);
  telemetry.setSuperProperties({install_id: installId});

  // Use uncaughtExceptionMonitor so Node preserves default fatal crash behavior.
  process.on('uncaughtExceptionMonitor', err => {
    telemetry?.captureError(err, {
      error_source: 'utility_server',
      handled: false,
    });
  });

  process.on('unhandledRejection', err => {
    telemetry?.captureError(err, {
      error_source: 'utility_server',
      handled: false,
    });
  });

  if (config.account?.id) {
    telemetry.identify(config.account.id);
  }

  const built = await bootHost({
    // The server keeps its data in the database. Coming from files (the flag was off last launch), they're copied in
    // first and left in place, so turning the flag off again finds them.
    storage: 'database',
    // The main process took the data folder's lock before it started this server.
    ownsDataDir: true,
    ...(config.remoteStorage && {
      account: {
        ...config.remoteStorage,
        onUnauthorized: () => tell('accountUnauthorized'),
      },
    }),
    path: {shellPathCache: config.shellPathCache},
    env: {
      dataDir: config.dataDir,
      homeDir: config.homeDir,
      mcpEvents: true,
      ...(config.legacyDataDirs && {legacyDataDirs: config.legacyDataDirs}),
      cipher: plainCipher,
      images,
      sandboxes: localSandboxes(
        process.platform === 'linux' ? 'bubblewrap' : 'auto',
      ),
      telemetry,
      desktop,
      app: config.app,
      appSkillsDir: config.appSkillsDir,
      watchThread: config.watchThread,
      featureFlags: config.featureFlags,
    },
    // Connect MCP servers ahead of the first message, once the window has had its first calls answered.
    startMcpAfterMs: 1_000,
  });

  // Terminal tabs live in main with their shells; the host only ever tells it to close some.
  built.context.places = {
    closePlace: (place: Place) => tell('closePlace', place),
    closeProject: (projectId: string) => tell('closeProject', projectId),
  };

  built.context.windowFocus(focused);
  host = built;
  socket = await serveHostSocket(config.dataDir, built).catch(
    (err: unknown) => {
      console.error('[server] could not serve host.sock:', err);

      return undefined;
    },
  );

  // Keep Electron main's telemetry client aligned with the user's Privacy setting.
  tell('telemetryEnabled', built.context.settings.telemetryEnabled);
  built.events.subscribe(name => {
    if (name === 'settingsChanged') {
      tell('telemetryEnabled', built.context.settings.telemetryEnabled);
    }
  });

  tell('ready');
}

function writeStartupErrorLog(dataDir: string | undefined, err: unknown): void {
  if (!dataDir) return;

  try {
    mkdirSync(dataDir, {recursive: true});
    const detail =
      err instanceof Error ? (err.stack ?? err.message) : inspect(err);

    const cause =
      err instanceof Error && err.cause !== undefined
        ? `\nCaused by: ${err.cause instanceof Error ? (err.cause.stack ?? err.cause.message) : inspect(err.cause)}`
        : '';

    appendFileSync(
      join(dataDir, 'server-error.log'),
      `[${new Date().toISOString()}] [server] could not start: ${detail}${cause}\n\n`,
    );
  } catch {
    // Best-effort diagnostics only; never block reporting startError to main.
  }
}

function onPush(name: string, payload: unknown): void {
  if (name === 'start') {
    const config = payload as ServerStart;
    start(config).catch((err: unknown) => {
      // Main restarts the server after a while; report the error first so the window can show it if retries keep failing.
      console.error('[server] could not start:', err);
      writeStartupErrorLog(config?.dataDir, err);
      telemetry?.captureError(err, {error_source: 'startup', handled: false});
      void telemetry?.shutdown().catch(() => {});
      let message = 'The local server failed to start.';

      if (err instanceof Error && err.message) {
        message = err.message;
      } else if (err != null && String(err).trim()) {
        message = String(err);
      }

      tell('startError', message);
      setImmediate(() => process.exit(1));
    });
  } else if (name === 'resume') host?.context.resume();
  else if (name === 'windowFocus') {
    focused = payload as boolean;
    host?.context.windowFocus(focused);
  } else if (name === 'notificationClicked')
    host?.context.notificationClicked(payload as string);
}

async function answer(name: ServerCall, args: unknown[]): Promise<unknown> {
  if (!host) throw new Error('The server has not started yet.');

  switch (name) {
    case 'placeFolders':
      return host.context.placeFolders(args[0] as Place);
    case 'runningJobs':
      return host.context.threads.runningJobs();
    case 'projectCount':
      return host.context.projectCount();
    case 'dispose':
      for (const client of clients) client.close();
      clients.clear();
      await socket?.close();
      socket = undefined;
      await host.dispose(args[0] as number | undefined);
      await telemetry?.shutdown().catch(() => {});

      return null;
    default:
      throw new Error(`Unknown call: ${String(name)}.`);
  }
}

/** A window's port: its calls go to the host, and the host's pushes come back on it. */
function connect(port: Electron.MessagePortMain): void {
  const built = host;

  if (!built) {
    port.close();

    return;
  }

  const wire: RpcPort = {post: message => port.postMessage(message)};
  const client = servePort(
    wire,
    built.dispatcher(() => ({}) as never),
    built.events,
    () => built.context.store.activeThreadId,
  );

  clients.add(client);
  port.on('message', e => client.receive(e.data));
  port.on('close', () => {
    client.close();
    clients.delete(client);
  });

  port.start();
}

parent.on('message', e => {
  const data = e.data as unknown;

  if ((data as {t?: unknown} | null)?.t === CLIENT_MESSAGE) {
    const [port] = e.ports;
    if (port) connect(port);

    return;
  }

  if (isRpcMessage(data)) main.receive(data);
});
