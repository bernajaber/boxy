import {join} from 'node:path';

import type {BrowserControl, DesktopShell, ImageCodec} from '@n8n-werk/host';
import {RpcPeer} from '@n8n-werk/protocol/host-api/port-rpc';
import {
  MessageChannelMain,
  utilityProcess,
  type UtilityProcess,
  type WebContents,
} from 'electron';

import {
  CLIENT_MESSAGE,
  type MainBridgeCall,
  type MainPush,
  type ServerCall,
  type ServerPush,
  type ServerStart,
} from '../shared/bridge';
import {HOST_PORT_CHANNEL} from '../shared/main-calls';
import {setMainTelemetryEnabled} from './telemetry';

/** Built next to main's own bundle by electron-vite (see electron.vite.config.ts). */
const SERVER_ENTRY = join(__dirname, 'server.js');

/** What main does for the server: the Electron half of `DesktopShell`, and what it hears from the server. */
export interface ServerBridge {
  shell: DesktopShell;
  images: ImageCodec;
  closePlace(place: unknown): void;
  closeWorkspace(workspaceId: string): void;
  onAccountUnauthorized?: () => void;
  onAccountSyncProgress?: (
    progress:
      | import('@n8n-werk/protocol/host-api/types').AccountSyncProgress
      | undefined,
  ) => void;
  onAccountSyncState?: (
    state: import('@n8n-werk/host/desktop').CloudSyncState,
    error?: string,
  ) => void;
}

/** Restarts after a crash wait this long, doubling each time it crashes again soon after starting. */
const RESTART_BASE_MS = 500;
const RESTART_MAX_MS = 15_000;
/** A server that ran this long before crashing counts as healthy: the next restart waits the base time again. */
const HEALTHY_MS = 60_000;
/** The window is told the server can't start once it quit this many times in a row without becoming ready again. */
const START_FAILURE_NOTIFY_COUNT = 2;

/** Bytes cross as a plain Uint8Array; Electron's image and browser APIs want Buffers. */
function buffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * The local server process, as main runs it: starts it on a data folder, hands each window a port to it, answers what
 * it asks of Electron, and restarts it if it crashes. `onRestart` reloads the window: once a replacement is serving, to
 * catch up from what was saved, or when none can start, to say why.
 */
export class ServerProcess {
  private child: UtilityProcess | undefined;
  private peer: RpcPeer | undefined;
  private ready: Promise<void> | undefined;
  private config: ServerStart | undefined;
  private stopping = false;
  private crashes = 0;
  private startedAt = 0;
  private exitsSinceReady = 0;
  private lastStartError: string | undefined;
  /** The page is being reloaded to show `lastStartError`: its next `connect` is no Retry. */
  private showError = false;
  private readonly waitingContents = new Set<WebContents>();
  private restartTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly bridge: ServerBridge,
    private readonly onRestart: () => void,
    private readonly log: (line: string) => void = line =>
      console.error(`[server] ${line}`),
  ) {}

  /** Starts the server on `config`; resolves once it serves calls. */
  start(config: ServerStart): Promise<void> {
    this.config = config;
    this.stopping = false;
    this.startedAt = Date.now();

    const child = utilityProcess.fork(SERVER_ENTRY, [], {
      serviceName: 'Boxy Server',
      stdio: 'inherit',
      env: process.env,
    });

    const peer = new RpcPeer(
      {post: message => child.postMessage(message)},
      (name, args) => this.answer(name as MainBridgeCall, args),
      (name, payload) => this.heard(name as ServerPush, payload),
    );

    this.child = child;
    this.peer = peer;
    this.ready = new Promise<void>((resolve, reject) => {
      this.onReady = resolve;
      child.once('exit', code =>
        reject(new Error(`The server quit while starting (${code}).`)),
      );
    });

    // A start that fails is reported through `exit`; nobody may be awaiting it.
    this.ready.catch(() => {});

    child.on('message', data => peer.receive(data));
    child.on('exit', code => this.exited(child, peer, code));
    peer.push('start' satisfies MainPush, config);

    return this.ready;
  }

  private onReady: () => void = () => {};

  /** Asks the running server; fails if it isn't running. */
  async call<T>(name: ServerCall, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (!this.peer) throw new Error('The server is not running.');

    return this.peer.call(name, args) as Promise<T>;
  }

  /** Updates the saved remote storage config so any future crash-restart uses the latest account state. */
  setRemoteStorage(remoteStorage: ServerStart['remoteStorage']): void {
    if (!this.config) return;

    this.config = remoteStorage
      ? {...this.config, remoteStorage}
      : {...this.config, remoteStorage: undefined};
  }

  /** Tells the running server, if there is one. */
  push(name: MainPush, payload: unknown): void {
    this.peer?.push(name, payload);
  }

  /** Gives a window its own port to the server, once the server serves. */
  async connect(contents: WebContents): Promise<void> {
    if (contents.isDestroyed()) return;

    if (this.showError) {
      this.showError = false;
      this.notifyStartError(contents);

      return;
    }

    // If the user clicked Retry while a restart backoff timer is pending, try starting immediately.
    if (!this.child && !this.stopping && this.config && this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
      void this.start(this.config).then(this.onRestart, () => {});
    }

    if (!this.waitingContents.has(contents)) {
      this.waitingContents.add(contents);
      contents.once('destroyed', () => this.waitingContents.delete(contents));
    }

    try {
      await this.ready;
    } catch {
      if (this.exitsSinceReady >= START_FAILURE_NOTIFY_COUNT) {
        this.notifyStartError(contents);
      }

      return;
    }

    this.waitingContents.delete(contents);
    const child = this.child;
    if (!child || contents.isDestroyed()) return;
    const {port1, port2} = new MessageChannelMain();
    child.postMessage({t: CLIENT_MESSAGE}, [port1]);
    contents.postMessage(HOST_PORT_CHANNEL, null, [port2]);
  }

  private notifyStartError(contents: WebContents): void {
    this.waitingContents.delete(contents);
    if (contents.isDestroyed()) return;
    contents.postMessage(HOST_PORT_CHANNEL, {
      error: this.lastStartError ?? 'The local server failed to start.',
    });
  }

  /**
   * Has the server write its last snapshots (at most `snapshotMs`) and stop, then ends the process; past `hardMs` it is
   * killed anyway.
   */
  async stop(snapshotMs: number, hardMs: number): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.exitsSinceReady = 0;
    this.crashes = 0;
    this.lastStartError = undefined;
    this.showError = false;
    this.waitingContents.clear();
    const child = this.child;
    const peer = this.peer;
    if (!child || !peer) return;

    const exited = new Promise<void>(resolve =>
      child.once('exit', () => resolve()),
    );

    await Promise.race([
      peer.call('dispose' satisfies ServerCall, [snapshotMs]).catch(() => {}),
      new Promise(resolve => setTimeout(resolve, hardMs).unref()),
    ]);

    child.kill();
    await Promise.race([
      exited,
      new Promise(resolve => setTimeout(resolve, 1000).unref()),
    ]);
  }

  private exited(child: UtilityProcess, peer: RpcPeer, code: number): void {
    peer.close();
    if (this.child !== child) return;
    this.child = undefined;
    this.peer = undefined;
    // Its agents stopped with it, whether it was told to stop or crashed; a replacement says when its own start.
    this.bridge.shell.agentsWorking?.(false);
    if (this.stopping || !this.config) return;

    const ran = Date.now() - this.startedAt;
    this.crashes = ran > HEALTHY_MS ? 1 : this.crashes + 1;
    this.exitsSinceReady += 1;

    if (this.exitsSinceReady === START_FAILURE_NOTIFY_COUNT) {
      // A page that was open when the server crashed waits for nothing; loaded again, it asks for a port and hears why.
      if (!this.waitingContents.size) {
        this.showError = true;
        this.onRestart();
      }

      for (const contents of this.waitingContents) {
        this.notifyStartError(contents);
      }
    }

    const wait = Math.min(
      RESTART_BASE_MS * 2 ** (this.crashes - 1),
      RESTART_MAX_MS,
    );

    this.log(
      `exited with code ${code} after ${ran} ms; restarting in ${wait} ms`,
    );

    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.stopping || !this.config) return;
      this.start(this.config).then(this.onRestart, () => {});
    }, wait);
  }

  private heard(name: ServerPush, payload: unknown): void {
    switch (name) {
      case 'ready':
        this.exitsSinceReady = 0;
        this.lastStartError = undefined;
        this.showError = false;
        this.onReady();

        return;
      case 'startError':
        if (typeof payload === 'string' && payload.trim()) {
          this.lastStartError = payload.trim();
          this.log(`startError: ${this.lastStartError}`);
        }

        return;
      case 'showItemInFolder':
        this.bridge.shell.showItemInFolder(payload as string);

        return;
      case 'notify':
        this.bridge.shell.notify?.(
          payload as Parameters<NonNullable<DesktopShell['notify']>>[0],
        );

        return;
      case 'agentsWorking':
        this.bridge.shell.agentsWorking?.(payload === true);

        return;
      case 'closePlace':
        this.bridge.closePlace(payload);

        return;
      case 'closeWorkspace':
        this.bridge.closeWorkspace(payload as string);

        return;
      case 'accountUnauthorized':
        this.bridge.onAccountUnauthorized?.();

        return;
      case 'accountSyncProgress':
        this.bridge.onAccountSyncProgress?.(
          payload as
            | import('@n8n-werk/protocol/host-api/types').AccountSyncProgress
            | undefined,
        );

        return;

      case 'accountSyncState': {
        const info = payload as
          | {
              state: import('@n8n-werk/host/desktop').CloudSyncState;
              error?: string;
            }
          | undefined;

        if (info) {
          this.bridge.onAccountSyncState?.(info.state, info.error);
        }

        return;
      }

      case 'telemetryEnabled':
        setMainTelemetryEnabled(Boolean(payload));
    }
  }

  private async answer(
    name: MainBridgeCall,
    args: unknown[],
  ): Promise<unknown> {
    const {shell, images} = this.bridge;
    // Arguments as the server sent them for `name`; each case passes them on to the matching Electron call.
    const a = args as [never, never, never];

    switch (name) {
      case 'openPath':
        return shell.openPath(a[0]);
      case 'trashItem':
        return shell.trashItem?.(a[0]);
      case 'openExternal':
        return shell.openExternal(a[0]);
      case 'pickFolders':
        return shell.pickFolders(a[0]);
      case 'pickSaveFile':
        return shell.pickSaveFile?.(a[0], a[1], a[2]) ?? null;
      case 'pickOpenFile':
        return shell.pickOpenFile?.(a[0]) ?? null;
      case 'takeDevHubImport':
        return shell.takeDevHubImport?.() ?? null;
      case 'openInBrowser':
        return shell.openInBrowser(a[0]);
      case 'inspectPage':
        return shell.inspectPage?.(a[0]) ?? null;
      case 'downscale':
        return images.downscale(buffer(a[0]), a[1], a[2]);
      case 'dataUrl':
        return images.dataUrl(a[0], a[1]);

      case 'browser': {
        const [threadId, method, rest] = args as [
          string,
          keyof BrowserControl,
          unknown[],
        ];

        const control = shell.browser?.forThread(threadId);
        if (!control) throw new Error('The built-in browser is not available.');
        const fn = control[method] as (...xs: unknown[]) => Promise<unknown>;
        if (typeof fn !== 'function')
          throw new Error(`Unknown browser call: ${String(method)}.`);

        return fn.apply(control, rest);
      }

      default:
        throw new Error(`Unknown call: ${String(name)}.`);
    }
  }
}
