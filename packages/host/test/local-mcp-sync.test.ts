import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  stripLegacyMcpClientsForSync,
  transformAuthJson,
} from '../src/data/sync.ts';

test('transformAuthJson stays lossless while stripLegacyMcpClientsForSync omits legacy clients and untagged ambiguous grants but preserves tagged and unrelated broker grants', () => {
  const rawAuth = JSON.stringify({
    mcpAuth: {
      'client:google':
        'plain:' + JSON.stringify({client_id: 'own-g', client_secret: 'sec-g'}),
      'signin:google':
        'plain:' + JSON.stringify({tokens: {access_token: 'ambiguous-g'}}),
      'client:slack':
        'plain:' + JSON.stringify({client_id: 'own-s', client_secret: 'sec-s'}),
      'signin:slack':
        'plain:' +
        JSON.stringify({
          presetClientId: '553213193971.12553474476676',
          tokens: {access_token: 'tagged-broker-s'},
        }),
      'signin:github':
        'plain:' + JSON.stringify({tokens: {access_token: 'broker-gh'}}),
    },
  });

  // Storage codec transformAuthJson must stay lossless for ordinary document reads/writes.
  const decoded = transformAuthJson(rawAuth, v =>
    v.startsWith('plain:') ? v.slice('plain:'.length) : v,
  );

  const decodedParsed = JSON.parse(decoded) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(decodedParsed.mcpAuth['client:google']);
  assert.ok(decodedParsed.mcpAuth['signin:google']);

  // Sync boundary strips client:* and untagged ambiguous signin:google, while preserving tagged signin:slack and broker signin:github.
  const exported = JSON.parse(stripLegacyMcpClientsForSync(decoded)) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(exported.mcpAuth['client:google'], undefined);
  assert.equal(exported.mcpAuth['signin:google'], undefined);
  assert.equal(exported.mcpAuth['client:slack'], undefined);
  assert.ok(exported.mcpAuth['signin:slack']);
  assert.ok(exported.mcpAuth['signin:github']);
});
