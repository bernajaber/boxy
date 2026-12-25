import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {callTool} from '../src/manager.ts';
import {
  authKey,
  FileAuthStore,
  isSignedIn,
  OAuthProvider,
  singleFlightRefreshFetch,
} from '../src/oauth.ts';
import {McpService} from '../src/service.ts';
import {type OAuthTestServerOptions, startOAuthServer} from './oauth-server.ts';

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(value, null, 2));
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;

  while (Date.now() < deadline) {
    if (check()) return;
    await wait(15);
  }

  assert.fail('condition not met before timeout');
}

async function finishAuthorization(
  authorization: URLSearchParams,
  code: string,
) {
  const redirect = authorization.get('redirect_uri') ?? '';
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
  const callback = new URL(redirect);
  const state = authorization.get('state');
  assert.ok(state);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', code);
  assert.equal((await fetch(callback)).status, 200);
}

async function setupSignedIn(opts: OAuthTestServerOptions = {}) {
  const oauth = await startOAuthServer(opts);
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-refresh-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  const auth = new FileAuthStore(path.join(base, 'home', 'auth.json'));
  const opened: string[] = [];

  const service = new McpService({
    events: true,
    globalFile,
    auth,
    oauthBrokerUrl: null,
    openUrl: url => void opened.push(url),
  });

  after(async () => {
    await service.close();
    await oauth.close();
    rmSync(base, {recursive: true, force: true});
  });

  writeJson(globalFile, {mcpServers: {gated: {url: oauth.url}}});

  const signIn = service.signIn('gated');
  await Promise.race([signIn, until(() => opened.length > 0)]);
  const [url] = opened;
  assert.ok(url);
  const authorization = new URL(url).searchParams;
  await finishAuthorization(authorization, 'code-1');
  await signIn;
  assert.equal(service.server('gated')?.state, 'connected');

  const callPing = async (n: number) => {
    const {deferred} = await service.forSession();
    const ping = deferred?.find(ns => ns.name === 'gated')?.tools.ping;
    assert.ok(ping, 'ping tool should be registered');

    return ping.run(
      {n},
      {
        sandbox: null as never,
        signal: new AbortController().signal,
        callId: `call-${n}`,
        onOutput: () => {},
      },
    );
  };

  return {oauth, auth, service, base, callPing, authorization, opened};
}

test('CIMD-only sign-in uses the document URL through PKCE exchange and refresh without registering', async () => {
  const {oauth, auth, authorization, callPing, service} = await setupSignedIn({
    cimdOnly: true,
    rotateRefreshTokens: true,
  });

  const id =
    'https://n8n-loop-804240560056.europe-west1.run.app/oauth/mcp/client-metadata.json';

  assert.equal(authorization.get('client_id'), id);
  assert.equal(authorization.get('resource'), oauth.url);
  assert.equal(authorization.get('code_challenge_method'), 'S256');
  const [exchange] = oauth.tokenRequests;
  assert.ok(exchange);
  const verifier = exchange.get('code_verifier');
  assert.ok(verifier);
  assert.equal(exchange.get('redirect_uri'), authorization.get('redirect_uri'));
  assert.equal(
    createHash('sha256').update(verifier).digest('base64url'),
    authorization.get('code_challenge'),
  );

  const saved = JSON.parse(auth.get(authKey(oauth.url)) ?? '{}');
  assert.equal(saved.client.client_id, id);
  assert.equal(saved.client.issuer, new URL(oauth.url).origin);
  assert.equal(saved.redirectUrl, authorization.get('redirect_uri'));
  assert.equal(service.eventConnection('gated')?.events?.supported, false);
  const pin = service.eventAccount('gated');
  assert.ok(pin);

  oauth.expireAccessToken();
  assert.match((await callPing(1)).output, /pong:access-2:1/);
  assert.equal(oauth.registrations, 0);
  assert.equal(service.eventAccount('gated'), pin);
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);

  for (const params of oauth.tokenRequests) {
    assert.equal(params.get('client_id'), id);
    assert.equal(params.get('resource'), oauth.url);
    assert.equal(params.has('client_secret'), false);
  }
});

test('explicit sign-in keeps the event account when the SDK refreshes without a browser', async () => {
  const {oauth, service, opened} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  const pin = service.eventAccount('gated');
  assert.ok(pin);
  oauth.expireAccessToken();
  await service.signIn('gated');
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);
  assert.equal(opened.length, 1);
  assert.equal(service.server('gated')?.state, 'connected');
  assert.equal(service.server('gated')?.eventAccount, pin);
  assert.equal(service.eventAccount('gated'), pin);
});

test('issuer enrichment keeps the event account until a new authorization code is exchanged', async () => {
  const {oauth, auth, service, opened} = await setupSignedIn();
  const key = authKey(oauth.url);
  // A legacy sign-in with no refresh token: the SDK stamps the issuer before redirecting.
  const saved = JSON.parse(auth.get(key) ?? '{}');
  delete saved.grant;
  delete saved.tokens.issuer;
  delete saved.tokens.refresh_token;
  auth.set(key, JSON.stringify(saved));
  const pin = service.eventAccount('gated');
  assert.ok(pin);

  const signIn = service.signIn('gated');
  await Promise.race([signIn, until(() => opened.length === 2)]);
  const issuer = JSON.parse(auth.get(key) ?? '{}').tokens.issuer;
  const pendingPin = service.eventAccount('gated');
  const url = opened[1];
  assert.ok(url);
  await finishAuthorization(new URL(url).searchParams, 'code-2');
  await signIn;

  assert.equal(issuer, new URL(oauth.url).origin);
  assert.equal(pendingPin, pin);
  assert.equal(oauth.tokenRequests[1]?.get('code'), 'code-2');
  assert.ok(service.eventAccount('gated'));
  assert.notEqual(service.eventAccount('gated'), pin);
  assert.equal(
    service.server('gated')?.eventAccount,
    service.eventAccount('gated'),
  );
});

test('concurrent tool calls on an expired token coalesce into one refresh without rotating-token reuse revocation', async () => {
  const {oauth, auth, service, callPing} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  assert.equal(oauth.registrations, 1);
  assert.equal(oauth.tokenRequests[0]?.get('client_id'), 'client-1');

  // Sanity check with initial access-1 token.
  const first = await callPing(0);
  assert.equal(first.ok, true);
  assert.match(first.output, /pong:access-1:0/);

  // Expire access-1 and hold /token so all 5 concurrent calls race on 401.
  oauth.expireAccessToken();
  const refreshGate = oauth.hold('/token');

  const calls = Promise.all([1, 2, 3, 4, 5].map(n => callPing(n)));
  await refreshGate.reached;
  // Give the other 4 parallel calls time to hit 401 and enter the coalesced refresh path.
  await wait(80);
  refreshGate.release();

  const results = await calls;

  for (let i = 0; i < results.length; i++) {
    assert.equal(
      results[i]?.ok,
      true,
      `call ${i + 1} failed: ${JSON.stringify(results[i])}`,
    );

    assert.match(results[i]!.output, new RegExp(`pong:access-2:${i + 1}`));
  }

  assert.equal(oauth.revoked, false);
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);
  assert.equal(service.server('gated')?.state, 'connected');

  const stored = JSON.parse(auth.get(authKey(oauth.url)) ?? '{}');
  assert.equal(stored.tokens?.access_token, 'access-2');
  assert.equal(stored.tokens?.refresh_token, 'refresh-2');
});

test('a staggered stale-token 401 retries with the already-rotated token without re-refreshing or tripping needs-auth', async () => {
  const {oauth, auth, service, callPing} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  // Expire access-1. Hold /mcp once so Call A gets held before its 401 while Call B
  // hits 401, refreshes refresh-1 -> access-2 / refresh-2, and succeeds first.
  oauth.expireAccessToken();
  const delayedCall = oauth.hold('/mcp');

  const callA = callPing(10);
  await delayedCall.reached;

  const callB = await callPing(20);
  assert.equal(callB.ok, true);
  assert.match(callB.output, /pong:access-2:20/);
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);

  // Now release Call A, which was sent with Bearer access-1 and will receive a stale 401.
  delayedCall.release();
  const resA = await callA;
  assert.equal(resA.ok, true);
  assert.match(resA.output, /pong:access-2:10/);

  // Still only ONE refresh happened, no reuse revocation, and server stayed connected.
  assert.equal(oauth.revoked, false);
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);
  assert.equal(service.server('gated')?.state, 'connected');

  const stored = JSON.parse(auth.get(authKey(oauth.url)) ?? '{}');
  assert.equal(stored.tokens?.access_token, 'access-2');
  assert.equal(stored.tokens?.refresh_token, 'refresh-2');
});

test('non-rotating refresh tokens coalesce concurrent 401s yet still refresh again when the new access token expires', async () => {
  const {oauth, service, callPing} = await setupSignedIn({
    staticRefreshToken: true,
  });

  // First expiry: 3 parallel calls share 1 refresh (access-1 -> access-2).
  oauth.expireAccessToken();
  const gate1 = oauth.hold('/token');
  const batch1 = Promise.all([1, 2, 3].map(n => callPing(n)));
  await gate1.reached;
  await wait(50);
  gate1.release();

  for (const res of await batch1) {
    assert.equal(res.ok, true);
    assert.match(res.output, /pong:access-2:/);
  }

  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1']);

  // Second expiry immediately after (within the reuse window): access-2 is rejected with 401,
  // which drops the cached refresh result so refresh-1 can mint access-3.
  oauth.expireAccessToken();
  const next = await callPing(4);
  assert.equal(next.ok, true);
  assert.match(next.output, /pong:access-3:4/);
  assert.deepEqual(oauth.refreshTokensSeen, ['refresh-1', 'refresh-1']);
  assert.equal(service.server('gated')?.state, 'connected');
});

test('a revoked refresh token (invalid_grant) clears dead tokens and transitions the server to needs-auth', async () => {
  const {oauth, auth, service, callPing} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  oauth.expireAccessToken();
  oauth.revokeRefreshToken();

  const res = await callPing(1);
  assert.equal(res.ok, false);
  assert.match(res.output, /sign-in/i);
  assert.equal(service.server('gated')?.state, 'needs-auth');
  assert.equal(isSignedIn(auth, authKey(oauth.url)), false);
});

const notNow = /couldn't be refreshed/;

for (const failure of [503, 429, 408, 'drop'] as const)
  test(`a refresh that fails for now (${failure}) keeps the sign-in, and the next call works again`, async () => {
    const {oauth, auth, service, callPing, opened} = await setupSignedIn({
      rotateRefreshTokens: true,
    });

    oauth.expireAccessToken();
    oauth.failRefresh = failure;
    for (const call of await Promise.allSettled([callPing(1), callPing(2)]))
      assert.match(String(call.status === 'rejected' && call.reason), notNow);

    assert.equal(service.server('gated')?.state, 'connected');
    assert.equal(isSignedIn(auth, authKey(oauth.url)), true);

    oauth.failRefresh = undefined;
    assert.match((await callPing(3)).output, /pong:access-2:3/);
    assert.equal(opened.length, 1);
  });

test('a refresh refused for good asks for a sign-in, whatever its HTTP status', async () => {
  const {oauth, auth, service, callPing} = await setupSignedIn();
  oauth.expireAccessToken();
  oauth.failRefresh = 500;
  oauth.refreshError = JSON.stringify({error: 'invalid_grant'});

  assert.equal((await callPing(1)).ok, false);
  assert.equal(service.server('gated')?.state, 'needs-auth');
  assert.equal(isSignedIn(auth, authKey(oauth.url)), false);
});

test('a refresh error the SDK reads as an ended sign-in keeps it too', async () => {
  const {oauth, service, callPing} = await setupSignedIn();
  oauth.expireAccessToken();

  for (const [status, body] of [
    [503, {error: 'service_unavailable', error_description: null}],
    [400, {error: 'server_error'}],
  ] as const) {
    oauth.failRefresh = status;
    oauth.refreshError = JSON.stringify(body);
    await assert.rejects(callPing(1), notNow);
    assert.equal(service.server('gated')?.state, 'connected');
  }
});

test('a server whose refresh failed while connecting is tried again by the next session', async () => {
  const {oauth, service, callPing} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  oauth.expireAccessToken();
  oauth.failRefresh = 503;
  await service.handle({type: 'mcp.restart', name: 'gated'});
  await service.connections();
  assert.equal(service.server('gated')?.state, 'error');
  assert.match(service.server('gated')?.error ?? '', /HTTP 503/);
  // The older SSE transport can't do better, so it isn't tried.
  assert.equal(oauth.refreshTokensSeen.length, 1);

  oauth.failRefresh = undefined;
  assert.match((await callPing(1)).output, /pong:access-2:1/);
});

test('signing in still opens the browser when the token server is down', async () => {
  const {oauth, service, opened} = await setupSignedIn();
  oauth.expireAccessToken();
  oauth.failRefresh = 503;
  const signIn = service.signIn('gated');
  await Promise.race([signIn, until(() => opened.length === 2)]);
  await finishAuthorization(new URL(opened[1]!).searchParams, 'code-2');
  await signIn;
  assert.equal(service.server('gated')?.state, 'connected');
});

test('signing in leaves running calls alone, on this server and on ones sharing the sign-in', async () => {
  const {oauth, service} = await setupSignedIn({rotateRefreshTokens: true});
  await service.handle({
    type: 'mcp.save',
    name: 'twin',
    config: {url: oauth.url},
  });

  for (const name of ['gated', 'twin']) {
    const before = oauth.calls;
    await service.connections();
    const running = oauth.hold('tools/call');
    const call = service.callToolRaw(name, 'ping', {n: 1});
    await running.reached;
    await service.signIn('gated');
    running.release();
    assert.match((await call).text, /^pong/);
    assert.equal(oauth.calls - before, 1);
  }
});

test('a write runs once when a parallel call has to sign in again', async () => {
  const {oauth, service, opened} = await setupSignedIn({
    rotateRefreshTokens: true,
  });

  const [conn] = await service.connections();
  assert.ok(conn);
  let asked = 0;

  const signIn = async () => {
    asked++;
    const done = service.signIn('gated');
    await until(() => opened.length === 2);
    await finishAuthorization(new URL(opened[1]!).searchParams, 'code-2');
    await done;

    return {approved: true};
  };

  const call = (n: number) =>
    callTool(
      conn,
      'ping',
      {n},
      new AbortController().signal,
      undefined,
      undefined,
      signIn,
    );

  const running = oauth.hold('tools/call');
  const write = call(1);
  await running.reached;
  oauth.expireAccessToken();
  oauth.revokeRefreshToken();
  assert.match((await call(2)).output, /:2$/);

  running.release();
  assert.match((await write).output, /:1$/);
  assert.deepEqual({calls: oauth.calls, asked}, {calls: 2, asked: 1});
});

test('a replaced connection takes no more calls while its last one finishes', async () => {
  const {oauth, service} = await setupSignedIn({rotateRefreshTokens: true});
  const [conn] = await service.connections();
  assert.ok(conn);
  const call = () =>
    callTool(conn, 'ping', {n: 1}, new AbortController().signal);

  const running = oauth.hold('tools/call');
  const first = call();
  await running.reached;
  // Saved again, but not started: this session still holds the old connection.
  await service.handle({
    type: 'mcp.save',
    name: 'gated',
    config: {url: oauth.url},
  });

  assert.match((await call()).output, /isn't connected/);
  running.release();
  assert.match((await first).output, /^pong/);
  assert.equal(oauth.calls, 1);
});

for (const how of ['mcp.remove', 'mcp.setDisabled', 'close'] as const)
  test(`${how} cuts off a call whose server was saved but not started again`, async () => {
    const {oauth, service} = await setupSignedIn({rotateRefreshTokens: true});
    const running = oauth.hold('tools/call');
    const call = service.callToolRaw('gated', 'ping', {n: 1});
    await running.reached;
    await service.handle({
      type: 'mcp.save',
      name: 'gated',
      config: {url: oauth.url},
    });

    if (how === 'close') await service.close();
    else if (how === 'mcp.remove')
      await service.handle({type: how, name: 'gated'});
    else await service.handle({type: how, name: 'gated', disabled: true});

    assert.match((await call).error ?? '', /may have run/);
    running.release();
  });

for (const type of ['mcp.signOut', 'mcp.remove'] as const)
  test(`${type} cuts off a running call, also on a client a sign-in replaced`, async () => {
    const {oauth, service} = await setupSignedIn({rotateRefreshTokens: true});
    const running = oauth.hold('tools/call');
    const call = service.callToolRaw('gated', 'ping', {n: 1});
    await running.reached;
    await service.signIn('gated');
    await service.handle({type, name: 'gated'});
    assert.match((await call).error ?? '', /may have run/);
    running.release();
  });

test('two OAuthProviders sharing the same AuthStore and key coalesce concurrent refresh_token POSTs', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-shared-refresh-'));
  after(() => rmSync(base, {recursive: true, force: true}));
  const auth = new FileAuthStore(path.join(base, 'auth.json'));
  const key = 'https://shared.example/mcp';

  const providerA = new OAuthProvider(auth, key, 'http://127.0.0.1:1/cb');
  const providerB = new OAuthProvider(auth, key, 'http://127.0.0.1:1/cb');
  providerA.saveTokens({
    access_token: 'old-access',
    token_type: 'Bearer',
    refresh_token: 'rt-1',
  });

  let tokenHits = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));

  const mockFetch = (async () => {
    tokenHits++;
    await gate;

    return new Response(
      JSON.stringify({
        access_token: 'new-access',
        token_type: 'Bearer',
        refresh_token: 'rt-2',
      }),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  }) as typeof fetch;

  const fetchA = singleFlightRefreshFetch(providerA, mockFetch);
  const fetchB = singleFlightRefreshFetch(providerB, mockFetch);

  const req = () =>
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'rt-1',
    });

  const pA = fetchA('https://shared.example/token', {
    method: 'POST',
    body: req(),
  });

  const pB = fetchB('https://shared.example/token', {
    method: 'POST',
    body: req(),
  });

  release();

  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(tokenHits, 1);
  assert.deepEqual(await resA.json(), {
    access_token: 'new-access',
    token_type: 'Bearer',
    refresh_token: 'rt-2',
  });

  assert.deepEqual(await resB.json(), {
    access_token: 'new-access',
    token_type: 'Bearer',
    refresh_token: 'rt-2',
  });
});
