import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type McpCatalogEntry,
  McpServerConfig,
  mcpSecretRefs,
  n8nMcpSettingsUrl,
} from '@n8n-werk/protocol';

import {
  CURATED,
  curatedIcon,
  McpCatalogSource,
  McpRegistry,
  registryEntry,
  searchCurated,
} from '../src/catalog.ts';
import {expandConfig} from '../src/config.ts';
import type {IconFinder} from '../src/icons.ts';

test('n8n token help opens the instance settings only for usable web URLs', () => {
  assert.equal(
    n8nMcpSettingsUrl(' localhost:5678/ '),
    'http://localhost:5678/settings/mcp',
  );

  assert.equal(
    n8nMcpSettingsUrl('team.app.n8n.cloud'),
    'https://team.app.n8n.cloud/settings/mcp',
  );

  assert.equal(
    n8nMcpSettingsUrl('https://example.org/n8n/mcp-server/http/'),
    'https://example.org/n8n/settings/mcp',
  );

  for (const input of [
    '',
    'not a URL',
    'javascript:alert(1)',
    'https://user:pass@example.org',
    'https://example.org/?q=x',
  ]) {
    assert.equal(n8nMcpSettingsUrl(input), undefined);
  }
});

test('n8n defaults only bare loopback instance URLs to HTTP', () => {
  const entry = new McpCatalogSource().entry('n8n');
  assert.ok(entry?.tokenAuth);
  assert.equal(entry.auth, 'oauth');
  assert.deepEqual(
    entry.secrets.map(s => s.name),
    ['N8N_INSTANCE_URL'],
  );

  for (const [input, base] of [
    ['localhost:5678', 'http://localhost:5678'],
    ['localhost:5678/mcp-server/http', 'http://localhost:5678'],
    ['demo.app.n8n.cloud', 'https://demo.app.n8n.cloud'],
    [
      'https://demo.app.n8n.cloud/mcp-server/http/',
      'https://demo.app.n8n.cloud',
    ],
    ['https://example.org/n8n/mcp-server/http', 'https://example.org/n8n'],
    ['127.0.0.1:5678/', 'http://127.0.0.1:5678'],
    ['[::1]:5678/n8n/', 'http://[::1]:5678/n8n'],
    ['https://localhost:5678', 'https://localhost:5678'],
    ['https://example.org/', 'https://example.org'],
    ['localhost.example.org:5678', 'localhost.example.org:5678'],
    ['localhost:5678@other.example', 'localhost:5678@other.example'],
  ] as const) {
    const {config: expanded} = expandConfig(entry.config, name =>
      name === 'N8N_INSTANCE_URL' ? input : 'token',
    );

    assert.equal(expanded.url, `${base}/mcp-server/http`);
    assert.equal(expanded.headers, undefined);
    const manual = expandConfig(entry.tokenAuth.config, name =>
      name === 'N8N_INSTANCE_URL' ? input : 'token',
    );

    assert.equal(manual.config.url, expanded.url);
    assert.equal(manual.config.headers?.Authorization, 'Bearer token');
  }
});

test('every curated entry is a valid catalog entry whose secrets are the ones its config uses', () => {
  const source = new McpCatalogSource();

  for (const c of CURATED) {
    const entry = source.entry(c.id)!;
    assert.equal(McpServerConfig.safeParse(entry.config).success, true, c.id);
    assert.deepEqual(
      entry.secrets.map(s => s.name),
      mcpSecretRefs(entry.config),
      c.id,
    );

    assert.equal(entry.source, 'curated');
    assert.equal(
      entry.auth === 'secret',
      entry.secrets.some(s => s.kind !== 'url'),
      c.id,
    );

    // Signing in happens without headers; the button appears when the server answers 401.
    if (entry.auth === 'oauth')
      assert.ok(entry.config.url && !entry.config.headers, c.id);
    assert.ok(entry.homepage?.startsWith('https://'), c.id);
  }

  assert.equal(new Set(CURATED.map(c => c.id)).size, CURATED.length);
  assert.equal(new Set(CURATED.map(c => c.server)).size, CURATED.length);
});

test('curated search ranks names over tags over descriptions, and needs every word', () => {
  assert.equal(searchCurated('github')[0]?.id, 'github');
  assert.equal(searchCurated('jira')[0]?.id, 'atlassian');
  assert.deepEqual(
    searchCurated('postgres').map(e => e.id),
    ['supabase', 'neon', 'prisma', 'planetscale', 'render'],
  );

  assert.deepEqual(
    searchCurated('browser')
      .map(e => e.id)
      .sort(),
    ['browserbase', 'chrome-devtools', 'playwright'],
  );

  assert.deepEqual(searchCurated('browser chrome')[0]?.id, 'chrome-devtools');
  assert.deepEqual(searchCurated('no such thing'), []);
  assert.equal(searchCurated('').length, CURATED.length);
});

test('URL host placeholders trim trailing slashes when expanded', () => {
  const entry = CURATED.find(e => e.id === 'langfuse');
  assert.ok(entry);
  const {config} = expandConfig(entry.config, name =>
    name === 'LANGFUSE_HOST' ? ' https://us.cloud.langfuse.com/ ' : 'sk-lf-123',
  );

  assert.equal(config.url, 'https://us.cloud.langfuse.com/api/public/mcp');
  assert.equal(config.headers?.Authorization, 'Bearer sk-lf-123');
});

test('Browserbase API key is URL-encoded while custom query placeholders stay raw', () => {
  const entry = CURATED.find(e => e.id === 'browserbase');
  assert.ok(entry);
  const {config} = expandConfig(entry.config, () => 'bb_live_a+b&c=1');
  assert.equal(
    config.url,
    'https://mcp.browserbase.com/mcp?browserbaseApiKey=bb_live_a%2Bb%26c%3D1',
  );

  const custom = expandConfig(
    {url: 'https://example.com/mcp?${SIGNED_QUERY}'},
    () => 'token=abc&signature=xyz',
  );

  assert.equal(
    custom.config.url,
    'https://example.com/mcp?token=abc&signature=xyz',
  );
});

const item = (server: object, status = 'active') => ({
  server: {$schema: 'x', version: '1.0.0', ...server},
  _meta: {'io.modelcontextprotocol.registry/official': {status}},
});

test("registry servers map to configs with ${NAME} secrets for what's required", () => {
  const remote = registryEntry(
    item({
      name: 'com.acme/weather',
      title: 'Acme Weather',
      description: 'Forecasts.\nMore lines.',
      websiteUrl: 'https://acme.com',
      remotes: [
        {type: 'sse', url: 'https://acme.com/sse'},
        {
          type: 'streamable-http',
          url: 'https://acme.com/mcp',
          headers: [
            {
              name: 'Authorization',
              description: 'Acme API key',
              isRequired: true,
              isSecret: true,
            },
            {
              name: 'X-Workspace',
              value: '{workspace_id}',
              description: 'Your workspace',
            },
            {name: 'X-Optional', description: 'Not needed'},
          ],
        },
      ],
    }),
  );

  assert.deepEqual(remote, {
    id: 'registry:com.acme/weather',
    server: 'weather',
    name: 'Acme Weather',
    description: 'Forecasts.',
    homepage: 'https://acme.com',
    source: 'registry',
    auth: 'secret',
    secrets: [
      {name: 'WEATHER_TOKEN', label: 'Acme API key'},
      {name: 'WORKSPACE_ID', label: 'Your workspace'},
    ],
    config: {
      url: 'https://acme.com/mcp',
      headers: {
        Authorization: 'Bearer ${WEATHER_TOKEN}',
        'X-Workspace': '${WORKSPACE_ID}',
      },
    },
  } satisfies McpCatalogEntry);

  const npm = registryEntry(
    item({
      name: 'io.github.someone/files-mcp',
      repository: {
        url: 'https://github.com/someone/files-mcp',
        source: 'github',
      },
      // A remote that needs a URL variable can't be added as it is, so the package is used.
      remotes: [
        {type: 'streamable-http', url: 'https://{tenant}.files.dev/mcp'},
      ],
      packages: [
        {
          registryType: 'npm',
          identifier: '@someone/files-mcp',
          version: '2.1.0',
          transport: {type: 'stdio'},
          environmentVariables: [
            {
              name: 'FILES_TOKEN',
              description: 'Token from files.dev',
              isRequired: true,
              isSecret: true,
            },
            {name: 'FILES_REGION', isRequired: true, default: 'eu'},
            {name: 'FILES_DEBUG', default: 'false'},
          ],
        },
      ],
    }),
  );

  assert.deepEqual(npm?.config, {
    command: 'npx',
    args: ['-y', '@someone/files-mcp@2.1.0'],
    env: {FILES_TOKEN: '${FILES_TOKEN}', FILES_REGION: 'eu'},
  });

  assert.deepEqual(npm?.secrets, [
    {name: 'FILES_TOKEN', label: 'Token from files.dev'},
  ]);

  assert.equal(npm?.homepage, 'https://github.com/someone/files-mcp');

  const pypi = registryEntry(
    item({
      name: 'io.github.x/py',
      packages: [{registryType: 'pypi', identifier: 'py-mcp', version: '0.3'}],
    }),
  );

  assert.deepEqual(pypi?.config, {command: 'uvx', args: ['py-mcp==0.3']});
  assert.equal(pypi?.auth, 'none');

  assert.equal(
    registryEntry(
      item(
        {name: 'a/b', remotes: [{type: 'sse', url: 'https://b.dev/sse'}]},
        'deleted',
      ),
    ),
    undefined,
  );

  assert.equal(registryEntry(item({name: 'a/nothing'})), undefined);
  assert.equal(registryEntry({nonsense: true}), undefined);
});

test('the registry client asks for the latest versions matching the query', async () => {
  const urls: string[] = [];
  const registry = new McpRegistry({
    url: 'https://registry.test',
    fetch: (async (url: URL) => {
      urls.push(String(url));

      return Response.json({
        servers: [
          item({
            name: 'com.acme/weather',
            remotes: [{type: 'streamable-http', url: 'https://acme.com/mcp'}],
          }),
        ],
      });
    }) as typeof fetch,
  });

  const found = await registry.search('weather');
  assert.deepEqual(urls, [
    'https://registry.test/v0/servers?search=weather&version=latest&limit=30',
  ]);

  assert.equal(found[0]?.id, 'registry:com.acme/weather');

  const down = new McpRegistry({
    fetch: (async () => new Response('', {status: 503})) as typeof fetch,
  });

  await assert.rejects(down.search('x'), /503/);
});

function stubRegistry(results: McpCatalogEntry[] | Error) {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });

  return {
    calls,
    release,
    registry: {
      async search(query: string) {
        calls.push(query);
        await gate;
        if (results instanceof Error) throw results;

        return results;
      },
    },
  };
}

const weather = registryEntry(
  item({
    name: 'com.acme/weather',
    remotes: [{type: 'streamable-http', url: 'https://acme.com/mcp'}],
  }),
)!;

const linearCopy = registryEntry(
  item({
    name: 'app.linear/linear',
    remotes: [{type: 'streamable-http', url: 'https://mcp.linear.app/mcp/'}],
  }),
)!;

test('reads return at once and pick up registry results later, without duplicating curated servers', async () => {
  let changes = 0;
  const stub = stubRegistry([weather, linearCopy]);
  const source = new McpCatalogSource({
    registry: stub.registry,
    onChange: () => changes++,
  });

  assert.deepEqual(source.list({query: 'linear'}), {
    entries: [source.entry('linear')],
    registry: 'searching',
  });

  assert.equal(source.entry(weather.id), undefined);
  stub.release();
  const done = await source.search('linear', 1000);
  assert.equal(done.registry, 'done');
  assert.deepEqual(
    done.entries.map(e => e.id),
    ['linear', 'registry:com.acme/weather'],
  );

  assert.equal(changes, 1);
  assert.deepEqual(source.entry(weather.id), weather);

  // Cached: no second request, and short queries never reach the registry.
  source.list({query: 'LINEAR '});
  source.list({query: 'l'});
  assert.deepEqual(stub.calls, ['linear']);
  assert.equal(source.list({}).registry, 'off');
});

test('when the registry fails or is slow, the curated entries are still there', async () => {
  const failing = stubRegistry(new Error('offline'));
  failing.release();
  const source = new McpCatalogSource({registry: failing.registry});
  const result = await source.search('notion', 1000);
  assert.equal(result.registry, 'unavailable');
  assert.deepEqual(
    result.entries.map(e => e.id),
    ['notion'],
  );

  const slow = stubRegistry([weather]);
  const waiting = await new McpCatalogSource({registry: slow.registry}).search(
    'notion',
    10,
  );

  assert.equal(waiting.registry, 'searching');
  assert.deepEqual(
    waiting.entries.map(e => e.id),
    ['notion'],
  );

  slow.release();
});

test("searching for Slack finds Slack's own server first, signing in with n8n's Slack app", () => {
  const [first] = new McpCatalogSource().list({query: 'slack'}).entries;

  assert.equal(first?.id, 'slack');
  assert.equal(first?.source, 'curated');
  assert.equal(first?.config.url, 'https://mcp.slack.com/mcp');
  assert.equal(first?.auth, 'oauth');
  assert.equal(first?.client, 'slack');
});

test("Google's own Gmail, Drive, Calendar, Docs and Sheets servers sign in with n8n's Google client", () => {
  const source = new McpCatalogSource();

  for (const [query, id] of [
    ['gmail', 'gmail'],
    ['drive', 'google-drive'],
    ['calendar', 'google-calendar'],
    ['google docs', 'google-docs'],
    ['spreadsheets', 'google-sheets'],
  ]) {
    const [first] = source.list({query}).entries;
    assert.equal(first?.id, id);
    assert.equal(first?.client, 'google');
    assert.match(
      first?.config.url ?? '',
      /^https:\/\/\w+mcp\.googleapis\.com\/mcp\/v1$/,
    );

    // googleapis.com has no logo to find, so each carries its product's own, also on the added server's row.
    assert.match(first?.icon ?? '', /^data:image\/png;base64,/);
    assert.equal(curatedIcon(first!.config), first?.icon);
  }
});

test('a url query returns the logo for a server added by hand, once one is found', () => {
  const asked: string[] = [];
  const icons = {
    get(url: string) {
      asked.push(url);

      return url.includes('slack.com') ? 'data:image/png;base64,AA' : undefined;
    },
  } as unknown as IconFinder;

  const source = new McpCatalogSource({icons});

  assert.deepEqual(source.list({url: 'https://mcp.slack.com/mcp'}), {
    entries: [],
    registry: 'off',
    icon: 'data:image/png;base64,AA',
  });

  assert.deepEqual(source.list({url: 'https://mcp.example.com/mcp'}), {
    entries: [],
    registry: 'off',
  });

  assert.deepEqual(asked, [
    'https://mcp.slack.com/mcp',
    'https://mcp.example.com/mcp',
  ]);
});
