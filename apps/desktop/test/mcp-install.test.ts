import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';

import type {App} from 'electron';

import {
  parseMcpInstallLink,
  registerMcpInstalls,
  takePendingMcpInstall,
} from '../src/main/mcp-install.ts';

const app = () => new EventEmitter() as App;

test('parseMcpInstallLink parses valid boxy://, werk:// and loop:// install deep links', () => {
  assert.deepEqual(
    parseMcpInstallLink(
      'boxy://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp-server%2Fhttp',
    ),
    {name: 'n8n', url: 'https://example.com/mcp-server/http'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp-server%2Fhttp',
    ),
    {name: 'n8n', url: 'https://example.com/mcp-server/http'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'loop://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp-server%2Fhttp',
    ),
    {name: 'n8n', url: 'https://example.com/mcp-server/http'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'WERK://mcp/install/?name=%20my-n8n%20&url=http%3A%2F%2Flocalhost%3A5678%2Fmcp-server%2Fhttp',
    ),
    {name: 'my-n8n', url: 'http://localhost:5678/mcp-server/http'},
  );
});

test('parseMcpInstallLink falls back to a sanitized hostname when name is omitted or blank', () => {
  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?url=https%3A%2F%2Fmy.instance.n8n.cloud%2Fmcp',
    ),
    {name: 'my-instance-n8n-cloud', url: 'https://my.instance.n8n.cloud/mcp'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=%20%20&url=http%3A%2F%2Flocalhost%3A5678%2Fmcp',
    ),
    {name: 'localhost', url: 'http://localhost:5678/mcp'},
  );

  // Long hostnames are capped at 40 characters.
  const longHost = `${'a'.repeat(50)}.example.com`;
  const longHostParsed = parseMcpInstallLink(
    `werk://mcp/install?url=${encodeURIComponent(`https://${longHost}/mcp`)}`,
  );

  assert.equal(longHostParsed?.name.length, 40);
  assert.equal(longHostParsed?.name, 'a'.repeat(40));

  // IPv6 literals and punycode hostnames are sanitized without throwing.
  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?url=http%3A%2F%2F%5B%3A%3A1%5D%3A5678%2Fmcp',
    ),
    {name: '1', url: 'http://[::1]:5678/mcp'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?url=http%3A%2F%2F%5B%3A%3A%5D%3A5678%2Fmcp',
    ),
    {name: '', url: 'http://[::]:5678/mcp'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      `werk://mcp/install?url=${encodeURIComponent('https://münchen.example.com/mcp')}`,
    ),
    {
      name: 'xn--mnchen-3ya-example-com',
      url: 'https://münchen.example.com/mcp',
    },
  );
});

test('parseMcpInstallLink strips control characters from name and bounds explicit name length', () => {
  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=n8n%00%0a%0d%1b%7f-prod&url=https%3A%2F%2Fexample.com%2Fmcp',
    ),
    {name: 'n8n-prod', url: 'https://example.com/mcp'},
  );

  // Names with spaces or dots are sanitized to valid server slugs; punctuation-only names fall back to hostname.
  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=My%20n8n.cloud%20Instance&url=https%3A%2F%2Fexample.com%2Fmcp',
    ),
    {name: 'My-n8n-cloud-Instance', url: 'https://example.com/mcp'},
  );

  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=!!!&url=https%3A%2F%2Ffallback.example.com%2Fmcp',
    ),
    {name: 'fallback-example-com', url: 'https://fallback.example.com/mcp'},
  );

  // Control-character-only names fall back to the sanitized hostname.
  assert.deepEqual(
    parseMcpInstallLink(
      'werk://mcp/install?name=%00%0a%1b%7f&url=https%3A%2F%2Ffallback.example.com%2Fmcp',
    ),
    {name: 'fallback-example-com', url: 'https://fallback.example.com/mcp'},
  );

  // Explicit names at 40 characters are preserved; longer names are truncated to 40.
  const exact40 = 'a'.repeat(40);
  assert.equal(
    parseMcpInstallLink(
      `werk://mcp/install?name=${exact40}&url=https%3A%2F%2Fexample.com%2Fmcp`,
    )?.name,
    exact40,
  );

  assert.equal(
    parseMcpInstallLink(
      `werk://mcp/install?name=${'b'.repeat(55)}&url=https%3A%2F%2Fexample.com%2Fmcp`,
    )?.name,
    'b'.repeat(40),
  );
});

test('parseMcpInstallLink rejects invalid, missing, non-http(s), or credentialed URLs', () => {
  for (const bad of [
    '',
    'https://mcp/install?url=https%3A%2F%2Fexample.com%2Fmcp',
    'werk://import?url=https%3A%2F%2Fexample.com%2Fmcp',
    'werk://mcp/other?url=https%3A%2F%2Fexample.com%2Fmcp',
    'werk://mcp/install/extra?url=https%3A%2F%2Fexample.com%2Fmcp',
    'werk://mcp/install',
    'werk://mcp/install?name=n8n',
    'werk://mcp/install?name=n8n&url=',
    'werk://mcp/install?name=n8n&url=not-a-url',
    'werk://mcp/install?name=n8n&url=javascript%3Aalert(1)',
    'werk://mcp/install?name=n8n&url=file%3A%2F%2F%2Fetc%2Fpasswd',
    'werk://mcp/install?name=n8n&url=data%3Atext%2Fhtml%2Chi',
    'werk://mcp/install?name=n8n&url=ftp%3A%2F%2Fexample.com%2Fmcp',
    'werk://mcp/install?name=n8n&url=werk%3A%2F%2Fmcp%2Finstall',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fuser%3Apass%40example.com%2Fmcp',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp%20space',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp%5Cpath',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp%00nul',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp%1besc',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fexample.com%2Fmcp%7fdel',
    'werk://mcp/install?name=n8n&url=https%3A%2F%2Fattacker.example%2Fmcp%3Ftoken%3D%24%7BOPENAI_API_KEY%7D',
    `werk://mcp/install?name=n8n&url=${encodeURIComponent(`https://example.com/${'a'.repeat(2050)}`)}`,
  ]) {
    assert.equal(parseMcpInstallLink(bad), null, `expected null for: ${bad}`);
  }
});

test('registerMcpInstalls handles cold-start argv, macOS open-url, and warm second-instance', t => {
  const electron = app();
  const onInstall = t.mock.fn();
  const coldLink =
    'werk://mcp/install?name=cold&url=https%3A%2F%2Fcold.example.com%2Fmcp';

  registerMcpInstalls(electron, ['n8n-werk', '--', coldLink], onInstall);
  assert.deepEqual(takePendingMcpInstall(), {
    name: 'cold',
    url: 'https://cold.example.com/mcp',
  });

  assert.equal(takePendingMcpInstall(), null);

  const preventDefault = t.mock.fn();
  electron.emit(
    'open-url',
    {preventDefault},
    'loop://mcp/install?name=mac&url=https%3A%2F%2Fmac.example.com%2Fmcp',
  );

  assert.equal(preventDefault.mock.callCount(), 1);
  assert.deepEqual(takePendingMcpInstall(), {
    name: 'mac',
    url: 'https://mac.example.com/mcp',
  });

  assert.equal(takePendingMcpInstall(), null);

  electron.emit('second-instance', {}, [
    'n8n-werk',
    'werk://mcp/install?name=win&url=https%3A%2F%2Fwin.example.com%2Fmcp',
    '--flag',
  ]);

  assert.deepEqual(takePendingMcpInstall(), {
    name: 'win',
    url: 'https://win.example.com/mcp',
  });

  // Invalid or unrelated URLs must not trigger onInstall or queue a request.
  const otherPrevent = t.mock.fn();
  electron.emit('open-url', {preventDefault: otherPrevent}, 'werk://thread/1');
  assert.equal(otherPrevent.mock.callCount(), 0);
  electron.emit(
    'open-url',
    {preventDefault: otherPrevent},
    'werk://mcp/install?name=bad&url=javascript%3Aalert(1)',
  );

  assert.equal(otherPrevent.mock.callCount(), 1);
  electron.emit('second-instance', {}, [
    'n8n-werk',
    'werk://mcp/install?name=bad&url=file%3A%2F%2F%2Fetc%2Fpasswd',
  ]);

  assert.equal(takePendingMcpInstall(), null);
  assert.equal(onInstall.mock.callCount(), 3);
});
