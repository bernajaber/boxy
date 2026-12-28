import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {gunzipSync} from 'node:zlib';

import type {AccountSyncProgress} from '@n8n-werk/protocol/host-api/types';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
  refuseClientVersion,
} from '@n8n-werk/protocol/host-api/wire';

import {
  CloudSyncEngine,
  type CloudSyncState,
  observeStorage,
} from '../src/data/cloud-sync-engine';
import {fileStorage} from '../src/data/file-storage';
import {RemoteSyncWatcher} from '../src/data/remote-sync-watcher';
import {
  buildSyncManifest,
  exportSyncMeta,
  importSyncMeta,
  importSyncThreadBatch,
} from '../src/data/sync';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'werk-cloud-sync-engine-'));
  tempDirs.push(dir);

  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, {recursive: true, force: true});
  }
});

describe('collection document merge in importSyncMeta', () => {
  it('merges bots.json, todos.json, and mcp/servers.json by id/key keeping newer updatedAt', async () => {
    const srcDir = makeDir();
    const dstDir = makeDir();
    const src = fileStorage(srcDir);
    const dst = fileStorage(dstDir);

    await dst.documents.write(
      'bots.json',
      JSON.stringify([
        {id: 'bot-cloud', name: 'Cloud Bot', updatedAt: 100},
        {id: 'bot-shared', name: 'Older Cloud Name', updatedAt: 100},
      ]),
    );

    await src.documents.write(
      'bots.json',
      JSON.stringify([
        {id: 'bot-local', name: 'Local Bot', updatedAt: 200},
        {id: 'bot-shared', name: 'Newer Local Name', updatedAt: 300},
      ]),
    );

    await dst.documents.write(
      'mcp/servers.json',
      JSON.stringify({
        servers: {
          linear: {url: 'https://linear.example.com', updatedAt: 50},
        },
      }),
    );

    await src.documents.write(
      'mcp/servers.json',
      JSON.stringify({
        servers: {
          slack: {url: 'https://slack.example.com', updatedAt: 80},
        },
      }),
    );

    const meta = await exportSyncMeta(src);
    await importSyncMeta(dst, meta, 'merge');

    const mergedBots = JSON.parse((await dst.documents.read('bots.json'))!) as {
      id: string;
      name: string;
    }[];

    assert.equal(mergedBots.length, 3);
    assert.equal(
      mergedBots.find(b => b.id === 'bot-shared')?.name,
      'Newer Local Name',
    );

    assert.ok(mergedBots.some(b => b.id === 'bot-cloud'));
    assert.ok(mergedBots.some(b => b.id === 'bot-local'));

    const mergedMcp = JSON.parse(
      (await dst.documents.read('mcp/servers.json'))!,
    ) as {servers: Record<string, {url: string}>};

    assert.equal(mergedMcp.servers.linear?.url, 'https://linear.example.com');
    assert.equal(mergedMcp.servers.slack?.url, 'https://slack.example.com');

    await src.close();
    await dst.close();
  });
});

describe('CloudSyncEngine', () => {
  it('uploads local threads with syncingThreadIds progress and transitions to idle', async () => {
    const localDir = makeDir();
    const remoteDir = makeDir();
    const rawLocal = fileStorage(localDir);
    const remote = fileStorage(remoteDir);

    // Seed two local threads
    await rawLocal.threadLog.write('t-1', {
      history: [],
      events: [{type: 'user', text: 'hello 1', seq: 1} as never],
    });

    await rawLocal.threadLog.write('t-2', {
      history: [],
      events: [{type: 'user', text: 'hello 2', seq: 1} as never],
    });

    // The server has a longer month of usage than this computer, e.g. calls made before it updated.
    await rawLocal.logs.append('usage/2026-12.jsonl', [{v: 1, n: 1}]);
    await remote.logs.append('usage/2026-12.jsonl', [
      {v: 1, n: 1},
      {v: 1, n: 2},
    ]);

    // Fake cloud sync server backed by `remote` storage (enforcing API version header like apps/server/src/http.ts)
    const metaHostIds: unknown[] = [];
    const server = createServer(async (req, res) => {
      try {
        const versionError = refuseClientVersion(
          req.headers[API_VERSION_HEADER],
        );

        if (versionError) {
          res.writeHead(426, {
            'content-type': 'application/json',
            [API_VERSION_HEADER]: String(HOST_API_VERSION),
          });

          res.end(JSON.stringify({error: versionError}));

          return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks);
        const bodyBuf =
          req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;

        if (req.url === '/api/sync/manifest' && req.method === 'GET') {
          const manifest = await buildSyncManifest(remote, {
            dataDir: remoteDir,
          });

          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify(manifest));

          return;
        }

        if (req.url === '/api/sync/meta' && req.method === 'GET') {
          metaHostIds.push(req.headers['x-werk-host-id']);
          const meta = await exportSyncMeta(remote);
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify(meta));

          return;
        }

        if (req.url === '/api/sync/meta' && req.method === 'POST') {
          const parsed = JSON.parse(bodyBuf.toString('utf8'));
          await importSyncMeta(remote, parsed, 'merge');
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({ok: true}));

          return;
        }

        if (req.url === '/api/sync/threads' && req.method === 'POST') {
          const parsed = JSON.parse(bodyBuf.toString('utf8'));
          await importSyncThreadBatch(remote, parsed);
          res.writeHead(200, {'content-type': 'application/json'});
          res.end(JSON.stringify({ok: true}));

          return;
        }

        if (req.url === '/api/storage/events') {
          res.writeHead(200, {'content-type': 'text/event-stream'});

          return;
        }

        res.writeHead(404);
        res.end();
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const progressEvents: (AccountSyncProgress | undefined)[] = [];
    const states: CloudSyncState[] = [];
    const applied: string[] = [];

    const observed = observeStorage(rawLocal, () => () => {});
    const engine = new CloudSyncEngine({
      storage: rawLocal,
      dataDir: localDir,
      hostId: 'test-host',
      account: {serverUrl, token: 'test-token'},
      onRemoteApplied: async scope => {
        applied.push(`remote:${typeof scope === 'string' ? scope : 'thread'}`);
      },
      onLogsApplied: async streams => {
        applied.push(...streams.map(s => `logs:${s}`));
      },
      onProgress: p => progressEvents.push(p),
      onState: s => states.push(s),
    });

    try {
      engine.start();

      // Wait for engine to reach idle
      const deadline = Date.now() + 10_000;

      while (states.at(-1) !== 'idle' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }

      assert.equal(states.at(-1), 'idle');

      // The metadata fetch names this computer, so the server answers with its own folder paths.
      assert.ok(metaHostIds.length > 0);
      assert.ok(metaHostIds.every(id => id === 'test-host'));

      // The replaced usage month is reported before the rest of the app hears sync changed things, so it reads it.
      assert.deepEqual(applied.slice(0, 2), [
        'logs:usage/2026-12.jsonl',
        'remote:all',
      ]);

      assert.equal((await rawLocal.logs.read('usage/2026-12.jsonl')).length, 2);

      // Verify syncingThreadIds were reported during the thread upload stage
      const threadProgress = progressEvents.find(
        p => p?.stage === 'threads' && (p.syncingThreadIds?.length ?? 0) > 0,
      );

      assert.ok(threadProgress, 'expected syncingThreadIds during thread sync');
      assert.ok(threadProgress.syncingThreadIds!.includes('t-1'));
      assert.ok(threadProgress.syncingThreadIds!.includes('t-2'));

      // Verify both threads landed on the remote storage
      const remoteIds = await remote.threadLog.ids?.();
      assert.ok(remoteIds?.includes('t-1'));
      assert.ok(remoteIds?.includes('t-2'));
    } finally {
      engine.stop();
      server.close();
      await observed.close();
      await remote.close();
    }
  });

  it('refuses sync cleanly when the remote cloud server responds with an older v2 API version', async () => {
    const localDir = makeDir();
    const rawLocal = fileStorage(localDir);

    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        [API_VERSION_HEADER]: '2',
      });

      res.end(JSON.stringify({threads: {}, blobs: {}, collections: {}}));
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const states: CloudSyncState[] = [];
    const errors: (string | undefined)[] = [];
    const engine = new CloudSyncEngine({
      storage: rawLocal,
      dataDir: localDir,
      hostId: 'test-host',
      account: {serverUrl, token: 'test-token'},
      onProgress: () => {},
      onRemoteApplied: async () => {},
      onState: (s, err) => {
        states.push(s);
        errors.push(err);
      },
    });

    try {
      engine.start();

      const deadline = Date.now() + 5_000;

      while (states.at(-1) !== 'error' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }

      assert.equal(states.at(-1), 'error');
      assert.match(errors.at(-1) ?? '', /older version/i);
    } finally {
      engine.stop();
      server.closeAllConnections?.();
      server.close();
      await rawLocal.close();
    }
  });

  it('RemoteSyncWatcher invokes onVersionMismatch with server error message on HTTP 426', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(426, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({error: 'Please update Boxy to sync with Cloud.'}),
      );
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');

    let mismatchMessage: string | undefined;
    const watcher = new RemoteSyncWatcher({
      serverUrl: `http://127.0.0.1:${addr.port}`,
      token: 'test-token',
      onChange: () => {},
      onVersionMismatch: msg => {
        mismatchMessage = msg;
      },
    });

    try {
      watcher.start();
      const deadline = Date.now() + 3_000;

      while (!mismatchMessage && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }

      assert.equal(mismatchMessage, 'Please update Boxy to sync with Cloud.');
    } finally {
      watcher.stop();
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('keeps pending upload retry active when a remote pull recovers after HTTP 426', async () => {
    const localDir = makeDir();
    const rawLocal = fileStorage(localDir);

    let failMetaPull = true;
    const states: CloudSyncState[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/api/sync/meta' && req.method === 'GET') {
        if (failMetaPull) {
          res.writeHead(426, {'content-type': 'application/json'});
          res.end(JSON.stringify({error: 'Version mismatch'}));

          return;
        }

        res.writeHead(200, {
          'content-type': 'application/json',
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
        });

        res.end(
          JSON.stringify({
            collections: {},
            documents: {},
            logs: {},
            tombstones: {},
          }),
        );

        return;
      }

      if (url.pathname === '/api/sync/meta' && req.method === 'POST') {
        res.writeHead(500, {'content-type': 'application/json'});
        res.end(JSON.stringify({error: 'Upload failed'}));

        return;
      }

      res.writeHead(200, {
        'content-type': 'application/json',
        [API_VERSION_HEADER]: String(HOST_API_VERSION),
      });

      res.end(
        JSON.stringify({version: 1, threads: {}, blobs: {}, recordCounts: {}}),
      );
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bad addr');

    const engine = new CloudSyncEngine({
      storage: rawLocal,
      dataDir: localDir,
      hostId: 'test-host',
      account: {
        serverUrl: `http://127.0.0.1:${addr.port}`,
        token: 'test-token',
      },
      onProgress: () => {},
      onRemoteApplied: async () => {},
      onState: s => states.push(s),
    });

    try {
      const internal = engine as unknown as {
        initialSyncDone: boolean;
        dirtyMeta: boolean;
        retryTimer: unknown;
        remoteRetryTimer: unknown;
        handleRemoteChange: (scope: 'meta' | 'all') => Promise<void>;
        flushDirty: () => Promise<void>;
      };

      internal.initialSyncDone = true;

      // 1. Remote pull fails with 426 -> schedules remoteRetryTimer.
      await internal.handleRemoteChange('meta');
      assert.ok(internal.remoteRetryTimer, 'remoteRetryTimer should be armed');

      // 2. Local upload fails -> schedules upload retryTimer.
      internal.dirtyMeta = true;
      await internal.flushDirty();
      assert.ok(internal.retryTimer, 'upload retryTimer should be armed');

      // 3. Another remote pull succeeds -> clears remoteRetryTimer only, keeps upload retryTimer and does not report idle.
      failMetaPull = false;
      states.length = 0;
      await internal.handleRemoteChange('meta');
      assert.equal(internal.remoteRetryTimer, undefined);
      assert.ok(internal.retryTimer, 'upload retryTimer must remain active');
      assert.equal(
        states.includes('idle'),
        false,
        'must not report idle while upload retry is still pending',
      );
    } finally {
      engine.stop();
      server.closeAllConnections?.();
      server.close();
      await rawLocal.close();
    }
  });
});
