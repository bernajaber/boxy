import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {auth as authorize} from '@modelcontextprotocol/client';

import {CURATED} from '../src/catalog.ts';
import {
  BUILTIN_CLIENTS,
  clientAuthKey,
  importSignInFile,
  localClientAuthKey,
  oauthBrokerUrl,
  oauthClientMetadataUrl,
  parseSignInFile,
  presetClient,
  signInClientFor,
} from '../src/clients.ts';
import {McpService} from '../src/index.ts';
import {describeRefusal} from '../src/manager.ts';
import {
  clearRefreshCache,
  FileAuthStore,
  OAuthProvider,
  singleFlightRefreshFetch,
  tokenProxyFetch,
} from '../src/oauth.ts';
import {startOAuthServer} from './oauth-server.ts';

const SIGN_IN_FILE = JSON.stringify({
  google: {
    client_id: 'g-id.apps.googleusercontent.com',
    client_secret: 'g-secret',
  },
  slack: {client_id: 's-id', client_secret: 's-secret'},
  github: {client_id: 'gh-id', client_secret: 'gh-secret'},
  hubspot: {client_id: 'hs-id', client_secret: 'hs-secret'},
  asana: {client_id: 'as-id', client_secret: 'as-secret'},
});

const services: McpService[] = [];
after(() => Promise.all(services.map(s => s.close())));

function setup(opts: {oauthBrokerUrl?: string | null} = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-clients-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  mkdirSync(path.dirname(globalFile), {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        gmail: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
        drive: {url: 'https://drivemcp.googleapis.com/mcp/v1'},
        calendar: {url: 'https://calendarmcp.googleapis.com/mcp/v1'},
        slack: {url: 'https://mcp.slack.com/mcp'},
        github: {url: 'https://api.githubcopilot.com/mcp/'},
      },
    }),
  );

  const auth = new FileAuthStore(path.join(base, 'home', 'auth.json'));
  const service = new McpService({
    globalFile,
    auth,
    oauthBrokerUrl: opts.oauthBrokerUrl,
  });

  services.push(service);

  return {auth, service};
}

const signedIn = (service: McpService) =>
  Object.fromEntries(service.view().servers.map(s => [s.name, s.signedIn]));

test('the sign-in file holds every n8n client; a Google client download works as the Google part', () => {
  assert.deepEqual(parseSignInFile(SIGN_IN_FILE), {
    google: {
      client_id: 'g-id.apps.googleusercontent.com',
      client_secret: 'g-secret',
    },
    slack: {client_id: 's-id', client_secret: 's-secret'},
    github: {client_id: 'gh-id', client_secret: 'gh-secret'},
    hubspot: {client_id: 'hs-id', client_secret: 'hs-secret'},
    asana: {client_id: 'as-id', client_secret: 'as-secret'},
  });

  assert.deepEqual(
    parseSignInFile(
      JSON.stringify({
        installed: {
          client_id: 'd-id',
          client_secret: 'd-secret',
          project_id: 'p',
        },
      }),
    ),
    {google: {client_id: 'd-id', client_secret: 'd-secret'}},
  );

  assert.throws(() => parseSignInFile('not json'), /isn't JSON/);
  assert.throws(
    () => parseSignInFile(JSON.stringify({vercel: {client_id: 'x'}})),
    /no Google, Slack, GitHub, HubSpot or Asana client/,
  );
});

test('only servers n8n made a client for sign in with one from the file', () => {
  assert.equal(
    signInClientFor('https://gmailmcp.googleapis.com/mcp/v1'),
    'google',
  );

  assert.equal(
    signInClientFor('https://docsmcp.googleapis.com/mcp/v1'),
    'google',
  );

  assert.equal(
    signInClientFor('https://sheetsmcp.googleapis.com/mcp/v1'),
    'google',
  );

  assert.equal(signInClientFor('https://mcp.slack.com/mcp'), 'slack');
  assert.equal(signInClientFor('https://api.githubcopilot.com/mcp/'), 'github');
  assert.equal(signInClientFor('https://mcp.hubspot.com'), 'hubspot');
  assert.equal(signInClientFor('https://mcp.asana.com/v2/mcp'), 'asana');

  assert.equal(signInClientFor('https://mcp.linear.app/mcp'), undefined);
  assert.equal(signInClientFor('${N8N_INSTANCE_URL}/mcp'), undefined);
});

test("Google, Slack and GitHub servers want the sign-in file before they'll sign in when the broker is disabled", async () => {
  const {service} = setup({oauthBrokerUrl: null});
  const gmail = service.server('gmail');
  assert.equal(gmail?.client, 'google');
  assert.equal(gmail?.state, 'needs-auth');
  assert.equal(service.server('slack')?.client, 'slack');
  assert.equal(service.server('github')?.client, 'github');
  assert.equal(service.server('github')?.state, 'needs-auth');
  assert.deepEqual(service.view().clients, []);

  await assert.rejects(service.signIn('gmail'), /Import the n8n sign-in file/);
  await assert.rejects(service.signIn('github'), /n8n's own GitHub app/);

  await service.handle({type: 'mcp.importClients', file: SIGN_IN_FILE});
  assert.deepEqual(service.view().clients, [
    'google',
    'slack',
    'github',
    'hubspot',
    'asana',
  ]);

  await assert.rejects(
    service.handle({type: 'mcp.importClients', file: '{}'}),
    /no Google, Slack, GitHub, HubSpot or Asana client/,
  );
});

test("Google, Slack and GitHub servers don't connect before the sign-in, since Google lists its tools to anyone", async () => {
  const {service} = setup();
  await service.handle({type: 'mcp.importClients', file: SIGN_IN_FILE});
  await service.start();

  assert.deepEqual(await service.connections(['gmail', 'slack', 'github']), []);
  assert.equal(service.server('gmail')?.state, 'needs-auth');
  assert.equal(service.server('slack')?.state, 'needs-auth');
  assert.equal(service.server('github')?.state, 'needs-auth');
});

test('a GitHub server with an explicit Authorization header keeps using its token instead of requiring the sign-in file', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-clients-pat-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  mkdirSync(path.dirname(globalFile), {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        github: {
          url: 'https://api.githubcopilot.com/mcp/',
          headers: {Authorization: 'Bearer ghp_existing'},
        },
      },
    }),
  );

  const auth = new FileAuthStore(path.join(base, 'home', 'auth.json'));
  const service = new McpService({globalFile, auth});
  services.push(service);

  const gh = service.server('github');
  assert.equal(gh?.client, undefined);
  assert.equal(gh?.state, 'idle');
});

test('one Google sign-in covers Gmail, Drive and Calendar, and signing out of one signs out of all', async () => {
  const {auth, service} = setup();
  importSignInFile(auth, SIGN_IN_FILE);
  auth.set(
    localClientAuthKey('google'),
    JSON.stringify({
      tokens: {access_token: 't', token_type: 'Bearer'},
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
    }),
  );

  assert.deepEqual(signedIn(service), {
    gmail: true,
    drive: true,
    calendar: true,
    slack: false,
    github: false,
  });

  await service.handle({type: 'mcp.signOut', name: 'drive'});
  assert.deepEqual(signedIn(service), {
    gmail: false,
    drive: false,
    calendar: false,
    slack: false,
    github: false,
  });
});

test('a sign-in file with a new client drops the sign-in made with the old one', () => {
  const {auth} = setup();
  importSignInFile(auth, SIGN_IN_FILE);
  auth.set(
    localClientAuthKey('google'),
    JSON.stringify({tokens: {access_token: 't'}}),
  );

  auth.set(
    localClientAuthKey('slack'),
    JSON.stringify({tokens: {access_token: 's'}}),
  );

  // The same Slack client again keeps its sign-in.
  importSignInFile(
    auth,
    JSON.stringify({
      google: {client_id: 'new-id', client_secret: 'x'},
      slack: {client_id: 's-id', client_secret: 's-secret'},
    }),
  );

  assert.equal(auth.get(localClientAuthKey('google')), undefined);
  assert.ok(auth.get(localClientAuthKey('slack')));
});

test('desktop loopback CIMD is independent of n8n-loop-*.run.app by default and honors an explicit clientMetadataUrl', () => {
  const {auth} = setup();

  // Default desktop loopback sign-in never depends on n8n-loop-*.run.app.
  assert.equal(
    new OAuthProvider(auth, 'server', 'http://127.0.0.1:33418/oauth/callback')
      .clientMetadataUrl,
    undefined,
  );

  assert.equal(
    new OAuthProvider(auth, 'server', 'http://127.0.0.1:48123/oauth/callback')
      .clientMetadataUrl,
    undefined,
  );

  // An explicit custom HTTPS client metadata URL covers its own callback and desktop loopback ports, not arbitrary redirects.
  const customOrigin = 'https://boxy.example';
  const customId = `${customOrigin}/oauth/mcp/client-metadata.json`;
  const clientId = (redirect: string) =>
    new OAuthProvider(
      auth,
      'server',
      redirect,
      undefined,
      undefined,
      undefined,
      customId,
    ).clientMetadataUrl;

  assert.equal(clientId(`${customOrigin}/oauth/mcp/callback`), customId);
  assert.equal(clientId('http://127.0.0.1:33418/oauth/callback'), customId);
  assert.equal(clientId('http://127.0.0.1:48123/oauth/callback'), customId);
  assert.equal(clientId('http://127.0.0.1:33418/other'), undefined);
  assert.equal(clientId('https://other.example/oauth/mcp/callback'), undefined);
});

test('the SDK keeps saved and preset clients when the server advertises CIMD', async t => {
  const {auth} = setup();
  const server = await startOAuthServer({cimdOnly: true});
  t.after(() => server.close());
  const redirect = 'http://127.0.0.1:33418/oauth/callback';
  const ids: (string | null)[] = [];
  const open = (url: URL) => ids.push(url.searchParams.get('client_id'));
  const saved = new OAuthProvider(auth, server.url, redirect, open);
  saved.saveClientInformation({client_id: 'registered'});
  const preset = new OAuthProvider(auth, server.url, redirect, open, {
    client: {client_id: 'preset'},
  });

  await authorize(saved, {serverUrl: server.url});
  await authorize(preset, {serverUrl: server.url});
  assert.deepEqual(ids, ['registered', 'preset']);
  assert.equal(saved.clientInformation()?.client_id, 'registered');
});

test("an imported client isn't registered, and the Google sign-in asks for every service and a refresh token", () => {
  const {auth} = setup();
  importSignInFile(auth, SIGN_IN_FILE);
  const preset = presetClient(auth, 'google');
  assert.ok(preset);
  let opened: URL | undefined;
  const provider = new OAuthProvider(
    auth,
    clientAuthKey('google'),
    'http://127.0.0.1:33418/oauth/callback',
    url => {
      opened = url;
    },
    preset,
  );

  assert.equal(
    provider.clientInformation()?.client_id,
    'g-id.apps.googleusercontent.com',
  );

  provider.saveClientInformation({client_id: 'registered'});
  assert.equal(
    provider.clientInformation()?.client_id,
    'g-id.apps.googleusercontent.com',
  );

  provider.redirectToAuthorization(
    new URL(
      'https://accounts.google.com/o/oauth2/v2/auth?scope=https://mail.google.com/',
    ),
  );

  const scopes = opened?.searchParams.get('scope')?.split(' ') ?? [];
  // Exact, so a broader scope can't slip in: Google reviews every one of these.
  assert.deepEqual(scopes, [
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.settings.basic',
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  ]);

  assert.equal(opened?.searchParams.get('access_type'), 'offline');

  // A rejected client keeps its tokens: a new registration can't fix it.
  provider.saveTokens({access_token: 't', token_type: 'Bearer'});
  provider.invalidateCredentials('client');
  assert.equal(provider.tokens()?.access_token, 't');

  // Slack's servers ask for their own scopes.
  assert.deepEqual(presetClient(auth, 'slack'), {
    client: {client_id: 's-id', client_secret: 's-secret'},
  });

  // GitHub's token endpoint expects credentials in the POST body.
  const ghPreset = presetClient(auth, 'github');
  assert.deepEqual(ghPreset, {
    client: {client_id: 'gh-id', client_secret: 'gh-secret'},
    tokenEndpointAuthMethod: 'client_secret_post',
  });

  const ghProvider = new OAuthProvider(
    auth,
    clientAuthKey('github'),
    'http://127.0.0.1:33418/oauth/callback',
    undefined,
    ghPreset,
  );

  assert.deepEqual(ghProvider.clientInformation(), {
    client_id: 'gh-id',
    client_secret: 'gh-secret',
    redirect_uris: ['http://127.0.0.1:33418/oauth/callback'],
    token_endpoint_auth_method: 'client_secret_post',
  });
});

test('Google tokens are asked for without a resource, so they work for every Google server', async () => {
  const {auth} = setup();
  importSignInFile(auth, SIGN_IN_FILE);
  const google = new OAuthProvider(
    auth,
    'k',
    'r',
    undefined,
    presetClient(auth, 'google'),
  );

  const plain = new OAuthProvider(auth, 'k2', 'r');
  assert.equal(
    await google.validateResourceURL?.(
      new URL('https://gmailmcp.googleapis.com/mcp/v1'),
    ),
    undefined,
  );

  assert.equal(plain.validateResourceURL, undefined);
});

test('a refusal is told by its status and reason, not by the tool list Google sends with it', () => {
  const res = (status: number, statusText: string, auth?: string) => ({
    status,
    statusText,
    headers: new Headers(auth ? {'www-authenticate': auth} : {}),
  });

  const toolList = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {tools: [{name: 'create_draft'}]},
  });

  assert.equal(
    describeRefusal(res(403, 'Forbidden'), toolList),
    'HTTP 403 Forbidden: the server refused the request without saying why',
  );

  assert.equal(
    describeRefusal(
      res(
        403,
        'Forbidden',
        'Bearer error="insufficient_scope", error_description="Gmail MCP API is disabled"',
      ),
      toolList,
    ),
    'HTTP 403 Forbidden: Gmail MCP API is disabled',
  );

  assert.equal(
    describeRefusal(
      res(400, ''),
      JSON.stringify({
        error: {code: -32600, message: 'Unsupported protocol version'},
      }),
    ),
    'HTTP 400: Unsupported protocol version',
  );
});

test('built-in clients work via the OAuth broker without a sign-in file, and a local sign-in file overrides them', () => {
  const {auth, service} = setup({
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  assert.deepEqual(service.view().clients, [
    'google',
    'slack',
    'github',
    'hubspot',
    'asana',
  ]);

  const gh = presetClient(auth, 'github', 'https://broker.example/oauth/mcp');
  assert.equal(gh?.client.client_id, BUILTIN_CLIENTS.github.client_id);
  assert.equal('client_secret' in (gh?.client ?? {}), false);
  assert.deepEqual(gh?.tokenProxy, {
    targetUrl: 'https://github.com/login/oauth/access_token',
    proxyUrl: 'https://broker.example/oauth/mcp/github/token',
  });

  // Importing a local sign-in file overrides the broker for that client.
  importSignInFile(auth, SIGN_IN_FILE);
  const ghLocal = presetClient(
    auth,
    'github',
    'https://broker.example/oauth/mcp',
  );

  assert.equal(ghLocal?.client.client_id, 'gh-id');
  assert.equal(ghLocal?.tokenProxy, undefined);
  assert.equal(ghLocal?.tokenEndpointAuthMethod, 'client_secret_post');

  // Disabling the broker via env returns undefined.
  assert.equal(oauthBrokerUrl({N8N_LOOP_OAUTH_BROKER_URL: 'off'}), undefined);
  assert.equal(oauthBrokerUrl({N8N_LOOP_OAUTH_BROKER_URL: ''}), undefined);
  assert.equal(
    oauthBrokerUrl({N8N_LOOP_OAUTH_BROKER_URL: 'https://x.test/oauth/mcp/'}),
    'https://x.test/oauth/mcp',
  );
});

test('HubSpot and Asana sign in with n8n clients through the broker, and their catalog entries say so', () => {
  const {auth} = setup();
  const broker = 'https://broker.example/oauth/mcp';

  for (const id of ['hubspot', 'asana'] as const) {
    const entry = CURATED.find(e => e.id === id);
    assert.equal(entry?.client, id);
    assert.equal(signInClientFor(entry?.config.url ?? ''), id);

    assert.deepEqual(presetClient(auth, id, broker), {
      client: {client_id: BUILTIN_CLIENTS[id].client_id},
      tokenProxy: {
        targetUrl: BUILTIN_CLIENTS[id].tokenUrl,
        proxyUrl: `${broker}/${id}/token`,
      },
    });
  }
});

test('tokenProxyFetch only rewrites POST requests to the provider token URL', async () => {
  const seen: Array<{url: string; method: string}> = [];

  const stubFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const method =
      init?.method ?? (input instanceof Request ? input.method : 'GET');

    seen.push({url, method});

    return new Response(JSON.stringify({ok: true}), {status: 200});
  };

  const wrapped = tokenProxyFetch(
    {
      targetUrl: 'https://github.com/login/oauth/access_token',
      proxyUrl: 'https://broker.example/oauth/mcp/github/token',
    },
    stubFetch,
  );

  await wrapped('https://github.com/login/oauth/access_token', {
    method: 'POST',
    body: 'grant_type=authorization_code',
  });

  await wrapped('https://github.com/login/oauth/access_token', {
    method: 'GET',
  });

  await wrapped('https://api.githubcopilot.com/mcp/', {
    method: 'POST',
    body: '{}',
  });

  assert.deepEqual(seen, [
    {url: 'https://broker.example/oauth/mcp/github/token', method: 'POST'},
    {url: 'https://github.com/login/oauth/access_token', method: 'GET'},
    {url: 'https://api.githubcopilot.com/mcp/', method: 'POST'},
  ]);
});

test('oauthBrokerUrl respects an explicit empty N8N_WERK_OAUTH_BROKER_URL over legacy env', () => {
  assert.equal(
    oauthBrokerUrl({
      N8N_WERK_OAUTH_BROKER_URL: '',
      N8N_LOOP_OAUTH_BROKER_URL: 'https://legacy.example/oauth/mcp',
    }),
    undefined,
  );
});

test('OAuthProvider exposes CIMD clientMetadataUrl on both Werk and Loop cloud origins', () => {
  const {auth} = setup();
  const werkCustom = new OAuthProvider(
    auth,
    'https://mcp.example/v1',
    'https://n8n-werk.app/oauth/mcp/callback',
  );

  assert.equal(
    werkCustom.clientMetadataUrl,
    'https://n8n-werk.app/oauth/mcp/client-metadata.json',
  );

  const werkRun = new OAuthProvider(
    auth,
    'https://mcp.example/v1',
    'https://n8n-werk-804240560056.europe-west1.run.app/oauth/mcp/callback',
  );

  assert.equal(
    werkRun.clientMetadataUrl,
    'https://n8n-werk-804240560056.europe-west1.run.app/oauth/mcp/client-metadata.json',
  );
});

test('signing out of GitHub revokes the access at GitHub too, and says so when it could not', async t => {
  const {auth, service} = setup({
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  const signIn = () =>
    auth.set(
      clientAuthKey('github'),
      JSON.stringify({
        tokens: {access_token: 'a', refresh_token: 'r', token_type: 'bearer'},
        redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
      }),
    );

  let status = 204;
  const seen: {url: string; body: string}[] = [];

  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({url: String(input), body: String(init?.body)});

      return new Response(null, {status});
    },
  );

  signIn();
  assert.equal(service.signInClientOf('github'), 'github');
  assert.equal(service.signInClientOf('missing'), undefined);
  await service.handle({type: 'mcp.signOut', name: 'github'});
  assert.deepEqual(seen, [
    {
      url: 'https://broker.example/oauth/mcp/github/revoke',
      body: 'access_token=a&refresh_token=r',
    },
  ]);

  assert.equal(signedIn(service).github, false);

  status = 502;
  signIn();
  await assert.rejects(
    service.handle({type: 'mcp.signOut', name: 'github'}),
    /couldn't be revoked/,
  );

  assert.equal(signedIn(service).github, false);
});

test('signing out of Google revokes the access at Google too, and says so when it could not', async t => {
  const {auth, service} = setup({
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  const signIn = () =>
    auth.set(
      clientAuthKey('google'),
      JSON.stringify({
        tokens: {access_token: 'a', refresh_token: 'r', token_type: 'bearer'},
        redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
      }),
    );

  let reply = () => new Response('{}');
  const seen: {url: string; body: string}[] = [];

  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({url: String(input), body: String(init?.body)});

      return reply();
    },
  );

  signIn();
  await service.handle({type: 'mcp.signOut', name: 'gmail'});
  assert.deepEqual(seen, [
    {url: 'https://oauth2.googleapis.com/revoke', body: 'token=r'},
  ]);

  // One sign-in covers every Google server.
  assert.equal(signedIn(service).gmail, false);
  assert.equal(signedIn(service).drive, false);

  // Access that's already gone needs no revoking.
  reply = () => Response.json({error: 'invalid_token'}, {status: 400});
  signIn();
  await service.handle({type: 'mcp.signOut', name: 'gmail'});

  reply = () => new Response(null, {status: 503});
  signIn();
  await assert.rejects(
    service.handle({type: 'mcp.signOut', name: 'gmail'}),
    /couldn't be revoked/,
  );

  assert.equal(signedIn(service).gmail, false);
});

test('mcp.setClient saves, updates, and removes individual local OAuth clients without exposing secrets', async () => {
  const {auth, service} = setup({oauthBrokerUrl: null});
  assert.deepEqual(service.view().localClients, []);

  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'my-google-id.apps.googleusercontent.com',
    clientSecret: 'my-google-secret',
  });

  assert.deepEqual(service.view().localClients, [
    {
      client: 'google',
      clientId: 'my-google-id.apps.googleusercontent.com',
      hasSecret: true,
    },
  ]);

  assert.deepEqual(service.view().clients, ['google']);

  // Updating the same client_id without clientSecret preserves the saved secret.
  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'my-google-id.apps.googleusercontent.com',
  });

  assert.equal(
    presetClient(auth, 'google', null)?.client.client_secret,
    'my-google-secret',
  );

  // Changing client_id drops old sign-in tokens.
  auth.set(
    localClientAuthKey('google'),
    JSON.stringify({tokens: {access_token: 'old-token'}}),
  );

  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'new-google-id.apps.googleusercontent.com',
    clientSecret: 'new-secret',
  });

  assert.equal(auth.get(localClientAuthKey('google')), undefined);

  // Removing a local client clears both the client and its tokens.
  auth.set(
    localClientAuthKey('google'),
    JSON.stringify({tokens: {access_token: 't2'}}),
  );

  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: null,
  });

  assert.deepEqual(service.view().localClients, []);
  assert.equal(auth.get(localClientAuthKey('google')), undefined);
});

test('own-client secrets and grants stay in localAuth (never synced auth) and cloud-only hosts reject local mutations', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-local-auth-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  mkdirSync(path.dirname(globalFile), {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        gmail: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
      },
    }),
  );

  const syncedAuth = new FileAuthStore(path.join(base, 'synced-auth.json'));
  const localAuth = new FileAuthStore(path.join(base, 'local-auth.json'));
  const service = new McpService({
    globalFile,
    auth: syncedAuth,
    localAuth,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  services.push(service);

  // Seed an existing broker grant under syncedAuth.
  syncedAuth.set(
    clientAuthKey('google'),
    JSON.stringify({
      tokens: {access_token: 'broker-tok', token_type: 'Bearer'},
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
    }),
  );

  assert.equal(service.server('gmail')?.signedIn, true);

  // Adding a first own client switches desktop to localAuth without deleting the synced broker grant.
  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'own-google-id',
    clientSecret: 'own-google-secret',
  });

  assert.ok(syncedAuth.get(clientAuthKey('google')));
  assert.equal(syncedAuth.get('client:google'), undefined);
  assert.ok(localAuth.get('client:google'));
  assert.equal(service.server('gmail')?.signedIn, false);

  // Cloud-only hosts cannot configure local OAuth clients and never read localAuth presets.
  const cloudService = new McpService({
    globalFile,
    auth: syncedAuth,
    localAuth,
    allowLocal: false,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  services.push(cloudService);
  assert.equal(cloudService.view().canConfigureLocalClients, false);
  assert.deepEqual(cloudService.view().localClients, []);
  assert.equal(cloudService.server('gmail')?.signedIn, true);

  await assert.rejects(
    cloudService.handle({
      type: 'mcp.setClient',
      client: 'google',
      clientId: 'x',
    }),
    /desktop hosts/,
  );

  await assert.rejects(
    cloudService.handle({
      type: 'mcp.importClients',
      file: SIGN_IN_FILE,
    }),
    /desktop hosts/,
  );

  await assert.rejects(
    cloudService.handle({
      type: 'mcp.setClientMetadataUrl',
      url: 'https://boxy.example/oauth/mcp/client-metadata.json',
    }),
    /desktop hosts/,
  );
});

test('mcp.setClientMetadataUrl rejects root URLs, tracks metadata source, and preserves cloud CIMD callbacks', async () => {
  const {auth, service} = setup({oauthBrokerUrl: null});
  assert.equal(service.view().clientMetadataUrl, null);
  assert.equal(service.view().clientMetadataSource, 'none');

  await assert.rejects(
    service.handle({
      type: 'mcp.setClientMetadataUrl',
      url: 'http://insecure.example/client-metadata.json',
    }),
    /https:\/\//,
  );

  await assert.rejects(
    service.handle({
      type: 'mcp.setClientMetadataUrl',
      url: 'https://boxy.example/',
    }),
    /document path/,
  );

  const customUrl = 'https://boxy.example/oauth/mcp/client-metadata.json';
  await service.handle({
    type: 'mcp.setClientMetadataUrl',
    url: customUrl,
  });

  assert.equal(service.view().clientMetadataUrl, customUrl);
  assert.equal(service.view().clientMetadataSource, 'saved');

  await service.handle({
    type: 'mcp.setClientMetadataUrl',
    url: null,
  });

  assert.equal(service.view().clientMetadataUrl, null);
  assert.equal(service.view().clientMetadataSource, 'none');

  // Even when desktop loopback override is null, known cloud callbacks keep their cloud CIMD URL.
  const cloudProvider = new OAuthProvider(
    auth,
    'https://mcp.example/v1',
    'https://n8n-werk.app/oauth/mcp/callback',
    undefined,
    undefined,
    undefined,
    null,
  );

  assert.equal(
    cloudProvider.clientMetadataUrl,
    'https://n8n-werk.app/oauth/mcp/client-metadata.json',
  );

  // Env and custom broker derivation ignore legacy n8n-loop-*.run.app hosts.
  assert.equal(
    oauthClientMetadataUrl(
      {},
      'https://n8n-loop-804240560056.europe-west1.run.app/oauth/mcp',
    ),
    undefined,
  );

  assert.equal(
    oauthClientMetadataUrl({}, 'https://my-boxy.example/oauth/mcp'),
    'https://my-boxy.example/oauth/mcp/client-metadata.json',
  );

  assert.equal(
    oauthClientMetadataUrl({
      BOXY_OAUTH_CLIENT_METADATA_URL: customUrl,
    }),
    customUrl,
  );

  assert.equal(
    oauthBrokerUrl({
      BOXY_OAUTH_BROKER_URL: 'https://my-boxy.example/oauth/mcp/',
    }),
    'https://my-boxy.example/oauth/mcp',
  );
});

test('legacy imported client migrates to localAuth, neutralizes ambiguous synced grants, and failing localAuth does not block startup', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-legacy-migrate-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  mkdirSync(path.dirname(globalFile), {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        gmail: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
      },
    }),
  );

  const syncedAuth = new FileAuthStore(path.join(base, 'synced.json'));
  const localAuth = new FileAuthStore(path.join(base, 'local.json'));

  // Simulate pre-upgrade auth.json with both a legacy imported client and an ambiguous signin grant.
  syncedAuth.set(
    'client:google',
    JSON.stringify({client_id: 'legacy-own-id', client_secret: 'legacy-sec'}),
  );

  syncedAuth.set(
    clientAuthKey('google'),
    JSON.stringify({
      tokens: {access_token: 'ambiguous-tok', token_type: 'Bearer'},
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
    }),
  );

  // Before desktop migration, a cloud host (allowLocal=false) seeing legacy client:google + untagged signin:google
  // must NOT accept the untagged ambiguous grant as a broker grant.
  const cloudWithAmbiguousLegacy = new McpService({
    globalFile,
    auth: syncedAuth,
    localAuth,
    allowLocal: false,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  services.push(cloudWithAmbiguousLegacy);
  assert.equal(cloudWithAmbiguousLegacy.server('gmail')?.signedIn, false);

  const service = new McpService({
    globalFile,
    auth: syncedAuth,
    localAuth,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  services.push(service);

  // Desktop migration resolves ownership once: copies client:google to localAuth, replaces any
  // non-builtin signin:google with `{legacyAmbiguous: true}`, and removes client:google from syncedAuth.
  assert.equal(syncedAuth.get('client:google'), undefined);
  assert.equal(
    JSON.parse(syncedAuth.get(clientAuthKey('google')) ?? '{}').legacyAmbiguous,
    true,
  );

  assert.deepEqual(service.view().localClients, [
    {client: 'google', clientId: 'legacy-own-id', hasSecret: true},
  ]);

  assert.equal(service.server('gmail')?.signedIn, false);

  // Removing the local client on desktop still refuses the neutralized grant in syncedAuth.
  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: null,
  });

  assert.equal(service.server('gmail')?.signedIn, false);

  // With the broker off (null), use a separate token-bearing un-migrated legacy fixture so both status
  // and sign-out revocation genuinely exercise the broker-off ownership guard (not a tokenless marker).
  const tokenBearingLegacyAuth = new FileAuthStore(
    path.join(base, 'broker-off-synced.json'),
  );

  tokenBearingLegacyAuth.set(
    clientAuthKey('google'),
    JSON.stringify({
      tokens: {access_token: 'unowned-legacy-tok', token_type: 'Bearer'},
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
    }),
  );

  const brokerOffService = new McpService({
    globalFile,
    auth: tokenBearingLegacyAuth,
    localAuth: new FileAuthStore(path.join(base, 'broker-off-local.json')),
    oauthBrokerUrl: null,
  });

  services.push(brokerOffService);
  await brokerOffService.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: null,
  });

  assert.equal(
    brokerOffService.server('gmail')?.signedIn,
    false,
    'broker-off service must reject legacy grant when no active client is configured',
  );

  // Signing out on a broker-off service with an unowned legacy grant must NOT send it to Google revocation.
  const origFetch = globalThis.fetch;
  let revokeCalls = 0;

  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('oauth2.googleapis.com/revoke')) {
      revokeCalls += 1;

      return new Response(null, {status: 200});
    }

    return origFetch(input, init);
  }) as typeof fetch;

  try {
    await brokerOffService.handle({type: 'mcp.signOut', name: 'gmail'});
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(
    revokeCalls,
    0,
    'broker-off signOut must not revoke an unowned legacy grant',
  );

  // Malformed JSON import throws before touching existing local clients or aborting active sign-ins
  // (using a local callback fixture bounded by 5s safety timers on both entry and release).
  let callbackEntered!: () => void;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;
  const enteredReady = new Promise<void>((resolve, reject) => {
    callbackEntered = () => {
      clearTimeout(enterTimer);
      resolve();
    };

    enterTimer = setTimeout(
      () => reject(new Error('held callback reserve was never entered')),
      5_000,
    );
  });

  let releaseReserve!: () => void;
  let reserveTimer: ReturnType<typeof setTimeout> | undefined;
  const reserveGate = new Promise<void>((resolve, reject) => {
    releaseReserve = () => {
      clearTimeout(reserveTimer);
      resolve();
    };

    reserveTimer = setTimeout(
      () => reject(new Error('held callback reserve timed out')),
      5_000,
    );
  });

  const heldCallback = {
    reserve: async () => {
      callbackEntered();
      await reserveGate;

      return {
        redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
        release: () => {},
      };
    },
    wait: async () => {
      throw new Error('Sign-in cancelled.');
    },
    close: () => {},
  };

  const heldService = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'held-synced.json')),
    localAuth: new FileAuthStore(path.join(base, 'held-local.json')),
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
    oauthCallback: heldCallback,
  });

  services.push(heldService);
  await heldService.handle({
    type: 'mcp.setClient',
    client: 'slack',
    clientId: 'slack-own-id',
  });

  const pendingSignIn = heldService.signIn('gmail');

  try {
    await enteredReady;
    assert.equal(heldService.server('gmail')?.state, 'authorizing');

    await assert.rejects(
      heldService.handle({type: 'mcp.importClients', file: '{not valid json'}),
      /isn't JSON/,
    );

    assert.equal(
      heldService.server('gmail')?.state,
      'authorizing',
      'invalid JSON import must not abort active sign-ins',
    );
  } finally {
    await heldService.handle({type: 'mcp.cancelSignIn', name: 'gmail'});
    releaseReserve();
    await pendingSignIn.catch(() => {});
  }

  assert.deepEqual(heldService.view().localClients, [
    {client: 'slack', clientId: 'slack-own-id', hasSecret: false},
  ]);

  // An unreadable/unwritable localAuth during startup migration surfaces a problem without crashing host startup.
  const brokenLocal = {
    get: () => {
      throw new Error('EACCES: permission denied');
    },
    set: () => {
      throw new Error('EACCES: permission denied');
    },
  };

  const unmigratedForBroken = new FileAuthStore(
    path.join(base, 'unmigrated-broken.json'),
  );

  unmigratedForBroken.set(
    'client:google',
    JSON.stringify({client_id: 'legacy-own-id', client_secret: 'legacy-sec'}),
  );

  const resilient = new McpService({
    globalFile,
    auth: unmigratedForBroken,
    localAuth: brokenLocal,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  services.push(resilient);
  assert.ok(
    resilient
      .view()
      .problems.some(p =>
        /Could not migrate legacy OAuth clients/.test(p.error),
      ),
  );
});

test('preset grants are intrinsically bound to client_id, refresh slots retire whole across generations, and stale 401 retries are blocked', async () => {
  const {auth} = setup();
  let stale = false;
  const key = localClientAuthKey('google');

  const p1 = new OAuthProvider(
    auth,
    key,
    'http://127.0.0.1:33418/oauth/callback',
    undefined,
    {client: {client_id: 'own-id-1', client_secret: 'own-sec-1'}},
    undefined,
    null,
    () => stale,
  );

  p1.saveTokens({
    access_token: 'tok-1',
    refresh_token: 'ref-1',
    token_type: 'Bearer',
  });

  // A provider configured with a different client_id cannot read a grant minted by own-id-1 even if the key wasn't deleted.
  const otherClientProvider = new OAuthProvider(
    auth,
    key,
    'http://127.0.0.1:33418/oauth/callback',
    undefined,
    {client: {client_id: 'own-id-2', client_secret: 'own-sec-2'}},
    undefined,
    null,
  );

  assert.equal(otherClientProvider.tokens(), undefined);

  const p2 = new OAuthProvider(
    auth,
    key,
    'http://127.0.0.1:33418/oauth/callback',
    undefined,
    {client: {client_id: 'own-id-1', client_secret: 'own-sec-1'}},
    undefined,
    null,
    () => stale,
  );

  let refreshCalls = 0;
  let releaseRefresh!: () => void;
  const gate = new Promise<void>(r => {
    releaseRefresh = r;
  });

  const baseFetch: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes('/token')) {
      refreshCalls += 1;
      const callNum = refreshCalls;
      if (callNum === 1) await gate;

      return Response.json({
        access_token: `tok-${callNum + 1}`,
        refresh_token: `ref-${callNum + 1}`,
        token_type: 'Bearer',
      });
    }

    const authHeader = new Headers(init?.headers).get('authorization');
    if (authHeader === 'Bearer tok-1') return new Response(null, {status: 401});

    return Response.json({ok: true, auth: authHeader});
  };

  const f1 = singleFlightRefreshFetch(p1, baseFetch);
  const f2 = singleFlightRefreshFetch(p2, baseFetch);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: 'ref-1',
  });

  const pending1 = f1('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body,
  });

  const pending2 = f2('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body,
  });

  // Start a 401 request BEFORE marking stale so it enters the post-await retry path while pending1 is in flight.
  const pending401 = f2('https://gmailmcp.googleapis.com/mcp/v1', {
    headers: {Authorization: 'Bearer tok-1'},
  });

  // Yield a microtask so pending401 receives the 401 and suspends waiting on the in-flight refresh.
  await Promise.resolve();
  await Promise.resolve();

  // Retiring the slot deletes the entire slot so a new generation's provider cannot inherit pending1.
  clearRefreshCache(auth, key);
  const newGenRes = await singleFlightRefreshFetch(
    otherClientProvider,
    baseFetch,
  )('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'ref-new',
    }),
  });

  assert.equal(
    ((await newGenRes.json()) as {access_token?: string}).access_token,
    'tok-3',
  );

  // Mark provider stale BEFORE releasing pending1: pending401 must NOT retry with tok-2 after awaiting.
  stale = true;
  releaseRefresh();

  const [r1, , stale401AfterAwait] = await Promise.all([
    pending1,
    pending2.catch(() => null),
    pending401,
  ]);

  assert.equal(r1.status, 200);
  assert.equal(
    stale401AfterAwait.status,
    401,
    '401 handler that awaited a refresh must not retry once provider becomes stale',
  );

  assert.equal(refreshCalls, 2);

  // Once marked stale, reads return undefined, writes are ignored, refreshes reject, and 401 does NOT retry.
  assert.equal(p1.tokens(), undefined);
  p1.saveTokens({access_token: 'stale-write', token_type: 'Bearer'});
  assert.equal(JSON.parse(auth.get(key) ?? '{}').tokens?.access_token, 'tok-1');

  await assert.rejects(
    f1('https://oauth2.googleapis.com/token', {method: 'POST', body}),
    /OAuth client configuration changed/,
  );

  const stale401 = await f1('https://gmailmcp.googleapis.com/mcp/v1', {
    headers: {Authorization: 'Bearer tok-1'},
  });

  assert.equal(stale401.status, 401);
});

test('McpService.setClient retires active provider generations, clears refresh slots, and blocks post-await 401 retries', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-service-retire-'));
  const globalFile = path.join(base, 'home', 'mcp.json');
  mkdirSync(path.dirname(globalFile), {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        gmail: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
      },
    }),
  );

  const localAuth = new FileAuthStore(path.join(base, 'local.json'));
  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'synced.json')),
    localAuth,
    oauthBrokerUrl: null,
  });

  services.push(service);

  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'svc-own-1',
    clientSecret: 'svc-sec-1',
  });

  localAuth.set(
    localClientAuthKey('google'),
    JSON.stringify({
      presetClientId: 'svc-own-1',
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
      tokens: {
        access_token: 'svc-tok-1',
        refresh_token: 'svc-ref-1',
        token_type: 'Bearer',
      },
    }),
  );

  // Obtain real service-wired providers so retirement flows through McpService.handle('mcp.setClient').
  const getProvider = () =>
    (
      service as unknown as {
        authProviderFor(launch: {
          config: {url: string};
        }): OAuthProvider | undefined;
      }
    ).authProviderFor({
      config: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
    });

  const p1 = getProvider();
  const p2 = getProvider();
  assert.ok(p1 && p2);

  let refreshCalls = 0;
  let releaseRefresh!: () => void;
  let gateTimer: ReturnType<typeof setTimeout> | undefined;
  const gate = new Promise<void>((resolve, reject) => {
    releaseRefresh = () => {
      clearTimeout(gateTimer);
      resolve();
    };

    gateTimer = setTimeout(
      () => reject(new Error('refresh gate timed out')),
      5_000,
    );
  });

  const baseFetch: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes('/token')) {
      refreshCalls += 1;
      const n = refreshCalls;
      if (n === 1) await gate;

      return Response.json({
        access_token: `svc-tok-${n + 1}`,
        refresh_token: `svc-ref-${n + 1}`,
        token_type: 'Bearer',
      });
    }

    const authHeader = new Headers(init?.headers).get('authorization');
    if (authHeader === 'Bearer svc-tok-1')
      return new Response(null, {status: 401});

    return Response.json({ok: true, auth: authHeader});
  };

  const f1 = singleFlightRefreshFetch(p1, baseFetch);
  const f2 = singleFlightRefreshFetch(p2, baseFetch);
  const refreshBody = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: 'svc-ref-1',
  });

  const pendingRefresh = f1('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: refreshBody,
  });

  const pending401 = f2('https://gmailmcp.googleapis.com/mcp/v1', {
    headers: {Authorization: 'Bearer svc-tok-1'},
  });

  await Promise.resolve();
  await Promise.resolve();

  // Drive replacement through McpService (NOT manual clearRefreshCache / stale flag).
  await service.handle({
    type: 'mcp.setClient',
    client: 'google',
    clientId: 'svc-own-2',
    clientSecret: 'svc-sec-2',
  });

  // Save a token for the replacement client and obtain a fresh provider from McpService while pendingRefresh
  // is still held: because McpService evicted the refresh slot, pNew must NOT wait on pendingRefresh.
  localAuth.set(
    localClientAuthKey('google'),
    JSON.stringify({
      presetClientId: 'svc-own-2',
      redirectUrl: 'http://127.0.0.1:33418/oauth/callback',
      tokens: {
        access_token: 'svc-tok-new-1',
        refresh_token: 'svc-ref-new',
        token_type: 'Bearer',
      },
    }),
  );

  const pNew = getProvider();
  assert.ok(pNew);

  const newGenRes = await singleFlightRefreshFetch(pNew, baseFetch)(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'svc-ref-new',
      }),
    },
  );

  assert.equal(
    ((await newGenRes.json()) as {access_token?: string}).access_token,
    'svc-tok-3',
    'fresh provider after McpService.setClient must use a new refresh slot instead of joining the held old refresh',
  );

  releaseRefresh();

  const [refreshRes, retried401] = await Promise.all([
    pendingRefresh,
    pending401,
  ]);

  assert.equal(refreshRes.status, 200);
  assert.equal(
    retried401.status,
    401,
    'McpService.setClient must retire the provider so post-await 401 does not retry',
  );

  assert.equal(p1.tokens(), undefined);
  assert.equal(refreshCalls, 2);
});
