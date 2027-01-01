import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {BUILTIN_CLIENTS, McpService, OAuthProvider} from '@n8n-werk/mcp';

import {DOC_SYNC_META, withDocSyncTracking} from '../src/data/doc-sync-meta.ts';
import type {Storage} from '../src/data/storage.ts';
import {
  exportSyncMeta,
  importSyncMeta,
  stripLegacyMcpClientsForSync,
  transformAuthJson,
} from '../src/data/sync.ts';
import {plainCipher} from '../src/key-cipher.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';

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
      version: async () => 1,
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

test('real host SettingsStore + McpService migration neutralizes legacy grants/deletions, syncs later broker sign-out, and retries after an interrupted auth save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-host-mcp-migrate-'));
  const globalFile = join(dir, 'mcp.json');
  mkdirSync(dir, {recursive: true});
  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        gmail: {url: 'https://gmailmcp.googleapis.com/mcp/v1'},
        slack: {url: 'https://mcp.slack.com/mcp'},
      },
    }),
  );

  // Seed a pre-upgrade profile with:
  // 1) legacy client:google + an older local sign-out deletion tombstone for mcpAuth.signin:google
  // 2) legacy client:slack + an untagged ambiguous signin:slack grant
  const {storage: hostStorage, docs: hostDocs} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {
        'client:google':
          'plain:' + JSON.stringify({client_id: 'own-g', client_secret: 'sg'}),
        'client:slack':
          'plain:' + JSON.stringify({client_id: 'own-s', client_secret: 'ss'}),
        'signin:slack':
          'plain:' + JSON.stringify({tokens: {access_token: 'ambiguous-s'}}),
      },
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          updatedAt: {
            'mcpAuth.client:google': 1000,
            'mcpAuth.client:slack': 1000,
            'mcpAuth.signin:slack': 1200,
          },
          deletedAt: {
            // Older local sign-out of legacy google client before upgrade:
            'mcpAuth.signin:google': 2000,
          },
        },
      },
    }),
  });

  // First simulate an interrupted/failed queued auth.json write on initial launch.
  let failAuthWrites = true;
  const rawDocs = hostStorage.documents;
  const trackedDocs = withDocSyncTracking({
    read: name => rawDocs.read(name),
    write: async (name, text) => {
      if (name === 'auth.json' && failAuthWrites) {
        throw new Error('simulated interrupted auth write');
      }

      await rawDocs.write(name, text);
    },
    version: () => rawDocs.version!('auth.json'),
    setAside: async () => {},
  });

  const env = {
    dataDir: dir,
    cipher: plainCipher,
    featureFlags: {},
    ownMachine: true,
  };

  const store1 = await SettingsStore.open(env, trackedDocs);
  const svc1 = new McpService({
    globalFile,
    auth: store1.mcpAuth,
    localAuth: store1.localMcpAuth,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  await store1.flush();
  await svc1.close();

  // Because the queued auth.json write failed, client:google is still in persisted auth.json.
  const afterFailedSave = JSON.parse(hostDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(afterFailedSave.mcpAuth['client:google']);

  // Second launch with healthy storage automatically retries migration (no premature completion flag).
  failAuthWrites = false;
  const store2 = await SettingsStore.open(env, trackedDocs);
  const svc2 = new McpService({
    globalFile,
    auth: store2.mcpAuth,
    localAuth: store2.localMcpAuth,
    oauthBrokerUrl: 'https://broker.example/oauth/mcp',
  });

  await store2.flush();

  const afterMigrationAuth = JSON.parse(hostDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(afterMigrationAuth.mcpAuth['client:google'], undefined);
  assert.equal(afterMigrationAuth.mcpAuth['client:slack'], undefined);

  // Exporting after migration must NOT export ambiguous slack tokens and must NOT delete another device's
  // valid broker grants for google or slack.
  const exportedAfterMigration = await exportSyncMeta(hostStorage);
  const {storage: otherDevice, docs: otherDocs} = memoryStorage({
    'auth.json': JSON.stringify({
      mcpAuth: {
        'signin:google':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.google.client_id,
            tokens: {access_token: 'valid-broker-google'},
          }),
        'signin:slack':
          'plain:' +
          JSON.stringify({
            presetClientId: BUILTIN_CLIENTS.slack.client_id,
            tokens: {access_token: 'valid-broker-slack'},
          }),
      },
    }),
    [DOC_SYNC_META]: JSON.stringify({
      version: 1,
      docs: {
        'auth.json': {
          updatedAt: {
            'mcpAuth.signin:google': 1500,
            'mcpAuth.signin:slack': 1500,
          },
        },
      },
    }),
  });

  await importSyncMeta(otherDevice, exportedAfterMigration, 'merge');
  const otherAfterMigration = JSON.parse(otherDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(
    otherAfterMigration.mcpAuth['signin:google'],
    'older local google sign-out must not delete another device broker grant after migration',
  );

  assert.ok(
    otherAfterMigration.mcpAuth['signin:slack'],
    'migrated ambiguous slack marker must not overwrite another device broker grant',
  );

  // 1) Stale mcp.signOut BEFORE any new broker sign-in targets the `{legacyAmbiguous: true}` marker:
  // it must preserve the local-only marker and NOT publish a shared deletion tombstone to otherDevice.
  await svc2.handle({type: 'mcp.setClient', client: 'google', clientId: null});
  await svc2.handle({type: 'mcp.signOut', name: 'gmail'});
  await store2.flush();

  const exportedAfterStaleSignOut = await exportSyncMeta(hostStorage);
  await importSyncMeta(otherDevice, exportedAfterStaleSignOut, 'merge');
  const otherAfterStaleSignOut = JSON.parse(otherDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.ok(
    otherAfterStaleSignOut.mcpAuth['signin:google'],
    'stale mcp.signOut on a migration placeholder must NOT delete another device broker grant',
  );

  // 2) Reverse import: importing an older verified broker grant (updatedAt=1500, dated before migration)
  // into the migrated profile MUST replace `{legacyAmbiguous: true}` so the upgraded desktop picks it up.
  const fromOtherDevice = await exportSyncMeta(otherDevice);
  await importSyncMeta(hostStorage, fromOtherDevice, 'merge');
  const hostAfterReverseImport = JSON.parse(hostDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(
    JSON.parse(
      hostAfterReverseImport.mcpAuth['signin:google']!.replace(/^plain:/, ''),
    ).tokens?.access_token,
    'valid-broker-google',
    'migrated profile must accept an older verified broker grant on reverse sync import',
  );

  // 3) Exercise OAuthProvider.saveTokens on the migrated store (clearing legacyAmbiguous on a fresh
  // broker login), then perform a genuine broker mcp.signOut and verify otherDevice IS signed out.
  const brokerProvider = new OAuthProvider(
    store2.mcpAuth,
    'signin:google',
    'http://127.0.0.1:33418/oauth/callback',
    undefined,
    {client: {client_id: BUILTIN_CLIENTS.google.client_id}},
  );

  brokerProvider.saveTokens({
    access_token: 'fresh-broker-google',
    token_type: 'Bearer',
  });

  await store2.flush();

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(null, {status: 200})) as typeof fetch;

  try {
    await svc2.handle({type: 'mcp.signOut', name: 'gmail'});
  } finally {
    globalThis.fetch = origFetch;
  }

  await store2.flush();
  await svc2.close();

  // Export and merge the genuine broker sign-out into otherDevice: its broker google grant MUST now be removed.
  const exportedAfterBrokerSignOut = await exportSyncMeta(hostStorage);
  await importSyncMeta(otherDevice, exportedAfterBrokerSignOut, 'merge');
  const otherAfterSignOut = JSON.parse(otherDocs.get('auth.json')!) as {
    mcpAuth: Record<string, string>;
  };

  assert.equal(
    otherAfterSignOut.mcpAuth['signin:google'],
    undefined,
    'genuine broker sign-out on a migrated profile must sync to other devices',
  );

  assert.ok(otherAfterSignOut.mcpAuth['signin:slack']);
});
