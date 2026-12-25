import {cpSync, existsSync, mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

import {
  adoptLoginShellPath,
  appendBundledBinToPath,
  lockDataDir,
  tryLockDataDir,
  type AppHandlers,
  type DataLock,
  dataState,
  Dispatcher,
  type Handlers,
  HOST_FLAG_DEFAULTS,
  HostEvents,
  hostId,
  type Place,
  stagedDir,
  type TerminalHandlers,
  subscribeBatched,
  threadAttachmentsDir,
} from '@n8n-werk/host/desktop';
import {API_ROUTES, APP_DATA_DIR} from '@n8n-werk/protocol/constants';
import {detectNodeOsInfo} from '@n8n-werk/telemetry/os-info';
import {app, BrowserWindow, dialog, ipcMain, powerMonitor} from 'electron';

import {
  DISTRIBUTION_ARG_PREFIX,
  HOST_PORT_REQUEST,
  type MainCall,
  MOVING_DATA_ARG,
  OS_DISTRO_ARG_PREFIX,
  OS_VERSION_ARG_PREFIX,
  PACKAGED_ARG,
  SERVER_ARG,
  TELEMETRY_DISABLED_ARG,
} from '../shared/main-calls';
import {AccountManager, type StoredAccountSession} from './account';
import {AppBrowser} from './browser';
import {cliInstallHandlers} from './cli-install';
import {DataInUseError, DevData} from './dev-data';
import {registerDevHubImports} from './devhub-import';
import {
  desktopShell,
  electronEnv,
  electronImages,
  hostBasics,
} from './electron-env';
import {
  emptyTrash,
  requestReset,
  resetFolders,
  resetPending,
  wipe,
  worktreesAtRisk,
} from './factory-reset';
import {AppFind} from './find';
import {listInstalledFonts} from './fonts';
import {fullDiskAccessHandlers} from './full-disk-access';
import {HostRuntime} from './host-runtime';
import {accountHandlers} from './ipc/account-handlers';
import {browserHandlers} from './ipc/browser-handlers';
import {devDataHandlers} from './ipc/dev-data-handlers';
import {findHandlers} from './ipc/find-handlers';
import {ipcAdapter} from './ipc/register';
import {terminalHandlers} from './ipc/terminal-handlers';
import {KeepAwake} from './keep-awake';
import {registerMcpInstalls, takePendingMcpInstall} from './mcp-install';
import {handlePreviews, registerPreviewScheme} from './preview-scheme';
import {savedFeatureFlags, serverFlag} from './server-flag';
import {ServerProcess} from './server-process';
import {elapsedMs, finishAfterLoopProbe, mark} from './startup-trace';
import {Tabs} from './tabs';
import {
  getMainTelemetry,
  isTelemetryDisabledByEnv,
  shutdownMainTelemetry,
} from './telemetry';
import {readTerminalAppearanceCatalog} from './terminal-appearance';
import {TerminalConfigStore} from './terminal-config';
import {Terminals} from './terminals';
import {Updater} from './updater';
import {registerVoiceShortcut, voiceHandlers} from './voice';
import {APP_ICON, hiddenWindow, MainWindow} from './window';

// Keep all packaged Linux renderers sandboxed, even when a third-party launcher
// supplies a Chromium sandbox override. Development and other platforms are unchanged.
if (app.isPackaged && process.platform === 'linux') app.enableSandbox();

mark('main-loaded');

// Boxy's data folder is its own: n8n Werk's is never read or moved. An explicit --user-data-dir (tests,
// scripts/e2e-update.mjs) wins.
if (!app.commandLine.hasSwitch('user-data-dir'))
  app.setPath('userData', join(app.getPath('appData'), 'Boxy'));

// The dev build has its own data folder ("n8n Werk Dev", or existing "n8n Loop Dev" so its Postgres schema hash and
// saved dev profiles stay reachable), or the saved or fresh one last picked from the DEV pill; the stable app's folder
// only after a manual takeover from there. A test's --user-data-dir is used as given.
const appDataDir = app.getPath('appData');
const werkDevDir = `${app.getPath('userData')} Dev`;
const devProfilesDir = `${app.getPath('userData')} Dev Profiles`;

const devData = new DevData(
  app.commandLine.hasSwitch('user-data-dir')
    ? app.getPath('userData')
    : werkDevDir,
  app.getPath('userData'),
  devProfilesDir,
);

if (DevData.enabled) devData.apply();

// Forward protocol launches before a second packaged copy tries to open the same data folder.
if (
  app.isPackaged &&
  process.platform !== 'darwin' &&
  !app.requestSingleInstanceLock()
) {
  console.error(
    `n8n Werk: another instance holds the single-instance lock for ${app.getPath('userData')}; exiting.`,
  );

  app.exit(0);
}

// The dev build keeps its own user-wide folder (`~/.n8n-werk-dev`: mcp.json, the sign-in file, themes), so adding or
// changing MCP servers in dev never touches the stable app's `~/.n8n-werk/mcp.json`. It starts with no servers; the
// first launch copies only the themes. An explicit N8N_WERK_HOME / N8N_LOOP_HOME (tests, werkctl) wins.
if (
  DevData.enabled &&
  !process.env.N8N_WERK_HOME &&
  !process.env.N8N_LOOP_HOME &&
  !process.env.ROKURA_HOME
) {
  const devHome = join(homedir(), '.boxy-dev');

  if (!existsSync(devHome)) {
    mkdirSync(devHome, {recursive: true});
    const themes = join(homedir(), APP_DATA_DIR, 'themes');
    if (existsSync(themes))
      cpSync(themes, join(devHome, 'themes'), {recursive: true});
  }

  process.env.N8N_WERK_HOME = devHome;
  process.env.N8N_LOOP_HOME = devHome;
}

/** Whether this launch wiped the data folder, until the page has asked and shown setup. */
let justReset = false;
/** What the wipe couldn't delete, to tell the user. */
let resetFailures: string[] = [];

// A factory reset asked for by the last launch, before anything below reads the data folder.
if (resetPending(app.getPath('userData'))) {
  const dir = app.getPath('userData');
  const lock = tryLockDataDir(dir);

  // Held: a copy still quitting. Once this one has the folder, it starts again to wipe it (see `whenReady`).
  if ('release' in lock) {
    resetFailures = wipe(
      dir,
      resetFolders({
        dataDir: dir,
        appData:
          DevData.enabled || app.commandLine.hasSwitch('user-data-dir')
            ? undefined
            : appDataDir,
      }),
    );

    justReset = true;
  }
}

// Ensure bundled `rg` is always reachable even when the user has no system ripgrep.
appendBundledBinToPath(process.env);
// A dev build is started from a terminal and already has the shell's PATH.
// Never blocks startup: the shell answers in the background, and the last launch's PATH is used meanwhile.
if (app.isPackaged)
  adoptLoginShellPath(
    process.env,
    join(app.getPath('userData'), 'shell-path.txt'),
  );
registerPreviewScheme();

/**
 * The host runs in the local server process with its data in the database this launch (feature flag `server`), or in
 * main on files as it always has. Decided once per launch: the dev build's data-folder switch keeps the mode it started
 * with.
 */
const useServer = serverFlag(app.getPath('userData'));

/** The server's first start on a folder of files copies them all into its database, which can take seconds. */
function movingData(): boolean {
  const dir = app.getPath('userData');

  return (
    existsSync(join(dir, 'workspace.json')) && dataState(dir) !== 'database'
  );
}

const osInfo = detectNodeOsInfo({isPackaged: app.isPackaged});

const window = new MainWindow([
  ...(app.isPackaged ? [PACKAGED_ARG] : []),
  ...(isTelemetryDisabledByEnv() ? [TELEMETRY_DISABLED_ARG] : []),
  ...(osInfo.os_version
    ? [`${OS_VERSION_ARG_PREFIX}${osInfo.os_version}`]
    : []),
  ...(osInfo.os_distro ? [`${OS_DISTRO_ARG_PREFIX}${osInfo.os_distro}`] : []),
  ...(osInfo.distribution
    ? [`${DISTRIBUTION_ARG_PREFIX}${osInfo.distribution}`]
    : []),
  ...(useServer
    ? [SERVER_ARG, ...(movingData() ? [MOVING_DATA_ARG] : [])]
    : []),
]);

// Lives as long as the app, across the dev build's host rebuilds, so the page and its sign-ins stay put.
const browser = new AppBrowser(window);
// Find in page (Cmd+F), over the window or a browser tab; lives as long as the browser does.
const find = new AppFind(window, browser);
// The window is one subscriber to what the host pushes; a remote client would be another.
const events = new HostEvents();

subscribeBatched(
  events,
  {
    events: batch => window.pushEvents(batch),
    push: (name, payload) => window.push(name, payload),
  },
  () => runtime.activeThreadId(),
);

// Lives as long as the app; installing an update quits it the same way a normal quit does.
const updater = new Updater(
  state => events.push('updateChanged', state),
  async () => {
    quitting = true;
    // Always let `autoUpdater.quitAndInstall()` exit even if `shutdown()` hits the install timeout.
    quitReady = true;

    try {
      await shutdown();
    } finally {
      // Release host.lock as soon as the host is stopped so the newly installed app can take the data folder
      // even if Squirrel.Mac takes a moment to terminate this process (e.g. across a bundle rename).
      dataLock?.release();
    }
  },
);

// Optional cloud account manager; inert when signed out (the default for all existing users).
// Deferred load: Electron's `safeStorage` (OS keychain) is only guaranteed ready after `app.whenReady()`.
const account = new AccountManager(
  () => app.getPath('userData'),
  status => events.push('accountChanged', status),
  {deferLoad: true},
);

const onAccountUnauthorized = () => {
  void account.handleUnauthorized({
    onSignedOut: () => switchToLocalAndReload(50),
  });
};

const terminalConfig = new TerminalConfigStore(() => app.getPath('userData'));

// Keeps this computer awake while agents work, when the user asks to; the host says when they do, wherever it runs.
// Deferred start: don't hold power assertions or spawn caffeinate until Electron is ready and this copy holds the data folder.
const keepAwake = new KeepAwake(
  () => join(app.getPath('userData'), 'keep-awake.json'),
  state => events.push('keepAwakeChanged', state),
  {deferStart: true},
);

const onAgentsWorking = (working: boolean) => keepAwake.setWorking(working);

let terminals: Terminals | undefined;
let tabs: Tabs | undefined;
/** What main serves: what only the desktop can, and this computer's terminal tabs (the host has the cloud's). */
type MainHandlers = AppHandlers & TerminalHandlers;
let appHandlers: MainHandlers | undefined;

registerDevHubImports(app, process.argv, hasImport => {
  // During startup the window will open normally and check for a pending import on mount.
  if (!appHandlers) return;
  window.show();
  if (hasImport) window.push('threadImportRequested', null);
});

registerMcpInstalls(app, process.argv, () => {
  // During startup the window will open normally and check for a pending MCP install on mount.
  if (!appHandlers) return;
  window.show();
  window.push('mcpInstallRequested', null);
});

/** The local server, with the `server` flag on; it asks main for what needs Electron. */
const server = useServer
  ? new ServerProcess(
      {
        shell: desktopShell(
          window,
          browser.control,
          threadId => server?.push('notificationClicked', threadId),
          onAgentsWorking,
        ),
        images: electronImages,
        closePlace: place => tabs?.closePlace(place as Place),
        closeProject: projectId => tabs?.closeProject(projectId),
        onAccountUnauthorized,
      },
      // A replacement after a crash: the page reloads and reads everything again from what the server saved.
      () => window.browserWindow?.webContents.reload(),
    )
  : undefined;

/** Unified host lifecycle controller (`in-process`, `local-server`, or `remote-account`). */
const runtime = new HostRuntime({
  useServer,
  server,
  events,
  getUserDataDir: () => app.getPath('userData'),
  isPackaged: app.isPackaged,
  isWindowFocused: () => window.focused,
  buildInProcessEnv: onNotificationClick =>
    electronEnv(window, browser.control, onNotificationClick, onAgentsWorking),
  buildServerStartBasics: () => {
    const signedIn = account.current;

    return {
      ...hostBasics(),
      // Cloud off even with an account, so signing in saves it on in settings, as the server always has.
      featureFlags: HOST_FLAG_DEFAULTS,
      ...(signedIn?.accountId && {
        account: {
          id: signedIn.accountId,
        },
      }),
    };
  },
  onRuntimeChanged: () => bootApp(),
  onAccountUnauthorized,
});

// Every call main serves itself is on the preload's list of calls it sends to main, and the other way round.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const mainCallsMatch: Same<keyof MainHandlers, MainCall> = true;
void mainCallsMatch;

/** Reloads the renderer window after a brief delay so an in-flight IPC response can settle first. */
function reloadWindow(delayMs = 50): void {
  if (delayMs <= 0) window.browserWindow?.webContents.reload();
  else setTimeout(() => window.browserWindow?.webContents.reload(), delayMs);
}

/** Switches back from cloud-backed storage to local-only storage and reloads the window. */
async function switchToLocalAndReload(delayMs = 50): Promise<void> {
  await runtime.switchToLocal(() => tabs, QUIT_SNAPSHOT_MS);
  reloadWindow(delayMs);
}

/** Switches the local host to Cloud SQL storage + proxied cloud sandboxes for a signed-in account. */
async function connectCloudSession(
  session: StoredAccountSession,
): Promise<void> {
  await runtime.connectCloudStorage(session, () => tabs, QUIT_SNAPSHOT_MS);
}

/**
 * Builds what only the desktop has: terminal tabs and their shells, the browser, find, the dev build's data-folder
 * switch and the updater. Safely disposes any previous local PTYs before creating fresh ones.
 */
function bootApp(): void {
  safeDispose(() => terminals?.shutdown());

  const shells = new Terminals(
    {
      onData: (id, data, end) => events.push('terminalData', {id, data, end}),
      onExit: (id, exitCode) => {
        events.push('terminalExit', {id, exitCode});
        placeTabs.terminalExited(id);
      },
    },
    () => terminalConfig.get(),
  );

  const placeTabs = new Tabs(shells, t => events.push('tabsChanged', t));
  terminals = shells;
  tabs = placeTabs;

  appHandlers = {
    ...terminalHandlers(
      place => runtime.placeFolders(place),
      placeTabs,
      shells,
      () => runtime.handlers() as TerminalHandlers | undefined,
    ),
    terminalShellConfig: () => terminalConfig.get(),
    setTerminalShellConfig: config => terminalConfig.set(config),
    listInstalledFonts: () => listInstalledFonts(),
    terminalAppearance: () => readTerminalAppearanceCatalog(),
    ...browserHandlers(browser),
    ...findHandlers(find),
    ...devDataHandlers(devData, restart),
    ...updater.handlers(),
    ...fullDiskAccessHandlers(),
    ...cliInstallHandlers(),
    factoryResetWorktrees: () => worktreesAtRisk(app.getPath('userData')),
    factoryReset,
    takeFactoryReset: () => {
      const reset = justReset;
      justReset = false;

      return reset;
    },
    ...keepAwake.handlers(),
    ...voiceHandlers(),
    contextMenuAction: action => {
      window.runContextMenuAction(action);
    },
    setTitleBarOverlay: appearance => {
      window.setTitleBarOverlay(appearance);
    },
    takePendingMcpInstall: () => takePendingMcpInstall(),
    ...accountHandlers(account, {
      beforeExportLocal: async () => {
        // Flush and stop the local host before opening local storage directly to export a consistent snapshot.
        await runtime.stopLocal(QUIT_SNAPSHOT_MS);
      },
      rollbackLocal: async () => {
        // If sign-in upload failed after stopping the local host, bring it back and reload so the window gets a fresh port.
        await runtime.bootLocal(() => tabs);
        reloadWindow(50);
      },
      onSignedIn: async session => {
        const telemetry = getMainTelemetry();
        telemetry.identify(session.accountId);

        telemetry.track('cloud_signed_in', {
          provider: 'google',
          synced_local_data: true,
        });

        await connectCloudSession(session);
        reloadWindow(50);
      },
      onSignedOut: async () => {
        const telemetry = getMainTelemetry();
        telemetry.track('cloud_signed_out', {unexpected: false});
        telemetry.reset();
        telemetry.setDefaultDistinctId(hostId(app.getPath('userData')));
        await switchToLocalAndReload(50);
      },
    }),
  };
}

/** Longest the app waits on quit for the last snapshots. */
const QUIT_SNAPSHOT_MS = 5000;

/** Runs a shutdown step without letting an error in one skip the rest (especially `server.stop`). */
function safeDispose(step: () => void): void {
  try {
    step();
  } catch {
    // Best-effort during shutdown; never block server teardown or app quit.
  }
}

/** Sends `app_opened` once: with the workspace count when the host has it, else without rather than not at all. */
let reportOpened: (projectCount?: number) => void = () => {};

/** Longest `app_opened` waits for the host to start. */
const OPENED_WAIT_MS = 15_000;

async function shutdown(): Promise<void> {
  reportOpened();
  // Let a relaunch wait for the data folder instead of forwarding it to a quitting window.
  if (quitting && app.hasSingleInstanceLock()) app.releaseSingleInstanceLock();
  await account.stopBackgroundSync().catch(() => {});
  safeDispose(() => unregisterVoiceShortcut?.());
  safeDispose(() => terminals?.shutdown());

  if (quitting) {
    safeDispose(() => find.dispose());
    safeDispose(() => browser.dispose());
    safeDispose(() => keepAwake.dispose());
  }

  await runtime.dispose(QUIT_SNAPSHOT_MS);
  await shutdownMainTelemetry();
}

/** Restarts the app; an AppImage has to be started from its own file, not the mount it's running from. */
function relaunch(): void {
  app.relaunch(
    process.env.APPIMAGE ? {execPath: process.env.APPIMAGE} : undefined,
  );
}

/** Quits, and has the next launch delete everything: files in use now (the database, Chromium's) are closed then. */
async function factoryReset(): Promise<void> {
  if (quitting) return;
  const dir = app.getPath('userData');

  // Dev on the stable app's folder: the next dev launch is back on its own, so the wipe would wait for the stable app.
  if (DevData.enabled && devData.state().onStable)
    throw new Error('Switch back to the dev data first.');
  requestReset(dir);
  quitting = true;
  quitReady = true;
  // The dev server stops with the app, so there's nothing to relaunch into: the next `pnpm dev` wipes.
  if (!DevData.enabled) relaunch();
  setTimeout(() => app.exit(0), QUIT_HARD_MS).unref();
  const session = account.current;

  try {
    await shutdown();

    // End the cloud session on the server too; the token is about to be deleted here.
    if (session)
      await fetch(`${session.serverUrl}${API_ROUTES.signOut}`, {
        method: 'POST',
        headers: {authorization: `Bearer ${session.token}`},
        signal: AbortSignal.timeout(2000),
      });
  } catch {
    // Best effort: the wipe goes ahead either way.
  } finally {
    dataLock?.release();
    app.exit(0);
  }
}

/** The data folder this copy of the app holds; no other copy may use it meanwhile. */
let dataLock: DataLock | undefined;
let unregisterVoiceShortcut: (() => void) | undefined;

/** Dev build: stops everything, rebuilds it on the newly chosen data folder and reloads the page. */
async function restart(): Promise<void> {
  const target = devData.target();
  const next = target === dataLock?.dir ? dataLock : tryLockDataDir(target);
  if (!('release' in next)) throw new DataInUseError();
  await shutdown();
  if (next !== dataLock) dataLock?.release();
  dataLock = next;
  devData.apply();
  keepAwake.reload();

  await runtime.bootLocal(() => tabs);

  // After the reply has gone back, so the renderer's call resolves before the page goes away.
  reloadWindow(50);
}

/**
 * Takes the data folder, or tells the user another copy of the app has it and quits. A dev build that just restarted
 * waits a moment for the copy it replaces to finish quitting.
 */
async function holdDataFolder(): Promise<boolean> {
  const dir = app.getPath('userData');
  const waitMs = DevData.enabled
    ? 10_000
    : process.platform === 'win32'
      ? 5_000
      : 2_000;

  const got = await lockDataDir(dir, waitMs);

  if ('release' in got) {
    dataLock = got;

    return true;
  }

  dialog.showMessageBoxSync({
    type: 'warning',
    message: 'Boxy is already open.',
    detail: `Another copy of the app (process ${got.heldBy}) is using ${dir}. Quit it first, or use that one.`,
  });

  app.exit(0);

  return false;
}

/**
 * On macOS, running a packaged app from ~/Downloads or a mounted DMG triggers App Translocation and
 * breaks Squirrel.Mac's silent self-update exemption. Offer to move it into /Applications on launch.
 */
function ensureInApplicationsFolder(): boolean {
  if (
    process.platform !== 'darwin' ||
    !app.isPackaged ||
    process.env.WERK_UPDATE_FEED ||
    process.env.LOOP_UPDATE_FEED ||
    app.commandLine.hasSwitch('user-data-dir') ||
    app.isInApplicationsFolder()
  ) {
    return true;
  }

  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['Move to Applications', 'Keep here'],
    defaultId: 0,
    cancelId: 1,
    message: 'Move Boxy to Applications?',
    detail:
      'Running Boxy from Applications enables automatic updates and avoids macOS permission prompts.',
  });

  if (choice === 0) {
    try {
      // Returns true when Electron is quitting this instance to relaunch from /Applications.
      if (app.moveToApplicationsFolder()) return false;
    } catch (err) {
      console.error('Could not move app to Applications:', err);
    }
  }

  return true;
}

app.whenReady().then(async () => {
  mark('electron-ready');
  if (!ensureInApplicationsFolder()) return;
  if (!(await holdDataFolder())) return;

  if (resetPending(app.getPath('userData'))) {
    relaunch();
    dataLock?.release();
    app.exit(0);

    return;
  }

  void emptyTrash(app.getPath('userData'));

  if (resetFailures.length > 0) {
    dialog.showMessageBoxSync({
      type: 'warning',
      message: 'Some data couldn’t be deleted.',
      detail: `Quit anything using these, then delete them yourself:\n${resetFailures.join('\n')}`,
    });
  }

  // electron-builder declares the scheme in the macOS bundle and Linux desktop entry. NSIS needs this at runtime.
  if (app.isPackaged && process.platform === 'win32') {
    app.setAsDefaultProtocolClient('boxy');
    app.setAsDefaultProtocolClient('werk');
  }

  if (process.platform === 'darwin' && existsSync(APP_ICON))
    app.dock?.setIcon(APP_ICON);

  // The window first, so Chromium loads and parses the renderer while the host reads its files. The host is built in
  // the same tick, before any IPC call from the page can arrive.
  window.onFocusChange = focused => runtime.windowFocus(focused);
  powerMonitor.on('resume', () => runtime.resume());

  // The page asks for its port when its preload runs, on every load; only the app's own window may have one.
  ipcMain.on(HOST_PORT_REQUEST, e => {
    if (!window.isTrustedSender(e)) return;
    runtime.connectPort(e.sender);
  });

  // Load the persisted cloud session only after Electron is ready so OS keychain (`safeStorage`) is initialized.
  account.init();
  keepAwake.reload();
  const signedIn = account.current;
  const telemetry = getMainTelemetry();

  if (signedIn?.accountId) {
    telemetry.identify(signedIn.accountId);
  }

  telemetry.setSuperProperties({
    feature_flags: savedFeatureFlags(app.getPath('userData')),
  });

  const opened = {
    is_signed_in: Boolean(signedIn),
    host_mode: useServer ? ('local-server' as const) : ('in-process' as const),
    startup_ms: elapsedMs(),
  };

  reportOpened = projectCount => {
    reportOpened = () => {};

    telemetry.track('app_opened', {
      ...opened,
      ...(projectCount !== undefined && {project_count: projectCount}),
    });
  };

  setTimeout(() => reportOpened(), OPENED_WAIT_MS).unref();

  const remoteStorage =
    signedIn && account.usesRemoteHost
      ? {serverUrl: signedIn.serverUrl, token: signedIn.token}
      : undefined;

  if (remoteStorage) {
    // Best-effort sync of local `gh auth token` at launch when signed in.
    void account.syncGhToken().catch(() => {});
    // Resume any pending background upload from an earlier fast sign-in.
    account.resumeBackgroundSyncIfNeeded();
  }

  if (server) {
    // Started before the window, so it reads its files (or connects to Cloud SQL) while Chromium loads the page.
    void runtime.bootLocal(() => tabs, remoteStorage);
    window.open();
    mark('window-created');
  } else {
    window.open();
    mark('window-created');
    await runtime.bootLocal(() => tabs, remoteStorage);
  }

  void runtime.projectCount().then(
    count => reportOpened(count),
    () => reportOpened(),
  );

  mark('host-built');
  // Read from the data folder directly, so previews never wait on the host (or need it, with the server on).
  handlePreviews(
    threadId => threadAttachmentsDir(app.getPath('userData'), threadId),
    () => stagedDir(app.getPath('userData')),
    () => runtime.previewAuth(),
  );

  window.onClosed = () => runtime.stopFileWatch();
  // Cache the merged handler table per (runtime.handlers(), appHandlers) pair so sign-in/out or profile
  // switches that replace appHandlers in server mode always invalidate the cached table.
  let cachedRuntimeHandlers: ReturnType<typeof runtime.handlers> | undefined;
  let cachedAppHandlers: typeof appHandlers | undefined;
  let cachedMergedHandlers: Handlers | undefined;
  const dispatcher = new Dispatcher(
    () => {
      const current = runtime.handlers();

      if (
        current !== cachedRuntimeHandlers ||
        appHandlers !== cachedAppHandlers ||
        !cachedMergedHandlers
      ) {
        cachedRuntimeHandlers = current;
        cachedAppHandlers = appHandlers;
        cachedMergedHandlers = {...current, ...appHandlers} as Handlers;
      }

      return cachedMergedHandlers;
    },
    (name, err) => {
      getMainTelemetry().captureError(err, {
        error_source: 'host_rpc',
        method: name,
        handled: true,
      });
    },
  );

  // The find bar's page may only drive find; the window's may make every call.
  ipcAdapter(
    dispatcher,
    (e, name) => window.isTrustedSender(e) || find.isBarCall(e, name),
  );

  const contents = window.browserWindow?.webContents;
  contents?.once('did-finish-load', () => mark('page-loaded'));
  // The renderer's first paint; after it the user sees the app.
  window.browserWindow?.once('ready-to-show', () => mark('first-paint'));
  // Main-process time spent answering the renderer's first calls (thread, usage) shows up as stalls here.
  finishAfterLoopProbe(6000);
  updater.start();

  const syncVoiceShortcut = (enabled: boolean) => {
    if (enabled && !unregisterVoiceShortcut) {
      unregisterVoiceShortcut = registerVoiceShortcut(() => {
        const bw = window.browserWindow;

        if (bw && !bw.isDestroyed()) {
          if (bw.isMinimized()) bw.restore();
          bw.show();
          bw.focus();
        }

        window.push('voiceToggle', null);
      });
    } else if (!enabled && unregisterVoiceShortcut) {
      unregisterVoiceShortcut();
      unregisterVoiceShortcut = undefined;
    }
  };

  syncVoiceShortcut(savedFeatureFlags(app.getPath('userData')).voiceControl);
  events.subscribe((name, payload) => {
    if (name !== 'settingsChanged') return;
    const flags = (payload as {featureFlags?: {voiceControl?: boolean}} | null)
      ?.featureFlags;

    if (typeof flags?.voiceControl === 'boolean') {
      syncVoiceShortcut(flags.voiceControl);
    }
  });

  app.on('activate', () => {
    // A test instance's hidden window comes out when the user clicks its Dock icon. show() opens a closed window too.
    if (hiddenWindow) window.show();
    else if (BrowserWindow.getAllWindows().length === 0) window.open();
  });
});

let quitReady = false;
let quitting = false;
/** The quit dialog is up (or about to be); another Cmd+Q meanwhile is the same request. */
let askingToQuit = false;

/** Longest a quit may take in all; past it the app exits anyway rather than linger as an invisible process. */
const QUIT_HARD_MS = QUIT_SNAPSHOT_MS + 4000;

/** Commands the agent left running in the background, wherever the host runs; 0 when it can't say. */
function runningJobs(): Promise<number> {
  return runtime.runningJobs();
}

/** Asks before quitting stops commands the agent left running in the background; false when the user stays. */
async function confirmStopJobs(): Promise<boolean> {
  const running = await runningJobs();
  if (!running) return true;
  const options = {
    type: 'question' as const,
    buttons: ['Quit and stop them', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message:
      running === 1
        ? 'A command is still running.'
        : `${running} commands are still running.`,
    detail:
      'Quitting stops them. The agent is told they ended when you open the thread again.',
  };

  const win = window.browserWindow;

  return (
    (win
      ? dialog.showMessageBoxSync(win, options)
      : dialog.showMessageBoxSync(options)) === 0
  );
}

app.on('before-quit', event => {
  if (quitReady) return;
  // Hold the quit until the last snapshots are written, then quit for real.
  event.preventDefault();
  if (quitting || askingToQuit) return;
  askingToQuit = true;
  void confirmStopJobs().then(go => {
    askingToQuit = false;
    if (!go || quitting) return;
    quitting = true;
    // MCP servers and terminals have no deadline of their own; a hung one mustn't keep the app alive.
    setTimeout(() => app.exit(0), QUIT_HARD_MS).unref();
    void shutdown().finally(() => {
      quitReady = true;
      app.quit();
    });
  });
});

// `electron-vite dev` restarts the app by SIGTERM on every main-process rebuild. Quit explicitly, and exit outright
// if the app isn't ready yet, when app.quit() would be dropped and the old instance would linger.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => (app.isReady() ? app.quit() : app.exit(0)));
}

// A dev instance whose dev server died is reparented to launchd/init on POSIX; nothing would ever stop it.
if (process.env.ELECTRON_RENDERER_URL && process.platform !== 'win32') {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) app.quit();
  }, 2000).unref();
}

// The lock file also goes when the process exits; a copy killed outright leaves it, and the next one takes it over.
app.on('will-quit', () => {
  safeDispose(() => keepAwake.dispose());
  dataLock?.release();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
