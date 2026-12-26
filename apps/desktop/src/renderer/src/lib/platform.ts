/** Whether the user's machine is a Mac, so its keys are Cmd and Option rather than Ctrl and Alt. */
export const IS_MAC =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/** The user's machine as Node names it, for keys that differ by platform; any that isn't macOS or Windows is Linux's. */
export const PLATFORM: 'darwin' | 'linux' | 'win32' = IS_MAC
  ? 'darwin'
  : typeof navigator !== 'undefined' && navigator.platform.startsWith('Win')
    ? 'win32'
    : 'linux';

export interface ShellPreset {
  value: string;
  label: string;
}

export interface PlatformUiCopy {
  /** Short name of the OS file manager (e.g. Finder, Explorer, file manager). */
  fileManager: string;
  /** Menu/tooltip label for revealing a file or folder in the OS file manager. */
  revealInFileManager: string;
  /** Name of the OS credential store (e.g. macOS Keychain, Windows Credential Manager, your system keyring). */
  credentialStore: string;
  /** Primary command modifier key label (Cmd on macOS, Ctrl on Windows/Linux). */
  primaryMod: 'Cmd' | 'Ctrl';
  /** Default application data folder display path (used as fallback/hint before the host reports it). */
  appDataDir: string;
  /** Default user config folder display path. */
  userDataDir: string;
  /** Fallback display path for the Vim keymap file. */
  keymapPathFallback: string;
  /** Example local folder path for input placeholders. */
  exampleFolderPath: string;
  /** Display path separator for OS path hints. */
  pathSep: '/' | '\\';
  /** Shell command to install Claude Code on this OS. */
  claudeInstallCommand: string;
  /** Description of the local OS sandbox toggle in Settings. */
  localSandboxDescription: string;
  /** Shell executable dropdown presets in Settings › Terminal. */
  terminalShellPresets: readonly ShellPreset[];
  /** Placeholder for the custom shell executable input. */
  terminalCustomShellPlaceholder: string;
  /** Description for the shell launch arguments row. */
  terminalArgsDescription: string;
  /** Placeholder for the shell launch arguments input. */
  terminalArgsPlaceholder: string;
  /** Placeholder for the terminal startup command input. */
  terminalStartupPlaceholder: string;
}

const DEFAULT_SANDBOX_DESC =
  'Limit local shell commands to the workspace and temp folders with the OS sandbox. Full access threads always run unsandboxed.';

const PLATFORM_UI: Record<string, PlatformUiCopy> = {
  darwin: {
    fileManager: 'Finder',
    revealInFileManager: 'Reveal in Finder',
    credentialStore: 'macOS Keychain',
    primaryMod: 'Cmd',
    appDataDir: '~/Library/Application Support/Boxy',
    userDataDir: '~/.boxy',
    keymapPathFallback: '~/.config/boxy/keymap.json',
    exampleFolderPath: '~/dev/team-skills',
    pathSep: '/',
    claudeInstallCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    localSandboxDescription: DEFAULT_SANDBOX_DESC,
    terminalShellPresets: [
      {value: '', label: 'System default ($SHELL)'},
      {value: '/bin/zsh', label: '/bin/zsh'},
      {value: '/bin/bash', label: '/bin/bash'},
      {value: '/opt/homebrew/bin/fish', label: '/opt/homebrew/bin/fish'},
      {value: '/opt/homebrew/bin/nu', label: '/opt/homebrew/bin/nu'},
      {value: '__custom__', label: 'Custom path…'},
    ],
    terminalCustomShellPlaceholder: '/usr/local/bin/zsh',
    terminalArgsDescription:
      'Flags passed on launch. Defaults to -l for a login shell.',
    terminalArgsPlaceholder: '-l',
    terminalStartupPlaceholder: 'source ~/.config/boxy.zsh',
  },
  win32: {
    fileManager: 'Explorer',
    revealInFileManager: 'Show in Explorer',
    credentialStore: 'Windows Credential Manager',
    primaryMod: 'Ctrl',
    appDataDir: '%APPDATA%\\Boxy',
    userDataDir: '%USERPROFILE%\\.boxy',
    keymapPathFallback: '%APPDATA%\\Boxy\\keymap.json',
    exampleFolderPath: 'C:\\dev\\team-skills',
    pathSep: '\\',
    claudeInstallCommand: 'irm https://claude.ai/install.ps1 | iex',
    localSandboxDescription:
      'Runs native Windows commands with dropped privileges, job-object process containment, and low-integrity read-only mode (writable mode does not isolate filesystem or network). Full access bypasses isolation.',
    terminalShellPresets: [
      {value: '', label: 'System default (PowerShell)'},
      {value: 'pwsh.exe', label: 'PowerShell 7 (pwsh.exe)'},
      {value: 'powershell.exe', label: 'Windows PowerShell (powershell.exe)'},
      {value: 'cmd.exe', label: 'Command Prompt (cmd.exe)'},
      {
        value: 'C:\\Program Files\\Git\\bin\\bash.exe',
        label: 'Git Bash',
      },
      {value: 'wsl.exe', label: 'WSL (wsl.exe)'},
      {value: '__custom__', label: 'Custom path…'},
    ],
    terminalCustomShellPlaceholder:
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    terminalArgsDescription:
      'Flags passed on launch (leave blank for shell defaults).',
    terminalArgsPlaceholder: '-NoLogo',
    terminalStartupPlaceholder: 'cls',
  },
  linux: {
    fileManager: 'file manager',
    revealInFileManager: 'Show in folder',
    credentialStore: 'your system keyring',
    primaryMod: 'Ctrl',
    appDataDir: '~/.config/Boxy',
    userDataDir: '~/.boxy',
    keymapPathFallback: '~/.config/boxy/keymap.json',
    exampleFolderPath: '~/dev/team-skills',
    pathSep: '/',
    claudeInstallCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    localSandboxDescription:
      'Requires Bubblewrap and user namespaces. Commands use workspace and approved folders, with private home and temp folders. Commits and other changes to .git need approval. Full access bypasses isolation.',
    terminalShellPresets: [
      {value: '', label: 'System default ($SHELL)'},
      {value: '/bin/bash', label: '/bin/bash'},
      {value: '/bin/zsh', label: '/bin/zsh'},
      {value: '/usr/bin/fish', label: '/usr/bin/fish'},
      {value: '/usr/bin/nu', label: '/usr/bin/nu'},
      {value: '__custom__', label: 'Custom path…'},
    ],
    terminalCustomShellPlaceholder: '/usr/local/bin/zsh',
    terminalArgsDescription:
      'Flags passed on launch. Defaults to -l for a login shell.',
    terminalArgsPlaceholder: '-l',
    terminalStartupPlaceholder: 'source ~/.bashrc',
  },
};

/** Declarative OS UI labels and chrome sizing, so components don't branch on platform strings. */
export function platformUi(os: string = PLATFORM): PlatformUiCopy {
  return PLATFORM_UI[os] ?? PLATFORM_UI.linux!;
}
