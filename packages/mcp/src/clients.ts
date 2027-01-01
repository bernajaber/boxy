import {createHash} from 'node:crypto';

import {type McpLocalClientInfo, McpSignInClient} from '@n8n-werk/protocol';
import {
  DEFAULT_OAUTH_BROKER_URL,
  MCP_CLIENT_METADATA_PATH,
} from '@n8n-werk/protocol/constants';
import {z} from 'zod';

import type {AuthStore, PresetClient} from './oauth.ts';

/** An OAuth client n8n made ahead of time: a Google Desktop client, a Slack, GitHub or Asana app, or a HubSpot connector. */
export interface ImportedClient {
  client_id: string;
  client_secret?: string;
}

const Client = z.looseObject({
  client_id: z.string().min(1).max(500),
  client_secret: z.string().min(1).max(500).optional(),
});

/**
 * The n8n sign-in file: `{"google": …, "slack": …, "github": …}`, each part optional. A client file downloaded from
 * Google Cloud (`{"installed": {…}}`) works too, as the Google part.
 */
const SignInFile = z.looseObject({
  google: Client.optional(),
  slack: Client.optional(),
  github: Client.optional(),
  hubspot: Client.optional(),
  asana: Client.optional(),
});

const GoogleFile = z.looseObject({installed: Client});

/** The clients in a sign-in file; throws a message for people when it isn't one. */
export function parseSignInFile(
  text: string,
): Partial<Record<McpSignInClient, ImportedClient>> {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("That isn't the n8n sign-in file: it isn't JSON.");
  }

  const google = GoogleFile.safeParse(value);
  const parsed = SignInFile.safeParse(value);
  const data = parsed.success ? parsed.data : undefined;
  const clients: Partial<Record<McpSignInClient, ImportedClient>> =
    google.success
      ? {google: pick(google.data.installed)}
      : {
          ...(data?.google ? {google: pick(data.google)} : {}),
          ...(data?.slack ? {slack: pick(data.slack)} : {}),
          ...(data?.github ? {github: pick(data.github)} : {}),
          ...(data?.hubspot ? {hubspot: pick(data.hubspot)} : {}),
          ...(data?.asana ? {asana: pick(data.asana)} : {}),
        };

  if (Object.keys(clients).length === 0)
    throw new Error(
      "That isn't the n8n sign-in file: it has no Google, Slack, GitHub, HubSpot or Asana client in it.",
    );

  return clients;
}

const pick = (c: z.infer<typeof Client>): ImportedClient => ({
  client_id: c.client_id,
  ...(c.client_secret ? {client_secret: c.client_secret} : {}),
});

const clientKey = (client: McpSignInClient) => `client:${client}`;

/** Where the tokens of every server signing in with a shared/broker `client` are kept: one sign-in covers them all. */
export const clientAuthKey = (client: McpSignInClient) => `signin:${client}`;

/** Where the tokens of a locally configured own OAuth `client` are kept (separate from synced broker grants). */
export const localClientAuthKey = (client: McpSignInClient) =>
  `local-signin:${client}`;

function importedClient(
  store: AuthStore,
  client: McpSignInClient,
): ImportedClient | undefined {
  try {
    const raw = store.get(clientKey(client));

    return raw ? (JSON.parse(raw) as ImportedClient) : undefined;
  } catch {
    return undefined;
  }
}

export function hasLocalClient(
  store: AuthStore,
  client: McpSignInClient,
): boolean {
  return Boolean(importedClient(store, client));
}

function effectiveClientId(
  localStore: AuthStore,
  client: McpSignInClient,
  brokerUrl: string | null,
): string | undefined {
  return (
    importedClient(localStore, client)?.client_id ??
    (brokerUrl ? BUILTIN_CLIENTS[client].client_id : undefined)
  );
}

/**
 * Unified replacement path for local OAuth clients: compares the effective `client_id` before and after
 * and clears mismatched local grants without touching an independently owned synced broker grant.
 */
function replaceLocalClient(
  localStore: AuthStore,
  name: McpSignInClient,
  next: ImportedClient | null,
  authStore: AuthStore = localStore,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): boolean {
  const beforeId = effectiveClientId(localStore, name, brokerUrl);

  if (next === null) {
    localStore.set(clientKey(name), null);
  } else {
    localStore.set(clientKey(name), JSON.stringify(next));
  }

  const afterId = effectiveClientId(localStore, name, brokerUrl);
  const changed = beforeId !== afterId || next === null;

  if (changed) {
    localStore.set(localClientAuthKey(name), null);

    if (authStore === localStore) {
      localStore.set(clientAuthKey(name), null);
    }
  }

  return changed;
}

const LEGACY_MIGRATED_KEY = 'oauth:legacy-clients-migrated';
const ambiguousLegacyGrantKey = (client: McpSignInClient) =>
  `legacy-ambiguous:${client}`;

function grantDigest(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function isBuiltinTaggedGrant(client: McpSignInClient, raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as {presetClientId?: unknown};

    return parsed?.presetClientId === BUILTIN_CLIENTS[client].client_id;
  } catch {
    return false;
  }
}

/**
 * True when `rawGrant` in `syncedStore` is the exact unverified legacy grant that sat beside a migrated
 * `client:<provider>` during upgrade (requiring a fresh sign-in before trusting it as a broker grant).
 */
export function isAmbiguousLegacyGrant(
  localStore: AuthStore,
  client: McpSignInClient,
  rawGrant: string | undefined,
): boolean {
  if (!rawGrant) return false;

  try {
    const recorded = localStore.get(ambiguousLegacyGrantKey(client));

    return Boolean(recorded && recorded === grantDigest(rawGrant));
  } catch {
    return false;
  }
}

/**
 * One-time idempotent migration for legacy desktop setups that stored imported `client:<provider>`
 * credentials inside `auth.json` before `local-mcp-auth.json` existed.
 * Resolves ownership once: copies each legacy client to `localStore`, records the digest of any
 * non-builtin `signin:<provider>` grant locally so it is not reused as a broker grant, and removes
 * `client:<provider>` from `syncedStore` so future broker sign-outs sync normally.
 */
export function migrateLegacyLocalClients(
  syncedStore: AuthStore,
  localStore: AuthStore,
): void {
  if (syncedStore === localStore) return;
  if (localStore.get(LEGACY_MIGRATED_KEY) === '1') return;

  for (const name of ALL_CLIENTS) {
    const legacyClient = importedClient(syncedStore, name);
    if (!legacyClient) continue;

    if (!importedClient(localStore, name)) {
      localStore.set(clientKey(name), JSON.stringify(legacyClient));
    }

    const rawGrant = syncedStore.get(clientAuthKey(name));

    if (rawGrant && !isBuiltinTaggedGrant(name, rawGrant)) {
      localStore.set(ambiguousLegacyGrantKey(name), grantDigest(rawGrant));
    }

    syncedStore.set(clientKey(name), null);
  }

  localStore.set(LEGACY_MIGRATED_KEY, '1');
}

/**
 * Saves the clients of a sign-in file into `localStore`, replacing earlier ones. Mismatched local grants
 * are cleared without modifying independently owned synced broker grants.
 */
export function importSignInFile(
  localStore: AuthStore,
  text: string,
  authStore: AuthStore = localStore,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): McpSignInClient[] {
  const clients = parseSignInFile(text);

  for (const [name, client] of Object.entries(clients) as [
    McpSignInClient,
    ImportedClient,
  ][]) {
    replaceLocalClient(localStore, name, client, authStore, brokerUrl);
  }

  return Object.keys(clients) as McpSignInClient[];
}

/**
 * Saves or removes a single local OAuth client. Switching between the shared broker and a local client,
 * changing `client_id`, or removing the client clears any saved sign-in tokens made with the previous client.
 */
export function setLocalClient(
  localStore: AuthStore,
  name: McpSignInClient,
  clientId: string | null,
  clientSecret?: string,
  authStore: AuthStore = localStore,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): void {
  if (clientId === null) {
    replaceLocalClient(localStore, name, null, authStore, brokerUrl);

    return;
  }

  const before = importedClient(localStore, name);
  const trimmedId = clientId.trim();
  if (!trimmedId) throw new Error('Client ID cannot be empty.');

  const resolvedSecret =
    clientSecret === undefined
      ? before?.client_id === trimmedId
        ? before.client_secret
        : undefined
      : clientSecret.trim() || undefined;

  const next: ImportedClient = {
    client_id: trimmedId,
    ...(resolvedSecret ? {client_secret: resolvedSecret} : {}),
  };

  replaceLocalClient(localStore, name, next, authStore, brokerUrl);
}

/** Local OAuth clients configured directly on this machine (without exposing secrets). */
export function listLocalClients(store: AuthStore): McpLocalClientInfo[] {
  const out: McpLocalClientInfo[] = [];

  for (const client of ALL_CLIENTS) {
    const saved = importedClient(store, client);
    if (!saved) continue;
    out.push({
      client,
      clientId: saved.client_id,
      hasSecret: Boolean(saved.client_secret),
    });
  }

  return out;
}

const CLIENT_METADATA_URL_KEY = 'oauth:client-metadata-url';

function validateHttpsUrl(raw: string): string {
  let parsed: URL;

  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Client metadata URL must be a valid HTTPS URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Client metadata URL must use https://.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Client metadata URL must not contain credentials.');
  }

  if (!parsed.pathname || parsed.pathname === '/') {
    throw new Error(
      'Client metadata URL must include a document path (for example, /oauth/mcp/client-metadata.json).',
    );
  }

  return parsed.toString();
}

export function savedClientMetadataUrl(store: AuthStore): string | null {
  try {
    const raw = store.get(CLIENT_METADATA_URL_KEY)?.trim();
    if (!raw) return null;

    return validateHttpsUrl(raw);
  } catch {
    return null;
  }
}

export function setSavedClientMetadataUrl(
  store: AuthStore,
  url: string | null,
): string | null {
  const trimmed = url?.trim() ?? '';

  if (!trimmed) {
    store.set(CLIENT_METADATA_URL_KEY, null);

    return null;
  }

  const normalized = validateHttpsUrl(trimmed);
  store.set(CLIENT_METADATA_URL_KEY, normalized);

  return normalized;
}

const ALL_CLIENTS: readonly McpSignInClient[] = McpSignInClient.options;

/** Public OAuth client IDs and upstream token endpoints for n8n's built-in apps (no secrets). */
export interface BuiltinClient {
  client_id: string;
  tokenUrl: string;
}

export const BUILTIN_CLIENTS: Record<McpSignInClient, BuiltinClient> = {
  google: {
    client_id:
      '804240560056-ipjq1eem3h0upkipthmk4bkicfhc0ur7.apps.googleusercontent.com',
    tokenUrl: 'https://oauth2.googleapis.com/token',
  },
  slack: {
    client_id: '553213193971.12553474476676',
    tokenUrl: 'https://slack.com/api/oauth.v2.user.access',
  },
  github: {
    client_id: 'Iv23likvMTfwXpnS3NOs',
    tokenUrl: 'https://github.com/login/oauth/access_token',
  },
  hubspot: {
    client_id: 'f6e666c8-6974-4d1b-8795-a60531063a87',
    tokenUrl: 'https://mcp.hubspot.com/oauth/v3/token',
  },
  asana: {
    client_id: '1221839164193234',
    tokenUrl: 'https://app.asana.com/-/oauth_token',
  },
};

/**
 * Resolves the OAuth token-exchange broker URL from the environment, or `undefined` when explicitly disabled
 * (`BOXY_OAUTH_BROKER_URL=off` / `N8N_WERK_OAUTH_BROKER_URL=off` / `N8N_LOOP_OAUTH_BROKER_URL=off` / `none` / empty).
 */
export function oauthBrokerUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw =
    env.BOXY_OAUTH_BROKER_URL ??
    env.N8N_WERK_OAUTH_BROKER_URL ??
    env.N8N_LOOP_OAUTH_BROKER_URL;

  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'off' || trimmed === 'none') return undefined;

    return trimmed.replace(/\/$/, '');
  }

  return DEFAULT_OAUTH_BROKER_URL;
}

const LEGACY_N8N_LOOP_HOST_RE = /^n8n-loop-[^.]+\.[^.]+\.run\.app$/i;

/**
 * Resolves an optional HTTPS OAuth Client ID Metadata Document (CIMD) URL without depending on `n8n-loop-*.run.app`,
 * along with its source (`env`, `broker`, or `none`).
 */
export function oauthClientMetadataUrlWithSource(
  env: NodeJS.ProcessEnv = process.env,
  brokerUrl: string | null = null,
): {url: string | null; source: 'env' | 'broker' | 'none'} {
  const raw =
    env.BOXY_OAUTH_CLIENT_METADATA_URL ??
    env.N8N_WERK_OAUTH_CLIENT_METADATA_URL ??
    env.N8N_LOOP_OAUTH_CLIENT_METADATA_URL;

  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'off' || trimmed === 'none')
      return {url: null, source: 'none'};

    try {
      return {url: validateHttpsUrl(trimmed), source: 'env'};
    } catch {
      return {url: null, source: 'none'};
    }
  }

  if (brokerUrl) {
    try {
      const parsed = new URL(brokerUrl);

      if (
        parsed.protocol === 'https:' &&
        !LEGACY_N8N_LOOP_HOST_RE.test(parsed.hostname)
      ) {
        return {
          url: `${parsed.origin}${MCP_CLIENT_METADATA_PATH}`,
          source: 'broker',
        };
      }
    } catch {
      return {url: null, source: 'none'};
    }
  }

  return {url: null, source: 'none'};
}

/**
 * Resolves an optional HTTPS OAuth Client ID Metadata Document (CIMD) URL without depending on `n8n-loop-*.run.app`.
 * Returns `undefined` by default so local desktop sign-ins use dynamic client registration with Boxy's own metadata.
 */
export function oauthClientMetadataUrl(
  env: NodeJS.ProcessEnv = process.env,
  brokerUrl: string | null = null,
): string | undefined {
  return oauthClientMetadataUrlWithSource(env, brokerUrl).url ?? undefined;
}

function importedClients(store: AuthStore): McpSignInClient[] {
  return ALL_CLIENTS.filter(c => importedClient(store, c));
}

/** Clients ready to sign in with: either imported from a local sign-in file or backed by the OAuth broker. */
export function availableClients(
  store: AuthStore,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): McpSignInClient[] {
  if (brokerUrl) return [...ALL_CLIENTS];

  return importedClients(store);
}

/** Servers that sign in with a client from the n8n sign-in file, by host. */
const CLIENT_HOSTS: Record<string, McpSignInClient> = {
  'gmailmcp.googleapis.com': 'google',
  'drivemcp.googleapis.com': 'google',
  'calendarmcp.googleapis.com': 'google',
  'docsmcp.googleapis.com': 'google',
  'sheetsmcp.googleapis.com': 'google',
  'mcp.slack.com': 'slack',
  'api.githubcopilot.com': 'github',
  'mcp.hubspot.com': 'hubspot',
  'mcp.asana.com': 'asana',
};

/** The client from the n8n sign-in file a server signs in with, if it's one of n8n's. */
export function signInClientFor(url: string): McpSignInClient | undefined {
  try {
    return CLIENT_HOSTS[new URL(url).host];
  } catch {
    return undefined;
  }
}

/**
 * The fewest scopes that run every tool of the Gmail, Drive, Calendar, Docs and Sheets servers, so one Google sign-in
 * covers them all. Each tool's reference page lists the scopes it accepts; Docs and Sheets tools accept `drive`.
 */
const GOOGLE_SCOPES = [
  'gmail.modify',
  // Only for Gmail's `create_filter`, which doesn't accept `gmail.modify`.
  'gmail.settings.basic',
  'drive',
  'calendar.events',
  // Only for Calendar's `list_calendars`, which doesn't accept `calendar.events`.
  'calendar.calendarlist.readonly',
].map(s => `https://www.googleapis.com/auth/${s}`);

/**
 * How to sign in with an n8n preset client: uses a locally imported sign-in file when present, otherwise falls back
 * to the built-in public client ID routed through the server-side token-exchange broker.
 */
export function presetClient(
  store: AuthStore,
  client: McpSignInClient,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): PresetClient | undefined {
  const imported = importedClient(store, client);
  const builtin = !imported && brokerUrl ? BUILTIN_CLIENTS[client] : undefined;
  const creds: ImportedClient | undefined =
    imported ?? (builtin ? {client_id: builtin.client_id} : undefined);

  if (!creds) return undefined;

  const tokenProxy = builtin
    ? {
        targetUrl: builtin.tokenUrl,
        proxyUrl: `${brokerUrl}/${client}/token`,
      }
    : undefined;

  if (client === 'google') {
    return {
      client: creds,
      scope: GOOGLE_SCOPES.join(' '),
      // Without offline access Google gives no refresh token, and the sign-in would end after an hour.
      authParams: {access_type: 'offline', prompt: 'consent'},
      // Google's tokens aren't tied to one API; asking for one would tie the shared sign-in to the first server.
      anyResource: true,
      ...(tokenProxy ? {tokenProxy} : {}),
    };
  }

  if (client === 'github') {
    return {
      client: creds,
      // GitHub's AS metadata omits `token_endpoint_auth_methods_supported` and `/login/oauth/access_token`
      // expects credentials in the POST body rather than HTTP Basic auth.
      ...(creds.client_secret
        ? {tokenEndpointAuthMethod: 'client_secret_post' as const}
        : {}),
      ...(tokenProxy ? {tokenProxy} : {}),
    };
  }

  return {client: creds, ...(tokenProxy ? {tokenProxy} : {})};
}
