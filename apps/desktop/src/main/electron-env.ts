import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

import {
  type DesktopShell,
  type HostEnv,
  plainCipher,
  sharpImages,
} from '@n8n-werk/host/desktop';
import {localSandboxes} from '@n8n-werk/sandbox';
import {app, dialog, Notification, shell} from 'electron';

import {takeDevHubImport} from './devhub-import';
import {inspectPage} from './page-inspector';
import {getMainTelemetry} from './telemetry';
import type {MainWindow} from './window';

const exec = promisify(execFile);

/**
 * What main does for the host that needs Electron; `onNotificationClick` tells the host which thread to open, and
 * `onAgentsWorking` hears from it whether agents are working.
 */
export function desktopShell(
  window: MainWindow,
  browser: DesktopShell['browser'] | undefined,
  onNotificationClick: (threadId: string) => void,
  onAgentsWorking: (working: boolean) => void,
): DesktopShell {
  return {
    ...(browser ? {browser} : {}),
    agentsWorking: onAgentsWorking,
    openPath: path => shell.openPath(path),
    showItemInFolder: path => shell.showItemInFolder(path),
    openExternal: url => shell.openExternal(url),
    trashItem: path => shell.trashItem(path),
    async pickFolders(defaultPath) {
      const win = window.browserWindow;
      if (!win) return [];
      const result = await dialog.showOpenDialog(win, {
        title: 'Add folders',
        properties: ['openDirectory', 'createDirectory', 'multiSelections'],
        defaultPath,
      });

      return result.canceled ? [] : result.filePaths;
    },
    async pickSaveFile(defaultPath, filter, title) {
      const win = window.browserWindow;
      if (!win) return null;
      const result = await dialog.showSaveDialog(win, {
        title,
        defaultPath,
        filters: [filter],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });

      return result.canceled || !result.filePath ? null : result.filePath;
    },
    takeDevHubImport,
    async pickOpenFile(filter) {
      const win = window.browserWindow;
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        title: 'Import thread',
        properties: ['openFile'],
        filters: [filter],
      });

      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    notify({title, body, threadId}) {
      if (!Notification.isSupported()) return;
      const note = new Notification({title, body});

      note.on('click', () => {
        window.show();
        if (threadId) onNotificationClick(threadId);
      });

      note.show();
    },
    inspectPage,
    async openInBrowser(path) {
      const browser = await app
        .getApplicationInfoForProtocol('https://')
        .catch(() => null);

      if (process.platform === 'darwin' && browser?.path) {
        await exec('open', ['-a', browser.path, path]);
      } else {
        await shell.openExternal(pathToFileURL(path).href);
      }
    },
  };
}

/**
 * The skills shipped with the app: copied next to it by electron-builder (extraResources), read from the repo in dev.
 */
function appSkillsDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'skills')
    : join(app.getAppPath(), '..', '..', 'packages', 'host', 'skills');
}

/**
 * The folder watcher's thread (packages/host/src/dir-watch.ts), which the build writes beside main as a program of its
 * own (electron.vite.config.ts).
 */
const WATCH_THREAD = join(__dirname, 'dir-watch-thread.js');

/**
 * What the host is told about where it runs that plain values can carry, so the server process gets the same as an
 * in-process host: the current userData folder (which the dev build can switch), the app, its skills and its watch
 * thread. Flags start from the host's defaults (`bootHost`).
 */
export function hostBasics(): Pick<
  HostEnv,
  'dataDir' | 'homeDir' | 'app' | 'appSkillsDir' | 'watchThread'
> & {
  app: NonNullable<HostEnv['app']>;
  appSkillsDir: string;
  watchThread: string;
} {
  return {
    dataDir: app.getPath('userData'),
    homeDir: homedir(),
    app: {version: app.getVersion(), electron: process.versions.electron},
    appSkillsDir: appSkillsDir(),
    watchThread: WATCH_THREAD,
  };
}

/** The host environment of the desktop app when the host runs in main. */
export function electronEnv(
  window: MainWindow,
  browser: DesktopShell['browser'] | undefined,
  onNotificationClick: (threadId: string) => void,
  onAgentsWorking: (working: boolean) => void,
): HostEnv {
  return {
    ...hostBasics(),
    // Secrets live in auth.json, readable only by the user; the OS keychain is never used.
    cipher: plainCipher,
    images: sharpImages,
    sandboxes: localSandboxes(
      process.platform === 'linux' ? 'bubblewrap' : 'auto',
    ),
    desktop: desktopShell(
      window,
      browser,
      onNotificationClick,
      onAgentsWorking,
    ),
    telemetry: getMainTelemetry(),
  };
}
