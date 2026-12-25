import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import type {FeatureFlagId} from '@n8n-werk/protocol';
import {remoteCloudProvider} from '@n8n-werk/sandbox';
import {
  createTelemetryClient,
  NoopTelemetryAdapter,
  resolveNodeTelemetryConfig,
  type TelemetryClient,
  type TelemetryRuntime,
} from '@n8n-werk/telemetry';
import {detectNodeOsInfo} from '@n8n-werk/telemetry/os-info';
import {createPostHogNodeAdapter} from '@n8n-werk/telemetry/posthog-node';

import type {Host, HostOptions} from './create-host';
import {BindingBackend} from './data/host-bindings';
import {databaseInUse, openStorage} from './data/pg/open-storage';
import {createRemoteStorage, type RemoteStorage} from './data/remote-storage';
import {RemoteSyncWatcher} from './data/remote-sync-watcher';
import type {Storage} from './data/storage';
import {hostId} from './host-id';
import {adoptLoginShellPath, appendBundledBinToPath} from './platform';

/**
 * What a host starts with, released and dev builds alike, until the user changes a flag in Settings: Script mode and
 * Mods on, the rest off. A shell's `env.featureFlags` overrides them.
 */
export const HOST_FLAG_DEFAULTS: Record<FeatureFlagId, boolean> = {
  cloud: false,
  board: false,
  scriptMode: true,
  todos: false,
  voiceControl: false,
  mods: true,
  projects: false,
};

/** The signed-in account a host keeps its data with. */
export interface HostAccount {
  serverUrl: string;
  token: string;
  /** Called when the account server answers 401. */
  onUnauthorized?: () => void;
}

/** What differs between the shells that boot a host: the desktop (in main or its utility server) and the cloud server. */
export interface HostEdge extends Omit<HostOptions, 'storage'> {
  /**
   * Where data is kept: files in the data folder (`'files'`, copying it back from the database first if that was in
   * use), the data folder's database (`'database'`, copying files in first), or storage the shell made. Absent: files.
   */
  storage?: 'files' | 'database' | Partial<Storage>;
  /** Called when the data folder's database quits by itself: nothing is saved from then on. */
  onDatabaseDeath?: (err: Error) => void;
  /** Keeps data with this account instead, runs cloud threads through it and follows changes made elsewhere. */
  account?: HostAccount;
  /** Sets PATH for what the host spawns: the bundled `rg`, and the login shell's PATH when `shellPathCache` is given. */
  path?: {shellPathCache?: string};
  /** Connects MCP servers this long after boot, once a window's first calls are answered; absent, with the first session. */
  startMcpAfterMs?: number;
}

/**
 * Boots a host the same way in every shell: PATH, storage, `createHost` on the default flags, the account's cloud
 * flag and sync, and MCP servers. The returned host's `dispose` also stops following the account.
 */
export async function bootHost({
  storage,
  onDatabaseDeath,
  account,
  path,
  startMcpAfterMs,
  env,
  ...options
}: HostEdge): Promise<Host> {
  if (path) {
    appendBundledBinToPath(process.env);
    // Started from launchd's bare PATH; the last launch's PATH is used meanwhile.
    if (path.shellPathCache)
      adoptLoginShellPath(process.env, path.shellPathCache);
  }

  const remote = account && createRemoteStorage(account);
  const [kept, {createHost}] = await Promise.all([
    remote
      ? {
          ...remote,
          workspace: new BindingBackend(
            remote.workspace,
            hostId(env.dataDir),
            undefined,
            undefined,
            env.dataDir,
          ),
        }
      : openKept(env.dataDir, storage, onDatabaseDeath),
    import('./create-host'),
  ]);

  const built = await createHost({
    ...options,
    ...(kept && {storage: kept}),
    env: {
      ...env,
      ...(account && {cloudProvider: remoteCloudProvider(account)}),
      featureFlags: {
        ...HOST_FLAG_DEFAULTS,
        ...(account && {cloud: true}),
        ...env.featureFlags,
      },
    },
  });

  if (account && !built.context.settings.featureFlag('cloud')) {
    await built.context.settings.update({featureFlags: {cloud: true}});
  }

  const watcher = remote && account && followAccount(built, account, remote);
  const mcpTimer =
    startMcpAfterMs === undefined
      ? undefined
      : setTimeout(
          () => void built.context.mcp.start().catch(() => {}),
          startMcpAfterMs,
        );

  return {
    ...built,
    async dispose(snapshotMs) {
      clearTimeout(mcpTimer);
      watcher?.stop();
      await built.dispose(snapshotMs);
    },
  };
}

async function openKept(
  dataDir: string,
  storage: HostEdge['storage'],
  onDeath: HostEdge['onDatabaseDeath'],
): Promise<Partial<Storage> | undefined> {
  if (storage !== 'files' && storage !== 'database') return storage;
  if (storage === 'files' && !databaseInUse(dataDir)) return undefined;
  // Copied, not moved: switching back finds the data where it was.
  const opened = await openStorage(dataDir, storage === 'database', onDeath);

  if (opened.copied) {
    const {direction, count, ms} = opened.copied;
    console.error(
      `Copied data ${direction} in ${Math.round(ms)} ms: ${JSON.stringify(count)}`,
    );
  }

  return storage === 'database' ? opened.storage : undefined;
}

/** Keeps the host in step with what the account's other hosts change. */
function followAccount(
  built: Host,
  account: HostAccount,
  remote: RemoteStorage,
): RemoteSyncWatcher {
  const watcher = new RemoteSyncWatcher({
    ...account,
    origin: remote.origin,
    onChange: scope => {
      remote.invalidateCache(scope);

      if (typeof scope === 'object' && 'threadId' in scope) {
        if (!built.context.threads.running(scope.threadId)) {
          built.context.threads.discard(scope.threadId);

          if (built.context.store.activeThreadId === scope.threadId) {
            built.context.broadcastSession();
          }
        }

        built.context.broadcastWorkspace();

        return;
      }

      void built.context
        .syncFromDisk()
        .then(() => built.context.broadcastWorkspace())
        .catch(() => {});
    },
  });

  watcher.start();

  return watcher;
}

function isLocallyOptedOut(dataDir: string): boolean {
  try {
    if (existsSync(join(dataDir, 'telemetry-disabled'))) return true;
    const settingsPath = join(dataDir, 'settings.json');

    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        telemetryEnabled?: unknown;
      };

      if (parsed.telemetryEnabled === false) return true;
    }
  } catch {
    // Unreadable settings file; fall back to env config.
  }

  return false;
}

/** A Node process's telemetry client, configured from the environment (`N8N_LOOP_TELEMETRY`, `DO_NOT_TRACK`…). */
export function hostTelemetry({
  runtime,
  isProduction,
  isPackaged,
  appVersion,
  dataDir,
}: {
  runtime: TelemetryRuntime;
  isProduction: boolean;
  /** When provided, tags desktop packaging distribution (e.g. 'dmg', 'nsis', 'appimage', 'dev'). */
  isPackaged?: boolean;
  appVersion?: string;
  /** When provided, checks `telemetry-disabled` / `settings.json` synchronously before enabling. */
  dataDir?: string;
}): TelemetryClient {
  const config = resolveNodeTelemetryConfig({isProduction});
  const optedOut = dataDir ? isLocallyOptedOut(dataDir) : false;
  const osInfo = detectNodeOsInfo({isPackaged});

  return createTelemetryClient({
    adapter:
      config.enabled && config.posthogKey
        ? createPostHogNodeAdapter({
            apiKey: config.posthogKey,
            host: config.posthogHost,
          })
        : new NoopTelemetryAdapter(),
    superProperties: {
      runtime,
      env: config.env,
      ...(appVersion ? {app_version: appVersion} : {}),
      platform: process.platform,
      arch: process.arch,
      ...osInfo,
    },
    enabled: config.enabled && !optedOut,
  });
}
