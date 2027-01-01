import {McpSignInClient} from '@n8n-werk/protocol';
import {DEFAULT_OAUTH_BROKER_URL} from '@n8n-werk/protocol/constants';

import type {PresetClient} from './oauth.ts';

/** Where the tokens of every server signing in with `client` are kept: one sign-in covers them all. */
export const clientAuthKey = (client: McpSignInClient) => `signin:${client}`;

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
 * (`N8N_WERK_OAUTH_BROKER_URL=off` / `none` / empty string).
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

/** Built-in OAuth clients ready to sign in with via the OAuth broker. */
export function availableClients(
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): McpSignInClient[] {
  return brokerUrl ? [...ALL_CLIENTS] : [];
}

/** Servers that sign in with a built-in OAuth client, by host. */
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

/** The built-in OAuth client a server signs in with, if it's one of n8n's. */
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
 * How to sign in with an n8n preset client: uses the built-in public client ID routed through the server-side
 * token-exchange broker, or `undefined` when the broker is disabled.
 */
export function presetClient(
  client: McpSignInClient,
  brokerUrl: string | null = oauthBrokerUrl() ?? null,
): PresetClient | undefined {
  if (!brokerUrl) return undefined;

  const builtin = BUILTIN_CLIENTS[client];
  const creds = {client_id: builtin.client_id};
  const tokenProxy = {
    targetUrl: builtin.tokenUrl,
    proxyUrl: `${brokerUrl}/${client}/token`,
  };

  if (client === 'google') {
    return {
      client: creds,
      scope: GOOGLE_SCOPES.join(' '),
      // Without offline access Google gives no refresh token, and the sign-in would end after an hour.
      authParams: {access_type: 'offline', prompt: 'consent'},
      // Google's tokens aren't tied to one API; asking for one would tie the shared sign-in to the first server.
      anyResource: true,
      tokenProxy,
    };
  }

  return {client: creds, tokenProxy};
}
