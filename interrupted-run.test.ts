// Throwaway Prepare evidence. Run from packages/host of the tree under test:
//   node --import tsx --import ./raw-loader.mjs --test <this file>
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, readdirSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const url = (p: string) => pathToFileURL(join(process.cwd(), 'src', p)).href;
const src = (p: string) => import(url(p));
const {deduplicatePreviewDir, readPreviewManifest, readPreviewFileBytes} = await src('canvas/preview-cas.ts');
const {optimizeStorage, sweepOrphanPreviewAssets} = await src('data/optimize-storage.ts');
const {createHost} = await src('create-host.ts');
const {memoryStorage} = await src('data/memory-storage.ts');
const {sweepOrphanedStorage} = await src('threads/archive-purge.ts');
const {plainCipher} = await src('key-cipher.ts');
const {passthroughImages} = await src('env.ts');

const stored = (data: string) => {
  const d = join(data, 'preview-assets');
  return existsSync(d) ? readdirSync(d).filter(f => f.endsWith('.gz')).sort() : [];
};
const age = async (data: string) => {
  const old = new Date(Date.now() - 2 * 3600_000);
  for (const f of stored(data)) await utimes(join(data, 'preview-assets', f), old, old);
};
const pageDir = (data: string, thread: string, key = 'p1') => join(data, 'threads', thread, 'previews', key);
async function plain(data: string, thread: string, files: Record<string, string>, key = 'p1') {
  const dir = pageDir(data, thread, key);
  await mkdir(dir, {recursive: true});
  for (const [n, t] of Object.entries(files)) await writeFile(join(dir, n), t);
  return dir;
}
async function saved(data: string, thread: string, files: Record<string, string>, key = 'p1') {
  const dir = await plain(data, thread, files, key);
  const m = await deduplicatePreviewDir(dir, data);
  return {dir, hashes: Object.values(m.files).map((f: any) => `${f.sha256}.gz`)};
}
/** The folder the current version leaves when stopped after storing a.js: a.js stored and gone, index.html still there, no list. */
async function half(data: string, thread: string, first = '// first') {
  const p = await saved(data, thread, {'a.js': first});
  await rm(join(p.dir, 'manifest.json'));
  await writeFile(join(p.dir, 'index.html'), '<p>second</p>');
  return p;
}
function temp(name: string, fn: (data: string) => Promise<void>) {
  test(name, async () => {
    const data = await mkdtemp(join(tmpdir(), 'half-saved-'));
    try {
      await fn(data);
    } finally {
      await rm(data, {recursive: true, force: true});
    }
  });
}
const kept = (data: string, hashes: string[]) => hashes.every(h => stored(data).includes(h));


// Old plain pages, nothing half saved: what a stopped run leaves, and what a rerun does with it.
async function report(name: string, data: string, ids: string[]) {
  const listed = async () => (await Promise.all(ids.map(t => readPreviewManifest(pageDir(data, t))))).filter(Boolean).length;
  const before = await listed();
  const rerun = await optimizeStorage(data);
  const after = await listed();
  // A file only a deleted conversation used.
  const gone = await saved(data, 'gone', {'index.html': '<p>gone</p>'});
  await rm(join(data, 'threads', 'gone'), {recursive: true});
  await age(data);
  await optimizeStorage(data);
  const paused = kept(data, gone.hashes);
  console.log(`${name}: ${ids.length} pages; moved before stop ${before}, by rerun ${rerun.previewsMigrated}; still plain ${ids.length - after}; clean-up paused: ${paused}`);
  for (const t of ids)
    assert.equal(String(await readPreviewFileBytes(pageDir(data, t), 'index.html', {dataDir: data})), page(t), t + ' unreadable');
  assert.ok(before > 0 && before < ids.length, 'the stop did not land partway');
  assert.equal(ids.length - after, 0, 'pages left plain after the rerun');
}
const page = (t: string) => `<p>${t}</p>${t.repeat(3000)}`;
const many = async (data: string, n: number) => {
  const ids = Array.from({length: n}, (_, i) => 't' + String(i).padStart(3, '0'));
  for (const t of ids) await plain(data, t, {'index.html': page(t)});
  return ids;
};

temp('A full run, no stop: clean-up works afterwards', async data => {
  const ids = await many(data, 5);
  await optimizeStorage(data);
  const gone = await saved(data, 'gone', {'index.html': '<p>gone</p>'});
  await rm(join(data, 'threads', 'gone'), {recursive: true});
  await age(data);
  await optimizeStorage(data);
  console.log('A: clean-up paused: ' + kept(data, gone.hashes));
  assert.ok(!kept(data, gone.hashes));
});

temp('B full run stopped by the abort signal, then rerun', async data => {
  const ids = await many(data, 5);
  await optimizeStorage(data, {signal: {get aborted() { return stored(data).length >= 2; }} as AbortSignal});
  await report('B abort', data, ids);
});

temp('C full run killed, then rerun', async data => {
  const ids = await many(data, 300);
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './raw-loader.mjs', '-e',
    `import(${JSON.stringify(url('data/optimize-storage.ts'))}).then(m => m.optimizeStorage(${JSON.stringify(data)}))`], {stdio: 'ignore'});
  const done = new Promise(r => child.on('exit', (code, signal) => r(signal ?? code)));
  const until = Date.now() + 30_000;
  while (stored(data).length < 20 && Date.now() < until) await new Promise(r => setTimeout(r, 1));
  child.kill('SIGKILL');
  assert.equal(await done, 'SIGKILL');
  const cut = ids.filter(t => readdirSync(pageDir(data, t)).length === 0);
  console.log('C: page caught between its last file and its list: ' + cut.length);
  await report('C kill', data, ids.filter(t => !cut.includes(t)));
});

temp('D batches of one', async data => {
  const ids = await many(data, 5);
  await optimizeStorage(data, {limitThreads: 1});
  await report('D batches', data, ids);
});

if (process.env.MARK) {
  const old = (p: string) => import(pathToFileURL(join(process.env.BASE!, 'packages/host/src', p)).href);

  temp('E marked list: read by this and the older version, uploaded unchanged', async data => {
    const p = await half(data, 'live');
    await optimizeStorage(data);
    const raw = await readFile(join(p.dir, 'manifest.json'), 'utf8');
    assert.equal(JSON.parse(raw).mayMissFiles, true);
    const cas = await old('canvas/preview-cas.ts');
    for (const read of [readPreviewFileBytes, cas.readPreviewFileBytes])
      assert.equal(String(await read(p.dir, 'index.html', {dataDir: data})), '<p>second</p>');
    const up = new Map<string, any>();
    await cas.uploadPreviewToBlobs(p.dir, 'live', 'p1', {put: async (k: string, b: any) => void up.set(k, b)} as any, data);
    assert.equal(String(up.get('threads/live/previews/p1/manifest.json')), raw);
  });

  temp('F older version cleans up: marked and unlisted folders lose the same file', async data => {
    const {optimizeStorage: oldOptimize} = await old('data/optimize-storage.ts');
    const lost: boolean[] = [];
    for (const mark of [false, true]) {
      const d = join(data, String(mark));
      const p = await half(d, 'live');
      if (mark) await optimizeStorage(d);
      await age(d);
      await oldOptimize(d);
      lost.push(!kept(d, p.hashes));
    }
    console.log(`F: older version deletes the file: unlisted ${lost[0]}, marked ${lost[1]}`);
    assert.equal(lost[0], lost[1]);
  });
}

temp('G stopped while writing the list (empty manifest.json): files kept, page unreadable', async data => {
  const p = await saved(data, 'live', {'index.html': '<p>x</p>'});
  await writeFile(join(p.dir, 'manifest.json'), '');
  await age(data);
  await optimizeStorage(data);
  console.log('G: kept ' + kept(data, p.hashes) + ', readable ' + Boolean(await readPreviewFileBytes(p.dir, 'index.html', {dataDir: data})));
  assert.ok(kept(data, p.hashes));
});

temp('H clean-up resumes once the doubtful conversation is deleted', async data => {
  const p = await half(data, 'live');
  await optimizeStorage(data);
  await rm(join(data, 'threads', 'live'), {recursive: true});
  await age(data);
  await optimizeStorage(data);
  assert.ok(!kept(data, p.hashes));
});
