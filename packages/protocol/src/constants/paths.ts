/**
 * Shared folder names n8n Werk uses in the user's home directory and inside workspaces.
 */

/** Hidden directory name for Boxy's user-wide config (`~/.boxy`) and workspace state (`.boxy`). */
export const APP_DATA_DIR = '.boxy';

/** Legacy hidden directory name kept for existing n8n Loop users (`~/.n8n-loop` and `.n8n-loop`). */
export const LEGACY_APP_DATA_DIR = '.n8n-loop';

/** Files and folders that distinguish an existing profile from an empty Electron cache. */
export const APP_STATE_MARKERS = [
  'workspace.json',
  'database',
  'database.sqlite',
  'settings.json',
  'auth.json',
  'account-session.json',
  'cli-session.json',
  'terminal-config.json',
  'threads',
  'worktrees',
  'memory',
  'skills',
  'bots',
] as const;
