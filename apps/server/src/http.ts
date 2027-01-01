import {createHmac, randomBytes} from 'node:crypto';
import {createReadStream, existsSync, realpathSync, statSync} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {extname, isAbsolute, join, normalize, relative, sep} from 'node:path';
import {Readable} from 'node:stream';

import {
  type Dispatcher,
  type ExternalOAuthCallback,
  type HostEvents,
  previewHandler,
  subscribeBatched,
} from '@n8n-werk/host';
import {
  API_ROUTES,
  CLOUD_OAUTH_ORIGINS,
  MCP_CLIENT_METADATA,
  MCP_CLIENT_METADATA_PATH,
  mcpClientMetadataForOrigin,
  MCP_OAUTH_CALLBACK_PATH,
} from '@n8n-werk/protocol/constants';
import {pushCapability} from '@n8n-werk/protocol/host-api/capabilities';
import {hostErrorInfo} from '@n8n-werk/protocol/host-api/errors';
import {
  KIT_HOST,
  PREVIEW_HTTP_PATH,
  splitPreviewTicket,
} from '@n8n-werk/protocol/host-api/preview';
import {
  API_VERSION_HEADER,
  decodeWire,
  encodeWire,
  HOST_API_VERSION,
  refuseClientVersion,
} from '@n8n-werk/protocol/host-api/wire';
import {isTelemetryDisabledByEnv} from '@n8n-werk/telemetry';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import type {McpOAuthProxy} from './mcp-oauth-proxy';
import {
  assertSameOriginMutation,
  bearer,
  cookieValue,
  HttpError,
  PREVIEW_COOKIE,
  readJson,
  requestToken,
  send,
  SESSION_COOKIE,
  sessionCookieHeader,
} from './respond';

/** The host a request reaches. */
export interface Reached {
  dispatcher: Dispatcher;
  events: HostEvents;
  /** Serves `/_preview/` requests (saved pages, attachments, staged files, canvas kit) for this host. */
  preview?: (req: Request) => Promise<Response>;
}

/**
 * Who may use the server and which host each of them reaches: paired devices of one person's server, or signed-in
 * accounts each with a host of their own.
 */
export interface Gate {
  /** The host a bearer token reaches; undefined for unknown, revoked or signed-out tokens. */
  reach(
    token: string | undefined,
  ): Reached | undefined | Promise<Reached | undefined>;
  /** What a request without a working token is told. */
  refusal: string;
  /** Routes of the gate's own (pairing, sign-in, devices); true when it answered. */
  routes(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean>;
  /** What `/api/capabilities` says besides `local: false`. */
  capabilities?(): Record<string, unknown>;
}

export interface HttpOptions {
  gate: Gate;
  /** Serves the web client's files from here when set. */
  webDir?: string;
  /** How often an idle event stream gets a heartbeat, and its token is checked again. */
  heartbeatMs?: number;
  /** Receives OAuth callbacks for remote MCP servers at `/oauth/mcp/callback`. */
  mcpOAuth?: ExternalOAuthCallback;
  /** Optional readiness check called by `GET /healthz`; throwing returns 503. May return diagnostic fields. */
  healthCheck?: () =>
    | Promise<Record<string, unknown> | void>
    | Record<string, unknown>
    | void;
  /** Optional provider-agnostic telemetry client for unexpected 5xx error tracking. */
  telemetry?: TelemetryClient;
  /** Stateless OAuth token-exchange proxy for built-in MCP providers (Google, Slack, GitHub, HubSpot, Asana). */
  mcpOAuthProxy?: McpOAuthProxy;
  /** Canonical public origin (e.g. `https://n8n-werk.app`). Browser SPA GETs on other hosts redirect here before PKCE sign-in. */
  publicUrl?: string;
}

const MCP_OAUTH_TOKEN_RE = /^\/oauth\/mcp\/([a-z0-9_-]+)\/(token|revoke)$/;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
};

/**
 * The host over plain HTTP: calls are `POST /api/call`, pushes stream as server-sent events from `GET /api/events`.
 * Every request but the gate's own (pairing, sign-in) needs a token the gate knows. Clients that drop catch up with
 * `threadEventsSince`, so the stream doesn't buffer for them. TLS comes from the network in front (Tailscale, or the
 * platform when deployed).
 */
export function createHttpServer({
  gate,
  webDir,
  heartbeatMs = 25_000,
  mcpOAuth,
  mcpOAuthProxy,
  healthCheck,
  telemetry,
  publicUrl,
}: HttpOptions): Server {
  const canonicalOrigin = (() => {
    if (!publicUrl) return undefined;

    try {
      const parsed = new URL(publicUrl);
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
        return undefined;

      return {origin: parsed.origin, host: parsed.host.toLowerCase()};
    } catch {
      return undefined;
    }
  })();

  const authed = async (req: IncomingMessage) => {
    assertSameOriginMutation(req);
    const reached = await gate.reach(requestToken(req));
    if (!reached) throw new HttpError(401, gate.refusal);

    return reached;
  };

  const stream = async (req: IncomingMessage, res: ServerResponse) => {
    const token = requestToken(req);
    const {events} = await authed(req);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
      ...(token && cookieValue(req, SESSION_COOKIE) !== token
        ? {'set-cookie': sessionCookieHeader(req, token)}
        : {}),
    });

    res.write(': connected\n\n');

    const write = (name: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(
        `data: ${JSON.stringify({name, payload: encodeWire(payload)})}\n\n`,
      );
    };

    // Session events go out a frame at a time, as an array, rather than one message per token.
    const unsubscribe = subscribeBatched(
      events,
      {
        events: batch => write('event', batch),
        push: (name, payload) => {
          // Terminals and tabs live on the desktop; a remote client has nothing to show them in.
          if (pushCapability(name) === 'local-only') return;

          // Session snapshots can carry megabytes of thread events, which SSE pushes uncompressed. Strip them on the
          // stream so the client fetches the full session over gzipped POST /api/call when it actually needs events
          // (switching threads, or another tab opened a different thread).
          if (
            name === 'sessionChanged' &&
            payload &&
            typeof payload === 'object' &&
            'events' in payload &&
            Array.isArray((payload as {events?: unknown}).events) &&
            (payload as {events: unknown[]}).events.length > 0
          ) {
            // Strip large event arrays from uncompressed SSE pushes; the client fetches them over gzipped POST /api/call.
            write(name, {
              ...payload,
              events: [],
              eventsOmitted: true,
            });

            return;
          }

          write(name, payload);
        },
      },
      // No open-thread filter: each device may be showing a different thread, so none of them is dropped.
    );

    const beat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      // A revoked device or a replaced account host closes the stream so the client reconnects to the live events bus.
      void Promise.resolve(gate.reach(token))
        .then(still => {
          if (res.writableEnded || res.destroyed) return;
          if (!still || still.events !== events) return res.end();
          res.write(': beat\n\n');
        })
        .catch(() => {
          if (!res.writableEnded && !res.destroyed) res.end();
        });
    }, heartbeatMs);

    beat.unref();

    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      unsubscribe();
    };

    req.on('close', close);
    res.on('close', close);
  };

  const api = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ) => {
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === API_ROUTES.capabilities)
      return send(res, 200, {
        local: false,
        ...(isTelemetryDisabledByEnv() ? {telemetryDisabled: true} : {}),
        ...gate.capabilities?.(),
      });

    // Calls, pushes, storage RPCs and sync endpoints carry the versioned schema contract.
    // Refuse older clients before dispatching to account-gate so they update instead of seeing empty workspaces.
    if (
      path === API_ROUTES.call ||
      path === API_ROUTES.events ||
      path === API_ROUTES.storage ||
      path === API_ROUTES.snapshot ||
      path === API_ROUTES.syncManifest ||
      path === API_ROUTES.syncMeta ||
      path === API_ROUTES.syncThreads ||
      path === API_ROUTES.syncThreadsFetch ||
      path === API_ROUTES.syncBlob ||
      path === API_ROUTES.syncBlobsBatch ||
      path === API_ROUTES.syncEvents
    ) {
      const outdated = refuseClientVersion(req.headers[API_VERSION_HEADER]);
      if (outdated) throw new HttpError(426, outdated);
    }

    if (await gate.routes(req, res, path)) return;

    if (method === 'GET' && path === API_ROUTES.events)
      return await stream(req, res);

    if (method === 'POST' && path === API_ROUTES.call) {
      const token = requestToken(req);
      const {dispatcher} = await authed(req);
      if (token && cookieValue(req, SESSION_COOKIE) !== token)
        res.setHeader('set-cookie', sessionCookieHeader(req, token));
      const body = (await readJson(req)) as {name?: unknown; args?: unknown};
      if (typeof body.name !== 'string' || !Array.isArray(body.args))
        throw new HttpError(400, 'Expected {name, args}.');

      try {
        const value = await dispatcher.call(
          body.name,
          decodeWire(body.args) as unknown[],
          {remote: true},
        );

        return send(
          res,
          200,
          {ok: true, value: encodeWire(value ?? null)},
          req,
        );
      } catch (err) {
        // A failed call is an answer, not a transport error: the client rethrows it like Electron IPC does.
        return send(
          res,
          200,
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            errorInfo: hostErrorInfo(err),
          },
          req,
        );
      }
    }

    await authed(req);
    throw new HttpError(404, 'Not found.');
  };

  const kitHandler = previewHandler(() => '');
  const tickets = new PreviewTickets();

  const preview = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD')
      throw new HttpError(405, 'Method not allowed.');

    let rest = path.slice(PREVIEW_HTTP_PATH.length);
    const ticketed = splitPreviewTicket(rest);
    if (ticketed) rest = ticketed.rest;
    const slash = rest.indexOf('/');
    const host = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
    const isKit = host === KIT_HOST;

    // A ticket opens one preview host only, so a page can't read another page's files with it.
    const token = ticketed
      ? tickets.token(ticketed.ticket, host)
      : (bearer(req) ??
        cookieValue(req, SESSION_COOKIE) ??
        cookieValue(req, PREVIEW_COOKIE));

    const reached = await gate.reach(token);
    if (!reached && !isKit) throw new HttpError(401, gate.refusal);

    // A page opened in a frame runs with an opaque origin, so what it loads goes without the cookie: send the frame
    // to the same page under a ticket, which its relative and rewritten URLs then carry.
    const dest = req.headers['sec-fetch-dest'];

    if (
      !ticketed &&
      !isKit &&
      token &&
      (dest === 'iframe' || dest === 'frame' || dest === 'document')
    ) {
      const search = new URL(req.url ?? path, 'http://host').search;
      res.writeHead(302, {
        location: `${PREVIEW_HTTP_PATH}~${tickets.issue(token, host)}/${rest}${search}`,
        'cache-control': 'no-store',
      });

      return res.end();
    }

    const handler = isKit ? kitHandler : reached?.preview;
    if (!handler) throw new HttpError(404, 'Not found.');

    const proto =
      req.headers['x-forwarded-proto'] === 'https' ||
      Boolean((req.socket as {encrypted?: boolean}).encrypted)
        ? 'https'
        : 'http';

    const rawHost = req.headers.host ?? 'localhost';
    const reqHost = /^[A-Za-z0-9.\-:[\]]+$/.test(rawHost)
      ? rawHost
      : 'localhost';

    const headers = new Headers();
    if (req.headers.range) headers.set('range', req.headers.range);

    const answer = await handler(
      new Request(`${proto}://${reqHost}${req.url ?? path}`, {
        method,
        headers,
      }),
    );

    const outHeaders: Record<string, string> = {};
    answer.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });

    res.writeHead(answer.status, outHeaders);
    if (method === 'HEAD' || !answer.body) return res.end();

    const streamBody = Readable.fromWeb(
      answer.body as unknown as import('node:stream/web').ReadableStream,
    );

    streamBody.on('error', () => res.end());
    streamBody.pipe(res);
  };

  const files = (req: IncomingMessage, res: ServerResponse, path: string) => {
    if (req.method !== 'GET' && req.method !== 'HEAD')
      throw new HttpError(405, 'Method not allowed.');
    if (!webDir) throw new HttpError(404, 'Not found.');
    let decoded: string;

    try {
      decoded = decodeURIComponent(path);
    } catch {
      throw new HttpError(400, 'Malformed path.');
    }

    const wanted = normalize(join(webDir, decoded));
    if (wanted !== webDir && !wanted.startsWith(webDir + sep))
      throw new HttpError(404, 'Not found.');

    const exists = existsSync(wanted) && statSync(wanted).isFile();
    // Hashed build assets must never fall back to the SPA shell: after a rebuild, an open tab asking for a retired
    // chunk needs a real 404 so Vite's preloadError handler reloads the page instead of crashing on HTML-as-JS.
    if (!exists && path.startsWith('/assets/'))
      throw new HttpError(404, 'Not found.');

    // The client routes itself, so unknown paths get its page (`web.html` as the desktop app's web build names it).
    const page = ['index.html', 'web.html']
      .map(name => join(webDir, name))
      .find(p => existsSync(p));

    const file = exists ? wanted : page;

    if (!file) throw new HttpError(404, 'Not found.');

    let realRoot: string;
    let realFile: string;

    try {
      realRoot = realpathSync(webDir);
      realFile = realpathSync(file);
      const rel = relative(realRoot, realFile);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        throw new HttpError(404, 'Not found.');
      if (!statSync(realFile).isFile()) throw new HttpError(404, 'Not found.');
    } catch {
      throw new HttpError(404, 'Not found.');
    }

    const ext = extname(realFile);
    let cacheControl: string | undefined;

    if (ext === '.html') cacheControl = 'no-cache';
    else if (path.startsWith('/assets/'))
      cacheControl = 'public, max-age=31536000, immutable';

    res.writeHead(200, {
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      ...(cacheControl ? {'cache-control': cacheControl} : {}),
    });

    if (req.method === 'HEAD') return res.end();
    const body = createReadStream(realFile);
    body.on('error', () => res.destroy());
    body.pipe(res);
  };

  const mcpCallback = async (req: IncomingMessage, res: ServerResponse) => {
    if ((req.method ?? 'GET') !== 'GET')
      throw new HttpError(405, 'Method not allowed.');
    if (!mcpOAuth) throw new HttpError(404, 'Not found.');
    const params = new URL(req.url ?? '/', 'http://host').searchParams;
    const result = mcpOAuth.receive(params);

    if (!result) {
      res
        .writeHead(404, {'content-type': 'text/plain', connection: 'close'})
        .end('Not found.');

      return;
    }

    res
      .writeHead(result.status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      })
      .end(result.html);
  };

  const healthz = async (req: IncomingMessage, res: ServerResponse) => {
    if ((req.method ?? 'GET') !== 'GET' && req.method !== 'HEAD') {
      throw new HttpError(405, 'Method not allowed.');
    }

    try {
      const details = await healthCheck?.();
      const url = new URL(req.url ?? '/healthz', 'http://host');
      const wantsVerbose = url.searchParams.get('verbose') === '1';

      if (wantsVerbose && details) {
        const reached = await Promise.resolve(
          gate.reach(requestToken(req)),
        ).catch(() => undefined);

        if (reached) {
          send(res, 200, {ok: true, ...details});

          return;
        }
      }

      send(res, 200, {ok: true});
    } catch {
      send(res, 503, {ok: false});
    }
  };

  return createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://host').pathname;

    // Authorization servers fetch the client ID directly, without a Loop session or the web bundle.
    if (path === MCP_CLIENT_METADATA_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD')
        return send(res, 405, {error: 'Method not allowed.'});

      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=3600',
        vary: 'host, x-forwarded-host',
      });

      const rawHost = String(
        req.headers['x-forwarded-host'] ?? req.headers.host ?? '',
      )
        .split(',')[0]
        ?.trim()
        .toLowerCase();

      const matchedOrigin = CLOUD_OAUTH_ORIGINS.find(
        origin => new URL(origin).host === rawHost,
      );

      return res.end(
        JSON.stringify(
          matchedOrigin
            ? mcpClientMetadataForOrigin(matchedOrigin)
            : MCP_CLIENT_METADATA,
        ),
      );
    }

    const tokenProxyMatch = MCP_OAUTH_TOKEN_RE.exec(path);
    const handle =
      path === '/healthz' || path === API_ROUTES.health
        ? healthz(req, res)
        : path === MCP_OAUTH_CALLBACK_PATH
          ? mcpCallback(req, res)
          : tokenProxyMatch
            ? mcpOAuthProxy
              ? mcpOAuthProxy.handle(
                  req,
                  res,
                  tokenProxyMatch[1]!,
                  tokenProxyMatch[2] as 'token' | 'revoke',
                )
              : Promise.resolve(
                  send(res, 503, {
                    error: 'temporarily_unavailable',
                    error_description:
                      'OAuth token proxy is not configured on this server.',
                  }),
                )
            : path.startsWith(PREVIEW_HTTP_PATH)
              ? preview(req, res, path)
              : path.startsWith('/api/') || path.startsWith('/auth/')
                ? api(req, res, path)
                : (async () => {
                    if (
                      canonicalOrigin &&
                      !path.startsWith('/assets/') &&
                      (req.method === 'GET' || req.method === 'HEAD')
                    ) {
                      const reqHost = String(
                        req.headers['x-forwarded-host'] ??
                          req.headers.host ??
                          '',
                      )
                        .split(',')[0]
                        ?.trim()
                        .toLowerCase();

                      if (reqHost && reqHost !== canonicalOrigin.host) {
                        res.writeHead(302, {
                          location: `${canonicalOrigin.origin}${req.url ?? path}`,
                          'cache-control': 'no-store',
                        });

                        return res.end();
                      }
                    }

                    return files(req, res, path);
                  })();

    handle.catch((err: unknown) => {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError)
        return send(res, err.status, {error: err.message});
      console.error(`${req.method} ${path} failed:`, err);
      telemetry?.captureError(err, {
        error_source: 'cloud_http',
        handled: true,
        method: req.method,
        status_code: 500,
      });

      send(res, 500, {error: 'Something went wrong on the server.'});
    });
  });
}

/** Most tickets kept; the oldest go first, and a page that loses its ticket gets a new one when it's opened again. */
const MAX_TICKETS = 5000;
/** How long a preview ticket stays valid before frames must come back through the cookie for a fresh one. */
const TICKET_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Tickets for preview pages: each stands for a session token, for one preview host. Derived from the token and the
 * host with a secret of this process, so opening a page again gets the same ticket; kept in memory, so a restart asks
 * frames to come back through the cookie for a new one. The token itself never appears in a URL.
 */
export class PreviewTickets {
  private readonly secret = randomBytes(32);
  private readonly tickets = new Map<
    string,
    {token: string; host: string; expiresAt: number}
  >();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = TICKET_TTL_MS,
  ) {}

  issue(token: string, host: string): string {
    const ticket = createHmac('sha256', this.secret)
      .update(`${host}\n${token}`)
      .digest('base64url')
      .slice(0, 32);

    this.tickets.delete(ticket);
    this.tickets.set(ticket, {token, host, expiresAt: this.now() + this.ttlMs});
    const oldest = this.tickets.keys().next().value;
    if (this.tickets.size > MAX_TICKETS && oldest) this.tickets.delete(oldest);

    return ticket;
  }

  /** The session token behind a ticket, when it's for this host (the kit's shared files take any). */
  token(ticket: string, host: string): string | undefined {
    const found = this.tickets.get(ticket);
    if (!found) return undefined;

    if (found.expiresAt <= this.now()) {
      this.tickets.delete(ticket);

      return undefined;
    }

    if (found.host !== host && host !== KIT_HOST) return undefined;

    return found.token;
  }
}
