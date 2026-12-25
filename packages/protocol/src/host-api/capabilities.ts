import type {invokeChannels, pushChannels} from './ipc-channels.ts';

/**
 * Where a call can be served. `portable` calls only need the host's data folder, git and the sandbox, so any host
 * (the desktop app, a headless server on the laptop, a cloud container) can answer them. `local-only` calls need the
 * machine the user sits at: a native dialog, the file manager, a shell attached to a terminal, the dev build's tools.
 * Clients talking to a remote host hide what it can't do.
 */
export type Capability = 'portable' | 'local-only';

type InvokeName = keyof typeof invokeChannels;
type PushName = keyof typeof pushChannels;

const LOCAL_ONLY_INVOKES = [
  'pickFolders',
  'listGitHubRepos',
  'cloneGitHubRepo',
  'createWorkspaceFolder',
  'wslDistros',
  'saveThreadExport',
  'openThreadImport',
  'openAttachment',
  'saveImage',
  'openPlace',
  'openSkill',
  'themes',
  'openThemes',
  'iconThemes',
  'openIconThemes',
  'keymap',
  'openKeymap',
  'scanImports',
  'runImport',
  'filePath',
  'openFile',
  'pagePath',
  'openPage',
  'savePage',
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
  'listPorts',
  'stopPort',
  'listScripts',
  'createScript',
  'updateScript',
  'deleteScript',
  'createHook',
  'updateHook',
  'deleteHook',
  'runScript',
  'stopScript',
  'listAgentSessions',
  'searchAgentSessions',
  'revealAgentSessionFile',
  'readAgentSessionTranscript',
  'importAgentSession',
  'watchFiles',
  'unwatchFiles',
  'watchCheckout',
  'unwatchCheckout',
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
  'subscriptionCliStatus',
  'signInSubscription',
  'cancelSubscriptionSignIn',
  'voiceMicStatus',
  'voiceRequestMicPermission',
  'contextMenuAction',
  'setTitleBarOverlay',
  'takePendingMcpInstall',
] as const satisfies readonly InvokeName[];

/**
 * Terminal tabs aren't here: every host serves them for the places whose shells it can reach (a project's cloud
 * machine). Tabs on the user's own computer are the desktop app's, which answers those calls itself.
 */
const LOCAL_ONLY_PUSHES = [
  'fullscreenChanged',
  'frameEscape',
  'closeKey',
  'newKey',
  'newTabKey',
  'settingsKey',
  'tabKey',
  'navHistory',
  'browserChanged',
  'findShow',
  'findResult',
  'findEditor',
  'updateChanged',
  'keepAwakeChanged',
  'filesChanged',
  'checkoutChanged',
  'themesChanged',
  'iconThemesChanged',
  'keymapChanged',
  'accountChanged',
  'scriptsChanged',
  'threadImportRequested',
  'mcpInstallRequested',
  'voiceToggle',
  'contextMenu',
] as const satisfies readonly PushName[];

export type LocalInvokeName = (typeof LOCAL_ONLY_INVOKES)[number];
export type LocalPushName = (typeof LOCAL_ONLY_PUSHES)[number];

/** What the host a client is connected to can do beyond the portable calls every host serves. */
export interface HostCapabilities {
  /** The host runs on the machine the user sits at, so `local-only` calls work. */
  local: boolean;
}

const localInvokes: ReadonlySet<string> = new Set(LOCAL_ONLY_INVOKES);
const localPushes: ReadonlySet<string> = new Set(LOCAL_ONLY_PUSHES);

/** Shells the host runs (on cloud machines) have ids starting with this; the desktop app's own don't. */
export const HOST_TERMINAL_PREFIX = 'cloud:';

const PLACE_CALLS: ReadonlySet<string> = new Set([
  'getTabs',
  'openTerminalTab',
  'restartTab',
  'renameTab',
  'closeTab',
  'adoptTabs',
]);

const SHELL_CALLS: ReadonlySet<string> = new Set([
  'terminalSnapshot',
  'terminalWrite',
  'terminalResize',
  'terminalClear',
]);

/**
 * For the desktop app, which answers terminal calls for this computer itself: whether a terminal call is about a
 * cloud machine's tabs or shells, which the host serves instead. Other calls: false.
 */
export function hostTerminalCall(
  name: string,
  args: readonly unknown[],
): boolean {
  const [first] = args;
  if (PLACE_CALLS.has(name))
    return (first as {placement?: string} | undefined)?.placement === 'cloud';
  if (SHELL_CALLS.has(name))
    return typeof first === 'string' && first.startsWith(HOST_TERMINAL_PREFIX);

  return false;
}

export const invokeCapability = (name: InvokeName): Capability =>
  localInvokes.has(name) ? 'local-only' : 'portable';

export const pushCapability = (name: PushName): Capability =>
  localPushes.has(name) ? 'local-only' : 'portable';
