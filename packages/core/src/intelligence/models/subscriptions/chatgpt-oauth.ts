import {
  createHash,
  createPublicKey,
  type JsonWebKey,
  randomBytes,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';

import {z} from 'zod';

import type {Catalog, CatalogModel} from '../catalog.ts';

const ISSUER = 'https://auth.openai.com';
export const CHATGPT_API_BASE_URL = 'https://api.openai.com/v1';
const RESOURCE = CHATGPT_API_BASE_URL;
const ALLOWED_API_ORIGIN = new URL(RESOURCE).origin;
const REGISTRATION_CLIENT_ID = 'dynamic_agent_client';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const DEFAULT_SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

const randomToken = () => randomBytes(32).toString('base64url');
const emailSchema = z
  .string()
  .trim()
  .max(320)
  .email()
  .optional()
  .catch(undefined);

export const chatGptOAuthSchema = z.object({
  type: z.literal('chatgpt_oauth'),
  access: z.string().min(1).max(32000),
  refresh: z.string().min(1).max(32000),
  expires: z.number().positive().finite(),
  accountId: z.string().min(1).max(1000),
  clientId: z.string().min(1).max(1000),
  idToken: z.string().min(1).max(32000),
  email: emailSchema,
});

export type ChatGptOAuth = z.infer<typeof chatGptOAuthSchema>;

export function parseChatGptOAuth(value: unknown): ChatGptOAuth {
  const parsed = chatGptOAuthSchema.safeParse(value);

  if (!parsed.success) {
    throw new Error(
      'Reconnect your ChatGPT subscription in Settings → Models.',
    );
  }

  return parsed.data;
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(32000),
  refresh_token: z.string().min(1).max(32000).optional(),
  id_token: z.string().min(1).max(32000).optional(),
  expires_in: z.number().positive().max(31536000),
  scope: z.string().max(2000).optional(),
});

const tokenIdentifier = z
  .string()
  .regex(/^[a-z0-9_.-]{1,64}$/i)
  .optional()
  .catch(undefined);

const tokenText = z.string().trim().min(1).max(500).optional().catch(undefined);
const tokenRequestId = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
  .optional()
  .catch(undefined);

function scrubErrorText(text: string, secrets: string[]): string {
  let result = text.replace(/\s+/g, ' ').trim();

  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);

    if (encoded !== secret) {
      result = result.split(encoded).join('[redacted]');
    }
  }

  return result.slice(0, 500);
}

function tokenErrorDetails(payload: unknown, secrets: string[]) {
  const object =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};

  const nested =
    object.error &&
    typeof object.error === 'object' &&
    !Array.isArray(object.error)
      ? (object.error as Record<string, unknown>)
      : object.detail &&
          typeof object.detail === 'object' &&
          !Array.isArray(object.detail)
        ? (object.detail as Record<string, unknown>)
        : undefined;

  const code =
    tokenIdentifier.parse(object.error) ??
    tokenIdentifier.parse(nested?.code) ??
    tokenIdentifier.parse(object.error_code);

  const reason =
    tokenIdentifier.parse(object.error_reason) ??
    tokenIdentifier.parse(nested?.type) ??
    tokenIdentifier.parse(object.subcode);

  const rawDescription =
    tokenText.parse(object.error_description) ??
    tokenText.parse(nested?.message) ??
    tokenText.parse(object.detail) ??
    tokenText.parse(object.message);

  const description = rawDescription
    ? scrubErrorText(rawDescription, secrets)
    : undefined;

  return {code, reason, description};
}

class TokenRejected extends Error {
  constructor(
    readonly statusCode: number,
    readonly code?: string,
    readonly reason?: string,
    readonly description?: string,
    readonly requestId?: string,
  ) {
    super(
      description
        ? `The ChatGPT token request was rejected (HTTP ${statusCode}): ${description}`
        : `The ChatGPT token request was rejected (HTTP ${statusCode}).`,
    );
  }
}

interface JwkEntry extends JsonWebKey {
  kid?: string;
  alg?: string;
  kty?: string;
  use?: string;
}

let cachedJwks: {keys: JwkEntry[]; fetchedAt: number} | undefined;

async function fetchJwks(
  force = false,
  signal?: AbortSignal,
): Promise<JwkEntry[]> {
  if (
    !force &&
    cachedJwks &&
    Date.now() - cachedJwks.fetchedAt < 10 * 60 * 1000
  ) {
    return cachedJwks.keys;
  }

  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`${ISSUER}/.well-known/jwks.json`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
  });

  if (!response.ok) {
    throw new Error('Could not fetch OpenAI signing keys.');
  }

  const body = (await response.json()) as {keys?: unknown};

  if (!Array.isArray(body.keys)) {
    throw new Error('Invalid OpenAI JWKS response.');
  }

  cachedJwks = {keys: body.keys as JwkEntry[], fetchedAt: Date.now()};

  return cachedJwks.keys;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(segment, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
}

function isCompatibleRsaSigningKey(jwk: JwkEntry, kid?: string): boolean {
  if (jwk.kty !== 'RSA') return false;
  if (kid && jwk.kid !== kid) return false;
  if (jwk.use && jwk.use !== 'sig') return false;
  if (jwk.alg && jwk.alg !== 'RS256') return false;

  return true;
}

export async function verifyChatGptIdToken(
  idToken: string,
  expectedAudience: string,
  expectedNonce: string,
  signal?: AbortSignal,
): Promise<{sub: string; email?: string}> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token.');
  const [headerB64, payloadB64, signatureB64] = parts as [
    string,
    string,
    string,
  ];

  const header = decodeBase64UrlJson(headerB64);
  if (header.alg !== 'RS256') throw new Error('Invalid ID token algorithm.');

  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  let jwks = await fetchJwks(false, signal);
  let jwk = jwks.find(k => isCompatibleRsaSigningKey(k, kid));

  if (!jwk) {
    jwks = await fetchJwks(true, signal);
    jwk = jwks.find(k => isCompatibleRsaSigningKey(k, kid));
  }

  if (!jwk) throw new Error('Unknown ID token signing key.');

  const publicKey = createPublicKey({key: jwk, format: 'jwk'});
  const verified = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`),
    publicKey,
    Buffer.from(signatureB64, 'base64url'),
  );

  if (!verified) throw new Error('Invalid ID token signature.');

  const payload = decodeBase64UrlJson(payloadB64);
  if (payload.iss !== ISSUER) throw new Error('Invalid ID token issuer.');

  const aud = payload.aud;
  const audienceMatches =
    aud === expectedAudience ||
    (Array.isArray(aud) &&
      aud.includes(expectedAudience) &&
      (aud.length === 1 || payload.azp === expectedAudience));

  if (!audienceMatches) throw new Error('Invalid ID token audience.');

  const now = Math.floor(Date.now() / 1000);

  if (
    typeof payload.exp !== 'number' ||
    payload.exp + CLOCK_SKEW_SECONDS < now
  ) {
    throw new Error('Expired ID token.');
  }

  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || payload.nbf - CLOCK_SKEW_SECONDS > now)
  ) {
    throw new Error('ID token is not yet valid.');
  }

  if (
    payload.nonce !== expectedNonce ||
    typeof payload.sub !== 'string' ||
    !payload.sub
  ) {
    throw new Error('Invalid ID token.');
  }

  return {
    sub: payload.sub,
    email: emailSchema.parse(payload.email),
  };
}

/** @internal Reset JWKS cache (for tests). */
export function resetChatGptJwksCache(): void {
  cachedJwks = undefined;
}

async function exchangeTokens(
  body: Record<string, string>,
  signal: AbortSignal,
  options?: {requireScope?: boolean},
) {
  const response = await fetch(`${ISSUER}/api/accounts/oauth/token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({...body, resource: RESOURCE}),
    redirect: 'error',
    signal,
  });

  if (!response.ok) {
    const secrets = [body.code, body.code_verifier, body.refresh_token].filter(
      (value): value is string => Boolean(value),
    );

    const {code, reason, description} = tokenErrorDetails(
      await response.json().catch(() => undefined),
      secrets,
    );

    const requestId = tokenRequestId.parse(
      response.headers.get('x-request-id'),
    );

    throw new TokenRejected(
      response.status,
      code,
      reason,
      description,
      requestId,
    );
  }

  let rawToken: unknown;

  try {
    rawToken = await response.json();
  } catch {
    throw new Error(
      'ChatGPT returned an unexpected sign-in response. Try again.',
    );
  }

  let token: z.infer<typeof tokenSchema>;

  try {
    token = tokenSchema.parse(rawToken);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(
        'ChatGPT returned an unexpected sign-in response. Try again.',
      );
    }

    throw error;
  }

  const requireScope = options?.requireScope ?? true;

  if (
    (requireScope || token.scope !== undefined) &&
    !(token.scope ?? '').split(/\s+/).includes(PLAN_SCOPE)
  ) {
    throw new Error('Allow Boxy to use your ChatGPT plan, then try again.');
  }

  return token;
}

function callbackHtml(ok: boolean): {
  headers: Record<string, string>;
  html: string;
} {
  const title = ok ? 'Connected to ChatGPT' : 'ChatGPT sign-in failed';
  const detail = ok
    ? 'You can close this tab and return to Boxy.'
    : 'Close this tab and try again from Boxy.';

  return {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
    },
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} - Boxy</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1115; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; }
  .card { max-width: 400px; padding: 28px 32px; border-radius: 12px; background: #181b21; border: 1px solid #2a2f3a; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 0; font-size: 14px; color: #9ca3af; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${detail}</p>
  </div>
</body>
</html>`,
  };
}

const MANUAL_REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback';

function normalizeHostUuid(hostId?: string): string {
  const stripped = hostId?.replace(/^host_/, '') ?? '';

  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      stripped,
    )
  ) {
    return stripped;
  }

  return randomUUID();
}

function buildChatGptAuthorizeUrl(params: {
  clientId?: string;
  saved?: ChatGptOAuth;
  hostUuid: string;
  redirectUri: string;
  state: string;
  nonce: string;
  verifier: string;
}): string {
  const target = new URL(`${ISSUER}/api/accounts/authorize`);
  target.search = new URLSearchParams({
    client_id: params.clientId ?? REGISTRATION_CLIENT_ID,
    ...(params.saved
      ? {
          id_token_hint: params.saved.idToken,
          ...(params.saved.email ? {login_hint: params.saved.email} : {}),
        }
      : params.clientId
        ? {}
        : {agent_name_hint: 'Boxy'}),
    ext_agent_host_id: `urn:uuid:${params.hostUuid}`,
    response_type: 'code',
    redirect_uri: params.redirectUri,
    scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
    resource: RESOURCE,
    state: params.state,
    nonce: params.nonce,
    code_challenge: createHash('sha256')
      .update(params.verifier)
      .digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();

  return target.href;
}

type ParsedChatGptCallback =
  | {kind: 'ok'; code: string; clientId: string}
  | {kind: 'pre-state-error'; reason: 'origin' | 'state'}
  | {kind: 'post-state-error'; message: string};

function parseChatGptCallback(
  callback: URL,
  expected: URL,
  activeState: string,
  knownClientId?: string,
): ParsedChatGptCallback {
  if (
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash
  ) {
    return {kind: 'pre-state-error', reason: 'origin'};
  }

  if (
    callback.searchParams.getAll('state').length !== 1 ||
    callback.searchParams.get('state') !== activeState
  ) {
    return {kind: 'pre-state-error', reason: 'state'};
  }

  if (callback.searchParams.has('error')) {
    const errors = callback.searchParams.getAll('error');
    const errorCode = errors[0];

    if (
      errors.length !== 1 ||
      !errorCode ||
      callback.searchParams.has('code')
    ) {
      return {
        kind: 'post-state-error',
        message: 'This sign-in callback is invalid.',
      };
    }

    if (errorCode === 'access_denied') {
      return {
        kind: 'post-state-error',
        message: 'ChatGPT sign-in was canceled.',
      };
    }

    if (errorCode === 'invalid_client') {
      return {
        kind: 'post-state-error',
        message:
          'This ChatGPT connection is no longer valid. Remove it and sign in again.',
      };
    }

    const safeCode = /^[a-z0-9_.-]{1,64}$/i.test(errorCode)
      ? errorCode
      : 'unknown_error';

    return {
      kind: 'post-state-error',
      message: `ChatGPT sign-in failed (${safeCode}). Try again.`,
    };
  }

  const codes = callback.searchParams.getAll('code');
  const issued = callback.searchParams.getAll('client_id');
  const clientId = knownClientId
    ? issued.length === 0 ||
      (issued.length === 1 && issued[0] === knownClientId)
      ? knownClientId
      : undefined
    : issued.length === 1 && issued[0] && issued[0] !== REGISTRATION_CLIENT_ID
      ? issued[0]
      : undefined;

  if (codes.length !== 1 || !codes[0] || !clientId) {
    return {
      kind: 'post-state-error',
      message: 'This sign-in callback is invalid.',
    };
  }

  return {kind: 'ok', code: codes[0], clientId};
}

async function exchangeChatGptAuthCode(params: {
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  nonce: string;
  saved?: ChatGptOAuth;
  signal: AbortSignal;
  abortError: () => Error;
}): Promise<ChatGptOAuth> {
  const token = await exchangeTokens(
    {
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
    },
    params.signal,
  );

  if (!token.refresh_token) throw new Error('Missing refresh token.');
  if (!token.id_token) throw new Error('Missing ID token.');

  const verified = await verifyChatGptIdToken(
    token.id_token,
    params.clientId,
    params.nonce,
    params.signal,
  );

  if (params.signal.aborted) throw params.abortError();

  if (params.saved && verified.sub !== params.saved.accountId) {
    throw new Error(
      'That’s a different ChatGPT account. Add it as a new connection instead.',
    );
  }

  return {
    type: 'chatgpt_oauth',
    access: token.access_token,
    refresh: token.refresh_token,
    expires: Date.now() + token.expires_in * 1000,
    accountId: verified.sub,
    clientId: params.clientId,
    idToken: token.id_token,
    ...(verified.email ? {email: verified.email} : {}),
  };
}

function formatChatGptTokenError(error: TokenRejected, attempt: number): Error {
  const cause =
    attempt > 0 ? Object.assign(error, {attempts: attempt + 1}) : error;

  if (error.description) {
    return new Error(
      `ChatGPT sign-in was rejected (HTTP ${error.statusCode}${error.code ? `, ${error.code}` : ''}${error.reason ? `, ${error.reason}` : ''}): ${error.description}`,
      {cause},
    );
  }

  if (error.code === 'invalid_grant') {
    return new Error(
      'OpenAI didn’t approve this connection. Use a ChatGPT Plus or Pro plan, or add an API key.',
      {cause},
    );
  }

  return new Error(error.message, {cause});
}

/** Thrown when the user pasted an invalid or mismatched callback URL so the caller can keep the session open for retry. */
export class ChatGptCallbackInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatGptCallbackInputError';
  }
}

export interface ChatGptManualSignInSession {
  readonly sessionId: string;
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly expiresAt: number;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly hostUuid: string;
  readonly previous?: ChatGptOAuth;
  readonly retainedClientId?: string;
  readonly attempt: number;
}

export type ChatGptManualCompleteResult =
  | {kind: 'ok'; auth: ChatGptOAuth}
  | {kind: 'retry'; session: ChatGptManualSignInSession};

/** Starts a two-step ChatGPT OAuth sign-in for remote/headless hosts where the 127.0.0.1 callback cannot reach the server. */
export function startChatGptManualSignIn(input?: {
  hostId?: string;
  previous?: ChatGptOAuth;
  timeoutMs?: number;
}): ChatGptManualSignInSession {
  const sessionId = randomUUID();
  const hostUuid = normalizeHostUuid(input?.hostId);
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const redirectUri = MANUAL_REDIRECT_URI;
  const timeoutMs = input?.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
  const expiresAt = Date.now() + timeoutMs;
  const authorizeUrl = buildChatGptAuthorizeUrl({
    clientId: input?.previous?.clientId,
    saved: input?.previous,
    hostUuid,
    redirectUri,
    state,
    nonce,
    verifier,
  });

  return {
    sessionId,
    authorizeUrl,
    redirectUri,
    expiresAt,
    state,
    nonce,
    verifier,
    hostUuid,
    previous: input?.previous,
    attempt: 0,
  };
}

/** Completes a manual ChatGPT OAuth sign-in using the callback URL copied from the user's browser address bar. */
export async function completeChatGptManualSignIn(input: {
  session: ChatGptManualSignInSession;
  callbackUrl: string;
  signal?: AbortSignal;
}): Promise<ChatGptManualCompleteResult> {
  const {session} = input;

  if (input.signal?.aborted) {
    throw new Error('ChatGPT sign-in was canceled.');
  }

  if (Date.now() > session.expiresAt) {
    throw new Error('ChatGPT sign-in timed out. Try again.');
  }

  const trimmed = input.callbackUrl.trim();
  let callback: URL;

  try {
    callback = new URL(trimmed);
  } catch {
    throw new ChatGptCallbackInputError(
      'Paste the full callback URL from your browser address bar (starting with http://127.0.0.1:1455/auth/callback).',
    );
  }

  const expected = new URL(session.redirectUri);
  const parsed = parseChatGptCallback(
    callback,
    expected,
    session.state,
    session.previous?.clientId ?? session.retainedClientId,
  );

  if (parsed.kind === 'pre-state-error') {
    throw new ChatGptCallbackInputError(
      parsed.reason === 'origin'
        ? 'Paste the full callback URL from your browser address bar (starting with http://127.0.0.1:1455/auth/callback).'
        : 'This callback URL does not match the current sign-in session. Open the sign-in link again and paste the new URL.',
    );
  }

  if (parsed.kind === 'post-state-error') {
    throw new Error(parsed.message);
  }

  const timeout = AbortSignal.timeout(30_000);
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeout])
    : timeout;

  const abortError = () =>
    new Error(
      input.signal?.aborted
        ? 'ChatGPT sign-in was canceled.'
        : 'ChatGPT sign-in timed out. Try again.',
    );

  try {
    const auth = await exchangeChatGptAuthCode({
      clientId: parsed.clientId,
      code: parsed.code,
      verifier: session.verifier,
      redirectUri: session.redirectUri,
      nonce: session.nonce,
      saved: session.previous,
      signal,
      abortError,
    });

    return {kind: 'ok', auth};
  } catch (error) {
    if (
      error instanceof TokenRejected &&
      error.statusCode === 400 &&
      error.code === 'invalid_grant' &&
      session.attempt === 0 &&
      !signal.aborted
    ) {
      const nextState = randomToken();
      const nextNonce = randomToken();
      const nextVerifier = randomToken();
      const nextAuthorizeUrl = buildChatGptAuthorizeUrl({
        clientId: parsed.clientId,
        saved: session.previous,
        hostUuid: session.hostUuid,
        redirectUri: session.redirectUri,
        state: nextState,
        nonce: nextNonce,
        verifier: nextVerifier,
      });

      return {
        kind: 'retry',
        session: {
          ...session,
          authorizeUrl: nextAuthorizeUrl,
          state: nextState,
          nonce: nextNonce,
          verifier: nextVerifier,
          retainedClientId: parsed.clientId,
          attempt: 1,
        },
      };
    }

    if (signal.aborted) {
      throw abortError();
    }

    if (error instanceof TokenRejected) {
      throw formatChatGptTokenError(error, session.attempt);
    }

    if (error instanceof Error) throw error;
    throw new Error('ChatGPT sign-in didn’t finish. Try again.');
  }
}

export async function chatgptSignIn(input: {
  signal: AbortSignal;
  hostId?: string;
  previous?: ChatGptOAuth;
  openUrl: (url: string) => Promise<void>;
  timeoutMs?: number;
}): Promise<ChatGptOAuth> {
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  if (signal.aborted) throw new Error('ChatGPT sign-in was canceled.');

  let timedOut = false;
  const timeoutMs = input.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  deadline.unref();

  const abortError = () =>
    new Error(
      timedOut
        ? 'ChatGPT sign-in timed out. Try again.'
        : 'ChatGPT sign-in was canceled.',
    );

  const saved = input.previous;
  let activeState = randomToken();
  let activeNonce = randomToken();
  let activeVerifier = randomToken();
  let attempt = 0;
  let retainedClientId: string | undefined;
  let settled = false;
  let claimed = false;

  interface Grant {
    code: string;
    clientId: string;
    redirect?: (url: string) => void;
  }

  let pendingGrant:
    | {resolve: (value: Grant) => void; reject: (error: Error) => void}
    | undefined;

  const nextGrant = () => {
    const promise = new Promise<Grant>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());

        return;
      }

      pendingGrant = {resolve, reject};
    });

    promise.catch(() => {});

    return promise;
  };

  let granted = nextGrant();

  const onAbort = () => {
    const target = pendingGrant;
    pendingGrant = undefined;
    target?.reject(abortError());
  };

  signal.addEventListener('abort', onAbort, {once: true});

  const expected = new URL('http://127.0.0.1:1455/auth/callback');

  const failCallback = (message: string): never => {
    const err = new Error(message);
    claimed = true;
    const target = pendingGrant;
    pendingGrant = undefined;
    target?.reject(err);
    throw err;
  };

  const complete = (callback: URL, redirect?: (url: string) => void) => {
    if (settled || claimed || signal.aborted) {
      throw new Error(
        'This sign-in request has expired. Start a new connection.',
      );
    }

    const parsed = parseChatGptCallback(
      callback,
      expected,
      activeState,
      saved?.clientId ?? retainedClientId,
    );

    if (parsed.kind === 'pre-state-error') {
      throw new Error('This sign-in callback is invalid or was declined.');
    }

    if (parsed.kind === 'post-state-error') {
      return failCallback(parsed.message);
    }

    claimed = true;
    const target = pendingGrant;
    pendingGrant = undefined;
    target?.resolve({code: parsed.code, clientId: parsed.clientId, redirect});
  };

  const exchangeRef: {current?: Promise<ChatGptOAuth>} = {};
  const server = createServer((req, res) => {
    const send = (status: number) => {
      const page = callbackHtml(status === 200);
      res.writeHead(status, {...page.headers, Connection: 'close'});
      res.end(page.html);
    };

    try {
      const callback = new URL(req.url ?? '/', expected);

      if (req.method !== 'GET' || callback.pathname !== expected.pathname) {
        send(404);

        return;
      }

      let redirected = false;
      let settleResponse!: (
        outcome: {status: number} | {redirect: string},
      ) => void;

      const turn = new Promise<{status: number} | {redirect: string}>(
        resolve => {
          settleResponse = resolve;
        },
      );

      complete(callback, location => {
        redirected = true;
        settleResponse({redirect: location});
      });

      void exchangeRef.current?.then(
        () => {
          if (!redirected) settleResponse({status: 200});
        },
        () => {
          if (!redirected) settleResponse({status: 400});
        },
      );

      void turn.then(outcome => {
        if ('redirect' in outcome) {
          res.writeHead(302, {
            Location: outcome.redirect,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            Connection: 'close',
          });

          res.end();
        } else {
          send(outcome.status);
        }
      });
    } catch {
      send(400);
    }
  });

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= new Promise<void>(resolve => {
      const timeout = setTimeout(() => server.closeAllConnections(), 1000);
      timeout.unref();
      server.close(() => {
        clearTimeout(timeout);
        resolve();
      });

      server.closeIdleConnections();
    }));

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, expected.hostname, () => {
        server.off('error', reject);
        resolve();
      });
    });

  try {
    await listen(Number(expected.port)).catch(() => listen(0));
    server.on('error', () => controller.abort());
    if (signal.aborted) throw abortError();
  } catch (error) {
    clearTimeout(deadline);
    signal.removeEventListener('abort', onAbort);
    await close();

    if (
      error instanceof Error &&
      (error.message.includes('canceled') ||
        error.message.includes('timed out'))
    ) {
      throw error;
    }

    throw new Error('ChatGPT sign-in couldn’t start. Try again.');
  }

  expected.port = String((server.address() as AddressInfo).port);
  const hostUuid = normalizeHostUuid(input.hostId);

  const authorizeUrl = (params: {
    clientId?: string;
    state: string;
    nonce: string;
    verifier: string;
  }) =>
    buildChatGptAuthorizeUrl({
      ...params,
      saved,
      hostUuid,
      redirectUri: expected.href,
    });

  const url = authorizeUrl({
    clientId: saved?.clientId,
    state: activeState,
    nonce: activeNonce,
    verifier: activeVerifier,
  });

  const exchange = (async (): Promise<ChatGptOAuth> => {
    try {
      for (;;) {
        const {code, clientId, redirect} = await granted;

        try {
          return await exchangeChatGptAuthCode({
            clientId,
            code,
            verifier: activeVerifier,
            redirectUri: expected.href,
            nonce: activeNonce,
            saved,
            signal,
            abortError,
          });
        } catch (error) {
          if (
            error instanceof TokenRejected &&
            error.statusCode === 400 &&
            error.code === 'invalid_grant' &&
            attempt === 0 &&
            redirect &&
            !signal.aborted
          ) {
            attempt = 1;
            retainedClientId = clientId;
            activeState = randomToken();
            activeNonce = randomToken();
            activeVerifier = randomToken();
            claimed = false;
            granted = nextGrant();
            redirect(
              authorizeUrl({
                clientId: retainedClientId,
                state: activeState,
                nonce: activeNonce,
                verifier: activeVerifier,
              }),
            );

            continue;
          }

          throw error;
        }
      }
    } catch (error) {
      if (signal.aborted) {
        throw abortError();
      }

      if (error instanceof TokenRejected) {
        throw formatChatGptTokenError(error, attempt);
      }

      if (error instanceof Error) throw error;
      throw new Error('ChatGPT sign-in didn’t finish. Try again.');
    }
  })();

  exchangeRef.current = exchange;
  exchange.catch(() => {});

  try {
    await input.openUrl(url);
  } catch (error) {
    clearTimeout(deadline);
    controller.abort();
    settled = true;
    signal.removeEventListener('abort', onAbort);
    await close();
    throw new Error(
      `Could not open browser for ChatGPT sign-in: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    return await exchange;
  } finally {
    clearTimeout(deadline);
    settled = true;
    signal.removeEventListener('abort', onAbort);
    await close();
  }
}

const DEFAULT_REFRESH_RETRY_DELAYS_MS = [250, 750] as const;

const TRANSIENT_REFRESH_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function isTransientRefreshError(
  error: unknown,
  callerSignal?: AbortSignal,
): boolean {
  if (callerSignal?.aborted) return false;

  if (error instanceof TokenRejected) {
    return TRANSIENT_REFRESH_HTTP_STATUSES.has(error.statusCode);
  }

  if (!(error instanceof Error)) return false;

  if (error.name === 'AbortError' || error.name === 'TimeoutError') {
    return true;
  }

  if (error instanceof TypeError && /fetch/i.test(error.message)) {
    return true;
  }

  let current: unknown = error;

  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as NodeJS.ErrnoException).code;

    if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();

  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    timer.unref();

    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError'),
      );
    };

    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

export async function chatgptRefresh(
  current: ChatGptOAuth,
  signal?: AbortSignal,
  options?: {retryDelaysMs?: readonly number[]},
): Promise<ChatGptOAuth> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_REFRESH_RETRY_DELAYS_MS;

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const timeout = AbortSignal.timeout(15_000);
      const token = await exchangeTokens(
        {
          grant_type: 'refresh_token',
          client_id: current.clientId,
          refresh_token: current.refresh,
        },
        signal ? AbortSignal.any([signal, timeout]) : timeout,
        {requireScope: false},
      );

      return {
        ...current,
        access: token.access_token,
        refresh: token.refresh_token ?? current.refresh,
        expires: Date.now() + token.expires_in * 1000,
        ...(token.id_token ? {idToken: token.id_token} : {}),
      };
    } catch (error) {
      if (
        error instanceof TokenRejected &&
        [400, 401, 403].includes(error.statusCode)
      ) {
        throw new Error(
          'Reconnect your ChatGPT subscription in Settings → Models.',
        );
      }

      const delay = retryDelays[attempt];

      if (delay !== undefined && isTransientRefreshError(error, signal)) {
        await sleepWithAbort(delay, signal);
        continue;
      }

      if (error instanceof Error) throw error;
      throw new Error('ChatGPT is temporarily unavailable. Try again.');
    }
  }

  throw new Error('ChatGPT is temporarily unavailable. Try again.');
}

const CLIENT_STREAM_ERROR_CODES = new Set([
  'context_length_exceeded',
  'content_policy_violation',
  'invalid_image',
  'invalid_prompt',
  'invalid_request_error',
  'invalid_value',
  'model_not_found',
  'unsupported_parameter',
]);

function statusForStreamError(streamError: {
  code?: string;
  type?: string;
  status?: number;
}): number {
  if (
    typeof streamError.status === 'number' &&
    streamError.status >= 400 &&
    streamError.status < 600
  ) {
    return streamError.status;
  }

  if (
    streamError.code === 'rate_limit_exceeded' ||
    streamError.code === 'insufficient_quota'
  ) {
    return 429;
  }

  if (
    streamError.type === 'invalid_request_error' ||
    (streamError.code !== undefined &&
      CLIENT_STREAM_ERROR_CODES.has(streamError.code))
  ) {
    return 400;
  }

  return 502;
}

/** Collects an OpenAI Responses SSE stream into the final `response` JSON object for non-streaming (`generateText`) callers. */
async function collectResponsesSseToJson(
  response: Response,
): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let dataLines: string[] = [];
  let completed: unknown;
  let streamError:
    | {message?: string; code?: string; type?: string; status?: number}
    | undefined;

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;

    try {
      const event = JSON.parse(raw) as {
        type?: string;
        response?: unknown;
        error?: {
          message?: string;
          code?: string;
          type?: string;
          status?: number;
        };
        message?: string;
        code?: string;
        status?: number;
      };

      if (
        (event.type === 'response.completed' ||
          event.type === 'response.incomplete') &&
        event.response
      ) {
        completed = event.response;
      } else if (event.type === 'response.failed' && event.response) {
        const failed = event.response as {
          error?: {
            message?: string;
            code?: string;
            type?: string;
            status?: number;
          };
        };

        if (failed.error) {
          streamError = failed.error;
        } else {
          completed = event.response;
        }
      } else if (event.type === 'error') {
        streamError = event.error ?? {
          message: event.message,
          code: event.code,
          status: event.status,
        };
      }
    } catch {}
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line === '') {
      flushEvent();

      return;
    }

    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  };

  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    pending += decoder.decode(value, {stream: true});
    let index: number;

    while ((index = pending.indexOf('\n')) >= 0) {
      processLine(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
  }

  pending += decoder.decode();
  if (pending) processLine(pending);
  flushEvent();

  const jsonHeaders: Record<string, string> = {
    'content-type': 'application/json',
  };

  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();

    if (
      lower === 'retry-after' ||
      lower === 'retry-after-ms' ||
      lower === 'x-request-id' ||
      lower.startsWith('x-ratelimit-')
    ) {
      jsonHeaders[lower] = value;
    }
  });

  if (!completed) {
    if (streamError) {
      const status = statusForStreamError(streamError);

      return new Response(
        JSON.stringify({
          error: {
            message: streamError.message ?? 'ChatGPT returned an error.',
            ...(streamError.code ? {code: streamError.code} : {}),
            ...(streamError.type ? {type: streamError.type} : {}),
          },
        }),
        {status, headers: jsonHeaders},
      );
    }

    return new Response(
      JSON.stringify({
        error: {message: 'ChatGPT stream ended without a completed response.'},
      }),
      {status: 502, headers: jsonHeaders},
    );
  }

  return new Response(JSON.stringify(normalizeResponsesObject(completed)), {
    status: 200,
    headers: jsonHeaders,
  });
}

function normalizeResponsesObject(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;

  const obj = {...(value as Record<string, unknown>)};

  if (Array.isArray(obj.output)) {
    obj.output = obj.output.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const entry = {...(item as Record<string, unknown>)};

      if (entry.type === 'reasoning' && !Array.isArray(entry.summary)) {
        entry.summary = [];
      }

      if (entry.type === 'message') {
        if (
          entry.phase !== undefined &&
          entry.phase !== null &&
          entry.phase !== 'commentary' &&
          entry.phase !== 'final_answer'
        ) {
          delete entry.phase;
        }

        if (Array.isArray(entry.content)) {
          entry.content = entry.content.map(part => {
            if (!part || typeof part !== 'object' || Array.isArray(part))
              return part;
            const p = {...(part as Record<string, unknown>)};

            if (p.type === 'output_text' && !Array.isArray(p.annotations)) {
              p.annotations = [];
            }

            return p;
          });
        }
      }

      return entry;
    });
  }

  if (
    obj.incomplete_details &&
    typeof obj.incomplete_details === 'object' &&
    typeof (obj.incomplete_details as Record<string, unknown>).reason !==
      'string'
  ) {
    delete obj.incomplete_details;
  }

  return obj;
}

const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

function boundPromptCacheKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  return trimmed.length <= MAX_PROMPT_CACHE_KEY_LENGTH
    ? trimmed
    : `pck_${createHash('sha256').update(trimmed).digest('hex').slice(0, 48)}`;
}

function stripPromptCacheBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripPromptCacheBreakpoints);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const out: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'prompt_cache_breakpoint') continue;
    out[key] = stripPromptCacheBreakpoints(entry);
  }

  return out;
}

function assertAllowedChatGptUrl(input: Parameters<typeof fetch>[0]): void {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

  let parsed: URL;

  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `ChatGPT subscription requests must target ${ALLOWED_API_ORIGIN}.`,
    );
  }

  if (parsed.origin !== ALLOWED_API_ORIGIN) {
    throw new Error(
      `ChatGPT subscription requests must target ${ALLOWED_API_ORIGIN}.`,
    );
  }
}

export function createChatGptFetch(options: {
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  extraBody?: Record<string, unknown>;
  baseFetch?: typeof fetch;
}): typeof fetch {
  const baseFetch = options.baseFetch ?? fetch;

  return async (input, init) => {
    assertAllowedChatGptUrl(input);

    let wantsStream = true;
    let promptCacheKey: string | undefined;
    let body = init?.body;

    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as unknown;

        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const merged: Record<string, unknown> = options.extraBody
            ? {...options.extraBody, ...(parsed as Record<string, unknown>)}
            : {...(parsed as Record<string, unknown>)};

          wantsStream = merged.stream === true;

          if (typeof merged.prompt_cache_key === 'string') {
            const bounded = boundPromptCacheKey(merged.prompt_cache_key);

            if (bounded) {
              merged.prompt_cache_key = bounded;
              promptCacheKey = bounded;
            } else {
              delete merged.prompt_cache_key;
            }
          }

          delete merged.max_output_tokens;
          delete merged.temperature;
          delete merged.prompt_cache_retention;
          delete merged.prompt_cache_options;
          delete merged.prompt_cache_breakpoint;

          if (merged.input !== undefined) {
            merged.input = stripPromptCacheBreakpoints(merged.input);
          }

          merged.store = false;
          merged.stream = true;

          if (merged.reasoning) {
            const existing = Array.isArray(merged.include)
              ? merged.include.filter((x): x is string => typeof x === 'string')
              : [];

            if (!existing.includes('reasoning.encrypted_content')) {
              merged.include = [...existing, 'reasoning.encrypted_content'];
            }
          }

          body = JSON.stringify(merged);
        }
      } catch {
        // Non-JSON body; forward unchanged.
      }
    }

    const send = async (token: string) => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);

      if (promptCacheKey) {
        if (!headers.has('session-id')) {
          headers.set('session-id', promptCacheKey);
        }

        if (!headers.has('thread-id')) {
          headers.set('thread-id', promptCacheKey);
        }

        if (!headers.has('x-client-request-id')) {
          headers.set('x-client-request-id', promptCacheKey);
        }
      }

      return baseFetch(input, {...init, headers, body, redirect: 'error'});
    };

    const token = await options.getAccessToken(false);
    let response = await send(token);

    if (response.status === 401) {
      let refreshed: string;

      try {
        refreshed = await options.getAccessToken(true);
      } catch (err) {
        await response.body?.cancel().catch(() => {});
        throw err;
      }

      if (refreshed && refreshed !== token) {
        await response.body?.cancel().catch(() => {});
        response = await send(refreshed);
      }
    }

    if (!wantsStream && response.ok) {
      const contentType =
        response.headers.get('content-type')?.toLowerCase() ?? '';

      if (!contentType.includes('application/json')) {
        return collectResponsesSseToJson(response);
      }
    }

    return response;
  };
}

const chatGptModelsListSchema = z.object({
  data: z.array(z.object({id: z.string().min(1)})),
});

export async function discoverChatGptSubscriptionModels(
  getAccessToken: (forceRefresh?: boolean) => Promise<string>,
  catalog: Catalog,
  options: {baseFetch?: typeof fetch; signal?: AbortSignal} = {},
): Promise<CatalogModel[] | undefined> {
  const local = catalog.openai?.models ?? [];
  if (!local.length) return undefined;

  const chatgptFetch = createChatGptFetch({
    getAccessToken,
    ...(options.baseFetch ? {baseFetch: options.baseFetch} : {}),
  });

  try {
    const timeout = AbortSignal.timeout(15_000);
    const response = await chatgptFetch(`${CHATGPT_API_BASE_URL}/models`, {
      method: 'GET',
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
    });

    if (!response.ok) return undefined;

    const parsed = chatGptModelsListSchema.safeParse(await response.json());
    if (!parsed.success) return undefined;

    const ids = new Set(parsed.data.data.map(model => model.id));
    const matched = local.filter(model => ids.has(model.id));

    return matched.length ? matched : undefined;
  } catch {
    return undefined;
  }
}
