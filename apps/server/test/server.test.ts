import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

import {threadAttachmentsDir} from '@n8n-werk/host';
import {
  kitUrl,
  previewHttpUrl,
  previewKey,
  previewUrl,
} from '@n8n-werk/protocol/host-api/preview';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';
import {localBoxes} from '@n8n-werk/sandbox';

import {PreviewTickets} from '../src/http';
import {type CloudServer, createCloudServer} from '../src/server';
import {SignIn} from '../src/sign-in';

let dir: string;
let server: CloudServer;
let base: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'loop-server-'));
  server = await createCloudServer(
    {
      dataDir: join(dir, 'data'),
      secretKey: randomBytes(32).toString('base64'),
    },
    {cloudProvider: localBoxes(join(dir, 'boxes')), loadCatalog: false},
  );

  await new Promise<void>(resolve =>
    server.http.listen(0, '127.0.0.1', resolve),
  );

  base = `http://127.0.0.1:${(server.http.address() as AddressInfo).port}`;
});

after(async () => {
  await server.close();
  rmSync(dir, {recursive: true, force: true});
});

const version = {[API_VERSION_HEADER]: String(HOST_API_VERSION)};

const post = (
  path: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = version,
) =>
  fetch(base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
      ...(token ? {authorization: `Bearer ${token}`} : {}),
    },
    body: JSON.stringify(body),
  });

async function pair(name = 'Laptop'): Promise<{token: string; id: string}> {
  const {code} = server.devices!.newPairingCode();
  const res = await post('/api/pair', {code, name});
  assert.equal(res.status, 200);
  const body = (await res.json()) as {token: string; device: {id: string}};

  return {token: body.token, id: body.device.id};
}

const call = async (token: string, name: string, args: unknown[] = []) =>
  (await (await post('/api/call', {name, args}, token)).json()) as {
    ok: boolean;
    value?: unknown;
    error?: string;
  };

test('only paired devices get in, and a pairing code works once', async () => {
  assert.equal(
    (await post('/api/call', {name: 'getAppState', args: []})).status,
    401,
  );

  const {code} = server.devices!.newPairingCode();
  assert.equal((await post('/api/pair', {code, name: 'A'})).status, 200);
  assert.equal((await post('/api/pair', {code, name: 'B'})).status, 403);
  assert.equal(
    (await post('/api/pair', {code: '000000x', name: 'C'})).status,
    403,
  );
});

test('serves portable calls and refuses desktop-only ones', async () => {
  const {token} = await pair();

  const ws = await call(token, 'getAppState');
  assert.equal(ws.ok, true);
  const view = ws.value as {placements: string[]; activePlacement: string};
  // Nothing runs until Daytona and a GitHub token are both set.
  assert.deepEqual(view.placements, []);
  assert.equal(view.activePlacement, 'cloud');

  const terminal = await call(token, 'pickFolders');
  assert.equal(terminal.ok, false);
  assert.match(terminal.error!, /computer running the host/);

  const bad = await call(token, 'noSuchCall');
  assert.equal(bad.ok, false);
});

test('projects are repositories, never folders on the server', async () => {
  const {token} = await pair();

  const folder = await call(token, 'createWorkspace', [
    {name: 'Mine', sources: [{kind: 'folder', path: dir}]},
  ]);

  assert.equal(folder.ok, false);
  assert.match(folder.error!, /git repositories/);

  const input = {
    name: 'Repo',
    sources: [{kind: 'repo', url: 'https://github.com/o/r'}],
  };

  await call(token, 'updateSettings', [{gitToken: null}]);
  const tokenless = await call(token, 'createWorkspace', [input]);
  assert.equal(tokenless.ok, false);
  assert.match(tokenless.error!, /need a GitHub token.*Settings → Cloud/);

  await call(token, 'updateSettings', [{gitToken: 'ghp_test'}]);
  const repo = await call(token, 'createWorkspace', [input]);

  assert.equal(repo.ok, true, repo.error);
  const ws = (await call(token, 'getAppState')).value as {
    workspaces: {name: string}[];
    placements: string[];
    activePlacement: string;
  };

  assert.ok(ws.workspaces.some(p => p.name === 'Repo'));
  assert.deepEqual(ws.placements, ['cloud']);
  assert.equal(ws.activePlacement, 'cloud');
});

test('cloud keys saved through updateSettings are kept, and only reported as set', async () => {
  const {token} = await pair();
  interface View {
    daytona: {hasApiKey: boolean; apiUrl: string | null; hasGitToken: boolean};
  }

  const saved = await call(token, 'updateSettings', [
    {daytonaApiKey: 'dtn_test', gitToken: 'ghp_test', turnHistoryMB: 10},
  ]);

  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual((saved.value as View).daytona, {
    hasApiKey: true,
    apiUrl: null,
    managed: true,
    hasGitToken: true,
    defaultPlacement: 'cloud',
    machineSize: 'medium',
  });

  assert.doesNotMatch(JSON.stringify(saved.value), /dtn_test|ghp_test/);

  const read = (await call(token, 'getSettings')).value as View;
  assert.equal(read.daytona.hasApiKey, true);

  const cleared = await call(token, 'updateSettings', [{gitToken: null}]);
  assert.equal((cleared.value as View).daytona.hasGitToken, false);
  assert.equal((cleared.value as View).daytona.hasApiKey, true);
});

test('pushes stream to paired devices', async () => {
  const {token} = await pair();
  const controller = new AbortController();
  const res = await fetch(`${base}/api/events`, {
    headers: {authorization: `Bearer ${token}`, ...version},
    signal: controller.signal,
  });

  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  // Any change to the workspace pushes the new view.
  await call(token, 'updateSettings', [{gitToken: 'ghp_test'}]);
  await call(token, 'createWorkspace', [
    {name: 'Pushed', sources: [{kind: 'repo', url: 'https://github.com/o/p'}]},
  ]);

  let text = '';

  while (!text.includes('"appStateChanged"')) {
    const {value, done} = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }

  controller.abort();
  assert.match(text, /"appStateChanged"/);
});

test('a client on an older contract, or none, is told to update, and the host says its own', async () => {
  const {token} = await pair();
  const none = await post(
    '/api/call',
    {name: 'getAppState', args: []},
    token,
    {},
  );

  assert.equal(none.status, 426);
  assert.match(
    ((await none.json()) as {error: string}).error,
    /Update the app/,
  );

  const stream = await fetch(`${base}/api/events`, {
    headers: {authorization: `Bearer ${token}`, [API_VERSION_HEADER]: '0'},
  });

  assert.equal(stream.status, 426);

  const ok = await post('/api/call', {name: 'getAppState', args: []}, token);
  assert.equal(ok.headers.get(API_VERSION_HEADER), String(HOST_API_VERSION));
});

test('bytes in a call arrive as bytes, not as an object of numbered keys', async () => {
  const {token} = await pair();
  const message = (data: unknown) =>
    call(token, 'sendMessage', [
      {
        text: 'read this',
        attachments: [{name: 'a.txt', mediaType: 'text/plain', data}],
      },
    ]);

  // Plain JSON turns bytes into {"0":…}, which the contract rejects before the call runs.
  const raw = await message({0: 104, 1: 105});
  assert.equal(raw.ok, false);
  assert.equal(raw.error, 'Invalid input');

  // Encoded, the bytes pass the contract; the call then fails only for want of a thread to send to.
  const encoded = await message({$bytes: Buffer.from('hi').toString('base64')});
  assert.notEqual(encoded.error, 'Invalid input');
  assert.ok(encoded.error, 'still fails, but for another reason');
});

test('a revoked device is shut out', async () => {
  const {token, id} = await pair('Phone');
  assert.equal((await call(token, 'getAppState')).ok, true);

  const other = await pair('Admin');
  const res = await fetch(`${base}/api/devices/${id}`, {
    method: 'DELETE',
    headers: {authorization: `Bearer ${other.token}`},
  });

  assert.equal(res.status, 200);
  assert.equal(
    (await post('/api/call', {name: 'getAppState', args: []}, token)).status,
    401,
  );
});

test('serves saved previews, staged files and canvas kit over /_preview/ with cookie auth', async () => {
  const threadId = '11111111-2222-3333-4444-555555555555';
  const callId = 'toolu_preview1';
  const previewDir = join(
    threadAttachmentsDir(join(dir, 'data'), threadId),
    'previews',
    previewKey(callId),
  );

  mkdirSync(previewDir, {recursive: true});
  writeFileSync(
    join(previewDir, 'index.html'),
    `<!doctype html><link rel="stylesheet" href="/app.css"><script src="${kitUrl('mermaid.js')}"></script><h1>Hi</h1>`,
  );

  writeFileSync(join(previewDir, 'app.css'), 'h1 { color: red; }');

  const pagePath = previewHttpUrl(previewUrl(threadId, callId, 'index.html'));
  const cssPath = previewHttpUrl(previewUrl(threadId, callId, 'app.css'));
  const kitPath = previewHttpUrl(kitUrl('mermaid.js'));

  // Without auth, previews are refused while shared kit assets are still served.
  assert.equal((await fetch(base + pagePath)).status, 401);
  const kitRes = await fetch(base + kitPath);
  assert.equal(kitRes.status, 200);
  assert.match(kitRes.headers.get('content-type') ?? '', /javascript/);

  // Pairing sets the long-lived HttpOnly session cookie scoped to /.
  const {code} = server.devices!.newPairingCode();
  const paired = await post('/api/pair', {code, name: 'Previewer'});
  const setCookie = paired.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /rokura_session=/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=34560000/);
  const cookie = setCookie.split(';')[0]!;

  // With the cookie, the HTML loads with kit and root-relative URLs rewritten and CSP locked to /_preview/.
  const pageRes = await fetch(base + pagePath, {headers: {cookie}});
  assert.equal(pageRes.status, 200);
  assert.match(
    pageRes.headers.get('content-security-policy') ?? '',
    new RegExp(
      `^default-src ${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/_preview/ data: blob:`,
    ),
  );

  const html = await pageRes.text();
  assert.ok(html.includes(`${base}${kitPath}`));
  assert.ok(html.includes(`href="${cssPath}"`));
  assert.ok(html.includes('window.__loopReport'));

  const cssRes = await fetch(base + cssPath, {headers: {cookie}});
  assert.equal(cssRes.status, 200);
  assert.equal(await cssRes.text(), 'h1 { color: red; }');

  // A frame gets no cookie for what it loads, so its page is sent to the same address under a ticket.
  const framed = await fetch(base + pagePath, {
    headers: {cookie, 'sec-fetch-dest': 'iframe'},
    redirect: 'manual',
  });

  assert.equal(framed.status, 302);
  const ticketed = framed.headers.get('location') ?? '';
  assert.match(ticketed, /^\/_preview\/~[\w-]+\//);
  const mount = ticketed.slice(
    0,
    ticketed.indexOf('/', '/_preview/~'.length) + 1,
  );

  // The ticketed page loads with no cookie, and its own URLs carry the ticket.
  const ticketPage = await fetch(base + ticketed);
  assert.equal(ticketPage.status, 200);
  const ticketHtml = await ticketPage.text();
  const ticketCss = cssPath.replace('/_preview/', mount);
  assert.ok(ticketHtml.includes(`href="${ticketCss}"`));
  assert.equal((await fetch(base + ticketCss)).status, 200);
  assert.equal(
    (await fetch(base + kitPath.replace('/_preview/', mount))).status,
    200,
  );

  // A ticket opens its own page's host only.
  const otherPage = previewHttpUrl(
    previewUrl('99999999-2222-3333-4444-555555555555', callId, 'index.html'),
  );

  assert.equal(
    (await fetch(base + otherPage.replace('/_preview/', mount))).status,
    401,
  );

  // A made-up ticket opens nothing.
  assert.equal(
    (await fetch(base + cssPath.replace('/_preview/', '/_preview/~nope/')))
      .status,
    401,
  );
});

test('the public MCP client ID serves JSON with only Loop/Werk callbacks, without a session', async () => {
  const origin = 'https://n8n-loop-804240560056.europe-west1.run.app';
  const path = '/oauth/mcp/client-metadata.json';
  const res = await fetch(base + path, {redirect: 'error'});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), {
    client_id: origin + path,
    client_name: 'Boxy',
    client_uri: origin,
    redirect_uris: [
      'http://127.0.0.1:33418/oauth/callback',
      `${origin}/oauth/mcp/callback`,
    ],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });

  // Serves matching client_id / client_uri when requested via the n8n-werk Cloud Run host, and ignores untrusted hosts.
  const werkOrigin = 'https://n8n-werk-804240560056.europe-west1.run.app';
  const werkRes = await fetch(base + path, {
    redirect: 'error',
    headers: {'x-forwarded-host': 'n8n-werk-804240560056.europe-west1.run.app'},
  });

  assert.equal(werkRes.status, 200);
  assert.deepEqual(await werkRes.json(), {
    client_id: werkOrigin + path,
    client_name: 'Boxy',
    client_uri: werkOrigin,
    redirect_uris: [
      'http://127.0.0.1:33418/oauth/callback',
      `${werkOrigin}/oauth/mcp/callback`,
    ],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });

  const evilRes = await fetch(base + path, {
    redirect: 'error',
    headers: {'x-forwarded-host': 'evil.example.com'},
  });

  assert.equal(
    ((await evilRes.json()) as {client_uri: string}).client_uri,
    origin,
  );
});

test('cloud server blocks stdio MCP servers and serves /oauth/mcp/callback', async () => {
  const {token} = await pair('McpTester');

  // Stdio command MCP servers are refused on cloud hosts.
  const stdio = await call(token, 'mcp', [
    {
      type: 'mcp.save',
      name: 'bad-local',
      config: {command: 'echo', args: ['hi']},
    },
  ]);

  assert.equal(stdio.ok, false);
  assert.match(stdio.error ?? '', /remote URL server/);

  // Unknown state on /oauth/mcp/callback returns 404.
  const cbRes = await fetch(
    `${base}/oauth/mcp/callback?state=unknown&code=123`,
  );

  assert.equal(cbRes.status, 404);
});

test('web client serves SPA fallback with no-cache, immutable assets, and 404 for missing /assets/*', async () => {
  const webDir = join(dir, 'web');
  mkdirSync(join(webDir, 'assets'), {recursive: true});
  writeFileSync(
    join(webDir, 'web.html'),
    '<!doctype html><div id="root"></div>',
  );

  writeFileSync(join(webDir, 'assets', 'chunk-abc.js'), 'export default 1;');

  const webServer = await createCloudServer(
    {
      dataDir: join(dir, 'web-data'),
      secretKey: randomBytes(32).toString('base64'),
      webDir,
    },
    {cloudProvider: localBoxes(join(dir, 'web-boxes')), loadCatalog: false},
  );

  await new Promise<void>(resolve =>
    webServer.http.listen(0, '127.0.0.1', resolve),
  );

  const webBase = `http://127.0.0.1:${(webServer.http.address() as AddressInfo).port}`;

  try {
    const root = await fetch(`${webBase}/`);
    assert.equal(root.status, 200);
    assert.equal(root.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(root.headers.get('cache-control'), 'no-cache');

    const spaRoute = await fetch(`${webBase}/threads/some-id`);
    assert.equal(spaRoute.status, 200);
    assert.equal(
      spaRoute.headers.get('content-type'),
      'text/html; charset=utf-8',
    );

    assert.equal(spaRoute.headers.get('cache-control'), 'no-cache');

    const existingAsset = await fetch(`${webBase}/assets/chunk-abc.js`);
    assert.equal(existingAsset.status, 200);
    assert.equal(
      existingAsset.headers.get('content-type'),
      'text/javascript; charset=utf-8',
    );

    assert.equal(
      existingAsset.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );

    const missingAsset = await fetch(`${webBase}/assets/retired-chunk.js`);
    assert.equal(missingAsset.status, 404);

    // Malformed percent-encoding in static path returns 400 rather than 500.
    const malformedPath = await fetch(`${webBase}/%E0%A4%A`);
    assert.equal(malformedPath.status, 400);
  } finally {
    await webServer.close();
  }
});

test('malformed cookie does not 500, PreviewTickets expire, and SignIn caps pending entries', async () => {
  // Malformed percent-encoding in preview cookie yields 401 instead of 500.
  const badCookie = await fetch(`${base}/_preview/test/index.html`, {
    headers: {cookie: 'rokura_preview=%E0%A4%A'},
  });

  assert.equal(badCookie.status, 401);

  // PreviewTickets expire after TTL.
  let now = 1_000;
  const tickets = new PreviewTickets(() => now, 5_000);
  const ticket = tickets.issue('tok-1', 'host-a');
  assert.equal(tickets.token(ticket, 'host-a'), 'tok-1');
  now += 5_000;
  assert.equal(tickets.token(ticket, 'host-a'), undefined);

  // SignIn caps pending attempts so memory stays bounded.
  const signIn = new SignIn({publicUrl: 'http://localhost:4317'}, () => now);
  const challenge = 'a'.repeat(43);
  const states: string[] = [];

  for (let i = 0; i < 505; i++) {
    const started = signIn.start({
      redirect: '/',
      challenge,
      device: `dev-${i}`,
    });

    assert.ok('page' in started);
    const match = /name="state" value="([^"]+)"/.exec(started.page);
    assert.ok(match);
    states.push(match[1]!);
  }

  // Oldest evicted, newest still valid.
  assert.throws(
    () => signIn.local(states[0]!, 'a@example.com', 'A'),
    /expired/,
  );

  assert.match(signIn.local(states.at(-1)!, 'a@example.com', 'A'), /code=/);
});

test('HttpOnly rokura_session cookie authenticates /api/me, /api/call, blocks cross-site mutations, and clears on sign-out', async () => {
  const {code} = server.devices!.newPairingCode();
  const paired = await post('/api/pair', {code, name: 'CookieClient'});
  assert.equal(paired.status, 200);
  const {token} = (await paired.json()) as {token: string};
  const cookie = (paired.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.match(cookie, /^rokura_session=/);

  // GET /api/me works with cookie alone and refreshes the 400-day Max-Age.
  const meCookie = await fetch(`${base}/api/me`, {headers: {cookie}});
  assert.equal(meCookie.status, 200);
  assert.match(meCookie.headers.get('set-cookie') ?? '', /Max-Age=34560000/);

  // GET /api/me with Bearer token (legacy migration) also sets the HttpOnly session cookie.
  const meBearer = await fetch(`${base}/api/me`, {
    headers: {authorization: `Bearer ${token}`},
  });

  assert.equal(meBearer.status, 200);
  assert.match(
    meBearer.headers.get('set-cookie') ?? '',
    /rokura_session=.*HttpOnly/,
  );

  // POST /api/call works with cookie + application/json.
  const callOk = await fetch(`${base}/api/call`, {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      [API_VERSION_HEADER]: String(HOST_API_VERSION),
    },
    body: JSON.stringify({name: 'loadWorkspace', args: []}),
  });

  assert.equal(callOk.status, 200);

  // Cross-site simple POST with cookie (no JSON, no version header, no same-origin sec-fetch-site) is blocked.
  const csrfBlocked = await fetch(`${base}/api/sign-out`, {
    method: 'POST',
    headers: {cookie, 'content-type': 'text/plain'},
  });

  assert.equal(csrfBlocked.status, 403);

  // Explicit POST /api/sign-out with cookie + application/json clears both rokura_session and legacy rokura_preview.
  const signOut = await fetch(`${base}/api/sign-out`, {
    method: 'POST',
    headers: {cookie, 'content-type': 'application/json'},
  });

  assert.equal(signOut.status, 200);
  const cleared = signOut.headers.getSetCookie();
  assert.ok(cleared.some(c => /rokura_session=;.*Max-Age=0/.test(c)));
  assert.ok(cleared.some(c => /rokura_preview=;.*Max-Age=0/.test(c)));
});

test('POST /api/call gzips large responses when Accept-Encoding: gzip is sent, and SSE omits events on sessionChanged', async () => {
  const {token} = await pair('GzipClient');
  const {request: httpRequest} = await import('node:http');
  const {gunzipSync} = await import('node:zlib');

  // Seed a project + thread with enough events to exceed the 1 KiB gzip threshold.
  const project = server.host!.context.store.createWorkspace({
    name: 'GzipProj',
    sources: [{kind: 'repo', url: 'https://github.com/example/gzip-test.git'}],
  });

  const thread = server.host!.context.store.createThread(
    project.id,
    'Gzip Thread',
  );

  await server.host!.context.store.saveThread(thread.id, {
    history: [],
    events: Array.from({length: 40}, (_, i) => ({
      type: 'assistant.delta' as const,
      seq: i,
      sessionId: thread.id,
      text: `chunk-${i}-${'x'.repeat(60)}`,
    })),
  });

  server.host!.context.store.setActive(project.id, thread.id, null, 'cloud');

  const raw = await new Promise<{
    status: number;
    encoding: string | undefined;
    body: Buffer;
  }>((resolve, reject) => {
    const req = httpRequest(
      `${base}/api/call`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept-encoding': 'gzip',
          authorization: `Bearer ${token}`,
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            encoding: res.headers['content-encoding'],
            body: Buffer.concat(chunks),
          }),
        );
      },
    );

    req.on('error', reject);
    req.end(JSON.stringify({name: 'getSession', args: []}));
  });

  assert.equal(raw.status, 200);
  assert.equal(raw.encoding, 'gzip');
  const parsed = JSON.parse(gunzipSync(raw.body).toString('utf8')) as {
    ok: boolean;
    value: unknown;
  };

  assert.equal(parsed.ok, true);
  assert.ok(parsed.value);

  // Verify SSE strips non-empty events arrays from sessionChanged and marks eventsOmitted: true.
  const sse = await fetch(`${base}/api/events`, {
    headers: {
      authorization: `Bearer ${token}`,
      ...version,
    },
  });

  assert.equal(sse.status, 200);
  const reader = sse.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const nextData = async () => {
    while (true) {
      const idx = buf.indexOf('\n\n');

      if (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (frame.startsWith('data: ')) return JSON.parse(frame.slice(6));
        continue;
      }

      const {value, done} = await reader.read();
      if (done) throw new Error('SSE stream ended early');
      buf += decoder.decode(value, {stream: true});
    }
  };

  // Push a synthetic sessionChanged with events directly on the host's events bus.
  server.host!.events.push('sessionChanged', {
    threadId: 't-1',
    projectId: 'p-1',
    events: [{type: 'turn.started', seq: 0, sessionId: 't-1'}],
    queued: [],
  } as never);

  const msg = (await nextData()) as {
    name: string;
    payload: {events: unknown[]; eventsOmitted?: boolean; threadId: string};
  };

  assert.equal(msg.name, 'sessionChanged');
  assert.equal(msg.payload.threadId, 't-1');
  assert.deepEqual(msg.payload.events, []);
  assert.equal(msg.payload.eventsOmitted, true);
  await reader.cancel();
});
