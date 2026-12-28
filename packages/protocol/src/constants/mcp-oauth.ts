/** The public client ID is stable even when the token proxy for preset clients is disabled or overridden. */
const LEGACY_LOOP_ORIGIN = 'https://n8n-loop-804240560056.europe-west1.run.app';
export const WERK_ORIGIN = 'https://n8n-werk-804240560056.europe-west1.run.app';
const CUSTOM_WERK_ORIGIN = 'https://n8n-werk.app';
/** Known cloud origins accepted during the loop -> werk domain transition. */
export const CLOUD_OAUTH_ORIGINS = [
  LEGACY_LOOP_ORIGIN,
  WERK_ORIGIN,
  CUSTOM_WERK_ORIGIN,
] as const;

export const DEFAULT_OAUTH_BROKER_URL = `${LEGACY_LOOP_ORIGIN}/oauth/mcp`;
export const MCP_OAUTH_CALLBACK_PATH = '/oauth/mcp/callback';
export const MCP_CLIENT_METADATA_PATH = '/oauth/mcp/client-metadata.json';
export const DESKTOP_OAUTH_REDIRECT_URI =
  'http://127.0.0.1:33418/oauth/callback';

export function mcpClientMetadataForOrigin(origin: string) {
  return {
    client_id: `${origin}${MCP_CLIENT_METADATA_PATH}`,
    client_name: 'Boxy',
    client_uri: origin,
    redirect_uris: [
      DESKTOP_OAUTH_REDIRECT_URI,
      `${origin}${MCP_OAUTH_CALLBACK_PATH}`,
    ],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/** Served as-is, without credentials, request headers or deployment-specific redirects. */
export const MCP_CLIENT_METADATA =
  mcpClientMetadataForOrigin(LEGACY_LOOP_ORIGIN);
