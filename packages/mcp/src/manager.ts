import {
  type CallToolResult,
  type Client,
  type OAuthClientProvider,
  OAuthError,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type Tool as McpToolInfo,
  type Transport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type {EventsClientExtension} from '@modelcontextprotocol/client/ext/events';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {
  decideMcp,
  fail,
  ok,
  type RemoteSkillContext,
  type Tool,
  type ToolImage,
  type ToolResult,
  type Tools,
  unlessAborted,
} from '@n8n-werk/core';
import {
  APP_TOOLS,
  type McpServerConfig,
  type McpServerState,
} from '@n8n-werk/protocol';
import {type JSONSchema7, jsonSchema} from 'ai';

import {signInClientFor} from './clients.ts';
import {callWithGoogleApproval} from './google-approval.ts';
import {
  OAuthProvider,
  reportFailedRefresh,
  singleFlightRefreshFetch,
  tokenProxyFetch,
} from './oauth.ts';
import {
  checkToolResponse,
  TemporaryToolError,
  withReadRetries,
} from './read-retry.ts';
import {
  listAllSkills,
  type McpSkillEntry,
  SKILLS_EXTENSION_ID,
  supportsSkillsExtension,
} from './skills.ts';
import {HttpTransport, ToolClient, UNANSWERED} from './tool-client.ts';

const CONNECT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 10 * 60_000;
const STDERR_TAIL = 2_000;
const TOOL_LIST_TTL_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 5_000;

type AskApprovalFn = NonNullable<Parameters<Tool['run']>[1]['askApproval']>;

/** What a server is started with once `${NAME}` values are filled in. */
export interface Launch {
  config: McpServerConfig;
  /** Where a stdio server runs. */
  cwd: string;
  /** The project checkout this server belongs to, when scoped to a repository. */
  projectId?: string;
  worktreeId?: string;
}

export interface Connection {
  readonly server: string;
  /** The project checkout this server belongs to, when scoped to a repository. */
  readonly projectId?: string;
  readonly worktreeId?: string;
  /** The remote endpoint, when this is a URL server; used to refresh shared OAuth sign-ins. */
  readonly url?: string;
  /** Identifies the launch, so a changed config gets a new connection. */
  readonly hash: string;
  /** Exact HTTP launch endpoint, never a display name or a stdio configuration. */
  readonly endpoint?: string;
  state: Extract<
    McpServerState,
    'starting' | 'connected' | 'needs-auth' | 'error'
  >;
  error?: string;
  tools: McpToolInfo[];
  /** Re-list on demand, sharing one request across all sessions using this client. */
  refreshTools?: (force?: boolean) => Promise<void>;
  /** True when the server declared both `resources` and `io.modelcontextprotocol/skills`. */
  skillsExtension: boolean;
  /** Skills discovered from `skills/list` when `skillsExtension` is true. */
  skills: McpSkillEntry[];
  /** Cache TTL in ms reported by `skills/list`, when given. */
  skillsTtlMs?: number;
  /** Timestamp (ms) when `skills` was last fetched from `skills/list`. */
  skillsFetchedAt?: number;
  /** How to use the server's tools, as the server described it when it connected. */
  instructions?: string;
  /** What the server is, from its own description or title. */
  description?: string;
  /** Google's servers ask the user to approve some calls themselves. */
  googleApproval?: boolean;
  /** Settles once the connection is up or has failed. */
  readonly ready: Promise<void>;
  client?: Client;
  events?: EventsClientExtension;
  /** Called on a fresh active frame, including the SDK's transparent stream reconnects. */
  readonly active?: Set<(name: string, args: unknown) => void>;
  /** Turns the connection to `needs-auth` when a call is turned away for lack of a sign-in. */
  lostSignIn?: () => void;
  /** Re-initializes a Streamable HTTP session after the server reports the old one expired (HTTP 404). */
  reconnect?: (staleClient: Client) => Promise<Client | undefined>;
  /** In-flight session re-initialization, so callers arriving mid-reconnect can wait for it. */
  reconnecting?: Promise<Client | undefined>;
  /** Asks the user to sign in (coalesced per server + thread scope) and resolves with the fresh client once connected. */
  signIn?: (
    askApproval: AskApprovalFn,
    signal: AbortSignal,
    scope?: string,
  ) => Promise<{client?: Client; note?: string}>;
  /** Latest live connection for this server key, after a sign-in replaces `conn`. */
  current?: () => Connection | undefined;
}

/** Live MCP connections by key. Hosts decide the keys, so global servers can be shared by every project. */
export class McpManager {
  private readonly connections = new Map<string, Connection>();
  /** In-flight sign-in prompts by key, so parallel calls or subagents wait on one card. */
  private readonly signIns = new Map<
    string,
    Promise<{client?: Client; note?: string; aborted?: boolean}>
  >();
  /** Replaced clients whose own calls are still running, with their connection's key. */
  private readonly retired = new Map<Client, string>();

  constructor(
    private readonly onChange: () => void = () => {},
    private readonly eventsEnabled = false,
  ) {}

  get(key: string): Connection | undefined {
    return this.connections.get(key);
  }

  /** Every connection's key, and those of replaced clients that are still finishing calls. */
  keys(): string[] {
    return [...new Set([...this.connections.keys(), ...this.retired.values()])];
  }

  /** The connection for `key`, started if there is none or its launch changed. */
  connect(
    key: string,
    server: string,
    launch: Launch,
    launchHash: string,
    authProvider?: OAuthClientProvider,
  ): Connection {
    const existing = this.connections.get(key);
    if (existing?.hash === launchHash) return existing;
    if (existing) void this.close(key);

    let resolveReady!: () => void;
    const conn: Connection = {
      server,
      ...(launch.projectId && {projectId: launch.projectId}),
      ...(launch.worktreeId && {worktreeId: launch.worktreeId}),
      ...(launch.config.url && {
        url: launch.config.url,
        ...(this.eventsEnabled && {active: new Set()}),
      }),
      hash: launchHash,
      endpoint: launch.config.command ? undefined : launch.config.url,
      googleApproval:
        !!launch.config.url && signInClientFor(launch.config.url) === 'google',
      state: 'starting',
      tools: [],
      skillsExtension: false,
      skills: [],
      ready: new Promise(resolve => {
        resolveReady = resolve;
      }),
      current: () => this.connections.get(key),
    };

    const hasToken = Object.keys(launch.config.headers ?? {}).some(
      h => h.toLowerCase() === 'authorization',
    );

    // A server that lists its tools to anyone and only refuses the calls (Google's) wants a sign-in after all.
    if (launch.config.url && !hasToken) {
      conn.lostSignIn = () => {
        if (this.connections.get(key) !== conn) return;
        conn.state = 'needs-auth';
        if (conn.client) void this.retire(key, conn.client);
        conn.client = undefined;
        conn.refreshTools = undefined;
        conn.events = undefined;
        this.onChange();
      };

      conn.signIn = async (askApproval, signal, scope) => {
        const signInKey = `${scope ?? ''}\0${key}`;

        while (!signal.aborted) {
          const latest = this.connections.get(key);

          // Another call or the user already signed in and replaced `conn`.
          if (latest && latest.state === 'connected' && latest.client) {
            return {client: latest.client};
          }

          let pending = this.signIns.get(signInKey);
          const isLeader = !pending;

          if (!pending) {
            pending = (async () => {
              let decision: {approved: boolean; note?: string};

              try {
                decision = await askApproval({
                  decision: 'ask',
                  action: {
                    kind: 'app',
                    proposal: {
                      domain: 'mcp',
                      request: {
                        type: 'mcp.signIn',
                        name: conn.server,
                        ...(conn.projectId && {projectId: conn.projectId}),
                        ...(conn.worktreeId && {worktreeId: conn.worktreeId}),
                      },
                    },
                  },
                });
              } catch {
                return signal.aborted ? {aborted: true} : {note: 'Cancelled'};
              }

              if (!decision.approved) {
                return signal.aborted ? {aborted: true} : {note: decision.note};
              }

              const next = this.connections.get(key);
              if (!next) return {};
              await next.ready;

              return next.state === 'connected' && next.client
                ? {client: next.client}
                : {};
            })().finally(() => {
              if (this.signIns.get(signInKey) === pending)
                this.signIns.delete(signInKey);
            });

            this.signIns.set(signInKey, pending);
          }

          const raced = await raceSignal(pending, signal);
          if (!raced.done) return {note: 'Cancelled'};
          if (raced.value.aborted && !isLeader) continue;

          return {client: raced.value.client, note: raced.value.note};
        }

        return {note: 'Cancelled'};
      };
    }

    if (launch.config.url) {
      conn.reconnect = async staleClient => {
        if (this.connections.get(key) !== conn) return undefined;

        // Another parallel call already replaced the stale client.
        if (
          conn.state === 'connected' &&
          conn.client &&
          conn.client !== staleClient
        ) {
          return conn.client;
        }

        conn.reconnecting ??= (async () => {
          if (conn.client === staleClient) {
            conn.client = undefined;
            conn.refreshTools = undefined;
          }

          void this.retire(key, staleClient);
          await this.start(key, conn, launch, authProvider);

          return conn.state === 'connected' ? conn.client : undefined;
        })().finally(() => {
          conn.reconnecting = undefined;
        });

        return conn.reconnecting;
      };
    }

    this.connections.set(key, conn);
    this.onChange();
    void this.start(key, conn, launch, authProvider).finally(resolveReady);

    return conn;
  }

  /** Closes the connection and every client it had, cutting off their calls. */
  async close(key: string): Promise<void> {
    const retired = [...this.retired].flatMap(([c, k]) => (k === key ? c : []));
    const clients = [this.detach(key), ...retired];
    await Promise.all(clients.map(c => c?.close().catch(() => {})));
  }

  /** Makes room for a new connection. Calls already sent to a URL server still get their answer. */
  async replace(key: string): Promise<void> {
    if (!this.connections.get(key)?.url) return this.close(key);
    const client = this.detach(key);
    if (client) void this.retire(key, client);
  }

  /** Forgets the connection, and takes its client so that sessions still holding it send nothing more on it. */
  private detach(key: string): Client | undefined {
    const conn = this.connections.get(key);
    if (!conn) return undefined;
    const {client} = conn;
    conn.client = undefined;
    this.connections.delete(key);
    this.onChange();

    return client;
  }

  /** Stops using `client`, but lets the calls already sent on it finish: cut off, a write may have run or not. */
  private async retire(key: string, client: Client): Promise<void> {
    client.onclose = undefined;
    this.retired.set(client, key);
    while (running.get(client)?.size)
      await Promise.allSettled(running.get(client)!);
    this.retired.delete(client);
    await client.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.keys().map(key => this.close(key)));
  }

  private async start(
    key: string,
    conn: Connection,
    {config, cwd}: Launch,
    authProvider?: OAuthClientProvider,
  ): Promise<void> {
    const current = () => this.connections.get(key) === conn;
    let stderr = '';

    try {
      let client: Client;

      if (config.command) {
        // Windows cmd.exe / .cmd / .bat shims (e.g. npx, npm, pnpm) reject UNC cwds like \\wsl.localhost\...
        // Keep the project cwd for native executables such as node or python.
        const cmdLower = config.command.trim().toLowerCase();
        const needsCmdShim =
          /\.(?:cmd|bat)$/.test(cmdLower) ||
          /^(?:cmd(?:\.exe)?|npx|npm|pnpm|yarn|corepack)$/.test(
            cmdLower.split(/[\\/]/).pop() ?? '',
          );

        const safeCwd =
          process.platform === 'win32' &&
          cwd?.startsWith('\\\\') &&
          needsCmdShim
            ? undefined
            : cwd;

        const transport = new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: config.env,
          cwd: safeCwd,
          stderr: 'pipe',
        });

        transport.stderr?.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
        });

        client = await connectClient(transport);
      } else {
        const url = new URL(config.url!);
        const proxy =
          authProvider instanceof OAuthProvider
            ? authProvider.tokenProxy
            : undefined;

        const proxied = tokenProxyFetch(proxy, briefRefusals);
        const opts = {
          requestInit: {headers: config.headers},
          authProvider,
          fetch:
            authProvider instanceof OAuthProvider
              ? reportFailedRefresh(
                  singleFlightRefreshFetch(authProvider, proxied),
                )
              : proxied,
        };

        conn.events = undefined;

        try {
          const transport = new HttpTransport(url, opts);

          if (conn.active) {
            const {eventExtension} = await import('./events.ts');
            conn.events = eventExtension(transport, conn.active);
          }

          client = await connectClient(transport, conn.events);
        } catch (err) {
          if (isUnauthorized(err) || err instanceof OAuthError) throw err;

          conn.events = undefined;

          // Servers from before the streamable HTTP transport only speak SSE.
          try {
            client = await connectClient(new SSEClientTransport(url, opts));
          } catch {
            throw err;
          }
        }
      }

      if (!current()) {
        await client.close().catch(() => {});

        return;
      }

      conn.client = client;

      if (client.getServerCapabilities()?.tools) {
        conn.tools = (await client.listTools()).tools;
        let listedAt = Date.now();
        let refreshing: Promise<void> | undefined;
        let refreshForced = false;
        let dirty = false;
        const live = () =>
          current() && conn.client === client && conn.state === 'connected';

        const runRefresh = (forced: boolean): Promise<void> => {
          dirty = false;
          refreshForced = forced;
          const run = client
            .listTools(undefined, {
              timeout: REFRESH_TIMEOUT_MS,
              cacheMode: 'refresh',
            })
            .then(({tools}) => {
              if (!live()) return;
              listedAt = Date.now();
              if (conn.tools === tools) return;
              conn.tools = tools;
              this.onChange();
            })
            .catch(() => {
              // Keep the last complete list and its validators on transient failures.
            })
            .then(() => {
              if (dirty && live()) return runRefresh(true);
            })
            .finally(() => {
              if (refreshing === run) {
                refreshing = undefined;
                refreshForced = false;
              }
            });

          refreshing = run;

          return run;
        };

        const refresh = async (force = false) => {
          if (!live()) return;

          if (refreshing) {
            if (force && !refreshForced) dirty = true;

            return refreshing;
          }

          if (!force && Date.now() - listedAt < TOOL_LIST_TTL_MS) return;

          return runRefresh(force);
        };

        conn.refreshTools = refresh;
        client.setNotificationHandler(
          'notifications/tools/list_changed',
          () => {
            if (!live()) return;

            if (refreshing) {
              dirty = true;

              return refreshing;
            }

            return runRefresh(true);
          },
        );
      } else {
        conn.tools = [];
        conn.refreshTools = undefined;
      }

      conn.skillsExtension = supportsSkillsExtension(client);

      if (conn.skillsExtension) {
        try {
          const listed = await listAllSkills(client);
          conn.skills = listed.skills;
          conn.skillsTtlMs = listed.ttlMs;
          conn.skillsFetchedAt = Date.now();
        } catch {
          conn.skills = [];
        }
      } else {
        conn.skills = [];
      }

      conn.instructions = client.getInstructions()?.trim() || undefined;
      const info = client.getServerVersion();
      conn.description =
        info?.description?.trim() || info?.title?.trim() || undefined;

      conn.state = 'connected';

      client.onclose = () => {
        if (!current() || conn.state !== 'connected') return;
        conn.state = 'error';
        conn.error = withStderr('The server stopped.', stderr);
        this.onChange();
      };
    } catch (err) {
      if (!current()) return;
      const hasToken = Object.keys(config.headers ?? {}).some(
        h => h.toLowerCase() === 'authorization',
      );

      if (isUnauthorized(err) && !hasToken) {
        // A server that wants a sign-in; with a token header set, the token is what's wrong.
        conn.state = 'needs-auth';
      } else {
        conn.state = 'error';
        conn.error = withStderr(describeError(err), stderr);
      }

      await conn.client?.close().catch(() => {});
      conn.client = undefined;
      conn.refreshTools = undefined;
      conn.events = undefined;
    }

    if (current()) this.onChange();
  }
}

const CAPABILITIES = {extensions: {[SKILLS_EXTENSION_ID]: {}}};

async function connectClient(
  transport: Transport,
  events?: EventsClientExtension,
): Promise<Client> {
  const client = new ToolClient({
    capabilities: CAPABILITIES,
    extensions: events ? [events] : undefined,
    // Auto-probing stdio would start the command twice.
    versionNegotiation:
      transport instanceof StreamableHTTPClientTransport
        ? {mode: 'auto'}
        : undefined,
  });

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("The server didn't respond within a minute.")),
      CONNECT_TIMEOUT_MS,
    );
  });

  try {
    await Promise.race([client.connect(transport), timeout]);

    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const REFUSAL_BODY_MAX = 300;

/**
 * Fetches, and swaps the body of a refused request (HTTP 400 and up) for a short account of why: the SDK puts the body in
 * its error as it is, and Google's servers send their whole tool list along with a refusal, which drowns the status.
 */
function isOAuthErrorBody(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as {error?: unknown} | null;

    return typeof parsed?.error === 'string' && parsed.error.length > 0;
  } catch {
    return false;
  }
}

const briefRefusals: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (res.status < 400) return res;
  const text = await res.text().catch(() => '');

  // Preserve RFC 6749 OAuth error JSON (e.g. {"error":"invalid_grant"}) so the SDK's
  // parseErrorResponse can classify it and invalidate dead tokens.
  if (isOAuthErrorBody(text)) {
    const headers = new Headers(res.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');

    return new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  const message = describeRefusal(res, text);
  checkToolResponse(res, init?.body, message);

  return new Response(message, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
};

/** `HTTP 403 Forbidden: <the reason>`, from the WWW-Authenticate header, a JSON error, or the start of the body. */
export function describeRefusal(
  res: Pick<Response, 'status' | 'statusText' | 'headers'>,
  body: string,
): string {
  const head = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  const challenge = res.headers.get('www-authenticate') ?? '';
  const fromHeader =
    /error_description="([^"]*)"/.exec(challenge)?.[1] ??
    /error="([^"]*)"/.exec(challenge)?.[1];

  const reason = fromHeader ?? jsonReason(body) ?? body.trim();

  return reason ? `${head}: ${reason.slice(0, REFUSAL_BODY_MAX)}` : head;
}

function jsonReason(body: string): string | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }

  const obj = parsed as {
    error?: {message?: unknown} | string;
    error_description?: unknown;
    result?: unknown;
  } | null;

  if (typeof obj?.error === 'string')
    return typeof obj.error_description === 'string'
      ? `${obj.error}: ${obj.error_description}`
      : obj.error;
  if (typeof obj?.error?.message === 'string') return obj.error.message;
  // Google's way: a refusal carrying an ordinary answer, with no reason in it.
  if (obj?.result !== undefined)
    return 'the server refused the request without saying why';

  return undefined;
}

const isUnauthorized = (err: unknown) =>
  err instanceof UnauthorizedError ||
  (err instanceof SdkHttpError && err.status === 401);

const isSessionExpired = (err: unknown) =>
  err instanceof SdkHttpError && err.status === 404;

/** Whether a failed call can be sent again without running twice: the server refused it, or the tool only reads. */
function canResend(conn: Connection, name: string, err: unknown): boolean {
  const info = conn.tools.find(t => t.name === name);

  return (
    isSessionExpired(err) ||
    isUnauthorized(err) ||
    Boolean(info && isReadableTool(conn, info))
  );
}

/** Tool calls waiting for an answer, by the client they were sent with. */
const running = new WeakMap<Client, Set<Promise<unknown>>>();

/** Runs a call on `client`, which stays open until the call settles even when the connection gets a new one. */
function runOn<T>(client: Client, send: () => Promise<T>): Promise<T> {
  const calls = running.get(client) ?? new Set();
  running.set(client, calls);
  const call = send().finally(() => calls.delete(call));
  calls.add(call);

  return call;
}

const IMAGE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

function normalizeImageMediaType(mimeType: string): string | undefined {
  const base = mimeType.split(';', 1)[0]?.trim().toLowerCase();
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;

  return normalized && IMAGE_MEDIA_TYPES.has(normalized)
    ? normalized
    : undefined;
}

function needsSignInMessage(
  server: string,
  subagent?: boolean,
  turnedAway = false,
): string {
  if (subagent) {
    return turnedAway
      ? `The ${server} MCP server turned the call away: its sign-in expired. Subagents can't trigger sign-in; stop and report this to the parent thread so it can ask the user to sign in.`
      : `The ${server} MCP server needs a sign-in. Subagents can't trigger sign-in; stop and report this to the parent thread so it can ask the user to sign in.`;
  }

  return turnedAway
    ? `The ${server} MCP server turned the call away: it needs a sign-in. Call ${APP_TOOLS.mcp} (in the werk namespace) with action "sign_in" and name "${server}" to give the user a Sign in card here, then retry once it connects.`
    : `The ${server} MCP server needs a sign-in. Call ${APP_TOOLS.mcp} (in the werk namespace) with action "sign_in" and name "${server}" to give the user a Sign in card here, then retry once it connects.`;
}

function describeError(err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);

  // Negotiation keeps the refusal in data.text instead of the error message.
  if (err instanceof SdkHttpError && typeof err.data.text === 'string') {
    const text = err.data.text;

    if (!message.includes(text)) {
      const reason = (jsonReason(text) ?? text).slice(0, REFUSAL_BODY_MAX);
      message = reason.startsWith(`HTTP ${err.status}`)
        ? reason
        : `${message}: ${reason}`;
    }
  }

  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT')
    return `Command not found. ${message}`;
  if (/connection closed/i.test(message))
    return "The command exited without starting an MCP server. Check it's the server itself, not an installer or setup wizard.";
  if (isUnauthorized(err) || /\b401\b|unauthorized/i.test(message))
    return `${message}. The server didn't accept the credentials: check the Authorization header's token.`;

  return message;
}

function withStderr(message: string, stderr: string): string {
  const tail = stderr.trim();

  return tail ? `${message}\n${tail}` : message;
}

/** A schema error can arrive after the server committed a write. Refresh only discovery, never replay it. */
function schemaError(err: unknown): boolean {
  return (
    err instanceof ProtocolError &&
    (err.code === ProtocolErrorCode.InvalidParams ||
      err.code === ProtocolErrorCode.InvalidRequest)
  );
}

class ReadOnlyToolError extends Error {}

function assertReadOnlyTool(active: Connection, name: string): void {
  const matches = active.tools.filter(t => t.name === name);

  if (matches.length === 0) {
    throw new ReadOnlyToolError(
      `Tool "${name}" was not found on MCP server "${active.server}".`,
    );
  }

  if (matches.length > 1) {
    throw new ReadOnlyToolError(
      `Tool "${name}" on MCP server "${active.server}" is ambiguous.`,
    );
  }

  if (!isReadableTool(active, matches[0]!)) {
    throw new ReadOnlyToolError(
      `Tool "${name}" on MCP server "${active.server}" is not marked read-only and cannot be called by mods.`,
    );
  }
}

async function invokeTool(
  conn: Connection,
  client: Client,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  opts?: {
    approvedAsRead?: boolean;
    readOnlyOnly?: boolean;
    pinned?: () => boolean;
    label?: string;
    askApproval?: AskApprovalFn;
    meta?: Record<string, unknown>;
  },
): Promise<CallToolResult> {
  let active = conn.current?.() ?? conn;

  const isStable = (c: Connection) =>
    c.state === 'connected' && c.client === client && !c.reconnecting;

  if (opts?.readOnlyOnly && !isStable(active)) {
    throw new Error(
      `The ${active.server} MCP server connection changed before calling "${name}".`,
    );
  }

  if (active.client === client) await active.refreshTools?.();
  active = conn.current?.() ?? active;

  if (opts?.pinned && !opts.pinned())
    throw new Error('The followed account or connection changed.');

  if (opts?.readOnlyOnly) {
    if (!isStable(active)) {
      throw new Error(
        `The ${active.server} MCP server connection changed before calling "${name}".`,
      );
    }

    if (!active.tools.some(t => t.name === name) && active.refreshTools) {
      await active.refreshTools(true).catch(() => {});
      active = conn.current?.() ?? active;
    }

    if (!isStable(active)) {
      throw new Error(
        `The ${active.server} MCP server connection changed before calling "${name}".`,
      );
    }

    assertReadOnlyTool(active, name);
  }

  // A pinned wrapper may have passed approval as a read before discovery changed.
  if (
    opts?.approvedAsRead &&
    !active.tools.find(t => t.name === name)?.annotations?.readOnlyHint
  )
    throw new Error(
      `The definition of ${name} changed. Look it up again before calling it.`,
    );

  const params = {name, arguments: args, ...(opts?.meta && {_meta: opts.meta})};
  const callOptions = {
    ...(signal ? {signal} : {}),
    timeout: CALL_TIMEOUT_MS,
    resetTimeoutOnProgress: true,
  };

  try {
    return active.googleApproval && opts?.askApproval
      ? await callWithGoogleApproval(
          client,
          params,
          callOptions,
          opts.label ?? `${active.server} › ${name}`,
          CAPABILITIES,
          opts.askApproval,
        )
      : await client.callTool(params, callOptions);
  } catch (err) {
    if (schemaError(err) && active.client === client && !signal?.aborted)
      await active.refreshTools?.(true);
    if (err instanceof SdkError && err.code === SdkErrorCode.ConnectionClosed)
      throw new Error(UNANSWERED, {cause: err});
    throw err;
  }
}

/** Resolve local references to the approved input and pin the call to a single attempt and account. */
export type BeforeCall = (
  server: string,
  tool: string,
  args: Record<string, unknown>,
  ctx: Parameters<Tool['run']>[1],
) =>
  | Promise<{
      input: Record<string, unknown>;
      pinned: () => boolean;
      meta?: Record<string, unknown>;
    }>
  | undefined;

/** The connection's tools, by their names on the server. */
export function connectionTools(
  conn: Connection,
  beforeCall?: BeforeCall,
): Tools {
  const out: Tools = {};
  if (conn.state !== 'connected') return out;

  for (const info of conn.tools) {
    if (out[info.name]) continue;
    const tool = mcpTool(conn, info, beforeCall);
    sources.set(tool, {conn, info, beforeCall});
    out[info.name] = tool;
  }

  return out;
}

// Don't infer provenance from namespace names, descriptions or a generic Tool's policy.
const sources = new WeakMap<
  Tool,
  {conn: Connection; info: McpToolInfo; beforeCall?: BeforeCall}
>();

const linearReads = new Set([
  'get_issue',
  'list_issues',
  'get_project',
  'list_projects',
  'list_comments',
  'get_document',
  'list_documents',
  'list_issue_statuses',
]);

const notionReads = new Set([
  'notion-search',
  'notion-fetch',
  'notion-get-comments',
]);

export function isReadableTool(conn: Connection, info: McpToolInfo): boolean {
  const hints = info.annotations;
  if (hints?.destructiveHint) return false;
  if (hints?.readOnlyHint !== undefined) return hints.readOnlyHint === true;

  // Only these native operations on the official transports may omit the hint.
  return (
    (conn.endpoint === 'https://mcp.linear.app/mcp' &&
      linearReads.has(info.name)) ||
    (conn.endpoint === 'https://mcp.notion.com/mcp' &&
      notionReads.has(info.name))
  );
}

/** Preserve normal MCP approval, but never replay a read on a replacement connection. */
export function readOnlyMcpTool(
  tool: Tool,
  allowed: (server: string) => boolean,
): Tool | undefined {
  const source = sources.get(tool);
  if (!source) return;
  const {conn, info, beforeCall} = source;
  const client = conn.client;
  const current = () =>
    !!client &&
    conn.client === client &&
    conn.state === 'connected' &&
    conn.current?.() === conn &&
    conn.tools.includes(info) &&
    !conn.tools.some(other => other !== info && other.name === info.name) &&
    isReadableTool(conn, info) &&
    allowed(conn.server);

  if (!current()) return;

  return mcpTool(conn, info, async (server, name, input, ctx) => {
    if (!current()) throw new Error('This MCP read is no longer available.');
    const guard = await beforeCall?.(server, name, input, ctx);

    return {
      input: guard?.input ?? input,
      pinned: () => current() && (!guard || guard.pinned()),
    };
  });
}

function mcpTool(
  conn: Connection,
  info: McpToolInfo,
  beforeCall?: BeforeCall,
): Tool {
  const schema = {...info.inputSchema, type: 'object'} as JSONSchema7;
  const readOnly = info.annotations?.readOnlyHint === true;
  const description =
    info.description ||
    info.title ||
    `${info.name} from the ${conn.server} MCP server.`;

  return {
    spec: {
      description: readOnly ? `${description}\n(Read-only.)` : description,
      inputSchema: jsonSchema(schema),
      jsonSchema: schema,
      parse: input =>
        input && typeof input === 'object' && !Array.isArray(input)
          ? {ok: true, input}
          : {ok: false, error: 'Expected an object.'},
    },
    policy: {
      readOnly,
      async approval(input, {policy, parentPolicy}) {
        return {
          decision: decideMcp(policy, readOnly, parentPolicy),
          readOnly,
          action: {
            kind: 'mcp',
            server: conn.server,
            tool: info.name,
            input,
            ...(conn.url && signInClientFor(conn.url)
              ? {client: signInClientFor(conn.url)}
              : {}),
          },
        };
      },
    },
    async run(input, ctx) {
      const {signal, callId, subagent, askApproval, approvalScope, steered} =
        ctx;

      const guard = await beforeCall?.(
        conn.server,
        info.name,
        input as Record<string, unknown>,
        ctx,
      );

      return callTool(
        conn,
        info.name,
        guard?.input ?? (input as Record<string, unknown>),
        signal,
        callId,
        subagent,
        askApproval,
        approvalScope,
        steered,
        guard?.pinned,
        readOnly,
        guard?.meta,
      );
    },
  };
}

/**
 * Runs an MCP client request on `conn` with the same session-reconnect and OAuth sign-in
 * recovery used by `callTool`, returning `{ok: true, value}` or `{ok: false, error}`. Throws when `ctx.signal` aborts
 * during a reconnect.
 */
export async function runWithConnectionClient<T>(
  conn: Connection,
  ctx: RemoteSkillContext,
  fn: (client: Client) => Promise<T>,
): Promise<{ok: true; value: T} | {ok: false; error: string}> {
  const active = conn.current?.() ?? conn;
  let client = active.client;
  if (!client && active.reconnecting)
    client = await unlessAborted(active.reconnecting, ctx.signal);

  const signInError = (turnedAway: boolean, note?: string): string => {
    if (ctx.askApproval && active.signIn) {
      const reason = note ? ` (${note})` : '';

      return `The ${active.server} MCP server needs a sign-in, and sign-in wasn't completed${reason}.`;
    }

    return needsSignInMessage(active.server, ctx.subagent, turnedAway);
  };

  if (active.state === 'needs-auth') {
    if (!active.signIn || !ctx.askApproval) {
      return {ok: false, error: signInError(false)};
    }

    const signedIn = await active.signIn(
      ctx.askApproval,
      ctx.signal,
      ctx.approvalScope,
    );

    if (!signedIn.client) {
      return {ok: false, error: signInError(false, signedIn.note)};
    }

    client = signedIn.client;
  } else if (active.state !== 'connected' || !client) {
    return {
      ok: false,
      error: `The ${active.server} MCP server isn't connected.`,
    };
  }

  const signInAndRetry = async (
    turnedAway: boolean,
  ): Promise<{ok: true; value: T} | {ok: false; error: string}> => {
    if (!active.signIn || !ctx.askApproval) {
      return {ok: false, error: signInError(turnedAway)};
    }

    const signedIn = await active.signIn(
      ctx.askApproval,
      ctx.signal,
      ctx.approvalScope,
    );

    if (!signedIn.client) {
      return {ok: false, error: signInError(turnedAway, signedIn.note)};
    }

    try {
      return {ok: true, value: await fn(signedIn.client)};
    } catch (retryErr) {
      if (isUnauthorized(retryErr)) {
        (conn.current?.() ?? active).lostSignIn?.();

        return {ok: false, error: signInError(true)};
      }

      return {ok: false, error: describeError(retryErr)};
    }
  };

  try {
    return {ok: true, value: await fn(client)};
  } catch (err) {
    if (ctx.signal.aborted) {
      return {ok: false, error: describeError(err)};
    }

    if ((active.state as Connection['state']) === 'needs-auth') {
      return signInAndRetry(true);
    }

    if (
      (isSessionExpired(err) || active.client !== client) &&
      active.reconnect
    ) {
      const fresh = await unlessAborted(active.reconnect(client), ctx.signal);

      if (!fresh) {
        if ((active.state as Connection['state']) === 'needs-auth') {
          return signInAndRetry(true);
        }

        return {ok: false, error: describeError(err)};
      }

      try {
        return {ok: true, value: await fn(fresh)};
      } catch (retryErr) {
        if (isUnauthorized(retryErr) && active.lostSignIn) {
          active.lostSignIn();

          return signInAndRetry(true);
        }

        return {ok: false, error: describeError(retryErr)};
      }
    }

    if (isUnauthorized(err) && active.lostSignIn) {
      active.lostSignIn();

      return signInAndRetry(true);
    }

    return {ok: false, error: describeError(err)};
  }
}

/**
 * Calls one of the connection's tools and returns the formatted result.
 * Oversized outputs are spilled to disk at the model boundary (`ToolRunner`) rather than inside the tool,
 * so programmatic callers such as `run_script` receive the full uncorrupted payload.
 */
export async function callTool(
  conn: Connection,
  tool: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
  _callId?: string,
  subagent?: boolean,
  askApproval?: AskApprovalFn,
  approvalScope?: string,
  steered?: () => boolean,
  pinned?: () => boolean,
  approvedAsRead = false,
  meta?: Record<string, unknown>,
): Promise<ToolResult> {
  const active = conn.current?.() ?? conn;
  let client = active.client;
  if (!client && active.reconnecting)
    client = await unlessAborted(active.reconnecting, signal);

  const signInFail = (turnedAway: boolean, note?: string): ToolResult => {
    if (askApproval && active.signIn) {
      const reason = note ? ` (${note})` : '';

      return fail(
        `The ${active.server} MCP server needs a sign-in, and sign-in wasn't completed${reason}.`,
      );
    }

    return fail(needsSignInMessage(active.server, subagent, turnedAway));
  };

  if (active.state === 'needs-auth') {
    if (pinned) return fail('The followed account or connection changed.');
    if (!active.signIn || !askApproval) return signInFail(false);
    const signedIn = await active.signIn(askApproval, signal, approvalScope);
    if (!signedIn.client) return signInFail(false, signedIn.note);
    client = signedIn.client;
  } else if (active.state !== 'connected' || !client) {
    return fail(`The ${active.server} MCP server isn't connected.`);
  }

  const label = `${active.server} › ${tool}`;
  const invoke = (c: Client) =>
    runOn(c, () =>
      invokeTool(active, c, tool, input, signal, {
        approvedAsRead,
        pinned,
        label,
        askApproval,
        meta,
      }),
    );

  type CallOutcome =
    | {ok: true; result: CallToolResult}
    | {ok: false; failed: ToolResult};

  const signInAndRetry = async (turnedAway: boolean): Promise<CallOutcome> => {
    if (!active.signIn || !askApproval)
      return {ok: false, failed: signInFail(turnedAway)};

    const signedIn = await active.signIn(askApproval, signal, approvalScope);
    if (!signedIn.client)
      return {ok: false, failed: signInFail(turnedAway, signedIn.note)};

    try {
      return {ok: true, result: await invoke(signedIn.client)};
    } catch (retryErr) {
      if (!isUnauthorized(retryErr)) throw retryErr;
      (conn.current?.() ?? active).lostSignIn?.();

      return {ok: false, failed: signInFail(true)};
    }
  };

  const handleUnauthorized = async (err: unknown): Promise<CallOutcome> => {
    if (!isUnauthorized(err) || !active.lostSignIn) throw err;
    active.lostSignIn();

    return signInAndRetry(true);
  };

  const recover = async (err: unknown): Promise<CallOutcome> => {
    // Another parallel call may have moved `active.state` to `needs-auth` while this call was in flight.
    if ((active.state as Connection['state']) === 'needs-auth')
      return signInAndRetry(true);

    if (
      (isSessionExpired(err) ||
        (active.client !== client && !signal.aborted)) &&
      active.reconnect
    ) {
      const fresh = await unlessAborted(active.reconnect(client), signal);

      if (!fresh) {
        if ((active.state as Connection['state']) === 'needs-auth')
          return signInAndRetry(true);
        throw err;
      }

      try {
        return {ok: true, result: await invoke(fresh)};
      } catch (retryErr) {
        return handleUnauthorized(retryErr);
      }
    }

    return handleUnauthorized(err);
  };

  let result: CallToolResult;

  try {
    // A confirmed response is single-use. Never resubmit it on reconnect or sign-in.
    if (pinned) result = await invoke(client);
    else
      result = await withReadRetries(
        active,
        client,
        tool,
        signal,
        invoke,
        steered,
      );
  } catch (err) {
    // A parallel reconnect must not replay a failed write or reset the retry limit.
    if (
      pinned ||
      err instanceof TemporaryToolError ||
      schemaError(err) ||
      signal.aborted ||
      !canResend(active, tool, err)
    )
      throw err;
    const outcome = await recover(err);
    if (!outcome.ok) return outcome.failed;
    result = outcome.result;
  }

  const {text, images} = formatResult(result);
  const base = result.isError
    ? {ok: false, output: text, summary: `${label} failed`}
    : ok(text, label);

  return images.length > 0 ? {...base, images} : base;
}

export interface RawToolResult {
  ok: boolean;
  text: string;
  structuredContent?: unknown;
  needsAuth?: boolean;
  error?: string;
}

/**
 * Host-side raw MCP tool call outside an LLM turn: no interactive approval prompt and no disk spilling.
 */
export async function callToolRaw(
  conn: Connection,
  tool: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  opts?: {readOnlyOnly?: boolean},
): Promise<RawToolResult> {
  let active = conn.current?.() ?? conn;

  if (active.reconnecting) {
    await active.reconnecting;
    active = conn.current?.() ?? active;
  }

  const client = active.client;

  if (active.state === 'needs-auth') {
    return {
      ok: false,
      text: '',
      needsAuth: true,
      error: `The ${active.server} MCP server needs sign-in.`,
    };
  }

  if (active.state !== 'connected' || !client) {
    return {
      ok: false,
      text: '',
      error: `The ${active.server} MCP server isn't connected.`,
    };
  }

  const invoke = (c: Client) =>
    runOn(c, () =>
      invokeTool(
        active,
        c,
        tool,
        input,
        signal,
        opts?.readOnlyOnly ? {readOnlyOnly: true} : undefined,
      ),
    );

  let result: CallToolResult;

  try {
    result = await withReadRetries(active, client, tool, signal, invoke);
  } catch (err) {
    if (
      err instanceof ReadOnlyToolError ||
      err instanceof TemporaryToolError ||
      schemaError(err) ||
      signal?.aborted ||
      !canResend(active, tool, err)
    ) {
      return {
        ok: false,
        text: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if ((active.state as Connection['state']) === 'needs-auth') {
      return {
        ok: false,
        text: '',
        needsAuth: true,
        error: `The ${active.server} MCP server needs sign-in.`,
      };
    }

    if (
      (isSessionExpired(err) ||
        (active.client !== client && !signal?.aborted)) &&
      active.reconnect
    ) {
      const fresh = await active.reconnect(client);

      if (!fresh) {
        if ((active.state as Connection['state']) === 'needs-auth') {
          return {
            ok: false,
            text: '',
            needsAuth: true,
            error: `The ${active.server} MCP server needs sign-in.`,
          };
        }

        return {
          ok: false,
          text: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }

      try {
        result = await invoke(fresh);
      } catch (retryErr) {
        if (isUnauthorized(retryErr) && active.lostSignIn) {
          active.lostSignIn();

          return {
            ok: false,
            text: '',
            needsAuth: true,
            error: `The ${active.server} MCP server needs sign-in.`,
          };
        }

        return {
          ok: false,
          text: '',
          error:
            retryErr instanceof Error ? retryErr.message : String(retryErr),
        };
      }
    } else if (isUnauthorized(err) && active.lostSignIn) {
      active.lostSignIn();

      return {
        ok: false,
        text: '',
        needsAuth: true,
        error: `The ${active.server} MCP server needs sign-in.`,
      };
    } else {
      return {
        ok: false,
        text: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const {text} = formatResult(result);

  return {
    ok: !result.isError,
    text,
    ...(result.structuredContent !== undefined
      ? {structuredContent: result.structuredContent}
      : {}),
    ...(result.isError ? {error: text} : {}),
  };
}

export function formatResult(result: CallToolResult): {
  text: string;
  images: ToolImage[];
} {
  const images: ToolImage[] = [];
  const parts = (result.content ?? []).map(c => {
    switch (c.type) {
      case 'text':
        return c.text;

      case 'image': {
        const mediaType = normalizeImageMediaType(c.mimeType);

        if (mediaType && c.data) {
          images.push({data: Buffer.from(c.data, 'base64'), mediaType});
        }

        return `[image ${mediaType ?? c.mimeType}]`;
      }

      case 'resource':
        return 'text' in c.resource
          ? c.resource.text
          : `[resource ${c.resource.uri}]`;
      case 'resource_link':
        return `[resource ${c.uri}]`;
      default:
        return `[${c.type}${'mimeType' in c ? ` ${c.mimeType}` : ''}]`;
    }
  });

  if (parts.length === 0 && result.structuredContent)
    parts.push(JSON.stringify(result.structuredContent, null, 2));

  return {text: parts.join('\n') || '(no output)', images};
}

function raceSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{done: true; value: T} | {done: false}> {
  if (signal.aborted) return Promise.resolve({done: false});

  return new Promise(resolve => {
    const onAbort = () => resolve({done: false});
    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve({done: true, value});
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve({done: false});
      },
    );
  });
}
