import type {FeatureFlagId} from '@n8n-werk/protocol';

/**
 * What Electron main and the server process (`src/server`) say to each other over the utility process's own channel,
 * as `RpcPeer` calls and pushes. The server asks main for what needs Electron (dialogs, notifications,
 * the built-in browser, hidden windows); main tells the server about the window and asks it about running work.
 */

/** Sent by main as the `start` push, before anything else: what the server builds its host from. */
export interface ServerStart {
  dataDir: string;
  homeDir: string;
  legacyDataDirs?: string[];
  appSkillsDir: string;
  /** The folder watcher's thread, as the build wrote it beside main. */
  watchThread: string;
  app: {version: string; electron?: string};
  featureFlags?: Partial<Record<FeatureFlagId, boolean>>;
  /** Where the login shell's PATH is cached; absent in the dev build, which already has the terminal's. */
  shellPathCache?: string;
  /** Whether the app is running as a packaged bundle (`app.isPackaged`). */
  isPackaged?: boolean;
  /** Whether the window is in front when the server starts. */
  focused: boolean;
  /** When signed into a cloud account supporting `POST /api/storage`, use Cloud SQL as the single source of truth. */
  remoteStorage?: {serverUrl: string; token: string};
  /** Signed-in account ID so `desktop-server` shares the same telemetry `distinct_id` as `desktop-main`. */
  account?: {id: string};
}

/** Calls the server makes to main; each answers with a promise. */
const MAIN_BRIDGE_CALLS = [
  'openPath',
  'trashItem',
  'openExternal',
  'pickFolders',
  'pickSaveFile',
  'pickOpenFile',
  'takeDevHubImport',
  'openInBrowser',
  'inspectPage',
  /** `(threadId, method, args)`: a `BrowserControl` method on that thread's browser. */
  'browser',
] as const;

export type MainBridgeCall = (typeof MAIN_BRIDGE_CALLS)[number];

/** Pushes from the server to main. `ready` comes once the host is built and serving. */
export type ServerPush =
  | 'ready'
  | 'startError'
  | 'showItemInFolder'
  | 'notify'
  | 'agentsWorking'
  | 'closePlace'
  | 'closeProject'
  | 'accountUnauthorized'
  | 'telemetryEnabled';

/** Calls main makes to the server. */
export type ServerCall =
  | 'placeFolders'
  | 'runningJobs'
  | 'projectCount'
  | 'dispose';

/** Pushes from main to the server. */
export type MainPush =
  | 'start'
  | 'windowFocus'
  | 'notificationClicked'
  | 'resume';

/** Not an RPC message: main hands the server a window's end of a port as `{t: CLIENT_MESSAGE}`, the port transferred. */
export const CLIENT_MESSAGE = 'client';
