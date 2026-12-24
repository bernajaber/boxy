import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  bootHost,
  connectHostSocket,
  connectInMemory,
  connectRunMcp,
  databaseInUse,
  type DataLock,
  type DesktopShell,
  type HostClient,
  type HostEdge,
  hostId,
  hostTelemetry,
  KeyCipher,
  plainCipher,
  readRunConfig,
  readRunSkills,
  type RunMcp,
  type SecretCipher,
  serveHostSocket,
  tryLockDataDir,
} from '@n8n-werk/host';
import {
  localSandboxes,
  memoryStorage,
  nodeShell,
  sharpImages,
} from '@n8n-werk/host/node';

import type {CliOptions} from '../args.ts';
import {hasAcceptedCliTerms} from '../first-run.ts';
import {resolveDataDir, signedInAccount} from './data-dir.ts';
import type {Note} from './notify.ts';

export interface HostConnection {
  /** The host's calls and pushes, as a window gets them. */
  client: HostClient;
  /** `booted`: this process runs the host and holds the folder; `attached`: another process's host, over host.sock. */
  mode: 'booted' | 'attached';
  /** Disconnects; a booted host also stops and lets the folder go. */
  close(): Promise<void>;
}

export interface ConnectOptions {
  /** `--data-dir`; else `LOOP_DATA_DIR`, else the app's data folder. */
  dataDir?: string;
  /** `--local`: keeps data in the folder even when signed in. */
  local?: boolean;
  /** Private in-memory host with a temporary folder for blobs. */
  ephemeral?: boolean;
  reviewProfile?: boolean;
  mcpConfig?: string;
  skills?: CliOptions['skills'];
  mcpWrites?: boolean;
  signal?: AbortSignal;
  warn?: (message: string) => void;
  /** What a relative `dataDir` is resolved against. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** How long to wait for the folder's holder to serve host.sock: the app takes the folder before its host is up. */
  waitMs?: number;
  loadCatalog?: HostEdge['loadCatalog'];
  /** Shows what a booted host notifies about (a bot needing the user, a routine finishing); absent for none. */
  notify?: (note: Note) => void;
}

/** The skills shipped with the host: copied beside the built `loop` (scripts/build.mjs), else the package's, as the dev app reads them. */
const SKILLS_BESIDE = new URL('skills', import.meta.url);
const APP_SKILLS_DIR = fileURLToPath(
  existsSync(SKILLS_BESIDE)
    ? SKILLS_BESIDE
    : new URL('../skills', import.meta.resolve('@n8n-werk/host')),
);

/** The canvas kit's files, copied beside the built `loop` (scripts/build.mjs); absent from source, which reads them from the packages. */
const KIT_DIR = fileURLToPath(new URL('kit', import.meta.url));

/** The folder watcher's thread, built beside the built `loop` (scripts/build.mjs); absent from source, where the host starts its own file. */
const WATCH_THREAD_BESIDE = new URL('dir-watch-thread.mjs', import.meta.url);
const WATCH_THREAD = existsSync(WATCH_THREAD_BESIDE)
  ? fileURLToPath(WATCH_THREAD_BESIDE)
  : undefined;

declare const __WERK_VERSION__: string | undefined;
declare const __RELEASE_BUILD__: boolean | undefined;

/** Data folders this process booted a host on: a second connect attaches to it rather than taking the lock again. */
const booted = new Set<string>();
let toldNoIsolation = false;

/** Max time a short-lived CLI process waits to flush telemetry before exiting. */
const CLI_TELEMETRY_SHUTDOWN_MS = 1_000;

/** Creates the CLI host's telemetry client, mirroring `desktop-server` (`runtime: 'cli'`). */
export function cliTelemetry(
  dataDir: string,
  options?: {
    isReleaseBuild?: boolean;
    appVersion?: string;
    env?: NodeJS.ProcessEnv;
  },
) {
  const isReleaseBuild =
    options?.isReleaseBuild ??
    (typeof __RELEASE_BUILD__ === 'boolean' ? __RELEASE_BUILD__ : false);

  const appVersion =
    options?.appVersion ??
    (typeof __WERK_VERSION__ === 'string' && __WERK_VERSION__.length > 0
      ? __WERK_VERSION__
      : undefined);

  const env = hasAcceptedCliTerms(dataDir)
    ? options?.env
    : {...(options?.env ?? process.env), TELEMETRY_DISABLED: '1'};

  const telemetry = hostTelemetry({
    runtime: 'cli',
    isProduction: isReleaseBuild,
    appVersion,
    dataDir,
    env,
    requestTimeout: CLI_TELEMETRY_SHUTDOWN_MS,
    fetchRetryCount: 0,
    shutdownTimeoutMs: CLI_TELEMETRY_SHUTDOWN_MS,
  });

  const installId = hostId(dataDir);
  telemetry.setDefaultDistinctId(installId);
  telemetry.setSuperProperties({install_id: installId});

  return telemetry;
}

async function shutdownTelemetry(
  telemetry: ReturnType<typeof cliTelemetry> | undefined,
): Promise<void> {
  if (!telemetry) return;

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      telemetry.shutdown(),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, CLI_TELEMETRY_SHUTDOWN_MS);
        timer.unref();
      }),
    ]);
  } catch {
    // Best-effort flush; never fail or stall CLI exit on telemetry errors.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Connects `loop` to the host of its data folder: boots one, as the desktop app does, when the folder is free, or
 * attaches over `<dataDir>/host.sock` to the app, server or `loop` holding it.
 */
export async function connectHost({
  dataDir: flag,
  local = false,
  ephemeral = false,
  reviewProfile,
  mcpConfig,
  skills,
  mcpWrites = false,
  signal,
  warn = console.warn,
  cwd,
  env = process.env,
  waitMs = 10_000,
  loadCatalog,
  notify,
}: ConnectOptions = {}): Promise<HostConnection> {
  if (ephemeral) {
    const scratch = await mkdtemp(join(tmpdir(), 'werk-task-'));
    let run: RunMcp | undefined;

    const cleanup = async () => {
      await run?.close();
      await rm(scratch, {recursive: true, force: true});
    };

    // Consume the entire dedicated namespace before any host or child starts.
    const secrets: NodeJS.ProcessEnv = {};

    for (const key of Object.keys(env)) {
      if (!key.startsWith('WERK_MCP_') && !key.startsWith('LOOP_MCP_'))
        continue;
      secrets[key] = env[key];
      delete env[key];
    }

    try {
      const runSkills = skills
        ? await readRunSkills(skills.dir, skills.selection)
        : undefined;

      if (mcpConfig) {
        const servers = await readRunConfig(mcpConfig, secrets, mcpWrites);
        run = await connectRunMcp(servers, signal, warn);
      }

      const connection = await boot(scratch, undefined, {
        mcp: run ?? 'disabled',
        appTools: false,
        ephemeral: true,
        reviewProfile,
        ...(skills && {globalSkills: false}),
        extraSkills: runSkills,
        local: true,
        env,
        loadCatalog,
      });

      try {
        signal?.throwIfAborted();
        run?.assertReady();
      } catch (error) {
        await connection.close();
        throw error;
      }

      return {...connection, close: () => connection.close().finally(cleanup)};
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  const dataDir = resolveDataDir({flag, env, cwd});
  const until = Date.now() + waitMs;

  for (;;) {
    const lock = booted.has(dataDir)
      ? {heldBy: process.pid}
      : tryLockDataDir(dataDir);

    if ('release' in lock)
      return boot(dataDir, lock, {local, env, loadCatalog, notify});

    try {
      const client = await connectHostSocket(dataDir);

      return {client, mode: 'attached', close: async () => client.close()};
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw err;

      if (Date.now() >= until)
        throw new Error(
          `Boxy (process ${lock.heldBy}) is using ${dataDir} but doesn't answer on host.sock. Update the app, or quit it and run boxy again.`,
        );
    }

    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

/** `plainCipher` as the app on a laptop; with `LOOP_SECRET_KEY`, new secrets keyed and the app's still read. */
function cipherFrom(env: NodeJS.ProcessEnv): SecretCipher {
  const secretKey = env.WERK_SECRET_KEY || env.LOOP_SECRET_KEY;
  if (!secretKey) return plainCipher;
  const keyed = new KeyCipher(secretKey);

  return {
    encrypt: value => keyed.encrypt(value),
    decrypt: value => keyed.decrypt(value) ?? plainCipher.decrypt(value),
  };
}

/**
 * What `loop` boots its host with: only what differs from the desktop app's edge (`apps/desktop/src/main/host-runtime.ts`
 * `bootLocal`), which test/parity.test.ts checks.
 */
export function cliEdge(
  dataDir: string,
  desktop: DesktopShell,
  {
    local,
    env,
    loadCatalog,
  }: Pick<ConnectOptions, 'loadCatalog'> & {
    local: boolean;
    env: NodeJS.ProcessEnv;
  },
): HostEdge {
  const account = local ? undefined : signedInAccount(dataDir);

  return {
    // Whichever the app last used, so nothing is copied behind its back.
    storage: databaseInUse(dataDir) ? 'database' : 'files',
    ...(account && {
      account: {
        serverUrl: account.serverUrl,
        token: account.token,
        onUnauthorized: () =>
          process.stderr.write(
            'werk: the account server refused the saved session. Sign in again.\n',
          ),
      },
    }),
    // Started from a terminal, so PATH is already the shell's, as for the dev app; only the bundled `rg` is added.
    path: {},
    env: {
      dataDir,
      homeDir: homedir(),
      cipher: cipherFrom(env),
      images: sharpImages,
      sandboxes: localSandboxes('auto'),
      desktop,
      appSkillsDir: APP_SKILLS_DIR,
      ...(WATCH_THREAD && {watchThread: WATCH_THREAD}),
    },
    startMcpAfterMs: 1_000,
    ...(loadCatalog !== undefined && {loadCatalog}),
  };
}

/** Boots the host as the desktop app does, holding `lock` until closed, and serves host.sock for other `loop`s. */
async function boot(
  dataDir: string,
  lock: DataLock | undefined,
  {
    local,
    env,
    loadCatalog,
    notify,
    mcp,
    appTools,
    ephemeral,
    reviewProfile,
    globalSkills,
    extraSkills,
  }: Pick<
    ConnectOptions,
    'loadCatalog' | 'notify' | 'ephemeral' | 'reviewProfile'
  > & {
    mcp?: HostEdge['env']['mcp'];
    appTools?: HostEdge['env']['appTools'];
    globalSkills?: HostEdge['env']['globalSkills'];
    extraSkills?: HostEdge['env']['extraSkills'];
    local: boolean;
    env: NodeJS.ProcessEnv;
  },
): Promise<HostConnection> {
  if (lock) booted.add(dataDir);

  const free = () => {
    booted.delete(dataDir);
    lock?.release();
  };

  if (process.platform === 'linux' && !toldNoIsolation) {
    toldNoIsolation = true;
    process.stderr.write(
      'werk: on Linux, commands run without OS isolation.\n',
    );
  }

  let host: Awaited<ReturnType<typeof bootHost>> | undefined;
  // The app's browser, page checks and notifications, on this machine; pickers stay the app's.
  const desktop = nodeShell({
    dataDir,
    env,
    kitDir: KIT_DIR,
    ...(notify && {notify}),
  });

  let telemetry: ReturnType<typeof cliTelemetry> | undefined;

  try {
    telemetry =
      ephemeral || !hasAcceptedCliTerms(dataDir)
        ? undefined
        : cliTelemetry(dataDir, {env});

    const edge = cliEdge(dataDir, desktop, {local, env, loadCatalog});

    if (telemetry) {
      edge.env.telemetry = telemetry;
      edge.env.skipMemorySnapshot = true;
    }

    // A private scratch folder has no other clients, lock or listening socket.
    if (!lock) {
      edge.storage = memoryStorage();
      edge.env.mcp = mcp;
      edge.env.appTools = appTools;
      edge.env.ephemeral = ephemeral;
      edge.env.reviewProfile = reviewProfile;
      edge.env.globalSkills = globalSkills;
      edge.env.extraSkills = extraSkills;
      edge.startMcpAfterMs = undefined;
    }

    host = await bootHost(edge);

    const built = host;
    const socket = lock && (await serveHostSocket(dataDir, built));
    const client = connectInMemory(
      built.dispatcher(() => ({}) as never),
      built.events,
    );

    return {
      client,
      mode: 'booted',
      async close() {
        client.close();
        await socket?.close();
        await built.dispose(5_000);
        await desktop.dispose();
        free();
        await shutdownTelemetry(telemetry);
      },
    };
  } catch (err) {
    await host?.dispose(1_000).catch(() => {});
    await desktop.dispose();
    free();
    await shutdownTelemetry(telemetry);
    throw err;
  }
}
