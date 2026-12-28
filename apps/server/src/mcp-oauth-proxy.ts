import type {IncomingMessage, ServerResponse} from 'node:http';

import type {McpSignInClient} from '@n8n-werk/protocol';

interface McpOAuthClientSecret {
  client_id: string;
  client_secret: string;
}

export type McpOAuthClients = Partial<
  Record<McpSignInClient, McpOAuthClientSecret>
>;

/** Hardcoded upstream OAuth token endpoints; client requests can never choose the destination URL. */
export const MCP_OAUTH_PROVIDERS: Record<McpSignInClient, {tokenUrl: string}> =
  {
    google: {tokenUrl: 'https://oauth2.googleapis.com/token'},
    slack: {tokenUrl: 'https://slack.com/api/oauth.v2.user.access'},
    github: {tokenUrl: 'https://github.com/login/oauth/access_token'},
    hubspot: {tokenUrl: 'https://mcp.hubspot.com/oauth/v3/token'},
    asana: {tokenUrl: 'https://app.asana.com/-/oauth_token'},
  };

const MAX_BODY_BYTES = 4096;
const UPSTREAM_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_MAX = 30;
const MAX_TRACKED_IPS = 5000;

const isProvider = (value: string): value is McpSignInClient =>
  Object.prototype.hasOwnProperty.call(MCP_OAUTH_PROVIDERS, value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 500;

/**
 * Parses the `MCP_OAUTH_CLIENTS` JSON secret into a validated provider map.
 * Throws on invalid JSON or malformed entries so misconfigurations fail loudly at startup.
 */
export function parseMcpOAuthClients(raw: string): McpOAuthClients {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('MCP_OAUTH_CLIENTS must be valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MCP_OAUTH_CLIENTS must be a JSON object.');
  }

  const out: McpOAuthClients = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (!isProvider(key)) continue;

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`MCP_OAUTH_CLIENTS.${key} must be an object.`);
    }

    const {client_id, client_secret} = value as Record<string, unknown>;

    if (!nonEmpty(client_id) || !nonEmpty(client_secret)) {
      throw new Error(
        `MCP_OAUTH_CLIENTS.${key} must have non-empty client_id and client_secret.`,
      );
    }

    out[key] = {client_id, client_secret};
  }

  return out;
}

export interface McpOAuthProxyOptions {
  clients: McpOAuthClients;
  /** Exact redirect URIs permitted on `authorization_code` exchanges. */
  allowedRedirectUris: readonly string[];
  fetchFn?: typeof fetch;
  rateLimit?: {windowMs?: number; max?: number};
  now?: () => number;
}

export interface McpOAuthProxy {
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    provider: string,
    action?: 'token' | 'revoke',
  ): Promise<void>;
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: string | Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    ...extraHeaders,
  });

  res.end(payload);
}

/**
 * The caller's address. Cloud Run appends the address it saw to `X-Forwarded-For`, so only the last entry can be
 * trusted: callers can send any earlier ones themselves. A load balancer in front would add another entry.
 */
function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];

  if (typeof forwarded === 'string') {
    const last = forwarded.split(',').at(-1)?.trim();
    if (last) return last;
  }

  return req.socket.remoteAddress ?? 'unknown';
}

function readFormBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let rejected = false;

    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      bytes += chunk.length;

      if (bytes > MAX_BODY_BYTES) {
        rejected = true;
        req.resume();
        reject(new BodyTooLargeError());

        return;
      }

      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', err => {
      if (!rejected) reject(err);
    });
  });
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large.');
  }
}

/**
 * Deletes the user's authorization of the GitHub app, which ends all its tokens. GitHub looks it up by a live access
 * token, so an expired one is refreshed first. Returns whether nothing usable is left.
 */
async function revokeGithub(
  fetchFn: typeof fetch,
  creds: McpOAuthClientSecret,
  accessToken: string,
  refreshToken: string | null,
): Promise<boolean> {
  const deleteGrant = async (token: string) => {
    const res = await fetchFn(
      `https://api.github.com/applications/${creds.client_id}/grant`,
      {
        method: 'DELETE',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Basic ${Buffer.from(`${creds.client_id}:${creds.client_secret}`).toString('base64')}`,
          'content-type': 'application/json',
          'user-agent': 'n8n-werk',
        },
        body: JSON.stringify({access_token: token}),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );

    return res.status;
  };

  const status = await deleteGrant(accessToken);
  if (status === 204) return true;
  if (status !== 404 && status !== 422) return false;
  if (!refreshToken) return status === 404;

  const res = await fetchFn(MCP_OAUTH_PROVIDERS.github.tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
    }).toString(),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  const body = (await res.json()) as {access_token?: string; error?: string};
  if (body.access_token) return (await deleteGrant(body.access_token)) === 204;

  return body.error === 'bad_refresh_token';
}

/**
 * Stateless OAuth token-exchange proxy for Boxy's built-in MCP providers (Google, Slack, GitHub, HubSpot, Asana).
 * Attaches `client_secret` from server-side Secret Manager so the desktop binary never ships secrets.
 */
export function createMcpOAuthProxy(opts: McpOAuthProxyOptions): McpOAuthProxy {
  const allowedRedirects = new Set(opts.allowedRedirectUris);
  const fetchFn = opts.fetchFn ?? fetch;
  const windowMs = opts.rateLimit?.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const maxPerWindow = opts.rateLimit?.max ?? DEFAULT_RATE_MAX;
  const now = opts.now ?? Date.now;
  const hits = new Map<string, number[]>();

  const checkRateLimit = (ip: string): number | null => {
    const t = now();
    const cutoff = t - windowMs;
    const prev = (hits.get(ip) ?? []).filter(ts => ts > cutoff);

    if (prev.length >= maxPerWindow) {
      hits.set(ip, prev);

      return Math.max(1, Math.ceil((prev[0]! + windowMs - t) / 1000));
    }

    prev.push(t);
    hits.delete(ip);
    hits.set(ip, prev);

    if (hits.size > MAX_TRACKED_IPS) {
      const oldest = hits.keys().next().value;
      if (oldest) hits.delete(oldest);
    }

    return null;
  };

  return {
    async handle(req, res, provider, action = 'token') {
      if (req.method !== 'POST') {
        writeJson(
          res,
          405,
          {error: 'invalid_request', error_description: 'Method not allowed.'},
          {allow: 'POST'},
        );

        return;
      }

      const retryAfter = checkRateLimit(clientIp(req));

      if (retryAfter !== null) {
        writeJson(
          res,
          429,
          {
            error: 'temporarily_unavailable',
            error_description: 'Rate limited.',
          },
          {'retry-after': String(retryAfter)},
        );

        return;
      }

      if (!isProvider(provider)) {
        writeJson(res, 404, {
          error: 'invalid_request',
          error_description: 'Unknown OAuth provider.',
        });

        return;
      }

      const creds = opts.clients[provider];

      if (!creds) {
        writeJson(res, 503, {
          error: 'temporarily_unavailable',
          error_description: `OAuth client for "${provider}" is not configured on this server.`,
        });

        return;
      }

      const contentType = (req.headers['content-type'] ?? '').toLowerCase();

      if (!contentType.startsWith('application/x-www-form-urlencoded')) {
        writeJson(res, 415, {
          error: 'invalid_request',
          error_description:
            'Content-Type must be application/x-www-form-urlencoded.',
        });

        return;
      }

      let rawBody: string;

      try {
        rawBody = await readFormBody(req);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          writeJson(res, 413, {
            error: 'invalid_request',
            error_description: 'Request body too large.',
          });

          return;
        }

        throw err;
      }

      const incoming = new URLSearchParams(rawBody);

      if (action === 'revoke') {
        const accessToken = incoming.get('access_token');

        if (provider !== 'github' || !accessToken) {
          writeJson(res, 400, {
            error: 'invalid_request',
            error_description:
              provider === 'github'
                ? 'access_token is required.'
                : 'Revoking is only supported for GitHub.',
          });

          return;
        }

        const revoked = await revokeGithub(
          fetchFn,
          creds,
          accessToken,
          incoming.get('refresh_token'),
        ).catch(() => false);

        if (revoked) res.writeHead(204, {'cache-control': 'no-store'}).end();
        else
          writeJson(res, 502, {
            error: 'temporarily_unavailable',
            error_description: 'GitHub did not confirm the revocation.',
          });

        return;
      }

      const grantType = incoming.get('grant_type');
      const outgoing = new URLSearchParams();

      if (grantType === 'authorization_code') {
        const code = incoming.get('code');
        const codeVerifier = incoming.get('code_verifier');
        const redirectUri = incoming.get('redirect_uri');

        if (!code || !codeVerifier || !redirectUri) {
          writeJson(res, 400, {
            error: 'invalid_request',
            error_description:
              'authorization_code grant requires code, code_verifier (PKCE) and redirect_uri.',
          });

          return;
        }

        if (!allowedRedirects.has(redirectUri)) {
          writeJson(res, 400, {
            error: 'invalid_request',
            error_description: 'redirect_uri is not allowed.',
          });

          return;
        }

        outgoing.set('grant_type', 'authorization_code');
        outgoing.set('code', code);
        outgoing.set('code_verifier', codeVerifier);
        outgoing.set('redirect_uri', redirectUri);
        const resource = incoming.get('resource');
        if (resource) outgoing.set('resource', resource);
      } else if (grantType === 'refresh_token') {
        const refreshToken = incoming.get('refresh_token');

        if (!refreshToken) {
          writeJson(res, 400, {
            error: 'invalid_request',
            error_description: 'refresh_token grant requires refresh_token.',
          });

          return;
        }

        outgoing.set('grant_type', 'refresh_token');
        outgoing.set('refresh_token', refreshToken);
        const scope = incoming.get('scope');
        if (scope) outgoing.set('scope', scope);
        const resource = incoming.get('resource');
        if (resource) outgoing.set('resource', resource);
      } else {
        writeJson(res, 400, {
          error: 'unsupported_grant_type',
          error_description:
            'Only authorization_code and refresh_token grants are supported.',
        });

        return;
      }

      // Always attach the server's own client credentials, ignoring anything sent by the caller.
      outgoing.set('client_id', creds.client_id);
      outgoing.set('client_secret', creds.client_secret);

      let upstream: Response;

      try {
        upstream = await fetchFn(MCP_OAUTH_PROVIDERS[provider].tokenUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: outgoing.toString(),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
      } catch {
        writeJson(res, 502, {
          error: 'temporarily_unavailable',
          error_description: 'Failed to reach upstream OAuth token endpoint.',
        });

        return;
      }

      const text = await upstream.text();
      writeJson(res, upstream.status, text);
    },
  };
}
