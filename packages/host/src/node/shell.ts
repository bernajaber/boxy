import {spawn} from 'node:child_process';
import {join} from 'node:path';

import {previewHandler, stagedDir} from '../canvas/preview';
import {DESKTOP_ONLY, type DesktopShell} from '../env';
import {osPlatform} from '../platform';
import {isPrivateUrl} from '../private-paths';
import {threadAttachmentsDir} from '../stores/workspace/thread-files';
import {PlaywrightBrowser} from './playwright-browser';

/** Whether the host runs on a machine the user isn't sitting at: over SSH, or `LOOP_REMOTE=1`. */
export function isRemote(env: NodeJS.ProcessEnv = process.env): boolean {
  const remote = env.WERK_REMOTE ?? env.LOOP_REMOTE;
  if (remote) return remote !== '0';

  return Boolean(env.SSH_CONNECTION || env.SSH_TTY);
}

/**
 * Whether the browser runs without a window: `LOOP_BROWSER_HEADLESS=1` (or `0` for a window anyway), else on a remote
 * machine and on Linux without a display.
 */
export function browserHeadless(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const headless = env.WERK_BROWSER_HEADLESS ?? env.LOOP_BROWSER_HEADLESS;
  if (headless) return headless !== '0';
  if (isRemote(env)) return true;

  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export interface NodeShellOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** Tells the user something happened (a bot needs them, a routine finished); absent for none. */
  notify?: DesktopShell['notify'];
  /** Where the design kit's files are, for checking pages; absent to read them from the packages. */
  kitDir?: string;
}

const refuse = (): never => {
  throw new Error(DESKTOP_ONLY);
};

/** Opens a link in the default browser of this machine. */
function openLink(url: string): void {
  const {command, args} = osPlatform.openExternalCommand(url);

  try {
    spawn(command, args, {detached: true, stdio: 'ignore', windowsHide: true})
      .on('error', () => {})
      .unref();
  } catch {
    // Nothing to open it with: the link is shown to the user anyway.
  }
}

/**
 * What a host started from a terminal (`loop`) can do on the machine it runs on, without the app: the browser tools and
 * page checks on Playwright's Chromium, notifications the caller shows, and sign-in pages opened in the default
 * browser when the user sits at this machine. Pickers and Finder stay refused, as for any remote client.
 */
export function nodeShell({
  dataDir,
  env = process.env,
  notify,
  kitDir,
}: NodeShellOptions): DesktopShell & {dispose(): Promise<void>} {
  const browser = new PlaywrightBrowser({
    profileDir: join(dataDir, 'cli-browser'),
    headless: browserHeadless(env),
    refuses: url => isPrivateUrl(url, dataDir),
    preview: previewHandler(
      id => threadAttachmentsDir(dataDir, id),
      undefined,
      kitDir,
      () => stagedDir(dataDir),
    ),
  });

  const remote = isRemote(env);

  return {
    browser: {forThread: threadId => browser.forThread(threadId)},
    inspectPage: browser.inspectPage,
    ...(notify && {notify}),
    // MCP sign-in pages: printed by `loop` too, so on a remote machine there's nothing to open here.
    openExternal: async url => {
      if (!remote) openLink(url);
    },
    openPath: async () => refuse(),
    showItemInFolder: refuse,
    pickFolders: async () => refuse(),
    openInBrowser: async () => refuse(),
    dispose: () => browser.close(),
  };
}
