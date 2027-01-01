import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {loopHome} from '@n8n-werk/mcp';
import {isPrivate} from '@n8n-werk/sandbox';

import {DATABASE_DIR} from './data/pg/open-storage';

/**
 * Where the agent's commands and tools may not go: Boxy's keys and sign-ins, the database, which holds the same, and
 * the socket, on which a command could change the settings that keep it in or approve its own requests. Each is how a
 * path starts, since copies and half-written files have longer names.
 */
export const privatePaths = (dataDir: string): string[] => [
  ...[
    'auth.json',
    'local-mcp-auth.json',
    'account-session.json',
    'cli-session.json',
    DATABASE_DIR,
    'host.sock',
    'mcp/servers.json',
    // The sign-ins of the built-in browsers, the CLI's and the app's.
    'cli-browser',
    'Partitions/rokura-browser',
  ].map(name => join(dataDir, name)),
  join(loopHome(), 'mcp-auth.json'),
];

/**
 * Whether the agent's browser has to refuse a `file:` request. Asked for each one, a frame's or a redirect's too, so that
 * nothing the browser can do shows such a file: it is never loaded.
 */
export function isPrivateUrl(url: string, dataDir: string): boolean {
  try {
    return isPrivate(fileURLToPath(url), privatePaths(dataDir));
  } catch {
    // Not a path on this computer.
    return true;
  }
}
