import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import path from 'node:path';

import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthTokens,
} from '@modelcontextprotocol/client';
import {writeFileAtomic} from '@n8n-werk/core';
import {
  CLOUD_OAUTH_ORIGINS,
  DESKTOP_OAUTH_REDIRECT_URI,
  MCP_OAUTH_CALLBACK_PATH,
  mcpClientMetadataForOrigin,
} from '@n8n-werk/protocol/constants';

import {oauthClientMetadataUrl} from './clients.ts';
import {hash, loopHome} from './config.ts';
import {oauthCallbackPage} from './oauth-page.ts';

/** Saved OAuth registrations and tokens, by server URL. Desktop encrypts them; `FileAuthStore` keeps a private file. */
export interface AuthStore {
  get(key: string): string | undefined;
  set(key: string, value: string | null): void;
}

export class FileAuthStore implements AuthStore {
  constructor(private readonly file = path.join(loopHome(), 'mcp-auth.json')) {}

  get(key: string): string | undefined {
    return this.read()[key];
  }

  set(key: string, value: string | null): void {
    const data = this.read();
    if (value === null) delete data[key];
    else data[key] = value;
    mkdirSync(path.dirname(this.file), {recursive: true});
    writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`);
  }

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {};

    try {
      return JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }
}

interface Saved {
  client?: OAuthClientInformationMixed;
  /** The preset client_id that minted `tokens`, making grants intrinsically bound to their client identity. */
  presetClientId?: string;
  /** Set during one-time legacy desktop migration to neutralize an ambiguous grant/deletion without syncing it. */
  legacyAmbiguous?: true;
  /** The redirect the client was registered with; another one needs a new registration. */
  redirectUrl?: string;
  tokens?: OAuthTokens;
  /** A refresh keeps this grant, a new interactive login never does. */
  grant?: string;
  /** The server once turned n8n Loop away for lack of a sign-in, so without tokens it's known to need one. */
  needsSignIn?: boolean;
}

const loadSaved = (store: AuthStore, key: string): Saved => {
  try {
    return JSON.parse(store.get(key) ?? '{}') as Saved;
  } catch {
    return {};
  }
};

/**
 * Single ownership check shared across status, reconnection, grant identity, and revocation.
 * - `expectedClientId === null`: preset provider with no active client (e.g. broker off, no local client) -> never owned.
 * - `requireTaggedClient === true`: untagged grants are ambiguous and rejected.
 * - `expectedClientId` string: any tagged grant must match it.
 */
function isOwnedGrant(
  saved: Saved,
  expectedClientId?: string | null,
  requireTaggedClient = false,
): boolean {
  if (expectedClientId === null) return false;
  if (requireTaggedClient && !saved.presetClientId) return false;

  if (
    expectedClientId !== undefined &&
    saved.presetClientId &&
    saved.presetClientId !== expectedClientId
  ) {
    return false;
  }

  return true;
}

/** Older sign-ins have no grant id. Pin those to their original credentials until the next login. */
export function grantId(
  store: AuthStore,
  key: string,
  expectedClientId?: string | null,
  requireTaggedClient = false,
): string | undefined {
  const saved = loadSaved(store, key);
  if (!isOwnedGrant(saved, expectedClientId, requireTaggedClient))
    return undefined;

  return saved.tokens && (saved.grant ?? hash(saved.tokens));
}

/** Whether the server at `key` is known to want a sign-in. */
export const needsSignIn = (store: AuthStore, key: string) =>
  Boolean(loadSaved(store, key).needsSignIn);

/** Remembers that the server at `key` wants a sign-in, so it says so before the next connection attempt. */
export function markNeedsSignIn(store: AuthStore, key: string): void {
  const saved = loadSaved(store, key);
  if (saved.needsSignIn) return;
  store.set(key, JSON.stringify({...saved, needsSignIn: true}));
}

/** Sign-in for one server URL, so the same server used by several projects is signed in once. */
export const authKey = (url: string) => {
  const u = URL.parse(url);

  return u ? `${u.origin}${u.pathname}` : url;
};

/** A client made for the server ahead of time, used instead of registering n8n Loop with it. */
export interface PresetClient {
  client: OAuthClientInformationMixed;
  /** Replaces the scopes the server asks for, e.g. to cover every server one sign-in is shared by. */
  scope?: string;
  /** Extra parameters for the authorization page. */
  authParams?: Record<string, string>;
  /**
   * Leave out the resource indicator, so the tokens aren't tied to one server and work for every server sharing the
   * sign-in.
   */
  anyResource?: boolean;
  /**
   * Token endpoint auth method to use when the authorization server's metadata omits
   * `token_endpoint_auth_methods_supported` (the SDK defaults to `client_secret_basic`, while servers like GitHub
   * expect `client_secret_post`).
   */
  tokenEndpointAuthMethod?:
    | 'client_secret_basic'
    | 'client_secret_post'
    | 'none';
  /**
   * Routes OAuth token exchanges and refreshes through a stateless server-side proxy that attaches
   * `client_secret` from Secret Manager, so the desktop app never ships OAuth client secrets.
   */
  tokenProxy?: {
    targetUrl: string;
    proxyUrl: string;
  };
}

/**
 * Hands the MCP SDK what it needs to sign in and refresh tokens. Without `onAuthorize`, it never
 * starts a sign-in: a connection that needs one fails with an UnauthorizedError instead.
 */
export class OAuthProvider implements OAuthClientProvider {
  private verifier = '';
  private exchangingCode = false;
  private discovery?: OAuthDiscoveryState;
  readonly stateValue = randomBytes(16).toString('hex');

  constructor(
    readonly store: AuthStore,
    readonly key: string,
    private readonly redirect: string,
    private readonly onAuthorize?: (url: URL) => void,
    private readonly preset?: PresetClient,
    private readonly signal?: AbortSignal,
    private readonly configuredClientMetadataUrl?: string | null,
    private readonly isStale?: () => boolean,
    private readonly requireTaggedClient = false,
  ) {
    if (preset?.anyResource) this.validateResourceURL = async () => undefined;
  }

  get isStaleProvider(): boolean {
    return Boolean(this.isStale?.());
  }

  validateResourceURL?: OAuthClientProvider['validateResourceURL'];

  get redirectUrl(): string {
    return this.redirect;
  }

  get tokenProxy(): PresetClient['tokenProxy'] {
    return this.preset?.tokenProxy;
  }

  private isDesktopLoopbackRedirect(): boolean {
    if (!URL.canParse(this.redirect)) return false;
    // RFC 8252 §7.3: only the loopback port may vary when the preferred one is busy.
    const local = new URL(DESKTOP_OAUTH_REDIRECT_URI);
    local.port = new URL(this.redirect).port;

    return local.href === this.redirect;
  }

  /**
   * The SDK prefers an existing client, then CIMD if advertised, then dynamic registration.
   * Cloud callbacks always keep their known cloud CIMD fallback, while desktop loopback sign-ins are
   * independent of `n8n-loop-*.run.app` by default and only advertise CIMD when an explicit HTTPS
   * `clientMetadataUrl` is configured.
   */
  get clientMetadataUrl(): string | undefined {
    if (this.preset) return undefined;

    for (const origin of CLOUD_OAUTH_ORIGINS) {
      const {client_id} = mcpClientMetadataForOrigin(origin);
      if (this.redirect === `${origin}${MCP_OAUTH_CALLBACK_PATH}`)
        return client_id;
    }

    if (this.configuredClientMetadataUrl === null) return undefined;

    const configured =
      this.configuredClientMetadataUrl ?? oauthClientMetadataUrl();

    if (configured) {
      if (this.isDesktopLoopbackRedirect()) return configured;

      try {
        const origin = new URL(configured).origin;
        if (this.redirect === `${origin}${MCP_OAUTH_CALLBACK_PATH}`)
          return configured;
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Boxy',
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return this.stateValue;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.preset) {
      return this.preset.tokenEndpointAuthMethod
        ? {
            ...this.preset.client,
            redirect_uris: [this.redirect],
            token_endpoint_auth_method: this.preset.tokenEndpointAuthMethod,
          }
        : this.preset.client;
    }

    const saved = this.load();

    return saved.redirectUrl === this.redirect ? saved.client : undefined;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.signal?.throwIfAborted();
    if (this.isStaleProvider) return;
    // A preset client is never registered; the SDK only stamps it with its server, which it doesn't need kept.
    if (this.preset) return;
    this.save({...this.load(), client, redirectUrl: this.redirect});
  }

  tokens(): OAuthTokens | undefined {
    if (this.isStaleProvider) return undefined;
    const saved = this.load();

    if (
      this.preset &&
      !isOwnedGrant(
        saved,
        this.preset.client.client_id,
        this.requireTaggedClient,
      )
    ) {
      return undefined;
    }

    return saved.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    // A cancel during the token exchange must leave nothing stored.
    this.signal?.throwIfAborted();
    if (this.isStaleProvider) return;
    const {legacyAmbiguous: _cleared, ...rest} = this.load();
    this.save({
      ...rest,
      grant: this.exchangingCode
        ? this.stateValue
        : (grantId(this.store, this.key, this.preset?.client.client_id) ??
          this.stateValue),
      tokens,
      // A preset client registers nothing, so the tokens mark where its sign-ins land and which client_id minted them.
      ...(this.preset
        ? {
            redirectUrl: this.redirect,
            presetClientId: this.preset.client.client_id,
          }
        : {}),
    });

    this.exchangingCode = false;
  }

  redirectToAuthorization(url: URL): void {
    if (this.preset?.scope) url.searchParams.set('scope', this.preset.scope);
    for (const [k, v] of Object.entries(this.preset?.authParams ?? {}))
      url.searchParams.set(k, v);
    this.onAuthorize?.(url);
  }

  // Bind the callback to the issuer discovered for this sign-in, like the PKCE verifier.
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    // Even an explicit sign-in can just refresh or stamp the issuer. Only a code exchange reads the PKCE verifier.
    this.exchangingCode = true;

    return this.verifier;
  }

  invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): void {
    if (this.isStaleProvider) return;
    const saved = this.load();

    if (scope === 'all') {
      if (!saved.legacyAmbiguous) {
        this.store.set(this.key, null);
      }

      clearRefreshCache(this.store, this.key);
    }

    // A preset client can't be registered again: a rejected one can't be fixed with a new registration.
    if (scope === 'client' && !this.preset)
      this.save({tokens: saved.tokens, grant: saved.grant});

    if (scope === 'tokens') {
      this.save({...saved, tokens: undefined, grant: undefined});
      clearRefreshCache(this.store, this.key);
    }

    if (scope === 'all' || scope === 'verifier') this.verifier = '';
    if (scope === 'all' || scope === 'discovery') this.discovery = undefined;
  }

  private load(): Saved {
    try {
      return JSON.parse(this.store.get(this.key) ?? '{}');
    } catch {
      return {};
    }
  }

  private save(saved: Saved): void {
    this.store.set(this.key, JSON.stringify(saved));
  }
}

/** True when `key` holds a local-only `{legacyAmbiguous: true}` migration placeholder (must not be deleted into a synced tombstone). */
export const isLegacyAmbiguousRecord = (
  store: AuthStore,
  key: string,
): boolean => loadSaved(store, key).legacyAmbiguous === true;

/** The redirect URI registered with servers: a page on this computer that receives the sign-in result. */
export function savedRedirect(
  store: AuthStore,
  key: string,
): string | undefined {
  try {
    return (JSON.parse(store.get(key) ?? '{}') as Saved).redirectUrl;
  } catch {
    return undefined;
  }
}

export const isSignedIn = (
  store: AuthStore,
  key: string,
  expectedClientId?: string | null,
  requireTaggedClient = false,
) => {
  try {
    const saved = JSON.parse(store.get(key) ?? '{}') as Saved;
    if (!isOwnedGrant(saved, expectedClientId, requireTaggedClient))
      return false;

    return Boolean(saved.tokens?.access_token);
  } catch {
    return false;
  }
};

export const savedTokens = (
  store: AuthStore,
  key: string,
  expectedClientId?: string | null,
  requireTaggedClient = false,
): OAuthTokens | undefined => {
  const saved = loadSaved(store, key);
  if (!isOwnedGrant(saved, expectedClientId, requireTaggedClient))
    return undefined;

  return saved.tokens;
};

const REVOKE_TIMEOUT_MS = 15_000;

/**
 * Revokes the user's GitHub authorization through the token broker, since GitHub wants the client secret for it.
 * Returns whether GitHub access is gone; never throws.
 */
export async function revokeGithubSignIn(
  tokenProxy: NonNullable<PresetClient['tokenProxy']>,
  tokens: OAuthTokens,
): Promise<boolean> {
  try {
    const res = await fetch(
      tokenProxy.proxyUrl.replace(/\/token$/, '/revoke'),
      {
        method: 'POST',
        body: new URLSearchParams({
          access_token: tokens.access_token,
          ...(tokens.refresh_token
            ? {refresh_token: tokens.refresh_token}
            : {}),
        }),
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
      },
    );

    return res.status === 204;
  } catch {
    return false;
  }
}

/**
 * Revokes the user's Google authorization, which needs no client secret. Returns whether Google access is gone; never
 * throws.
 */
export async function revokeGoogleSignIn(
  tokens: OAuthTokens,
): Promise<boolean> {
  try {
    const res = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      // Revoking the refresh token ends its access tokens too.
      body: new URLSearchParams({
        token: tokens.refresh_token ?? tokens.access_token,
      }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });

    if (res.ok) return true;
    const body = (await res.json()) as {error?: string};

    // Already expired or revoked.
    return body.error === 'invalid_token';
  } catch {
    return false;
  }
}

const normalizedUrl = (raw: string): string | undefined => {
  try {
    const u = new URL(raw);

    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
};

/**
 * Wraps `fetch` so POST requests to a provider's OAuth token endpoint are routed through the server-side
 * token-exchange proxy, leaving discovery and MCP traffic untouched.
 */
export function tokenProxyFetch(
  tokenProxy: PresetClient['tokenProxy'],
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  if (!tokenProxy) return baseFetch;
  const target = normalizedUrl(tokenProxy.targetUrl);
  if (!target) return baseFetch;

  return (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (method === 'POST' && normalizedUrl(url) === target) {
      if (input instanceof Request) {
        return baseFetch(new Request(tokenProxy.proxyUrl, input), init);
      }

      return baseFetch(tokenProxy.proxyUrl, init);
    }

    return baseFetch(input, init);
  };
}

const REFRESH_REUSE_WINDOW_MS = 10_000;

interface ResponseSnapshot {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  ok: boolean;
  accessToken?: string;
}

/**
 * A Headers' name/value pairs. Uses forEach, not entries(): the desktop app also type-checks this file with a Node lib
 * (ES2023, no DOM.Iterable) whose Headers type has no iterators.
 */
function headerPairs(headers: Headers): [string, string][] {
  const pairs: [string, string][] = [];
  headers.forEach((value, name) => pairs.push([name, value]));

  return pairs;
}

interface RefreshSlot {
  inFlight?: {
    refreshToken: string;
    promise: Promise<ResponseSnapshot>;
  };
  last?: {
    refreshToken: string;
    accessToken?: string;
    snapshot: ResponseSnapshot;
    at: number;
  };
}

const refreshSlots = new WeakMap<AuthStore, Map<string, RefreshSlot>>();

function slotFor(store: AuthStore, key: string): RefreshSlot {
  let byKey = refreshSlots.get(store);

  if (!byKey) {
    byKey = new Map();
    refreshSlots.set(store, byKey);
  }

  let slot = byKey.get(key);

  if (!slot) {
    slot = {};
    byKey.set(key, slot);
  }

  return slot;
}

export function clearRefreshCache(store: AuthStore, key: string): void {
  // Delete the entire slot (including any retired in-flight promise) so a new generation gets a fresh slot.
  refreshSlots.get(store)?.delete(key);
}

function cloneSnapshot(snapshot: ResponseSnapshot): Response {
  return new Response(snapshot.body, {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers: new Headers(snapshot.headers),
  });
}

function parseAccessToken(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as {access_token?: unknown};

    return typeof parsed.access_token === 'string' && parsed.access_token
      ? parsed.access_token
      : undefined;
  } catch {
    return undefined;
  }
}

function extractRefreshToken(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): string | undefined {
  const method = (
    init?.method ?? (input instanceof Request ? input.method : 'GET')
  ).toUpperCase();

  if (method !== 'POST') return undefined;

  const body = init?.body;
  let params: URLSearchParams | undefined;

  if (body instanceof URLSearchParams) {
    params = body;
  } else if (typeof body === 'string') {
    const contentType = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ).get('content-type');

    if (
      contentType?.toLowerCase().includes('application/x-www-form-urlencoded')
    ) {
      params = new URLSearchParams(body);
    }
  }

  if (!params || params.get('grant_type') !== 'refresh_token') return undefined;

  return params.get('refresh_token') || undefined;
}

function bearerToken(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): string | undefined {
  const auth = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  ).get('authorization');

  return /^Bearer\s+(.+)$/i.exec(auth ?? '')?.[1];
}

function withBearerToken(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  token: string,
): [Parameters<typeof fetch>[0], RequestInit | undefined] {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );

  headers.set('Authorization', `Bearer ${token}`);
  const retryInit: RequestInit = {...init, headers};

  return input instanceof Request
    ? [new Request(input, retryInit), undefined]
    : [input, retryInit];
}

function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return promise;

  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : cancelledError(),
    );
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason instanceof Error ? signal.reason : cancelledError());

    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Coalesces concurrent OAuth refresh-token exchanges per `(store, key)` so parallel 401s never
 * replay a rotating refresh token and trigger server-side token-family revocation. Also retries
 * stale-token 401s once with the newly refreshed access token before the SDK transport sees them.
 */
export function singleFlightRefreshFetch(
  provider: OAuthProvider,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  const runRefresh = async (
    input: Parameters<typeof fetch>[0],
    init: RequestInit | undefined,
    refreshToken: string,
  ): Promise<Response> => {
    const slot = slotFor(provider.store, provider.key);

    while (true) {
      if (provider.isStaleProvider) {
        throw new Error('OAuth client configuration changed.');
      }

      if (
        slot.last &&
        slot.last.refreshToken === refreshToken &&
        Date.now() - slot.last.at < REFRESH_REUSE_WINDOW_MS
      ) {
        return cloneSnapshot(slot.last.snapshot);
      }

      if (slot.inFlight) {
        const pending = slot.inFlight;

        if (pending.refreshToken === refreshToken) {
          const snapshot = await raceAbort(pending.promise, init?.signal);

          if (provider.isStaleProvider) {
            throw new Error('OAuth client configuration changed.');
          }

          return cloneSnapshot(snapshot);
        }

        // Another refresh for this key is in flight; wait for it before deciding.
        await raceAbort(pending.promise, init?.signal).catch(() => {});

        if (provider.isStaleProvider) {
          throw new Error('OAuth client configuration changed.');
        }

        continue;
      }

      // Detach the leader's AbortSignal from the shared network call so cancelling one caller
      // doesn't abort a token rotation that another caller is also waiting on.
      const sharedInit: RequestInit | undefined = init
        ? {...init, signal: undefined}
        : undefined;

      const promise = (async (): Promise<ResponseSnapshot> => {
        const res = await baseFetch(input, sharedInit);
        const body = await res.text();
        const headers = new Headers(res.headers);
        headers.delete('content-encoding');
        headers.delete('content-length');

        const snapshot: ResponseSnapshot = {
          status: res.status,
          statusText: res.statusText,
          headers: headerPairs(headers),
          body,
          ok: res.ok,
          accessToken: res.ok ? parseAccessToken(body) : undefined,
        };

        if (res.ok) {
          slot.last = {
            refreshToken,
            accessToken: snapshot.accessToken,
            snapshot,
            at: Date.now(),
          };
        }

        return snapshot;
      })().finally(() => {
        if (slot.inFlight?.promise === promise) slot.inFlight = undefined;
      });

      // Prevent unhandled rejection if the leader aborts before the shared fetch rejects.
      promise.catch(() => {});

      slot.inFlight = {refreshToken, promise};
      const snapshot = await raceAbort(promise, init?.signal);

      return cloneSnapshot(snapshot);
    }
  };

  return async (input, init) => {
    const refreshToken = extractRefreshToken(input, init);

    if (refreshToken) {
      if (provider.isStaleProvider)
        throw new Error('OAuth client configuration changed.');

      return runRefresh(input, init, refreshToken);
    }

    const sentToken = bearerToken(input, init);
    const res = await baseFetch(input, init);
    if (res.status !== 401 || !sentToken || provider.isStaleProvider)
      return res;

    const slot = slotFor(provider.store, provider.key);
    // If the server just rejected the cached refreshed access token, drop the cache so a
    // non-rotating refresh token can immediately mint a newer one.
    if (slot.last?.accessToken === sentToken) slot.last = undefined;

    let refreshedToken: string | undefined;

    if (slot.inFlight) {
      const snapshot = await raceAbort(
        slot.inFlight.promise,
        init?.signal,
      ).catch(() => undefined);

      if (snapshot?.ok) refreshedToken = snapshot.accessToken;
    }

    if (provider.isStaleProvider) return res;

    const latestToken = refreshedToken ?? provider.tokens()?.access_token;

    if (latestToken && latestToken !== sentToken) {
      await res.body?.cancel().catch(() => {});
      if (provider.isStaleProvider) return res;
      const [retryInput, retryInit] = withBearerToken(input, init, latestToken);

      return baseFetch(retryInput, retryInit);
    }

    return res;
  };
}

/**
 * Gives a token refresh that failed for now (offline, HTTP 429 or 5xx) an OAuth error of its own. The SDK takes a
 * refresh without one for a sign-in that ended, while the saved one works again as soon as the token server does.
 */
export function reportFailedRefresh(baseFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (!extractRefreshToken(input, init)) return baseFetch(input, init);
    let reason: string;

    try {
      const res = await baseFetch(input, init);
      if (res.status !== 429 && res.status < 500) return res;
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as {error?: unknown} | null;

      // Any other OAuth error, such as `invalid_grant`, already says what happened.
      if (body?.error && body.error !== 'server_error') return res;
      reason = `HTTP ${res.status}`;
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      reason = err instanceof Error ? err.message : String(err);
    }

    return Response.json(
      {
        error: 'temporarily_unavailable',
        error_description: `The saved sign-in couldn't be refreshed (${reason}). Try again in a moment.`,
      },
      {status: 503},
    );
  };
}

const cancelledError = () => new Error('Sign-in cancelled.');

/** Makes every request of `baseFetch` fail once `signal` aborts. */
export function abortableFetch(
  signal: AbortSignal,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return (input, init) =>
    baseFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
}

export interface OAuthCallbackReservation {
  redirectUrl: string;
  release(): void;
}

interface OAuthResponse {
  code: string;
  iss?: string;
}

/** Where the user's browser returns after signing in to an MCP server, carrying the authorization code. */
export interface OAuthCallback {
  /** Reserves the redirect URI registered with the OAuth server; the callback stays available until the reservation is released. */
  reserve(): Promise<OAuthCallbackReservation>;
  /** Returns the code and optional RFC 9207 issuer for the sign-in started with `state`. */
  wait(
    state: string,
    timeoutMs: number,
    signal?: AbortSignal,
    label?: string,
    icon?: string,
  ): Promise<OAuthResponse>;
  /** Cancels any pending sign-ins and releases resources. */
  close(): void;
}

/**
 * An OAuth callback served by an existing HTTP server (such as the cloud host) at a fixed public URL.
 * One instance can be shared across every account host on the server: each sign-in has a random `state`.
 */
export class ExternalOAuthCallback implements OAuthCallback {
  private readonly waiting = new Map<
    string,
    {
      resolve: (response: OAuthResponse) => void;
      reject: (err: Error) => void;
      label?: string;
      icon?: string;
    }
  >();

  constructor(private readonly redirectUrl: string) {}

  async reserve(): Promise<OAuthCallbackReservation> {
    return {redirectUrl: this.redirectUrl, release: () => undefined};
  }

  wait(
    state: string,
    timeoutMs: number,
    signal?: AbortSignal,
    label?: string,
    icon?: string,
  ): Promise<OAuthResponse> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelledError());

      const onAbort = () => {
        clearTimeout(timer);
        this.waiting.delete(state);
        reject(cancelledError());
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.waiting.delete(state);
        reject(new Error('Sign-in timed out. Try again.'));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, {once: true});

      this.waiting.set(state, {
        label,
        icon,
        resolve: response => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(response);
        },
        reject: err => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
  }

  /**
   * Finishes a pending sign-in from the query parameters of the callback request. Returns `{status, html}` for the
   * browser tab, or `null` when `state` isn't one we're waiting on.
   */
  receive(params: URLSearchParams): {status: number; html: string} | null {
    const state = params.get('state') ?? '';
    const pending = this.waiting.get(state);
    if (!pending) return null;
    this.waiting.delete(state);

    const code = params.get('code');
    const error = params.get('error_description') ?? params.get('error');

    if (code) pending.resolve({code, iss: params.get('iss') ?? undefined});
    else
      pending.reject(
        new Error(
          error ? `Sign-in failed: ${error}` : 'Sign-in was cancelled.',
        ),
      );

    return {
      status: 200,
      html: oauthCallbackPage({
        ok: Boolean(code),
        service: pending.label,
        serviceIcon: pending.icon,
        error: error ?? undefined,
      }),
    };
  }

  close(): void {
    for (const w of this.waiting.values())
      w.reject(new Error('Sign-in cancelled.'));
    this.waiting.clear();
  }
}

/** Prefer one port so registrations stay valid across sign-ins; any free one works too. */
const desktopCallback = new URL(DESKTOP_OAUTH_REDIRECT_URI);
const PREFERRED_PORT = Number(desktopCallback.port);
const CALLBACK_PATH = desktopCallback.pathname;

/** A local web page the browser returns to after sign-in, carrying the authorization code. */
export class OAuthCallbackServer implements OAuthCallback {
  private server?: Server;
  private starting?: Promise<string>;
  private readonly reservations = new Set<object>();
  private readonly waiting = new Map<
    string,
    {
      resolve: (response: OAuthResponse) => void;
      reject: (err: Error) => void;
      label?: string;
      icon?: string;
    }
  >();

  /** Reserves the redirect URL, starting the server if it isn't running; it stays open until every reservation is released and no sign-in is waiting. */
  async reserve(): Promise<OAuthCallbackReservation> {
    const reservation = {};
    this.reservations.add(reservation);

    const release = () => {
      if (!this.reservations.delete(reservation)) return;
      this.closeIfIdle();
    };

    this.starting ??= this.listen().catch(err => {
      this.starting = undefined;
      throw err;
    });

    try {
      return {redirectUrl: await this.starting, release};
    } catch (err) {
      release();
      throw err;
    }
  }

  /** Resolves with the code for the sign-in started with `state`. */
  wait(
    state: string,
    timeoutMs: number,
    signal?: AbortSignal,
    label?: string,
    icon?: string,
  ): Promise<OAuthResponse> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(cancelledError());

      const onAbort = () => {
        clearTimeout(timer);
        this.finish(state);
        reject(cancelledError());
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.finish(state);
        reject(new Error('Sign-in timed out. Try again.'));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, {once: true});

      this.waiting.set(state, {
        label,
        icon,
        resolve: response => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(response);
        },
        reject: err => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
  }

  close(): void {
    for (const w of this.waiting.values())
      w.reject(new Error('Sign-in cancelled.'));
    this.waiting.clear();
    this.reservations.clear();
    this.server?.close();
    this.server?.closeIdleConnections();
    this.server = undefined;
    this.starting = undefined;
  }

  private finish(state: string): void {
    this.waiting.delete(state);
    this.closeIfIdle();
  }

  private closeIfIdle(): void {
    if (this.waiting.size === 0 && this.reservations.size === 0) this.close();
  }

  private async listen(): Promise<string> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const state = url.searchParams.get('state') ?? '';
      const pending = this.waiting.get(state);

      if (url.pathname !== CALLBACK_PATH || !pending) {
        res
          .writeHead(404, {'content-type': 'text/plain', connection: 'close'})
          .end('Not found.');

        return;
      }

      const code = url.searchParams.get('code');
      const error =
        url.searchParams.get('error_description') ??
        url.searchParams.get('error');

      res
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'close',
        })
        .end(
          oauthCallbackPage({
            ok: Boolean(code),
            service: pending.label,
            serviceIcon: pending.icon,
            error: error ?? undefined,
          }),
        );

      this.finish(state);
      if (code)
        pending.resolve({code, iss: url.searchParams.get('iss') ?? undefined});
      else
        pending.reject(
          new Error(
            error ? `Sign-in failed: ${error}` : 'Sign-in was cancelled.',
          ),
        );
    });

    const port = await new Promise<number>((resolve, reject) => {
      const tryListen = (p: number) => {
        server.once('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EADDRINUSE' && p !== 0) tryListen(0);
          else reject(err);
        });

        server.listen(p, desktopCallback.hostname, () =>
          resolve((server.address() as {port: number}).port),
        );
      };

      tryListen(PREFERRED_PORT);
    });

    this.server = server;

    return `http://${desktopCallback.hostname}:${port}${CALLBACK_PATH}`;
  }
}
