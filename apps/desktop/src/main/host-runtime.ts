import {join} from 'node:path';

import type {createHost} from '@n8n-werk/host';
import {
  bootHost,
  type Handlers,
  type Host,
  type HostEvents,
  type HostSocket,
  type Place,
  serveHostSocket,
} from '@n8n-werk/host/desktop';
import {invokes, type InvokeName} from '@n8n-werk/protocol/host-api/ipc';
import type {WebContents} from 'electron';

import {MAIN_CALLS} from '../shared/main-calls';
import type {StoredAccountSession} from './account';
import {RemoteAccountBridge} from './remote-account-bridge';
import type {ServerProcess} from './server-process';
import type {Tabs} from './tabs';

export interface CheckoutFolder {
  name: string;
  path: string;
}

export interface HostRuntimeDeps {
  useServer: boolean;
  server?: ServerProcess;
  events: HostEvents;
  getUserDataDir: () => string;
  isPackaged: boolean;
  leftBehind?: string;
  isWindowFocused: () => boolean;
  buildInProcessEnv: (
    onNotificationClick: (threadId: string) => void,
  ) => Parameters<typeof createHost>[0]['env'];
  buildServerStartBasics: () => Omit<
    Parameters<ServerProcess['start']>[0],
    'focused' | 'isPackaged' | 'legacyDataDirs' | 'shellPathCache'
  >;
  onRuntimeChanged: () => void;
  /** Called when a remote storage or cloud provider RPC receives 401 Unauthorized. */
  onAccountUnauthorized?: () => void;
}

const mainCallSet = new Set<string>(MAIN_CALLS);

/**
 * Owns the active host runtime mode (`in-process`, `local-server`, or `remote-account`) behind one lifecycle
 * controller, so `main/index.ts` never branches on `if (server)` / `if (remoteAccount)` across startup, sign-in,
 * sign-out, focus, quit, or dev-data restarts.
 */
export interface RemoteStorageConfig {
  serverUrl: string;
  token: string;
}

export class HostRuntime {
  private host: Host | undefined;
  /** Where a `loop` started meanwhile reaches the in-process host. */
  private socket: HostSocket | undefined;
  private remote: RemoteAccountBridge | undefined;
  private remoteHandlersCache: Partial<Handlers> | undefined;
  private remoteStorage: RemoteStorageConfig | undefined;

  constructor(private readonly deps: HostRuntimeDeps) {}

  get inProcessHost(): Host | undefined {
    return this.host;
  }

  get isRemote(): boolean {
    return this.remote !== undefined || this.remoteStorage !== undefined;
  }

  activeThreadId(): string | undefined {
    return this.host?.context.store.activeThreadId ?? undefined;
  }

  previewAuth(): {
    serverUrl: string;
    token: string;
    localFirst?: boolean;
  } | null {
    if (this.remoteStorage) {
      return {...this.remoteStorage, localFirst: true};
    }

    return this.remote
      ? {serverUrl: this.remote.serverUrl, token: this.remote.token}
      : null;
  }

  /** Attaches a renderer `MessagePort` to the active remote bridge or local utility server. */
  connectPort(contents: WebContents): void {
    if (this.remote) {
      this.remote.connect(contents);
    } else if (this.deps.server) {
      void this.deps.server.connect(contents);
    }
  }

  /** Returns host handlers for main's `Dispatcher` (in-process local host, or remote proxy when `!useServer`). */
  handlers(): Partial<Handlers> | undefined {
    if (this.remote && !this.deps.useServer) {
      return this.remoteHandlersCache;
    }

    return this.host?.handlers;
  }

  /** Looks up a checkout's folders in whichever host is currently active. */
  async placeFolders(place: Place): Promise<CheckoutFolder[]> {
    if (this.remote) return [];

    if (this.deps.server) {
      return this.deps.server.call<CheckoutFolder[]>('placeFolders', place);
    }

    return this.host?.context.placeFolders(place) ?? [];
  }

  resume(): void {
    if (this.remote) return;

    if (this.deps.server) this.deps.server.push('resume', null);
    else this.host?.context.resume();
  }

  windowFocus(focused: boolean): void {
    if (this.remote) return;
    if (this.deps.server) this.deps.server.push('windowFocus', focused);
    else this.host?.context.windowFocus(focused);
  }

  stopFileWatch(): void {
    this.host?.context.fileWatch.stop();
  }

  async runningJobs(): Promise<number> {
    if (this.remote) return 0;
    if (!this.deps.server) return this.host?.context.threads.runningJobs() ?? 0;

    return Promise.race([
      this.deps.server.call<number>('runningJobs').catch(() => 0),
      new Promise<number>(resolve => setTimeout(() => resolve(0), 1000)),
    ]);
  }

  /** The user's workspaces, once the local host has started; fails when it couldn't. */
  async projectCount(): Promise<number | undefined> {
    return this.deps.server
      ? this.deps.server.call<number>('projectCount')
      : this.host?.context.projectCount();
  }

  /** Connects to the signed-in user's remote cloud account server (works in both server and in-process modes). */
  connectRemote(
    session: StoredAccountSession,
    onUnauthorized: () => void,
  ): void {
    this.remote?.stop();
    const forwardPush = !this.deps.useServer
      ? (name: string, payload: unknown) => {
          this.deps.events.push(name as never, payload as never);
        }
      : undefined;

    const bridge = new RemoteAccountBridge(
      session.serverUrl,
      session.token,
      onUnauthorized,
      forwardPush,
    );

    this.remote = bridge;
    this.remoteHandlersCache = this.deps.useServer
      ? undefined
      : this.buildRemoteHandlers(bridge);

    this.deps.onRuntimeChanged();
  }

  /** Builds a forwarding handler table so in-process mode (`!useServer`) can talk to a remote account over IPC. */
  private buildRemoteHandlers(bridge: RemoteAccountBridge): Partial<Handlers> {
    const table: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

    for (const name of Object.keys(invokes) as InvokeName[]) {
      if (mainCallSet.has(name)) continue;
      table[name] = (...args: unknown[]) => bridge.callRemote(name, args);
    }

    return table as unknown as Partial<Handlers>;
  }

  /**
   * Starts the local host (utility server or in-process) and wires `tabs` for in-process mode.
   * When `remoteStorage` is passed, the local host keeps full local execution (Mac folders, git worktrees, local
   * sandboxes) while reading/writing directly to Cloud SQL and proxying opt-in cloud sandboxes through the server.
   */
  async bootLocal(
    getTabs: () => Tabs | undefined,
    remoteStorage?: RemoteStorageConfig,
  ): Promise<void> {
    this.remoteStorage = remoteStorage;

    if (this.deps.server) {
      this.deps.onRuntimeChanged();

      return this.deps.server.start({
        ...this.deps.buildServerStartBasics(),
        ...(this.deps.leftBehind && {legacyDataDirs: [this.deps.leftBehind]}),
        isPackaged: this.deps.isPackaged,
        ...(this.deps.isPackaged && {
          shellPathCache: join(this.deps.getUserDataDir(), 'shell-path.txt'),
        }),
        ...(remoteStorage && {remoteStorage}),
        focused: this.deps.isWindowFocused(),
      });
    }

    const built = await bootHost({
      // With the host in main, data is always files: if the database was on last time, its data is copied back first.
      storage: 'files',
      ownsDataDir: true,
      ...(remoteStorage && {
        account: {
          ...remoteStorage,
          onUnauthorized: this.deps.onAccountUnauthorized,
        },
      }),
      env: {
        ...this.deps.buildInProcessEnv(threadId =>
          this.host?.context.notificationClicked(threadId),
        ),
        mcpEvents: true,
        ...(this.deps.leftBehind && {legacyDataDirs: [this.deps.leftBehind]}),
      },
      events: this.deps.events,
      // Connect MCP servers ahead of the first message, once the window has had its first calls answered.
      startMcpAfterMs: 1_000,
    });

    this.deps.onRuntimeChanged();
    built.context.places = getTabs();
    built.context.windowFocus(this.deps.isWindowFocused());
    this.host = built;
    this.socket = await serveHostSocket(
      this.deps.getUserDataDir(),
      built,
    ).catch((err: unknown) => {
      console.error('[host] could not serve host.sock:', err);

      return undefined;
    });
  }

  /**
   * Switches the desktop to local-host + Cloud SQL storage mode for a signed-in account, stopping any previous local
   * host or remote bridge first.
   */
  async connectCloudStorage(
    session: StoredAccountSession,
    getTabs: () => Tabs | undefined,
    timeoutMs: number,
  ): Promise<void> {
    this.remote?.stop();
    this.remote = undefined;
    this.remoteHandlersCache = undefined;
    await this.stopLocal(timeoutMs);
    await this.bootLocal(getTabs, {
      serverUrl: session.serverUrl,
      token: session.token,
    });
  }

  /** Stops the local host without touching remote state (used before local storage export on sign-in). */
  async stopLocal(timeoutMs: number): Promise<void> {
    if (this.deps.server) {
      // Leave headroom past `timeoutMs` for final store flushes and embedded Postgres shutdown before force-killing.
      await this.deps.server.stop(timeoutMs, timeoutMs + 2_500);
    } else {
      await this.socket?.close();
      this.socket = undefined;
      await this.host?.dispose(timeoutMs);
      this.host = undefined;
    }
  }

  /** Disconnects from the remote account and boots back into local-only storage mode. */
  async switchToLocal(
    getTabs: () => Tabs | undefined,
    timeoutMs = 5000,
  ): Promise<void> {
    this.remote?.stop();
    this.remote = undefined;
    this.remoteHandlersCache = undefined;
    this.remoteStorage = undefined;
    await this.stopLocal(timeoutMs);
    await this.bootLocal(getTabs);
  }

  /** Shuts down whichever runtime is active. */
  async dispose(timeoutMs: number): Promise<void> {
    try {
      this.remote?.stop();
    } catch {
      // Best-effort during shutdown.
    }

    this.remote = undefined;
    this.remoteHandlersCache = undefined;
    this.remoteStorage = undefined;
    await this.stopLocal(timeoutMs);
  }
}
