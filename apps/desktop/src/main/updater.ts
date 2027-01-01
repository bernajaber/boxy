import {existsSync} from 'node:fs';
import {join} from 'node:path';

import type {Handlers} from '@n8n-werk/host';
import type {
  ReleaseInfo,
  RunningWork,
  UpdateInstallSource,
  UpdateState,
} from '@n8n-werk/protocol/host-api/ipc';
import {app, autoUpdater as nativeAutoUpdater, BrowserWindow} from 'electron';
import type {AppUpdater, UpdateDownloadedEvent} from 'electron-updater';

import {installAppImage, relaunchAppImage} from './appimage-update';
import {getMainTelemetry} from './telemetry';

type UpdateHandlers = Pick<
  Handlers,
  | 'updateState'
  | 'updateCheck'
  | 'updateInstall'
  | 'updateCancelRestart'
  | 'updateRunningWork'
>;

/** How often a running app looks for a new release. */
const CHECK_EVERY_MS = 30 * 60 * 1000;
/** The first check waits until startup is over. */
const FIRST_CHECK_MS = 15_000;
/** Longest the clean shutdown may hold up an install; past it the update installs anyway. */
const INSTALL_SHUTDOWN_MS = 8000;
/** Hard ceiling on macOS for Squirrel.Mac to stage and quit after windows are hidden, so a failed install never lingers. */
const INSTALL_FORCE_EXIT_BACKSTOP_MS = 60_000;
/** How often a restart that waits for agents looks whether they're done. */
const IDLE_POLL_MS = 2000;
/**
 * How long nothing may be running before that restart goes ahead: time for the user to call it off, and for a queued
 * message or another agent's answer to start the next turn.
 */
const IDLE_GRACE_MS = 10_000;
/** Where the release list and notes come from: the public repo updates are published to (electron-builder.yml). */
const RELEASES_URL =
  'https://api.github.com/repos/bernajaber/boxy/releases?per_page=10';

/** How many releases Settings › Updates lists. */
const RELEASES_SHOWN = 5;

const TRANSIENT_UPDATER_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
]);

const TRANSIENT_UPDATER_MESSAGE =
  /net::ERR_|\bHttpError\b|Unable to find latest version on GitHub|Cannot find latest|GitHub answered|fetch failed|socket hang up|network timeout|timed out|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_)/i;

/** Expected offline/network/HTTP feed-fetch failures during update checks or downloads. */
export function isTransientUpdaterError(
  error: Error,
  stage: 'check' | 'download' | 'install',
): boolean {
  if (stage === 'install') return false;

  if (
    error.name === 'HttpError' ||
    error.name === 'AbortError' ||
    error.name === 'TimeoutError'
  ) {
    return true;
  }

  const withCode = error as Error & {
    code?: unknown;
    statusCode?: unknown;
    cause?: {code?: unknown};
  };

  if (typeof withCode.statusCode === 'number' && withCode.statusCode >= 400) {
    return true;
  }

  const code =
    typeof withCode.code === 'string'
      ? withCode.code
      : typeof withCode.cause?.code === 'string'
        ? withCode.cause.code
        : undefined;

  if (
    code &&
    (TRANSIENT_UPDATER_CODES.has(code) || code.startsWith('UND_ERR_'))
  ) {
    return true;
  }

  return TRANSIENT_UPDATER_MESSAGE.test(error.message ?? '');
}

/** The newest published releases, drafts and pre-releases left out. */
async function fetchReleases(): Promise<ReleaseInfo[]> {
  const res = await fetch(RELEASES_URL, {
    headers: {Accept: 'application/vnd.github+json'},
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const list = (await res.json()) as {
    tag_name: string;
    body?: string | null;
    draft?: boolean;
    prerelease?: boolean;
  }[];

  return list
    .filter(
      r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name),
    )
    .slice(0, RELEASES_SHOWN)
    .map(r => ({
      version: r.tag_name.replace(/^v/, ''),
      // The release workflow appends a machine-readable receipt for recovery.
      notes: (r.body ?? '')
        .replace(/\r?\n\r?\n<!-- werk-release \{[^\n]*\} -->\s*$/, '')
        .trim(),
    }));
}

/**
 * Keeps the app on the latest release published to GitHub (see `publish` in electron-builder.yml): checks on launch
 * and every 30 minutes (including while an update is already staged), downloads in the background, and installs on
 * restart. The dev build doesn't update.
 */
export class Updater {
  private state: UpdateState;
  /** The version already downloaded and staged for install, so re-checks don't re-download it or drop it on error. */
  private readyVersion?: string;
  private appImageUpdate?: UpdateDownloadedEvent;
  private checking = false;
  private updater?: AppUpdater;
  /** The next look at whether agents are done, while a restart waits for them. */
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** Where the user triggered the pending restart, forwarded to `update_installed` telemetry. */
  private installSource?: UpdateInstallSource;
  /** Whether the pending restart was triggered as `'now'` or `'idle'`, forwarded to `update_installed` telemetry. */
  private installMode?: 'now' | 'idle';

  constructor(
    private readonly onChange: (state: UpdateState) => void,
    /** Stops the app cleanly (snapshots, shells) before the update replaces it. */
    private readonly beforeInstall: () => Promise<void>,
    /** What a restart would cut short; null when that can't be told. */
    private readonly runningWork: () => Promise<RunningWork | null>,
  ) {
    const disabledReason = Updater.disabledReason();
    this.state = {
      version: app.getVersion(),
      status: disabledReason ? 'disabled' : 'idle',
      ...(disabledReason && {disabledReason}),
    };
  }

  private static disabledReason(): UpdateState['disabledReason'] {
    if (!app.isPackaged) return 'dev';

    if (
      !(process.env.WERK_UPDATE_FEED || process.env.LOOP_UPDATE_FEED) &&
      typeof process.resourcesPath === 'string' &&
      process.resourcesPath &&
      existsSync(join(process.resourcesPath, 'local-build.json'))
    ) {
      return 'local-build';
    }

    // Running Squirrel.Mac from ~/Downloads or a mounted DMG (App Translocation) fails macOS's
    // same-bundle self-update check and can trigger App Management prompts. E2E update tests
    // set LOOP_UPDATE_FEED to test against a temporary copy.
    if (
      process.platform === 'darwin' &&
      !(process.env.WERK_UPDATE_FEED || process.env.LOOP_UPDATE_FEED) &&
      typeof app.isInApplicationsFolder === 'function' &&
      !app.isInApplicationsFolder()
    ) {
      return 'not-in-applications';
    }

    return undefined;
  }

  start(): void {
    // End-to-end tests (scripts/e2e-update.mjs) serve releases from a local folder instead of GitHub.
    const feed = process.env.WERK_UPDATE_FEED || process.env.LOOP_UPDATE_FEED;
    // Disabled builds (dev or outside /Applications) don't update, but still list recent releases.
    if (!feed) void this.refreshReleases();
    if (this.state.status === 'disabled') return;
    setTimeout(
      () => void this.check(),
      Number(
        process.env.WERK_UPDATE_FIRST_CHECK_MS ||
          process.env.LOOP_UPDATE_FIRST_CHECK_MS,
      ) || FIRST_CHECK_MS,
    ).unref();

    setInterval(() => void this.check(), CHECK_EVERY_MS).unref();
  }

  private async loadUpdater(): Promise<AppUpdater> {
    if (this.updater) return this.updater;
    const {autoUpdater} = (await import('electron-updater')).default;
    const feed = process.env.WERK_UPDATE_FEED || process.env.LOOP_UPDATE_FEED;
    if (feed) autoUpdater.setFeedURL({provider: 'generic', url: feed});
    // Check first, then download only when the release is newer than what's already staged.
    // Keep autoInstallOnAppQuit false so MacUpdater doesn't hand the first downloaded zip to Squirrel.Mac
    // right away: if a newer release downloads later in the same session, quitAndInstall() hands over the latest zip.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on('checking-for-update', () => {
      if (!this.readyVersion) this.set({status: 'checking'});
    });

    autoUpdater.on('update-not-available', () => {
      if (!this.readyVersion) this.set({status: 'latest'});
    });

    autoUpdater.on('update-available', info => {
      if (
        info.version === this.readyVersion ||
        (this.appImageUpdate && this.state.status === 'installing')
      )
        return;
      getMainTelemetry().track('update_available', {version: info.version});
      this.set({status: 'downloading', next: info.version, percent: 0});
      void autoUpdater.downloadUpdate().catch(() => {
        // The 'error' listener restores readyVersion or records the error.
      });
    });

    autoUpdater.on('download-progress', p =>
      this.set({status: 'downloading', percent: Math.round(p.percent)}),
    );

    autoUpdater.on('update-downloaded', info => {
      this.readyVersion = info.version;
      if (process.platform === 'linux' && process.env.APPIMAGE)
        this.appImageUpdate = info;
      getMainTelemetry().track('update_downloaded', {version: info.version});
      this.set({status: 'ready', next: info.version, percent: 100});
    });

    autoUpdater.on('error', e => this.handleError(e));

    this.updater = autoUpdater;

    return autoUpdater;
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = {...this.state, ...patch};
    if (patch.status && patch.status !== 'error') delete this.state.error;
    this.onChange(this.state);
  }

  private handleError(e: Error): void {
    const stage: 'check' | 'download' | 'install' =
      this.state.status === 'downloading'
        ? 'download'
        : this.state.status === 'installing'
          ? 'install'
          : 'check';

    const telemetry = getMainTelemetry();
    telemetry.track('update_failed', {stage});

    if (!isTransientUpdaterError(e, stage)) {
      telemetry.captureError(e, {error_source: 'updater', handled: true});
    }

    // A download that's already done stays installable even if a later check or newer download fails.
    if (this.readyVersion) {
      // A background check may finish while the AppImage is being copied.
      if (this.appImageUpdate && stage === 'install') return;
      if (
        this.state.status !== 'ready' ||
        this.state.next !== this.readyVersion
      )
        this.set({status: 'ready', next: this.readyVersion, percent: 100});

      return;
    }

    this.set({status: 'error', error: e.message});
  }

  private async check(): Promise<UpdateState> {
    // A release published since the last look shows up in the list even while an update downloads or waits.
    if (
      this.state.status !== 'disabled' &&
      !(process.env.WERK_UPDATE_FEED || process.env.LOOP_UPDATE_FEED)
    )
      void this.refreshReleases();

    // Busy: nothing to look for. Keep checking when `ready` so a newer release replaces the staged one.
    if (
      this.checking ||
      ['disabled', 'checking', 'downloading', 'installing'].includes(
        this.state.status,
      )
    )
      return this.state;

    this.checking = true;

    try {
      const updater = await this.loadUpdater();
      await updater.checkForUpdates();
    } catch (e) {
      this.handleError(e as Error);
    } finally {
      this.checking = false;
    }

    return this.state;
  }

  /** Fetches the release list; a failure keeps the last one, since it's only informational. */
  private async refreshReleases(): Promise<void> {
    try {
      this.set({releases: await fetchReleases()});
    } catch {
      // Offline or rate-limited: the next check tries again.
    }
  }

  /** Restarts once no agent is working and no message waits for its turn: at once when that's already so. */
  private async restartWhenIdle(source?: UpdateInstallSource): Promise<void> {
    if (this.state.status !== 'ready' || this.state.restart) return;
    this.installSource = source;
    this.installMode = 'idle';
    // Told to the windows only if there's something to wait for, so an idle app just restarts.
    this.state = {...this.state, restart: {work: null}};
    await this.lookIfIdle(true);
  }

  private async restartNow(source?: UpdateInstallSource): Promise<void> {
    if (source) this.installSource = source;
    this.installMode = 'now';
    await this.install();
  }

  private cancelRestart(): void {
    this.installSource = undefined;
    this.installMode = undefined;
    if (!this.state.restart) return;
    this.stopWaiting();
    this.set({});
  }

  private stopWaiting(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    delete this.state.restart;
  }

  private async lookIfIdle(first = false): Promise<void> {
    const waiting = this.state.restart;
    const work = await this.runningWork().catch(() => null);
    // Called off, or restarted by hand, meanwhile.
    if (!waiting || this.state.restart !== waiting) return;

    // Background commands don't hold it: a dev server never ends. A newer version may be downloading: that one, then.
    const idle =
      this.state.status === 'ready' &&
      work !== null &&
      !work.agents.length &&
      !work.queued;

    const grace = first ? 0 : IDLE_GRACE_MS;
    const at = idle ? (waiting.at ?? Date.now() + grace) : undefined;

    if (at !== undefined && Date.now() >= at) {
      await this.install();

      return;
    }

    const next = {work, ...(at !== undefined && {at})};
    if (first || JSON.stringify(next) !== JSON.stringify(waiting))
      this.set({restart: next});
    this.idleTimer = setTimeout(
      () => void this.lookIfIdle(),
      at === undefined
        ? IDLE_POLL_MS
        : Math.min(IDLE_POLL_MS, Math.max(0, at - Date.now())),
    );
  }

  /** Stops the app and restarts it into the downloaded update. */
  private async install(): Promise<void> {
    if (this.state.status !== 'ready' || !this.updater) return;
    const source = this.installSource;
    const mode = this.installMode;
    this.installSource = undefined;
    this.installMode = undefined;
    this.stopWaiting();
    const nextVersion = this.readyVersion ?? this.state.next;

    const appImageUpdate = this.appImageUpdate;

    if (appImageUpdate) {
      this.set({status: 'installing'});

      try {
        await installAppImage(
          process.env.APPIMAGE ?? '',
          appImageUpdate,
          relaunchAppImage,
        );
      } catch (error) {
        this.appImageUpdate = undefined;
        this.readyVersion = undefined;
        this.handleError(error as Error);

        return;
      }
    }

    if (nextVersion) {
      getMainTelemetry().track('update_installed', {
        version: nextVersion,
        ...(source && {source}),
        ...(mode && {mode}),
      });
    }

    if (!appImageUpdate) this.set({status: 'installing'});
    // The shutdown and the bundle swap take several seconds; hide the windows so the click visibly does something.
    for (const win of BrowserWindow.getAllWindows()) win.hide();
    // A hung MCP server or shell mustn't keep the update from installing.
    let shutdownTimedOut = false;
    await Promise.race([
      this.beforeInstall().catch(() => undefined),
      new Promise<void>(resolve =>
        setTimeout(() => {
          shutdownTimedOut = true;
          resolve();
        }, INSTALL_SHUTDOWN_MS),
      ),
    ]);

    // With autoInstallOnAppQuit = false on macOS, Squirrel.Mac only fetches and unpacks the staged zip after
    // quitAndInstall() is called. Wait until nativeAutoUpdater finishes staging ShipIt before arming the
    // force-exit fallback so we don't kill the process mid-extract.
    let forceExitArmed = false;

    const armForceExit = (delayMs = INSTALL_SHUTDOWN_MS) => {
      if (forceExitArmed) return;
      forceExitArmed = true;
      setTimeout(() => app.exit(0), delayMs).unref();
    };

    if (process.platform === 'darwin' && nativeAutoUpdater) {
      nativeAutoUpdater.once('update-downloaded', () => armForceExit());
      nativeAutoUpdater.once('error', () => armForceExit(0));
      setTimeout(() => armForceExit(0), INSTALL_FORCE_EXIT_BACKSTOP_MS).unref();
    } else {
      armForceExit();
    }

    if (appImageUpdate) app.quit();
    else if (process.platform === 'win32')
      // Per-user NSIS install: upgrade silently when shutdown finished cleanly; if shutdown
      // timed out (child processes may still hold file locks), run non-silently so NSIS can
      // surface retry/close prompts instead of failing silently.
      this.updater.quitAndInstall(!shutdownTimedOut, true);
    else this.updater.quitAndInstall();
  }

  handlers(): UpdateHandlers {
    return {
      updateState: () => this.state,
      updateCheck: () => this.check(),
      updateInstall: (when, source) =>
        when === 'idle'
          ? this.restartWhenIdle(source)
          : this.restartNow(source),
      updateCancelRestart: () => this.cancelRestart(),
      updateRunningWork: () => this.runningWork(),
    };
  }
}
