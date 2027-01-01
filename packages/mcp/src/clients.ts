import {McpSignInClient} from '@n8n-werk/protocol';
import {DEFAULT_OAUTH_BROKER_URL} from '@n8n-werk/protocol/constants';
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

/** Where the tokens of every server signing in with `client` are kept: one sign-in covers them all. */
export const clientAuthKey = (client: McpSignInClient) => `signin:${client}`;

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

/**
 * Saves the clients of a sign-in file, replacing earlier ones. A replaced client's sign-in is dropped: its tokens
 * belong to the old client and can't be refreshed with the new one.
 */
export function importSignInFile(
  store: AuthStore,
  text: string,
): McpSignInClient[] {
  const clients = parseSignInFile(text);

  for (const [name, client] of Object.entries(clients) as [
    McpSignInClient,
    ImportedClient,
  ][]) {
    const before = importedClient(store, name);
    store.set(clientKey(name), JSON.stringify(client));
    if (before && before.client_id !== client.client_id)
      store.set(clientAuthKey(name), null);
  }

  return Object.keys(clients) as McpSignInClient[];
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
 * (`N8N_LOOP_OAUTH_BROKER_URL=off` / `none` / empty string).
 */
export function oauthBrokerUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env.N8N_WERK_OAUTH_BROKER_URL ?? env.N8N_LOOP_OAUTH_BROKER_URL;

  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'off' || trimmed === 'none') return undefined;

    return trimmed.replace(/\/$/, '');
  }

  return DEFAULT_OAUTH_BROKER_URL;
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
