import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';

interface Gate {
  reached: Promise<void>;
  markReached: () => void;
  released: Promise<void>;
  release: () => void;
}

function gate(): Gate {
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => (markReached = resolve));
  const released = new Promise<void>(resolve => (release = resolve));

  return {reached, markReached, released, release};
}

export interface OAuthTestServerOptions {
  /** Advertise client metadata documents instead of dynamic registration. */
  cimdOnly?: boolean;
  resourcePath?: string;
  /** Require the issuer in the authorization response (RFC 9207). */
  issuerParameter?: boolean;
  /** Rotate refresh tokens on each refresh and revoke the whole family on reuse. */
  rotateRefreshTokens?: boolean;
  /** Keep the same refresh token across refreshes while still rotating access tokens. */
  staticRefreshToken?: boolean;
}

export interface OAuthTestServer {
  url: string;
  registrations: number;
  tokenRequests: URLSearchParams[];
  refreshTokensSeen: string[];
  authenticatedRequests: number;
  /** Tool calls that ran. */
  calls: number;
  revoked: boolean;
  /** Fails token refreshes with this status, or drops their connection. */
  failRefresh?: number | 'drop';
  /** The body of a refresh failed with a status. */
  refreshError?: string;
  /** Invalidates the current access token so the next MCP request receives HTTP 401. */
  expireAccessToken(): void;
  /** Revokes the current refresh token so the next refresh receives `invalid_grant`. */
  revokeRefreshToken(): void;
  /** Pauses the next request to a path, or with `tools/call` the next call once it's accepted. */
  hold(name: string): {reached: Promise<void>; release: () => void};
  close(): Promise<void>;
}

/** An MCP server behind OAuth: discovery, registration and token endpoints, with any endpoint holdable. */
export async function startOAuthServer(
  opts: OAuthTestServerOptions = {},
): Promise<OAuthTestServer> {
  const gates = new Map<string, Gate>();
  let base = '';
  let generation = 1;
  let activeAccessToken: string | null = 'access-1';
  let activeRefreshToken: string | null = 'refresh-1';
  const usedRefreshTokens = new Set<string>();

  const state: OAuthTestServer = {
    url: '',
    registrations: 0,
    tokenRequests: [],
    refreshTokensSeen: [],
    authenticatedRequests: 0,
    calls: 0,
    revoked: false,
    expireAccessToken() {
      activeAccessToken = null;
    },
    revokeRefreshToken() {
      activeRefreshToken = null;
    },
    hold(name) {
      const g = gate();
      gates.set(name, g);

      return {reached: g.reached, release: g.release};
    },
    close: () =>
      new Promise<void>(resolve => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };

  const pause = async (name: string) => {
    const g = gates.get(name);
    if (!g) return;
    gates.delete(name);
    g.markReached();
    await g.released;
  };

  const json = (
    res: import('node:http').ServerResponse,
    status: number,
    body: unknown,
  ) =>
    res
      .writeHead(status, {'content-type': 'application/json'})
      .end(JSON.stringify(body));

  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));

    req.on('end', async () => {
      const pathname = new URL(req.url ?? '/', base).pathname;
      await pause(pathname);

      if (pathname.startsWith('/.well-known/oauth-protected-resource'))
        return json(res, 200, {
          resource: state.url,
          authorization_servers: [base],
        });

      if (pathname.startsWith('/.well-known/oauth-authorization-server'))
        return json(res, 200, {
          issuer: base,
          authorization_response_iss_parameter_supported: opts.issuerParameter,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          ...(opts.cimdOnly
            ? {client_id_metadata_document_supported: true}
            : {registration_endpoint: `${base}/register`}),
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });

      if (pathname === '/register') {
        state.registrations++;

        return json(res, 201, {
          ...JSON.parse(raw || '{}'),
          client_id: `client-${state.registrations}`,
        });
      }

      if (pathname === '/token') {
        const params = new URLSearchParams(raw);
        const grantType = params.get('grant_type');
        state.tokenRequests.push(params);

        if (grantType === 'refresh_token') {
          const presented = params.get('refresh_token') ?? '';
          state.refreshTokensSeen.push(presented);
          if (state.failRefresh === 'drop') return req.socket.destroy();
          if (state.failRefresh)
            return res
              .writeHead(state.failRefresh)
              .end(state.refreshError ?? 'try later');

          if (opts.rotateRefreshTokens) {
            if (usedRefreshTokens.has(presented)) {
              state.revoked = true;
              activeAccessToken = null;
              activeRefreshToken = null;

              return json(res, 400, {
                error: 'invalid_grant',
                error_description: 'Refresh token reuse detected',
              });
            }

            if (!activeRefreshToken || presented !== activeRefreshToken) {
              return json(res, 400, {
                error: 'invalid_grant',
                error_description: 'Refresh token expired or revoked',
              });
            }

            usedRefreshTokens.add(presented);
            generation++;
            activeAccessToken = `access-${generation}`;
            activeRefreshToken = `refresh-${generation}`;

            return json(res, 200, {
              access_token: activeAccessToken,
              token_type: 'Bearer',
              refresh_token: activeRefreshToken,
            });
          }

          if (opts.staticRefreshToken) {
            if (!activeRefreshToken || presented !== activeRefreshToken) {
              return json(res, 400, {
                error: 'invalid_grant',
                error_description: 'Refresh token expired or revoked',
              });
            }

            generation++;
            activeAccessToken = `access-${generation}`;

            return json(res, 200, {
              access_token: activeAccessToken,
              token_type: 'Bearer',
            });
          }
        }

        if (grantType === 'authorization_code') {
          generation = 1;
          activeAccessToken = 'access-1';
          activeRefreshToken = 'refresh-1';
          usedRefreshTokens.clear();
          state.revoked = false;
        }

        return json(res, 200, {
          access_token: activeAccessToken ?? 'access-1',
          token_type: 'Bearer',
          refresh_token: activeRefreshToken ?? 'refresh-1',
        });
      }

      if (pathname === (opts.resourcePath ?? '/mcp')) {
        if (
          !activeAccessToken ||
          req.headers.authorization !== `Bearer ${activeAccessToken}`
        )
          return res
            .writeHead(401, {'content-type': 'text/plain'})
            .end('No token provided');

        state.authenticatedRequests++;
        const msg = JSON.parse(raw || '{}') as {
          id?: number;
          method?: string;
          params?: {name?: string; arguments?: Record<string, unknown>};
        };

        if (msg.id === undefined) return res.writeHead(202).end();

        if (msg.method === 'tools/call') {
          state.calls++;
          await pause('tools/call');
        }

        const result =
          msg.method === 'initialize'
            ? {
                protocolVersion: '2025-06-18',
                capabilities: {tools: {}},
                serverInfo: {name: 'oauth-fixture', version: '1'},
              }
            : msg.method === 'tools/call'
              ? {
                  content: [
                    {
                      type: 'text',
                      text: `pong:${activeAccessToken}:${String(msg.params?.arguments?.n ?? '')}`,
                    },
                  ],
                }
              : {tools: [{name: 'ping', inputSchema: {type: 'object'}}]};

        return json(res, 200, {jsonrpc: '2.0', id: msg.id, result});
      }

      res.writeHead(404).end();
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  state.url = base + (opts.resourcePath ?? '/mcp');

  return state;
}
