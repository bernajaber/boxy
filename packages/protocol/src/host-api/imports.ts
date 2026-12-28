import {z} from 'zod';

/** The other coding agents Boxy can bring a setup over from. */
export const ImportAppId = z.enum([
  'claude-code',
  'claude-desktop',
  'codex',
  'cursor',
  'vscode',
  'windsurf',
  'kiro',
  'gemini-cli',
  'opencode',
  'orca',
  't3-code',
]);
export type ImportAppId = z.infer<typeof ImportAppId>;

/** One of those agents, found on this computer. */
export interface ImportApp {
  id: ImportAppId;
  name: string;
  /**
   * Some or all of it couldn't be read: only its settings file, likely a mistake in it, or its data, e.g. after it
   * changed where or how it keeps it.
   */
  unreadable?: 'settings' | 'data';
}

/** One thing that can be imported: an MCP server, a folder to open as a project, or a skill. */
export interface ImportItem {
  /** Names it within its kind, for `ImportSelection`. */
  id: string;
  name: string;
  /** Every app it was found in. */
  from: ImportAppId[];
  /** A folder, for projects. */
  path?: string;
  /** Unix ms timestamp of the latest local activity, for projects. */
  lastActiveAt?: number;
  /** Boxy already has it: listed so the user sees it was found, never imported again. */
  existing?: true;
}

/**
 * What the other agents on this computer have. Anything already in Boxy (a server of the same name, a folder that
 * is already a project, a skill of the same name) is marked `existing`. Secrets are never part of it.
 */
export interface ImportScan {
  /** The agents found, including ones with nothing to bring over. */
  apps: ImportApp[];
  connections: ImportItem[];
  projects: ImportItem[];
  skills: ImportItem[];
}

const Ids = z.array(z.string().min(1).max(4096)).max(1000);

/** The items to import, by id, as a scan listed them. */
export const ImportSelection = z.strictObject({
  connections: Ids,
  projects: Ids,
  skills: Ids,
});
export type ImportSelection = z.infer<typeof ImportSelection>;

/** How many of each were imported, and what couldn't be. */
export interface ImportResult {
  connections: number;
  projects: number;
  skills: number;
  /** How many of the connections may ask the user to sign in. */
  signIns: number;
  /** The items that failed, with why in the user's words. */
  problems: {name: string; reason: string}[];
}
