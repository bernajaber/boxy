import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {after, afterEach, beforeEach, mock, test} from 'node:test';

import type {AccountStatus} from '@n8n-werk/protocol/host-api/types';

interface RecordedImport {
  kind: 'meta' | 'threads';
  mode: string;
}

const syncCalls: {
  openCount: number;
  closeCount: number;
  imports: RecordedImport[];
  onOpen?: () => Promise<void> | void;
  onClose?: () => Promise<void> | void;
  onOpenExternal?: (url: string) => void;
} = {
  openCount: 0,
  closeCount: 0,
  imports: [],
};

mock.module('electron', {
  namedExports: {
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    },
    shell: {
      openExternal: async (url: string) => {
        syncCalls.onOpenExternal?.(url);
      },
    },
  },
});

mock.module('@n8n-werk/host/desktop', {
  namedExports: {
    EAGER_BLOB_PREFIXES: ['themes', 'skills', 'bots'],
    SYNC_BLOB_BATCH_BYTES: 2 * 1024 * 1024,
    SYNC_SMALL_BLOB_BYTES: 256 * 1024,
    SYNC_THREAD_BATCH_BYTES: 2 * 1024 * 1024,
    hostId: () => 'test-host-id',
    plainCipher: {encrypt: (s: string) => s, decrypt: (s: string) => s},
    measureStorage: async () => ({bytes: 0}),
    optimizeStorage: async () => {},
    openStorage: async () => {
      syncCalls.openCount += 1;
      await syncCalls.onOpen?.();

      return {
        storage: {
          threadLog: {
            read: async (id: string) => ({id, events: []}),
          },
          close: async () => {
            syncCalls.closeCount += 1;
            await syncCalls.onClose?.();
          },
        },
      };
    },
    buildSyncManifest: async () => ({
      version: 1,
      threads: {},
      blobs: {},
    }),
    diffSyncManifests: (source: {
      threads: Record<string, {events: number; version: number}>;
    }) => ({
      threadIds: Object.keys(source.threads ?? {}),
      alreadySyncedThreads: 0,
      blobKeys: [],
      alreadySyncedBlobs: 0,
      blobBytes: 0,
    }),
    exportSyncMeta: async () => ({
      version: 1,
      collections: {},
      documents: {},
      logs: {},
    }),
    importSyncMeta: async (
      _storage: unknown,
      _meta: unknown,
      mode: 'merge' | 'replace',
    ) => {
      syncCalls.imports.push({kind: 'meta', mode});

      return {records: 0, documents: 0, logEntries: 0};
    },
    importSyncThreadBatch: async (
      _storage: unknown,
      batch: {mode: 'merge' | 'replace'},
    ) => {
      syncCalls.imports.push({kind: 'threads', mode: batch.mode});

      return {written: 0, skipped: 0};
    },
    readSyncBlob: async () => null,
    writeSyncBlob: async () => {},
  },
});

// Signing in asks `gh` for its token. The machine's own can wait seconds for a keyring, as on CI, so these tests have
// one that answers at once.
const ghDir = mkdtempSync(join(tmpdir(), 'loop-account-gh-'));
writeFileSync(join(ghDir, 'gh'), '#!/bin/sh\necho gho_test\n');
chmodSync(join(ghDir, 'gh'), 0o755);
process.env.PATH = `${ghDir}${delimiter}${process.env.PATH ?? ''}`;
after(() => rmSync(ghDir, {recursive: true, force: true}));

const loadAccount = () => import('../src/main/account.ts');

/** Spins up a tiny local HTTP server to handle `/api/*` sync & sign-out routes. */
async function startFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{url: string; close: () => Promise<void>}> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(err => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function seedSignedInSession(
  dir: string,
  serverUrl: string,
  opts: {autoSync?: boolean; synced?: boolean | 'omit'} = {},
) {
  const synced = opts.synced === 'omit' ? undefined : (opts.synced ?? true);

  writeFileSync(
    join(dir, 'account-session.json'),
    JSON.stringify({
      serverUrl,
      ...(opts.autoSync !== undefined && {autoSync: opts.autoSync}),
      plain: {
        serverUrl,
        token: 'tok-test',
        email: 'user@example.com',
        name: 'Test User',
        accountId: 'acc-1',
        sessionId: 'sess-1',
        ...(synced !== undefined && {synced}),
      },
    }),
  );
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  throw new Error('Timed out waiting for condition.');
}

let tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-account-test-'));
  tempDirs.push(dir);

  return dir;
}

beforeEach(() => {
  syncCalls.openCount = 0;
  syncCalls.closeCount = 0;
  syncCalls.imports = [];
  syncCalls.onOpen = undefined;
  syncCalls.onClose = undefined;
  syncCalls.onOpenExternal = undefined;
});

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, {recursive: true, force: true});
  }

  tempDirs = [];
});

test('autoSync defaults to false and persists across restarts', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const emitted: AccountStatus[] = [];

  const first = new AccountManager(
    () => dir,
    s => emitted.push(s),
  );

  assert.equal(first.status().autoSync, false);

  const enabled = first.setAutoSync(true);
  assert.equal(enabled.autoSync, true);
  assert.equal(emitted.at(-1)?.autoSync, true);

  // Reloading from disk keeps autoSync enabled.
  const second = new AccountManager(
    () => dir,
    () => {},
  );

  assert.equal(second.status().autoSync, true);

  // Disabling persists false.
  second.setAutoSync(false);
  const third = new AccountManager(
    () => dir,
    () => {},
  );

  assert.equal(third.status().autoSync, false);
});

test('signOut with autoSync false skips cloud download and signs out immediately', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const paths: string[] = [];

  const srv = await startFakeServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true}));
  });

  try {
    seedSignedInSession(dir, srv.url, {autoSync: false});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    assert.equal(manager.status().signedIn, true);
    assert.equal(manager.status().autoSync, false);

    let onSignedOutCalls = 0;
    const after = await manager.signOut({
      onSignedOut: async () => {
        onSignedOutCalls += 1;
      },
    });

    assert.equal(after.signedIn, false);
    assert.equal(after.busy, undefined);
    assert.equal(after.syncProgress, undefined);
    assert.equal(onSignedOutCalls, 1);
    assert.equal(syncCalls.openCount, 0);
    assert.deepEqual(paths, ['/api/sign-out']);
  } finally {
    await srv.close();
  }
});

test('signOut with autoSync true downloads in merge mode and preserves local data', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();

  const srv = await startFakeServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/call') {
      res.end(JSON.stringify({threads: []}));
    } else if (req.url === '/api/sync/manifest') {
      res.end(
        JSON.stringify({
          version: 1,
          threads: {'t-cloud': {events: 2, version: 1}},
          blobs: {},
        }),
      );
    } else if (req.url === '/api/sync/threads/fetch') {
      res.end(
        JSON.stringify({
          version: 1,
          threads: {'t-cloud': {id: 't-cloud', events: []}},
        }),
      );
    } else if (req.url === '/api/sync/meta') {
      res.end(
        JSON.stringify({version: 1, collections: {}, documents: {}, logs: {}}),
      );
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  try {
    seedSignedInSession(dir, srv.url, {autoSync: true});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    const after = await manager.signOut({
      onSignedOut: async () => {},
    });

    assert.equal(after.signedIn, false);
    assert.equal(syncCalls.openCount, 1);
    assert.equal(syncCalls.closeCount, 1);
    assert.deepEqual(syncCalls.imports, [
      {kind: 'threads', mode: 'merge'},
      {kind: 'meta', mode: 'merge'},
    ]);
  } finally {
    await srv.close();
  }
});

test('signOut with autoSync true can skip sync mid-download without error', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const paths: string[] = [];
  let manifestArrived!: () => void;
  const manifestPromise = new Promise<void>(resolve => {
    manifestArrived = resolve;
  });

  const srv = await startFakeServer((req, res) => {
    paths.push(req.url ?? '');

    if (req.url === '/api/call') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({threads: []}));
    } else if (req.url === '/api/sync/manifest') {
      // Hold the manifest response open until the client aborts via cancelSync().
      manifestArrived();
    } else {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true}));
    }
  });

  try {
    seedSignedInSession(dir, srv.url, {autoSync: true});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    let onSignedOutCalls = 0;
    const signOutPromise = manager.signOut({
      onSignedOut: async () => {
        onSignedOutCalls += 1;
      },
    });

    await manifestPromise;
    assert.equal(manager.status().busy, 'signing-out');
    assert.ok(manager.status().syncProgress);

    const skipped = manager.cancelSync();
    assert.equal(skipped.syncProgress, undefined);

    const after = await signOutPromise;
    assert.equal(after.signedIn, false);
    assert.equal(after.error, undefined);
    assert.equal(onSignedOutCalls, 1);
    assert.equal(syncCalls.closeCount, 1);
    assert.ok(paths.includes('/api/sign-out'));
    assert.equal(syncCalls.imports.length, 0);
  } finally {
    await srv.close();
  }
});

test('manual upload and download emit immediate progress, run in background, and support rapid cancel -> restart', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  let holdManifest = true;
  let manifestStarted!: () => void;
  const manifestStartedPromise = new Promise<void>(resolve => {
    manifestStarted = resolve;
  });

  const srv = await startFakeServer((req, res) => {
    if (req.url === '/api/sync/manifest' && holdManifest) {
      manifestStarted();

      return;
    }

    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/sync/manifest') {
      res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
    } else if (req.url === '/api/sync/meta') {
      res.end(
        JSON.stringify({version: 1, collections: {}, documents: {}, logs: {}}),
      );
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  try {
    seedSignedInSession(dir, srv.url, {autoSync: false});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    // Delay storage close slightly to exercise rapid cancel -> restart before close finishes.
    syncCalls.onClose = async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
    };

    // 1. Start manual upload: progress is returned immediately before openStorage resolves.
    const startedUpload = manager.startSyncUpload();
    assert.equal(startedUpload.syncProgress?.direction, 'upload');
    assert.equal(startedUpload.syncProgress?.stage, 'preparing');

    await manifestStartedPromise;

    // 2. Cancel upload, then IMMEDIATELY start a manual download while old storage is still closing.
    const cancelled = manager.cancelSync();
    assert.equal(cancelled.syncProgress, undefined);

    holdManifest = false;
    const startedDownload = manager.startSyncDownload();
    assert.equal(startedDownload.syncProgress?.direction, 'download');
    assert.equal(startedDownload.syncProgress?.stage, 'preparing');

    // Wait for the download to finish cleanly.
    await waitFor(() => manager.status().syncProgress === undefined);

    assert.equal(manager.status().error, undefined);
    assert.equal(syncCalls.openCount, 2);
    assert.equal(syncCalls.closeCount, 2);
    assert.deepEqual(syncCalls.imports, [{kind: 'meta', mode: 'merge'}]);
  } finally {
    await srv.close();
  }
});

test('startSyncUpload and startSyncDownload reject when signed out', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const manager = new AccountManager(
    () => dir,
    () => {},
  );

  assert.throws(() => manager.startSyncUpload(), /Sign in before/);
  assert.throws(() => manager.startSyncDownload(), /Sign in before/);
});

test('cancelSync during openStorage does not resurrect syncProgress', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
  });

  try {
    seedSignedInSession(dir, srv.url, {autoSync: false});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    let releaseOpen!: () => void;
    const openBlocked = new Promise<void>(resolve => {
      releaseOpen = resolve;
    });

    let openEntered!: () => void;
    const openEnteredPromise = new Promise<void>(resolve => {
      openEntered = resolve;
    });

    syncCalls.onOpen = async () => {
      openEntered();
      await openBlocked;
    };

    manager.startSyncUpload();
    await openEnteredPromise;

    // Cancel while openStorage() is still pending.
    manager.cancelSync();
    assert.equal(manager.status().syncProgress, undefined);

    // Let openStorage() resolve; storage must close and syncProgress must stay undefined.
    releaseOpen();
    await waitFor(() => syncCalls.closeCount === 1);
    assert.equal(manager.status().syncProgress, undefined);
    assert.equal(manager.status().error, undefined);
  } finally {
    await srv.close();
  }
});

test('signIn with autoSync false keeps local host active until initial upload completes, and skip sync rolls back to local', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  let holdManifest = false;
  let manifestReached!: () => void;
  const manifestReachedPromise = new Promise<void>(resolve => {
    manifestReached = resolve;
  });

  const srv = await startFakeServer((req, res) => {
    if (req.url === '/auth/token') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          token: 'tok-new',
          account: {id: 'acc-2', email: 'new@example.com', name: 'New User'},
          session: {id: 'sess-2'},
        }),
      );

      return;
    }

    if (req.url === '/api/sync/manifest' && holdManifest) {
      manifestReached();

      return;
    }

    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/sync/manifest') {
      res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  syncCalls.onOpenExternal = startUrl => {
    const parsed = new URL(startUrl);
    const redirect = parsed.searchParams.get('redirect');
    assert.ok(redirect);
    void fetch(`${redirect}?code=auth-code-123`).catch(() => {});
  };

  try {
    // Part 1: autoSync false -> signIn stays on local host and never resets user state.
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    let beforeExportCalls = 0;
    let rollbackCalls = 0;
    let onSignedInCalls = 0;
    let onSignedOutCalls = 0;

    const signedIn = await manager.signIn(srv.url, {
      beforeExportLocal: async () => {
        beforeExportCalls += 1;
      },
      rollbackLocal: async () => {
        rollbackCalls += 1;
      },
      onSignedIn: async () => {
        onSignedInCalls += 1;
      },
    });

    assert.equal(signedIn.signedIn, true);
    assert.equal(signedIn.cloudActive, false);
    assert.equal(signedIn.pendingInitialSync, true);
    assert.equal(manager.usesRemoteHost, false);
    assert.equal(signedIn.account?.email, 'new@example.com');
    assert.equal(beforeExportCalls, 0);
    assert.equal(onSignedInCalls, 0);
    assert.equal(syncCalls.openCount, 0);

    // Triggering initial upload pauses local host, uploads, and switches to cloud once complete.
    manager.startSyncUpload({
      beforeExportLocal: async () => {
        beforeExportCalls += 1;
      },
      rollbackLocal: async () => {
        rollbackCalls += 1;
      },
      onSignedIn: async () => {
        onSignedInCalls += 1;
      },
    });

    await waitFor(() => manager.status().syncProgress === undefined);
    assert.equal(beforeExportCalls, 1);
    assert.equal(onSignedInCalls, 1);
    assert.equal(rollbackCalls, 0);
    assert.equal(manager.usesRemoteHost, true);
    assert.equal(manager.status().cloudActive, true);
    assert.equal(manager.status().pendingInitialSync, undefined);

    // Part 2: autoSync true -> signIn starts upload, user clicks Skip sync -> rolls back to local host.
    await manager.signOut({
      onSignedOut: async () => {
        onSignedOutCalls += 1;
      },
    });

    assert.equal(onSignedOutCalls, 1);

    manager.setAutoSync(true);
    holdManifest = true;

    const signInPromise = manager.signIn(srv.url, {
      beforeExportLocal: async () => {
        beforeExportCalls += 1;
      },
      rollbackLocal: async () => {
        rollbackCalls += 1;
      },
      onSignedIn: async () => {
        onSignedInCalls += 1;
      },
    });

    await manifestReachedPromise;
    assert.equal(manager.status().busy, 'uploading');
    manager.cancelSync();

    const afterSkip = await signInPromise;
    assert.equal(afterSkip.signedIn, true);
    assert.equal(afterSkip.cloudActive, false);
    assert.equal(afterSkip.pendingInitialSync, true);
    assert.equal(manager.usesRemoteHost, false);
    assert.equal(afterSkip.busy, undefined);
    assert.equal(afterSkip.syncProgress, undefined);
    assert.equal(afterSkip.error, undefined);
    assert.equal(onSignedInCalls, 1);
    assert.equal(rollbackCalls, 1);
    assert.equal(syncCalls.closeCount, 2);

    // Signing out while still on local host does not reboot/reload the local host.
    await manager.signOut({
      onSignedOut: async () => {
        onSignedOutCalls += 1;
      },
    });

    assert.equal(onSignedOutCalls, 1);
  } finally {
    await srv.close();
  }
});

test('signIn rolls back local host if onSignedIn throws', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();

  const srv = await startFakeServer((req, res) => {
    if (req.url === '/auth/token') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          token: 'tok-fail',
          account: {id: 'acc-3', email: 'fail@example.com'},
          session: {id: 'sess-3'},
        }),
      );

      return;
    }

    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/sync/manifest') {
      res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  syncCalls.onOpenExternal = startUrl => {
    const parsed = new URL(startUrl);
    const redirect = parsed.searchParams.get('redirect');
    assert.ok(redirect);
    void fetch(`${redirect}?code=auth-code-fail`).catch(() => {});
  };

  try {
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    manager.setAutoSync(true);

    let rolledBack = 0;

    await assert.rejects(
      () =>
        manager.signIn(srv.url, {
          beforeExportLocal: async () => {},
          rollbackLocal: async () => {
            rolledBack += 1;
          },
          onSignedIn: async () => {
            throw new Error('Bridge connect failed');
          },
        }),
      /Bridge connect failed/,
    );

    assert.equal(rolledBack, 1);
    assert.equal(manager.status().signedIn, false);
    assert.equal(manager.status().error, 'Bridge connect failed');
  } finally {
    await srv.close();
  }
});

test('signIn without completed initial sync never calls updateSettings via syncGhToken before upload finishes', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const apiCalls: string[] = [];

  const srv = await startFakeServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/auth/token') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          token: 'tok-gh-timing',
          account: {id: 'acc-gh', email: 'gh@example.com'},
          session: {id: 'sess-gh'},
        }),
      );

      return;
    }

    if (req.url === '/api/call') {
      apiCalls.push(rawBody);
    }

    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/sync/manifest') {
      res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  syncCalls.onOpenExternal = startUrl => {
    const parsed = new URL(startUrl);
    const redirect = parsed.searchParams.get('redirect');
    assert.ok(redirect);
    void fetch(`${redirect}?code=auth-code-gh`).catch(() => {});
  };

  try {
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    // Sign in with autoSync false: initial sync has not run yet.
    const status = await manager.signIn(srv.url, {
      beforeExportLocal: async () => {},
      onSignedIn: async () => {},
    });

    assert.equal(status.signedIn, true);
    assert.equal(status.pendingInitialSync, true);
    assert.equal(apiCalls.length, 0);

    // Background and forced syncGhToken() must both no-op while pendingInitialSync is true.
    const bgSync = await manager.syncGhToken();
    assert.equal(bgSync.status, 'missing');
    const forcedSync = await manager.syncGhToken(true);
    assert.equal(forcedSync.status, 'missing');
    assert.equal(apiCalls.length, 0);
  } finally {
    await srv.close();
  }
});

test('legacy session without synced flag stays on local host until initial cutover completes', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();

  seedSignedInSession(dir, 'http://127.0.0.1:4317', {synced: 'omit'});
  const manager = new AccountManager(
    () => dir,
    () => {},
  );

  assert.equal(manager.usesRemoteHost, false);
  assert.equal(manager.status().signedIn, true);
  assert.equal(manager.status().cloudActive, false);
  assert.equal(manager.status().pendingInitialSync, true);
});

test('manual initial upload rolls back local host and stays unsynced if onSignedIn throws', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();

  const srv = await startFakeServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/api/sync/manifest') {
      res.end(JSON.stringify({version: 1, threads: {}, blobs: {}}));
    } else {
      res.end(JSON.stringify({ok: true}));
    }
  });

  try {
    seedSignedInSession(dir, srv.url, {synced: false});
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    let beforeExportCalls = 0;
    let rollbackCalls = 0;

    manager.startSyncUpload({
      beforeExportLocal: async () => {
        beforeExportCalls += 1;
      },
      rollbackLocal: async () => {
        rollbackCalls += 1;
      },
      onSignedIn: async () => {
        throw new Error('Remote connect failed');
      },
    });

    await waitFor(() => manager.status().syncProgress === undefined);
    assert.equal(beforeExportCalls, 1);
    assert.equal(rollbackCalls, 1);
    assert.equal(manager.usesRemoteHost, false);
    assert.equal(manager.status().signedIn, true);
    assert.equal(manager.status().cloudActive, false);
    assert.equal(manager.status().pendingInitialSync, true);
    assert.equal(manager.status().error, 'Remote connect failed');
  } finally {
    await srv.close();
  }
});

test('deferLoad waits for init(), and unreadable encrypted session preserves file and surfaces unexpectedSignOut', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const sessionPath = join(dir, 'account-session.json');
  const rawPayload = JSON.stringify({
    encrypted: Buffer.from('opaque-ciphertext').toString('base64'),
    serverUrl: 'https://loop.example.com',
    autoSync: false,
  });

  writeFileSync(sessionPath, rawPayload);

  const manager = new AccountManager(
    () => dir,
    () => {},
    {deferLoad: true},
  );

  // Before init(), nothing has been loaded or flagged.
  assert.equal(manager.status().signedIn, false);
  assert.equal(manager.status().unexpectedSignOut, undefined);

  // After init(), safeStorage.isEncryptionAvailable() is false in this test harness, so decryption cannot run.
  manager.init();
  const st = manager.status();
  assert.equal(st.signedIn, false);
  assert.ok(st.unexpectedSignOut?.reason);

  // Calling setServerUrl must NOT overwrite the unreadable session file on disk.
  manager.setServerUrl('https://other.example.com');
  const {readFileSync} = await import('node:fs');
  assert.equal(readFileSync(sessionPath, 'utf8'), rawPayload);

  // Dismissing clears unexpectedSignOut.
  const afterDismiss = manager.dismissUnexpectedSignOut();
  assert.equal(afterDismiss.unexpectedSignOut, undefined);
});

test('handleUnauthorized ignores 500s and only signs out + sets unexpectedSignOut on confirmed 401', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  let meStatus = 500;

  const srv = await startFakeServer((req, res) => {
    if (req.url === '/api/me') {
      res.writeHead(meStatus, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          error: meStatus === 401 ? 'Sign in first.' : 'DB down',
        }),
      );

      return;
    }

    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true}));
  });

  try {
    seedSignedInSession(dir, srv.url, {synced: true});
    const events: AccountStatus[] = [];
    const manager = new AccountManager(
      () => dir,
      s => events.push(s),
    );

    let signedOutCalls = 0;

    // Transient 500 on /api/me must NOT log the user out.
    await manager.handleUnauthorized({
      onSignedOut: async () => {
        signedOutCalls += 1;
      },
    });

    assert.equal(signedOutCalls, 0);
    assert.equal(manager.status().signedIn, true);
    assert.equal(manager.status().unexpectedSignOut, undefined);

    // Confirmed 401 on /api/me clears the session, sets unexpectedSignOut, and triggers onSignedOut.
    meStatus = 401;
    await manager.handleUnauthorized({
      onSignedOut: async () => {
        signedOutCalls += 1;
      },
    });

    assert.equal(signedOutCalls, 1);
    assert.equal(manager.status().signedIn, false);
    assert.equal(manager.status().unexpectedSignOut?.email, 'user@example.com');
    assert.ok(manager.status().unexpectedSignOut?.reason);

    // Dismissing clears the notice.
    const dismissed = manager.dismissUnexpectedSignOut();
    assert.equal(dismissed.unexpectedSignOut, undefined);
  } finally {
    await srv.close();
  }
});

test('cancelSignIn while waiting for the browser resolves signIn signed out with no busy or error', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const events: AccountStatus[] = [];
  let opened = false;
  let tokenCalls = 0;

  const srv = await startFakeServer((req, res) => {
    if (req.url === '/auth/token') tokenCalls += 1;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true}));
  });

  syncCalls.onOpenExternal = () => {
    opened = true;
  };

  try {
    const manager = new AccountManager(
      () => dir,
      s => events.push(s),
    );

    let onSignedInCalls = 0;
    const signInPromise = manager.signIn(srv.url, {
      beforeExportLocal: async () => {},
      onSignedIn: async () => {
        onSignedInCalls += 1;
      },
    });

    await waitFor(() => opened);
    assert.equal(manager.status().busy, 'signing-in');

    const cancelled = manager.cancelSignIn();
    assert.equal(cancelled.busy, undefined);
    assert.equal(cancelled.error, undefined);
    assert.equal(cancelled.signedIn, false);

    const result = await signInPromise;
    assert.equal(result.signedIn, false);
    assert.equal(result.busy, undefined);
    assert.equal(result.error, undefined);
    assert.equal(manager.status().busy, undefined);
    assert.equal(manager.status().error, undefined);
    assert.equal(events.at(-1)?.busy, undefined);
    assert.equal(events.at(-1)?.error, undefined);
    assert.equal(onSignedInCalls, 0);
    assert.equal(tokenCalls, 0);
  } finally {
    await srv.close();
  }
});

test('cancelSignIn when no sign-in is active changes nothing', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  const events: AccountStatus[] = [];

  const manager = new AccountManager(
    () => dir,
    s => events.push(s),
  );

  const before = manager.status();
  const result = manager.cancelSignIn();

  assert.deepEqual(result, before);
  assert.equal(events.length, 0);
});

test('signing in again after a cancel completes', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  let attempt = 0;

  const srv = await startFakeServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});

    if (req.url === '/auth/token') {
      res.end(
        JSON.stringify({
          token: 'tok-new',
          account: {id: 'acc-2', email: 'new@example.com'},
          session: {id: 'sess-2'},
        }),
      );

      return;
    }

    res.end(JSON.stringify({ok: true}));
  });

  syncCalls.onOpenExternal = startUrl => {
    attempt += 1;
    if (attempt === 1) return;
    const redirect = new URL(startUrl).searchParams.get('redirect');
    assert.ok(redirect);
    void fetch(`${redirect}?code=auth-code-123`).catch(() => {});
  };

  try {
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    const hooks = {
      beforeExportLocal: async () => {},
      onSignedIn: async () => {},
    };

    const first = manager.signIn(srv.url, hooks);
    await waitFor(() => attempt === 1);
    manager.cancelSignIn();
    assert.equal((await first).signedIn, false);

    const second = await manager.signIn(srv.url, hooks);
    assert.equal(second.signedIn, true);
    assert.equal(second.account?.email, 'new@example.com');
    assert.equal(second.error, undefined);
  } finally {
    await srv.close();
  }
});

test('a newer signIn replacing a waiting one still rejects the older attempt', async () => {
  const {AccountManager} = await loadAccount();
  const dir = makeTempDir();
  let attempt = 0;

  const srv = await startFakeServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(
      JSON.stringify({
        token: 'tok-new',
        account: {id: 'acc-2', email: 'new@example.com'},
        session: {id: 'sess-2'},
      }),
    );
  });

  syncCalls.onOpenExternal = startUrl => {
    attempt += 1;
    if (attempt === 1) return;
    const redirect = new URL(startUrl).searchParams.get('redirect');
    assert.ok(redirect);
    void fetch(`${redirect}?code=auth-code-123`).catch(() => {});
  };

  try {
    const manager = new AccountManager(
      () => dir,
      () => {},
    );

    const hooks = {
      beforeExportLocal: async () => {},
      onSignedIn: async () => {},
    };

    const first = manager.signIn(srv.url, hooks);
    const firstOutcome = first.then(
      () => 'resolved',
      (err: Error) => err.message,
    );

    await waitFor(() => attempt === 1);

    const second = await manager.signIn(srv.url, hooks);
    assert.equal(second.signedIn, true);
    assert.equal(await firstOutcome, 'Sign-in cancelled.');
  } finally {
    await srv.close();
  }
});
