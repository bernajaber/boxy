import assert from 'node:assert/strict';
import {test} from 'node:test';

import {BUILTIN_CLIENTS} from '@n8n-werk/mcp';

import {DOC_SYNC_META} from '../src/data/doc-sync-meta.ts';
import type {Storage} from '../src/data/storage.ts';
import {
  exportSyncMeta,
  importSyncMeta,
  stripLegacyMcpClientsForSync,
  transformAuthJson,
} from '../src/data/sync.ts';

function memoryStorage(initialDocs: Record<string, string> = {}): {
  storage: Storage;
  docs: Map<string, string>;
} {
  const docs = new Map<string, string>(Object.entries(initialDocs));

  const storage = {
    workspace: {
      load: async () => [],
      write: async () => {},
    },
    documents: {
      read: async (name: string) => docs.get(name),
      write: async (name: string, text: string) => {
        docs.set(name, text);
      },
      names: async () => [...docs.keys()],
    },
    logs: {
      streams: async () => [],
      read: async () => [],
      replace: async () => {},
    },
    threadLog: {
      version: async () => 0,
      read: async () => ({events: []}),
      ids: async () => [],
    },
  } as unknown as Storage;

  return {storage, docs};
}

test('transformAuthJson stays lossless while stripLegacyMcpClientsForSync requires matching built-in client_id for tagged grants', () => {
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
          presetClientId: BUILTIN_CLIENTS.slack.client_id,
          tokens: {access_token: 'tagged-broker-s'},
        }),
      'client:github':
        'plain:' +
        JSON.stringify({client_id: 'own-gh', client_secret: 'sec-gh'}),
      'signin:github':
        'plain:' +
        JSON.stringify({
          presetClientId: 'own-gh',
          tokens: {access_token: 'tagged-own-gh'},
        }),
      'signin:hubspot':
        'plain:' + JSON.stringify({tokens: {access_token: 'broker-hs'}}),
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

  // Sync boundary strips client:*, untagged ambiguous signin:google, and non-builtin tagged signin:github,
  // while preserving builtin-tagged signin:slack and unrelated broker signin:hubspot.
  const exported = JSON.parse(stripLegacyMcpClientsForSync(decoded)) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(exported.mcpAuth['client:google'], undefined);
  assert.equal(exported.mcpAuth['signin:google'], undefined);
  assert.equal(exported.mcpAuth['client:slack'], undefined);
  assert.ok(exported.mcpAuth['signin:slack']);
  assert.equal(exported.mcpAuth['client:github'], undefined);
  assert.equal(exported.mcpAuth['signin:github'], undefined);
  assert.ok(exported.mcpAuth['signin:hubspot']);
});

test('exportSyncMeta and importSyncMeta strip legacy client deletion tombstones while preserving legitimate shared sign-out', async () => {
  const {storage: source} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {
        'client:google':
          'plain:' + JSON.stringify({client_id: 'own-g', client_secret: 's'}),
        'client:github':
          'plain:' + JSON.stringify({client_id: 'own-gh', client_secret: 's'}),
        'signin:github':
          'plain:' +
          JSON.stringify({
            presetClientId: 'own-gh',
            tokens: {access_token: 'own-gh-tok'},
          }),
        'client:slack':
          'plain:' + JSON.stringify({client_id: 'own-s', client_secret: 's'}),
        'signin:slack':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.slack.client_id,
            tokens: {access_token: 'broker-s-tok'},
          }),
      },
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          updatedAt: {
            'mcpAuth.client:google': 1000,
            'mcpAuth.client:github': 1000,
            'mcpAuth.signin:github': 1500,
            'mcpAuth.client:slack': 1000,
            'mcpAuth.signin:slack': 1500,
          },
          deletedAt: {
            // Legacy own-client sign-out on google must NOT delete a broker grant on another host.
            'mcpAuth.signin:google': 2500,
            // Legitimate shared broker sign-out on hubspot (no client:hubspot) MUST still sync.
            'mcpAuth.signin:hubspot': 2500,
          },
        },
      },
    }),
  });

  const exported = await exportSyncMeta(source);
  const exportedAuth = JSON.parse(exported.documents['auth.json']!) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(exportedAuth.mcpAuth['client:google'], undefined);
  assert.equal(exportedAuth.mcpAuth['client:github'], undefined);
  assert.equal(exportedAuth.mcpAuth['signin:github'], undefined);
  assert.ok(exportedAuth.mcpAuth['signin:slack']);

  const exportedMeta = JSON.parse(exported.documents[DOC_SYNC_META]!) as {
    docs: {
      'auth.json'?: {
        updatedAt?: Record<string, number>;
        deletedAt?: Record<string, number>;
      };
    };
  };

  assert.equal(
    exportedMeta.docs['auth.json']?.updatedAt?.['mcpAuth.client:google'],
    undefined,
  );

  assert.equal(
    exportedMeta.docs['auth.json']?.deletedAt?.['mcpAuth.signin:google'],
    undefined,
    'ambiguous legacy google deletion tombstone must be stripped on export',
  );

  assert.equal(
    exportedMeta.docs['auth.json']?.deletedAt?.['mcpAuth.signin:hubspot'],
    2500,
    'legitimate shared broker sign-out tombstone must be preserved on export',
  );

  // Merge into a target host that has valid broker grants for google and hubspot.
  const {storage: target, docs: targetDocs} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {
        'signin:google':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.google.client_id,
            tokens: {access_token: 'valid-broker-google'},
          }),
        'signin:hubspot':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.hubspot.client_id,
            tokens: {access_token: 'old-broker-hubspot'},
          }),
      },
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          updatedAt: {
            'mcpAuth.signin:google': 1500,
            'mcpAuth.signin:hubspot': 1500,
          },
        },
      },
    }),
  });

  await importSyncMeta(target, exported, 'merge');
  const mergedAuth = JSON.parse(targetDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(
    mergedAuth.mcpAuth['signin:google'],
    'valid broker google grant must survive export/import merge',
  );

  assert.equal(
    mergedAuth.mcpAuth['signin:hubspot'],
    undefined,
    'legitimate shared broker hubspot sign-out must apply on merge',
  );

  assert.ok(mergedAuth.mcpAuth['signin:slack']);
  assert.equal(mergedAuth.mcpAuth['signin:github'], undefined);

  // Receive-side defense: an older un-patched peer uploading raw legacy client + deletion tombstone
  // must ALSO be filtered on import before mergeAuthJson runs.
  const rawLegacyPeerMeta = {
    version: 1 as const,
    collections: {},
    logs: {},
    documents: {
      'auth.json': JSON.stringify({
        mcpAuth: {
          'client:google': JSON.stringify({
            client_id: 'own-g',
            client_secret: 's',
          }),
        },
      }),
      [DOC_SYNC_META]: JSON.stringify({
        version: 1,
        docs: {
          'auth.json': {
            updatedAt: {'mcpAuth.client:google': 1000},
            deletedAt: {'mcpAuth.signin:google': 9999},
          },
        },
      }),
    },
  };

  await importSyncMeta(target, rawLegacyPeerMeta, 'merge');
  const afterLegacyPeer = JSON.parse(targetDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(
    afterLegacyPeer.mcpAuth['signin:google'],
    'receive-side import must block un-sanitized legacy deletion tombstones from erasing a broker grant',
  );

  assert.equal(afterLegacyPeer.mcpAuth['client:google'], undefined);
});

test('migrated profile that later signs out of the broker syncs its real broker sign-out to other devices', async () => {
  // After desktop migration removes client:google from auth.json (leaving only its local deletion marker
  // in doc-sync-meta.json), the user removes their local client, signs in via the broker, and later signs out.
  // That real broker sign-out tombstone MUST sync to other devices.
  const {storage: migratedSource} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {},
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          deletedAt: {
            // Historical local removal of legacy client:google during migration:
            'mcpAuth.client:google': 2000,
            // Later genuine broker sign-out after switching back to broker:
            'mcpAuth.signin:google': 5000,
          },
        },
      },
    }),
  });

  const exported = await exportSyncMeta(migratedSource);
  const exportedMeta = JSON.parse(exported.documents[DOC_SYNC_META]!) as {
    docs: {
      'auth.json'?: {
        deletedAt?: Record<string, number>;
      };
    };
  };

  assert.equal(
    exportedMeta.docs['auth.json']?.deletedAt?.['mcpAuth.client:google'],
    undefined,
    'legacy client deletion marker must not sync',
  );

  assert.equal(
    exportedMeta.docs['auth.json']?.deletedAt?.['mcpAuth.signin:google'],
    5000,
    'genuine broker sign-out on a migrated profile must be preserved on export',
  );

  const {storage: otherDevice, docs: otherDocs} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {
        'signin:google':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.google.client_id,
            tokens: {access_token: 'broker-tok-on-other-device'},
          }),
      },
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          updatedAt: {'mcpAuth.signin:google': 3000},
        },
      },
    }),
  });

  await importSyncMeta(otherDevice, exported, 'merge');
  const merged = JSON.parse(otherDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(
    merged.mcpAuth['signin:google'],
    undefined,
    'other device must honor genuine broker sign-out from a migrated profile',
  );
});
