import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {gzipSync} from 'node:zlib';

import {
  PREVIEW_ASSETS_DIR,
  deduplicatePreviewDir,
  PREVIEW_MANIFEST_NAME,
  readPreviewFileBytes,
  readPreviewManifest,
} from '../src/canvas/preview-cas';
import {walkBlobFiles} from '../src/data/blob-sync';
import {
  measureStorage,
  optimizeStorage,
  sweepOrphanPreviewAssets,
} from '../src/data/optimize-storage';
import {ThreadFiles} from '../src/stores/workspace/thread-files';
import {TurnHistory} from '../src/threads/turn-history';

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'loop-optimize-storage-'));

  try {
    await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

test('optimizeStorage migrates legacy previews, gzips agents & turns, and is idempotent', async () => {
  await withTempDir(async dir => {
    const threadId = 'thread-old-1';
    const previewDir = join(dir, 'threads', threadId, 'previews', 'page-a');
    await mkdir(previewDir, {recursive: true});
    const html = `<!doctype html><html><body>${'Hello preview! '.repeat(200)}</body></html>`;
    await writeFile(join(previewDir, 'index.html'), html);
    await writeFile(
      join(previewDir, 'app.js'),
      'console.log("hi");\n'.repeat(300),
    );

    // Legacy uncompressed subagent log
    const agentsDir = join(dir, 'threads', `${threadId}.agents`);
    await mkdir(agentsDir, {recursive: true});
    const agentPayload = {
      id: 'sub-1',
      status: 'done',
      transcript: 'repeated log line\n'.repeat(500),
    };

    await writeFile(
      join(agentsDir, 'sub-1.json'),
      JSON.stringify(agentPayload),
    );

    // Legacy uncompressed turn patch + index.json
    const turnsDir = join(dir, 'threads', `${threadId}.turns`);
    await mkdir(turnsDir, {recursive: true});
    const patchBody = `diff --git a/foo.txt b/foo.txt\n+${'line\n'.repeat(500)}`;
    await writeFile(join(turnsDir, '001-repo.patch'), patchBody);
    await writeFile(
      join(turnsDir, 'index.json'),
      JSON.stringify({
        version: 1,
        turns: [
          {
            turn: 1,
            at: 1000,
            repos: {
              repo: {
                kind: 'patch',
                patch: '001-repo.patch',
                bytes: Buffer.byteLength(patchBody),
                files: ['foo.txt'],
              },
            },
          },
        ],
      }),
    );

    // measureStorage matches optimizeStorage beforeBytes / afterBytes
    const measuredBefore = await measureStorage(dir);

    // Dry run reports work without mutating disk
    const dry = await optimizeStorage(dir, {dryRun: true});
    assert.equal(measuredBefore.bytes, dry.beforeBytes);
    assert.equal(dry.previewsMigrated, 1);
    assert.equal(dry.agentsCompressed, 1);
    assert.equal(dry.turnsCompressed, 1);
    assert.equal(existsSync(join(previewDir, PREVIEW_MANIFEST_NAME)), false);
    assert.equal(existsSync(join(agentsDir, 'sub-1.json')), true);
    assert.equal(existsSync(join(turnsDir, '001-repo.patch')), true);

    // Real run optimizes and shrinks synced bytes
    const res = await optimizeStorage(dir);
    assert.equal(res.previewsMigrated, 1);
    assert.equal(res.agentsCompressed, 1);
    assert.equal(res.turnsCompressed, 1);
    assert.ok(res.afterBytes < res.beforeBytes, 'should reduce synced bytes');
    assert.equal(res.savedBytes, res.beforeBytes - res.afterBytes);
    assert.equal((await measureStorage(dir)).bytes, res.afterBytes);

    // Legacy preview is now CAS manifest and still readable via readPreviewFileBytes
    const manifest = await readPreviewManifest(previewDir);
    assert.ok(manifest, 'manifest.json should exist');
    const served = await readPreviewFileBytes(previewDir, 'index.html', {
      dataDir: dir,
    });

    assert.ok(served, 'index.html should resolve through CAS');
    assert.equal(served.toString('utf8'), html);

    // Subagent log is now .json.gz and readable via ThreadFiles.agentStore
    assert.equal(existsSync(join(agentsDir, 'sub-1.json')), false);
    assert.equal(existsSync(join(agentsDir, 'sub-1.json.gz')), true);
    const files = new ThreadFiles(join(dir, 'threads'));
    const loadedAgent = files.agentStore(threadId).load('sub-1');
    assert.deepEqual(loadedAgent, agentPayload);

    // Turn patch is now .patch.gz, index.json updated, and readable via TurnHistory.patch
    assert.equal(existsSync(join(turnsDir, '001-repo.patch')), false);
    assert.equal(existsSync(join(turnsDir, '001-repo.patch.gz')), true);
    const index = JSON.parse(
      await readFile(join(turnsDir, 'index.json'), 'utf8'),
    );

    assert.equal(index.turns[0].repos.repo.patch, '001-repo.patch.gz');
    const history = new TurnHistory(turnsDir, threadId);
    assert.equal(await history.patch('001-repo.patch.gz'), patchBody);
    // Old callers passing the legacy .patch name still resolve transparently
    assert.equal(await history.patch('001-repo.patch'), patchBody);

    // Second run is a no-op
    const second = await optimizeStorage(dir);
    assert.equal(second.previewsMigrated, 0);
    assert.equal(second.agentsCompressed, 0);
    assert.equal(second.turnsCompressed, 0);
    assert.equal(second.savedBytes, 0);
  });
});

test('ThreadFiles.agentStore writes new logs as .json.gz and reads both legacy .json and .json.gz', async () => {
  await withTempDir(async dir => {
    const threadsDir = join(dir, 'threads');
    const files = new ThreadFiles(threadsDir);
    const store = files.agentStore('thread-new');

    const record = {id: 'a1', hello: 'world', n: 42} as never;
    store.save(record);
    assert.equal(
      existsSync(join(threadsDir, 'thread-new.agents', 'a1.json.gz')),
      true,
    );

    assert.equal(
      existsSync(join(threadsDir, 'thread-new.agents', 'a1.json')),
      false,
    );

    assert.deepEqual(store.load('a1'), record);

    // Also drop a legacy .json file and verify load() reads both cleanly
    await writeFile(
      join(threadsDir, 'thread-new.agents', 'a0.json'),
      JSON.stringify({id: 'a0', legacy: true}),
    );

    assert.deepEqual(store.load('a0'), {id: 'a0', legacy: true});
  });
});

test('optimizeStorage respects limitThreads for safe small-batch runs', async () => {
  await withTempDir(async dir => {
    for (const id of ['t1', 't2', 't3']) {
      const agentsDir = join(dir, 'threads', `${id}.agents`);
      await mkdir(agentsDir, {recursive: true});
      await writeFile(
        join(agentsDir, 'a.json'),
        JSON.stringify({id, pad: 'x'.repeat(500)}),
      );
    }

    const first = await optimizeStorage(dir, {limitThreads: 1});
    assert.equal(first.agentsCompressed, 1);

    const rest = await optimizeStorage(dir);
    assert.equal(rest.agentsCompressed, 2);
  });
});

test('sweepOrphanPreviewAssets removes old unreferenced CAS blobs while keeping referenced & recent ones', async () => {
  await withTempDir(async dir => {
    const assetsDir = join(dir, PREVIEW_ASSETS_DIR);
    await mkdir(assetsDir, {recursive: true});

    const keepHash = 'a'.repeat(64);
    const orphanOldHash = 'b'.repeat(64);
    const orphanRecentHash = 'c'.repeat(64);

    await writeFile(join(assetsDir, `${keepHash}.gz`), gzipSync('keep'));
    await writeFile(join(assetsDir, `${orphanOldHash}.gz`), gzipSync('old'));
    await writeFile(join(assetsDir, `${orphanRecentHash}.gz`), gzipSync('new'));

    // Reference keepHash from a thread preview manifest
    const previewDir = join(dir, 'threads', 't1', 'previews', 'p1');
    await mkdir(previewDir, {recursive: true});
    await writeFile(
      join(previewDir, PREVIEW_MANIFEST_NAME),
      JSON.stringify({
        version: 1,
        files: {'index.html': {sha256: keepHash, size: 4}},
      }),
    );

    // Backdate the old orphan past the 5-minute grace window
    const oldTime = new Date(Date.now() - 10 * 60_000);
    await utimes(join(assetsDir, `${orphanOldHash}.gz`), oldTime, oldTime);

    const removed = await sweepOrphanPreviewAssets(dir);
    assert.equal(removed, 1);

    const remaining = (await readdir(assetsDir)).sort();
    assert.deepEqual(remaining, [`${keepHash}.gz`, `${orphanRecentHash}.gz`]);
  });
});

/** Saves a page for `threadId` and backdates its stored files past the grace window. */
async function savedPage(
  dir: string,
  threadId: string,
  files: Record<string, string>,
) {
  const root = join(dir, 'threads', threadId, 'previews', 'page');
  await mkdir(root, {recursive: true});

  for (const [name, text] of Object.entries(files))
    await writeFile(join(root, name), text);

  const manifest = await deduplicatePreviewDir(root, dir);
  const stored = Object.values(manifest.files).map(f =>
    join(dir, PREVIEW_ASSETS_DIR, `${f.sha256}.gz`),
  );

  const old = new Date(Date.now() - 10 * 60_000);
  for (const file of stored) await utimes(file, old, old);

  return {
    root,
    list: join(root, PREVIEW_MANIFEST_NAME),
    left: () => stored.filter(f => existsSync(f)).length,
  };
}

const damagedLists: Record<string, (list: string) => Promise<void>> = {
  missing: list => rm(list),
  empty: list => writeFile(list, ''),
  truncated: async list =>
    writeFile(list, (await readFile(list, 'utf8')).slice(0, 40)),
  'with one bad hash': async list => {
    const manifest = JSON.parse(await readFile(list, 'utf8'));
    manifest.files['app.js'].sha256 = 'nope';
    await writeFile(list, JSON.stringify(manifest));
  },
  // A folder in its place fails to read on every OS.
  unreadable: async list => {
    await rm(list);
    await mkdir(list);
  },
  'missing from a half-saved page': async list => {
    await rm(list);
    await writeFile(join(list, '..', 'index.html'), '<p>not stored yet</p>');
  },
  "replaced by the page's own manifest.json": list =>
    writeFile(list, '{"name":"Shop"}'),
};

for (const [name, damage] of Object.entries(damagedLists)) {
  test(`sweepOrphanPreviewAssets removes nothing while a page's list is ${name}, and resumes after repair`, async t => {
    const warn = t.mock.method(console, 'warn', () => {});

    await withTempDir(async dir => {
      const live = await savedPage(dir, 'live', {
        'index.html': '<p>live</p>',
        'app.js': 'live()',
      });

      const deleted = await savedPage(dir, 'deleted', {
        'index.html': '<p>deleted</p>',
      });

      await rm(join(dir, 'threads', 'deleted'), {recursive: true});
      const good = await readFile(live.list, 'utf8');
      await damage(live.list);

      assert.equal(await sweepOrphanPreviewAssets(dir, {dryRun: true}), 0);
      assert.equal(await sweepOrphanPreviewAssets(dir), 0);
      assert.equal(live.left(), 2);
      assert.equal(deleted.left(), 1);
      assert.equal(warn.mock.callCount(), 2);
      assert.match(
        String(warn.mock.calls[1]!.arguments[0]),
        /threads\/live\/previews\/page/,
      );

      await rm(live.list, {recursive: true, force: true});
      await writeFile(live.list, good);

      assert.equal(await sweepOrphanPreviewAssets(dir, {dryRun: true}), 1);
      assert.equal(await sweepOrphanPreviewAssets(dir), 1);
      assert.equal(live.left(), 2);
      assert.equal(deleted.left(), 0);
      assert.equal(warn.mock.callCount(), 2);
    });
  });
}

/** A page whose save stopped midway: `app.js` is stored and gone from the folder, `index.html` isn't stored, no list. */
async function halfSavedPage(dir: string, threadId: string) {
  const page = await savedPage(dir, threadId, {'app.js': 'half()'});
  await rm(page.list);
  await writeFile(join(page.root, 'index.html'), '<p>half</p>');

  return page;
}

async function plainPage(dir: string, threadId: string) {
  const root = join(dir, 'threads', threadId, 'previews', 'page');
  await mkdir(root, {recursive: true});
  await writeFile(join(root, 'index.html'), `<p>${threadId}</p>`);

  return root;
}

async function pageText(dir: string, root: string) {
  return String(await readPreviewFileBytes(root, 'index.html', {dataDir: dir}));
}

test('optimizeStorage keeps the stored files of a half-saved page until its thread is deleted', async t => {
  t.mock.method(console, 'warn', () => {});

  await withTempDir(async dir => {
    const half = await halfSavedPage(dir, 'half');

    const dry = await optimizeStorage(dir, {dryRun: true});
    const real = await optimizeStorage(dir);
    assert.equal(half.left(), 1);
    assert.equal(real.previewsMigrated, dry.previewsMigrated);
    assert.equal(real.previewAssetsRemoved, dry.previewAssetsRemoved);
    assert.equal(await pageText(dir, half.root), '<p>half</p>');

    // The page has a list now, so later runs must still know it can be incomplete.
    assert.equal(await sweepOrphanPreviewAssets(dir), 0);
    assert.equal((await optimizeStorage(dir)).previewAssetsRemoved, 0);
    assert.equal(half.left(), 1);

    await rm(join(dir, 'threads', 'half'), {recursive: true});
    await optimizeStorage(dir);
    assert.equal(half.left(), 0);
  });
});

test('optimizeStorage keeps a half-saved page file that a deleted thread also used', async t => {
  t.mock.method(console, 'warn', () => {});

  await withTempDir(async dir => {
    const half = await halfSavedPage(dir, 'half');
    await savedPage(dir, 'other', {'app.js': 'half()'});
    await optimizeStorage(dir);

    await rm(join(dir, 'threads', 'other'), {recursive: true});
    await optimizeStorage(dir);
    assert.equal(half.left(), 1);
  });
});

test('optimizeStorage moves every plain page in batches, and removes nothing while one may be incomplete', async t => {
  t.mock.method(console, 'warn', () => {});

  await withTempDir(async dir => {
    const ids = ['t1', 't2', 't3'];
    for (const id of ids) await plainPage(dir, id);

    for (let i = 0; i < ids.length; i++) {
      const batch = await optimizeStorage(dir, {limitThreads: 1});
      assert.equal(batch.previewsMigrated, 1);
    }

    for (const id of ids) {
      const root = join(dir, 'threads', id, 'previews', 'page');
      assert.ok(await readPreviewManifest(root));
      assert.equal(await pageText(dir, root), `<p>${id}</p>`);
    }

    const deleted = await savedPage(dir, 'deleted', {'index.html': 'deleted'});
    await rm(join(dir, 'threads', 'deleted'), {recursive: true});
    assert.equal((await optimizeStorage(dir)).previewAssetsRemoved, 0);
    assert.equal(deleted.left(), 1);
  });
});

test('optimizeStorage still removes files of deleted threads after moving all plain pages at once', async () => {
  await withTempDir(async dir => {
    const roots = [await plainPage(dir, 't1'), await plainPage(dir, 't2')];
    assert.equal((await optimizeStorage(dir)).previewsMigrated, 2);

    const deleted = await savedPage(dir, 'deleted', {'index.html': 'deleted'});
    await rm(join(dir, 'threads', 'deleted'), {recursive: true});
    assert.equal((await optimizeStorage(dir)).previewAssetsRemoved, 1);
    assert.equal(deleted.left(), 0);
    assert.equal(await pageText(dir, roots[0]!), '<p>t1</p>');
    assert.equal(await pageText(dir, roots[1]!), '<p>t2</p>');
  });
});

test('walkBlobFiles and copyForFork skip local-only browser screenshots and preview thumbs', async () => {
  await withTempDir(async dir => {
    const threadsDir = join(dir, 'threads');
    const tDir = join(threadsDir, 't1');
    await mkdir(join(tDir, 'browser'), {recursive: true});
    await mkdir(join(tDir, 'previews', 'p1.thumbs'), {recursive: true});
    await mkdir(join(tDir, 'previews', 'p1'), {recursive: true});

    await writeFile(join(tDir, 'browser', 'shot.png'), 'png');
    await writeFile(join(tDir, 'previews', 'p1.thumbs', 'thumb.png'), 'png');
    await writeFile(join(tDir, 'previews', 'p1', 'index.html'), '<html/>');
    await writeFile(join(tDir, 'attachment.png'), 'png');

    const synced = (await walkBlobFiles(dir)).map(f => f.key).sort();
    assert.deepEqual(synced, [
      'threads/t1/attachment.png',
      'threads/t1/previews/p1/index.html',
    ]);

    const files = new ThreadFiles(threadsDir);
    await files.copyForFork('t1', 't2', false);
    assert.equal(existsSync(join(threadsDir, 't2', 'attachment.png')), true);
    assert.equal(
      existsSync(join(threadsDir, 't2', 'previews', 'p1', 'index.html')),
      true,
    );

    assert.equal(existsSync(join(threadsDir, 't2', 'browser')), false);
    assert.equal(
      existsSync(join(threadsDir, 't2', 'previews', 'p1.thumbs')),
      false,
    );
  });
});
