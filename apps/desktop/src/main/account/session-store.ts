import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {dirname, join} from 'node:path';

import {safeStorage} from 'electron';

export interface StoredAccountSession {
  serverUrl: string;
  token: string;
  email: string;
  name?: string;
  accountId: string;
  sessionId: string;
  /** SHA-256 hex of the last `gh auth token` uploaded, so we only push when it changes. */
  ghTokenHash?: string;
  /** Whether initial sync to the cloud account has completed; `false` keeps the local host active until synced. */
  synced?: boolean;
}

interface StoredAccountFile {
  serverUrl: string;
  /** Whether to automatically sync local and cloud data on sign-in and sign-out. */
  autoSync?: boolean;
  /** Base64 safeStorage-encrypted JSON of `StoredAccountSession`, or plain JSON when safeStorage is unavailable. */
  encrypted?: string;
  plain?: StoredAccountSession;
}

export interface PendingBackgroundSync {
  version: 1;
  accountId: string;
  serverUrl: string;
  threadIds: string[];
  blobKeys: string[];
  totalThreads: number;
  alreadySyncedThreads: number;
  blobSizes: Record<string, number>;
}

export interface LoadedAccountState {
  session: StoredAccountSession | null;
  serverUrl: string;
  autoSync: boolean;
  /** True when a session file existed on disk but could not be decrypted or parsed; prevents silent overwrites. */
  hasUnreadableSession?: boolean;
  /** Human-readable explanation when a saved session failed to load. */
  loadError?: string;
}

export const DEFAULT_SERVER_URL =
  process.env.N8N_WERK_ACCOUNT_SERVER ??
  process.env.N8N_LOOP_ACCOUNT_SERVER ??
  'https://n8n-loop-804240560056.europe-west1.run.app';

const ACCOUNT_FILE = 'account-session.json';
const PENDING_SYNC_FILE = 'pending-cloud-sync.json';

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Enter a server URL.');
  const parsed = new URL(trimmed);

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://.');
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function loadAccountState(dataDir: string): LoadedAccountState {
  const file = join(dataDir, ACCOUNT_FILE);
  const state: LoadedAccountState = {
    session: null,
    serverUrl: DEFAULT_SERVER_URL,
    autoSync: false,
  };

  if (!existsSync(file)) return state;

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredAccountFile;

    if (parsed.serverUrl) state.serverUrl = parsed.serverUrl;
    if (typeof parsed.autoSync === 'boolean') state.autoSync = parsed.autoSync;

    if (parsed.encrypted) {
      if (safeStorage.isEncryptionAvailable()) {
        const json = safeStorage.decryptString(
          Buffer.from(parsed.encrypted, 'base64'),
        );

        state.session = JSON.parse(json) as StoredAccountSession;
      } else {
        state.hasUnreadableSession = true;
        state.loadError =
          'Your saved session could not be unlocked because system encryption is unavailable. Sign in again to reconnect.';
      }
    } else if (parsed.plain) {
      state.session = parsed.plain;
    }

    if (state.session) {
      state.serverUrl = state.session.serverUrl;
    }
  } catch {
    state.session = null;
    state.hasUnreadableSession = true;
    state.loadError =
      'Your saved session could not be unlocked from the system keychain (for example, after upgrading from n8n Loop to Boxy). Sign in once to reconnect your cloud account.';
  }

  return state;
}

export function saveAccountState(
  dataDir: string,
  state: LoadedAccountState,
): void {
  const file = join(dataDir, ACCOUNT_FILE);
  mkdirSync(dirname(file), {recursive: true});

  if (!state.session) {
    if (state.serverUrl === DEFAULT_SERVER_URL && !state.autoSync) {
      rmSync(file, {force: true});
    } else {
      const body: StoredAccountFile = {
        serverUrl: state.serverUrl,
        ...(state.autoSync && {autoSync: true}),
      };

      writeFileSync(file, JSON.stringify(body, null, 2), {mode: 0o600});
    }

    return;
  }

  const body: StoredAccountFile = {
    serverUrl: state.serverUrl,
    ...(state.autoSync && {autoSync: true}),
  };

  if (safeStorage.isEncryptionAvailable()) {
    body.encrypted = safeStorage
      .encryptString(JSON.stringify(state.session))
      .toString('base64');
  } else {
    body.plain = state.session;
  }

  writeFileSync(file, JSON.stringify(body, null, 2), {mode: 0o600});
}

export function readPendingSync(dataDir: string): PendingBackgroundSync | null {
  const file = join(dataDir, PENDING_SYNC_FILE);
  if (!existsSync(file)) return null;

  try {
    const parsed = JSON.parse(
      readFileSync(file, 'utf8'),
    ) as PendingBackgroundSync;

    if (
      !parsed ||
      parsed.version !== 1 ||
      !parsed.accountId ||
      !Array.isArray(parsed.threadIds) ||
      !Array.isArray(parsed.blobKeys)
    ) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

export function clearPendingSync(dataDir: string): void {
  rmSync(join(dataDir, PENDING_SYNC_FILE), {force: true});
}

export function writePendingSync(
  dataDir: string,
  state: PendingBackgroundSync,
): void {
  if (state.threadIds.length === 0 && state.blobKeys.length === 0) {
    clearPendingSync(dataDir);

    return;
  }

  const file = join(dataDir, PENDING_SYNC_FILE);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(state, null, 2), {mode: 0o600});
}
