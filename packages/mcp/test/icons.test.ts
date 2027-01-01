import assert from 'node:assert/strict';
import test from 'node:test';

import {
  curatedIcon,
  curatedName,
  McpCatalogSource,
  N8N_MCP_URL,
} from '../src/catalog.ts';
import {
  IconFinder,
  isPublicHttpsUrl,
  isPublicIp,
  pickServerIcons,
  siteOf,
} from '../src/icons.ts';

function fakeResponse(
  body: string | Uint8Array,
  init: {
    status?: number;
    contentType?: string;
    location?: string;
    url?: string;
  } = {},
): Response {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  const headers: Record<string, string> = {};
  if (init.contentType) headers['content-type'] = init.contentType;
  if (init.location) headers.location = init.location;

  const res = new Response(bytes, {
    status: init.status ?? 200,
    headers,
  });

  if (init.url) {
    Object.defineProperty(res, 'url', {value: init.url});
  }

  return res;
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
const SVG_DATA_URL =
  'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64');

test('IconFinder manually follows public HTTPS redirects and resolves favicon on the target host', async () => {
  const requested: string[] = [];

  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    requested.push(url);

    if (url === 'https://n8n.cloud/') {
      return fakeResponse('', {status: 301, location: 'https://n8n.io/'});
    }

    if (url === 'https://n8n.io/') {
      return fakeResponse('<html><head><title>n8n</title></head></html>', {
        contentType: 'text/html',
      });
    }

    if (url === 'https://n8n.io/favicon.ico') {
      return fakeResponse(PNG_BYTES, {contentType: 'image/x-icon'});
    }

    if (url === 'https://n8n.cloud/favicon.ico') {
      return fakeResponse('<h1>n8n.cloud</h1>', {contentType: 'text/html'});
    }

    return fakeResponse('not found', {status: 404});
  };

  let found!: () => void;

  const done = new Promise<void>(resolve => {
    found = resolve;
  });

  const finder = new IconFinder(found, fakeFetch);
  assert.equal(
    finder.get('https://internal.users.n8n.cloud/mcp-server/http'),
    undefined,
  );

  await done;
  const icon = finder.get('https://internal.users.n8n.cloud/mcp-server/http');
  assert.match(icon ?? '', /^data:image\/x-icon;base64,/);
  assert.deepEqual(requested, [
    'https://n8n.cloud/',
    'https://n8n.io/',
    'https://n8n.io/favicon.ico',
  ]);
});

test('IconFinder resolves relative <link rel="icon"> hrefs against the redirected page URL', async () => {
  const requested: string[] = [];

  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    requested.push(url);

    if (url === 'https://old.example/') {
      return fakeResponse('', {
        status: 302,
        location: 'https://new.example/app/',
      });
    }

    if (url === 'https://new.example/app/') {
      return fakeResponse(
        '<html><head><link rel="icon" type="image/svg+xml" href="/brand/logo.svg"></head></html>',
        {contentType: 'text/html'},
      );
    }

    if (url === 'https://new.example/brand/logo.svg') {
      return fakeResponse('<svg/>', {contentType: 'image/svg+xml'});
    }

    return fakeResponse('not found', {status: 404});
  };

  let found!: () => void;

  const done = new Promise<void>(resolve => {
    found = resolve;
  });

  const finder = new IconFinder(found, fakeFetch);
  finder.get('https://mcp.old.example/mcp');
  await done;

  assert.match(
    finder.get('https://mcp.old.example/mcp') ?? '',
    /^data:image\/svg\+xml;base64,/,
  );

  assert.deepEqual(requested, [
    'https://old.example/',
    'https://new.example/app/',
    'https://new.example/brand/logo.svg',
  ]);
});

test('IconFinder blocks SSRF via direct URLs, redirects to loopback/private hosts, and DNS to private IPs', async () => {
  const requested: string[] = [];

  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    requested.push(url);

    if (url === 'https://redirect-ssrf.example/logo.png') {
      return fakeResponse('', {
        status: 302,
        location: 'http://127.0.0.1:8080/secret',
      });
    }

    if (url === 'https://redirect-local.example/') {
      return fakeResponse('', {
        status: 302,
        location: 'https://printer.local/admin',
      });
    }

    return fakeResponse(PNG_BYTES, {contentType: 'image/png'});
  };

  const finder = new IconFinder(() => {}, fakeFetch);

  // Private/non-HTTPS direct URLs are rejected before any request is sent.
  assert.equal(
    finder.getImages([
      'http://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/icon.png',
      'https://[::1]/icon.png',
      'https://localhost/icon.png',
      'https://metadata.google.internal/icon.png',
      'https://printer.local/icon.png',
      'http://public.example.com/icon.png',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
    ]),
    undefined,
  );

  assert.equal(siteOf('https://printer.local/'), undefined);
  assert.equal(siteOf('https://metadata.google.internal/'), undefined);
  assert.equal(isPublicHttpsUrl('https://printer.local/'), false);
  assert.deepEqual(requested, []);

  // Redirect to loopback is stopped before following the hop.
  finder.getImages(['https://redirect-ssrf.example/logo.png']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(requested, ['https://redirect-ssrf.example/logo.png']);

  // Redirect from homepage to .local is stopped before following the hop.
  requested.length = 0;
  finder.get('https://mcp.redirect-local.example/mcp');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(requested, [
    'https://redirect-local.example/',
    'https://redirect-local.example/favicon.ico',
  ]);

  // DNS resolving a public hostname to a private IP is blocked before fetching.
  requested.length = 0;
  const dnsBlocked = new IconFinder(
    () => {},
    fakeFetch,
    async () => [{address: '169.254.169.254', family: 4}],
  );

  dnsBlocked.getImages(['https://rebind.example/logo.png']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(requested, []);
});

test('isPublicIp rejects private, loopback, metadata, CGNAT, and mapped IPv6 addresses', () => {
  for (const blocked of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '224.0.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::10.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
  ]) {
    assert.equal(
      isPublicIp(blocked),
      false,
      `expected ${blocked} to be blocked`,
    );
  }

  for (const allowed of [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '2606:4700:4700::1111',
  ]) {
    assert.equal(
      isPublicIp(allowed),
      true,
      `expected ${allowed} to be allowed`,
    );
  }
});

test('IconFinder.getImages returns safe data:image URIs immediately and falls back across https URLs', async () => {
  let found!: () => void;

  const done = new Promise<void>(resolve => {
    found = resolve;
  });

  const requested: string[] = [];

  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    requested.push(url);

    if (url === 'https://workflows.acme.com/missing.svg') {
      return fakeResponse('not found', {status: 404});
    }

    if (url === 'https://workflows.acme.com/logo.png') {
      return fakeResponse(PNG_BYTES, {contentType: 'image/png'});
    }

    return fakeResponse('not found', {status: 404});
  };

  const finder = new IconFinder(found, fakeFetch);

  assert.equal(finder.getImages([SVG_DATA_URL]), SVG_DATA_URL);

  const srcs = [
    'https://workflows.acme.com/missing.svg',
    'https://workflows.acme.com/logo.png',
  ];

  assert.equal(finder.getImages(srcs), undefined);
  await done;
  assert.match(finder.getImages(srcs) ?? '', /^data:image\/png;base64,/);
  assert.deepEqual(requested, srcs);
});

test('pickServerIcons orders SVG and light/unthemed icons first and filters unsafe URIs', () => {
  assert.deepEqual(
    pickServerIcons([
      {src: 'javascript:alert(1)'},
      {src: 'http://127.0.0.1/local.png'},
      {src: 'https://acme.com/small.png', sizes: ['16x16']},
      {
        src: 'https://acme.com/dark.svg',
        mimeType: 'image/svg+xml',
        theme: 'dark',
      },
      {
        src: 'https://acme.com/light.svg',
        mimeType: 'image/svg+xml',
        theme: 'light',
      },
    ]),
    [
      'https://acme.com/light.svg',
      'https://acme.com/dark.svg',
      'https://acme.com/small.png',
    ],
  );

  assert.deepEqual(
    pickServerIcons([
      {src: 'https://acme.com/tiny.png', sizes: ['16x16']},
      {src: 'https://acme.com/good.png', sizes: ['128x128']},
    ]),
    ['https://acme.com/good.png', 'https://acme.com/tiny.png'],
  );

  assert.deepEqual(
    pickServerIcons([{src: 'data:text/html,<h1>nope</h1>'}]),
    [],
  );
});

test('curatedIcon matches n8n vendor domains without false-matching third-party /mcp-server/http servers', () => {
  const n8nIcon = curatedIcon({url: N8N_MCP_URL});
  assert.match(n8nIcon ?? '', /^data:image\/svg\+xml;base64,/);

  assert.equal(
    curatedIcon({url: 'https://internal.users.n8n.cloud/mcp-server/http'}),
    n8nIcon,
  );

  assert.equal(curatedIcon({url: 'https://docs.n8n.io/mcp'}), n8nIcon);

  // Generic /mcp-server/http on a third-party domain must NOT be misbranded as n8n.
  assert.equal(
    curatedIcon({url: 'https://othercompany.com/mcp-server/http'}),
    undefined,
  );

  assert.equal(
    curatedName({url: 'https://othercompany.com/mcp-server/http'}),
    undefined,
  );

  // Trailing slash normalization for curated URLs.
  assert.equal(
    curatedIcon({url: 'https://ai.todoist.net/mcp/'}),
    curatedIcon({url: 'https://ai.todoist.net/mcp'}),
  );

  // URL preview in McpCatalogSource also uses curatedIcon immediately.
  const preview = new McpCatalogSource().list({
    url: 'https://internal.users.n8n.cloud/mcp-server/http',
  });

  assert.equal(preview.icon, n8nIcon);
});
