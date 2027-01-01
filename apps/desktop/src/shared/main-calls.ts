/**
 * Calls Electron main serves itself, whichever process runs the host: terminals and tabs, the built-in browser, find,
 * the dev build's data folder and the updater. With the local server on, the preload sends these to main and every
 * other call to the server (`src/server`). Main checks this list against what it serves (`AppHandlers`), so a call
 * added to one and not the other fails the typecheck.
 */
export const MAIN_CALLS = [
  'getTabs',
  'openTerminalTab',
  'restartTab',
  'renameTab',
  'closeTab',
  'adoptTabs',
  'terminalSnapshot',
  'terminalWrite',
  'terminalResize',
  'terminalClear',
  'terminalShellConfig',
  'setTerminalShellConfig',
  'listInstalledFonts',
  'terminalAppearance',
  'browserTabs',
  'browserOpen',
  'browserClose',
  'browserNavigate',
  'browserGo',
  'browserSetBounds',
  'browserSetCurrent',
  'browserThumb',
  'findOpen',
  'findQuery',
  'findStep',
  'findClose',
  'findRefresh',
  'findEditorResult',
  'devData',
  'devDataUse',
  'devDataDelete',
  'devDataReveal',
  'devAppearance',
  'updateState',
  'updateCheck',
  'updateInstall',
  'updateCancelRestart',
  'updateRunningWork',
  'fullDiskAccessStatus',
  'openFullDiskAccessSettings',
  'cliInstallStatus',
  'installCli',
  'uninstallCli',
  'factoryResetWorktrees',
  'factoryReset',
  'takeFactoryReset',
  'keepAwake',
  'setKeepAwake',
  'accountStatus',
  'accountSignIn',
  'accountSignOut',
  'accountDismissUnexpectedSignOut',
  'accountSetServerUrl',
  'accountSetAutoSync',
  'accountSyncUpload',
  'accountSyncDownload',
  'accountCancelSync',
  'accountCancelSignIn',
  'accountStorageUsage',
  'accountOptimizeStorage',
  'syncGhToken',
  'voiceMicStatus',
  'voiceRequestMicPermission',
  'contextMenuAction',
  'setTitleBarOverlay',
  'takeFrameGesture',
  'takePendingMcpInstall',
  'takePendingScratchpadLink',
] as const;

export type MainCall = (typeof MAIN_CALLS)[number];

/** Passed to the window's preload when the host runs in the server process. */
export const SERVER_ARG = '--n8n-werk-server';
/** With `SERVER_ARG`: the server copies the files into its database before it answers, so the page says why it waits. */
export const MOVING_DATA_ARG = '--n8n-werk-moving-data';
/** Passed to the window's preload when the app is running as a packaged bundle (`app.isPackaged`). */
export const PACKAGED_ARG = '--n8n-werk-packaged';
/** Passed to the window's preload when telemetry is disabled by process environment variables. */
export const TELEMETRY_DISABLED_ARG = '--n8n-werk-telemetry-disabled';
/** Passed to the window's preload when the user-interview webhook (`WERK_INTERVIEW_URL`) is configured. */
export const INTERVIEW_ENABLED_ARG = '--n8n-werk-interview-enabled';
/** Coarse OS version passed from main to the sandboxed preload for renderer telemetry. */
export const OS_VERSION_ARG_PREFIX = '--n8n-werk-os-version=';
/** Normalized Linux distro ID passed from main to the sandboxed preload for renderer telemetry. */
export const OS_DISTRO_ARG_PREFIX = '--n8n-werk-os-distro=';
/** Desktop packaging distribution passed from main to the sandboxed preload for renderer telemetry. */
export const DISTRIBUTION_ARG_PREFIX = '--n8n-werk-distribution=';

/** Main hands the window its port to the server on this channel; the preload asks for one on `HOST_PORT_REQUEST`. */
export const HOST_PORT_CHANNEL = 'n8n-werk:host-port';
export const HOST_PORT_REQUEST = 'n8n-werk:host-port-request';
