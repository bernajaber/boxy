import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import type {FeatureFlagId} from '@n8n-werk/protocol';
import type {AccountSyncProgress} from '@n8n-werk/protocol/host-api/types';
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
import {
  CloudSyncEngine,
  type CloudSyncState,
  type LocalStorageChange,
  observeStorage,
} from './data/cloud-sync-engine';
import {fileStorage} from './data/file-storage';
import {databaseInUse, openStorage} from './data/pg/open-storage';
import type {Storage} from './data/storage';
import {hostId} from './host-id';
import {adoptLoginShellPath, appendBundledBinToPath} from './platform';

/**
 * What a host starts with, released and dev builds alike, until the user changes a flag in Settings: Tasks, Projects,
 * Board, and Mods on, the rest off. A shell's `env.featureFlags` overrides them.
 */
export const HOST_FLAG_DEFAULTS: Record<FeatureFlagId, boolean> = {
  cloud: false,
  board: true,
  todos: true,
  voiceControl: false,
  mods: true,
  projects: true,
};

/** The signed-in cloud account attached to a local-first desktop host. */
export interface HostAccount {
  serverUrl: string;
  token: string;
  /** Called when the account server answers 401. */
  onUnauthorized?: () => void;
  /** Called as background cloud sync makes progress (including per-thread `syncingThreadIds`). */
  onSyncProgress?: (progress: AccountSyncProgress | undefined) => void;
  /** Called when background cloud sync changes state (`idle`, `syncing`, `offline`, `error`). */
  onSyncState?: (state: CloudSyncState, error?: string) => void;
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

  const [rawKept, {createHost}] = await Promise.all([
    openKept(env.dataDir, storage, onDatabaseDeath),
    import('./create-host'),
  ]);

  const fullLocalStorage: Storage = {
    ...fileStorage(env.dataDir),
    ...rawKept,
  };

  let syncEngine: CloudSyncEngine | undefined;
  const observedStorage = observeStorage(fullLocalStorage, () =>
    syncEngine
      ? (change: LocalStorageChange) => syncEngine?.notifyLocalWrite(change)
      : undefined,
  );

  const baseCloudFlag =
    env.featureFlags?.cloud ?? HOST_FLAG_DEFAULTS.cloud ?? false;

  const mutableFeatureFlags: Record<string, boolean | undefined> = {
    ...HOST_FLAG_DEFAULTS,
    ...env.featureFlags,
    ...(account && {cloud: true}),
  };

  const mutableEnv = {
    ...env,
    ...(account && {cloudProvider: remoteCloudProvider(account)}),
    featureFlags: mutableFeatureFlags,
  };

  const built = await createHost({
    ...options,
    storage: observedStorage,
    env: mutableEnv,
  });

  const setAccount = async (next: HostAccount | null): Promise<void> => {
    syncEngine?.stop();
    syncEngine = undefined;

    if (next) {
      mutableEnv.cloudProvider = remoteCloudProvider(next);
      mutableFeatureFlags.cloud = true;
      built.context.cloudChanged();
      built.context.broadcastSettings();
      built.context.broadcastWorkspace();
      void built.context.broadcastSession();

      syncEngine = new CloudSyncEngine({
        storage: fullLocalStorage,
        dataDir: env.dataDir,
        hostId: hostId(env.dataDir),
        account: next,
        onProgress: progress => next.onSyncProgress?.(progress),
        onState: (state, error) => next.onSyncState?.(state, error),
        // Before `onRemoteApplied` broadcasts the workspace, so the usage the app then asks for includes them.
        onLogsApplied: streams => built.context.usage.reload(streams),
        onRemoteApplied: async scope => {
          if (typeof scope === 'object' && 'threadId' in scope) {
            const {threads, store} = built.context;
            threads.savedElsewhere(scope.threadId);

            if (
              !threads.running(scope.threadId) &&
              store.activeThreadId === scope.threadId
            )
              void built.context.broadcastSession();
            built.context.broadcastWorkspace();

            return;
          }

          await built.context.syncFromDisk().catch(() => {});
          built.context.broadcastSettings();
          built.context.broadcastWorkspace();
        },
      });

      syncEngine.start();
    } else {
      mutableEnv.cloudProvider = undefined;
      mutableFeatureFlags.cloud = baseCloudFlag;
      built.context.cloudChanged();
      built.context.broadcastSettings();
      built.context.broadcastWorkspace();
      void built.context.broadcastSession();
    }
  };

  if (account) {
    await setAccount(account);
  }

  const mcpTimer =
    startMcpAfterMs === undefined
      ? undefined
      : setTimeout(
          () => void built.context.mcp.start().catch(() => {}),
          startMcpAfterMs,
        );

  return {
    ...built,
    setAccount,
    async dispose(snapshotMs) {
      clearTimeout(mcpTimer);
      syncEngine?.stop();
      syncEngine = undefined;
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

/** A Node process's telemetry client, configured from the environment (`N8N_WERK_TELEMETRY`, `DO_NOT_TRACK`…). */
export function hostTelemetry({
  runtime,
  isProduction,
  isPackaged,
  appVersion,
  dataDir,
  env,
  requestTimeout,
  fetchRetryCount,
  shutdownTimeoutMs,
}: {
  runtime: TelemetryRuntime;
  isProduction: boolean;
  /** When provided, tags desktop packaging distribution (e.g. 'dmg', 'nsis', 'appimage', 'dev'). */
  isPackaged?: boolean;
  appVersion?: string;
  /** When provided, checks `telemetry-disabled` / `settings.json` synchronously before enabling. */
  dataDir?: string;
  /** Process environment variables (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  requestTimeout?: number;
  fetchRetryCount?: number;
  shutdownTimeoutMs?: number;
}): TelemetryClient {
  const config = resolveNodeTelemetryConfig({isProduction, env});
  const optedOut = dataDir ? isLocallyOptedOut(dataDir) : false;
  const osInfo = detectNodeOsInfo({isPackaged, env});

  return createTelemetryClient({
    adapter:
      config.enabled && config.posthogKey
        ? createPostHogNodeAdapter({
            apiKey: config.posthogKey,
            host: config.posthogHost,
            requestTimeout,
            fetchRetryCount,
            shutdownTimeoutMs,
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
