// Memory benchmark: runs the built app (out/) against a throwaway copy of the user's data, opens the
// most recent threads one by one, and records memory per process at each stage.
// Usage: pnpm build && pnpm bench:memory [label] [threadCount]
// Must be launched via `electron --js-flags=--expose-gc scripts/bench-memory.cjs` (see package.json).
process.env.TELEMETRY_DISABLED = '1';
process.env.DO_NOT_TRACK = '1';
process.env.WERK_TEST = '1';
const {app} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const label = process.env.BENCH_LABEL || 'run';
const count = Number(process.env.BENCH_THREADS || 20);
const settle = Number(process.env.BENCH_SETTLE_MS || 2000);
const root = path.resolve(__dirname, '..');
const werkData = path.join(app.getPath('appData'), 'Boxy');
const realData = fs.existsSync(werkData)
  ? werkData
  : path.join(app.getPath('appData'), 'n8n Loop');

// Copy only what the app reads, so the benchmark never touches real data. Caches the app builds for itself
// (usage-cache.json, models-catalog.json) are kept between runs, so the first run measures a cold launch and later ones a normal launch;
// BENCH_COLD=1 always starts cold.
const tmp = path.join(os.tmpdir(), 'n8n-werk-bench');
const caches = ['usage-cache.json', 'models-catalog.json'];
if (process.env.BENCH_COLD === '1')
  fs.rmSync(tmp, {recursive: true, force: true});

for (const f of fs.existsSync(tmp) ? fs.readdirSync(tmp) : []) {
  if (!caches.includes(f))
    fs.rmSync(path.join(tmp, f), {recursive: true, force: true});
}

fs.mkdirSync(tmp, {recursive: true});
fs.writeFileSync(path.join(tmp, 'telemetry-disabled'), '1\n', 'utf8');

for (const f of [
  'settings.json',
  'workspace.json',
  'models-catalog.json',
  'threads',
  // The usage ledger: without it every launch imports all threads' usage again, a one-time cost real launches don't pay.
  'usage',
  // Saved keys and the renderer's UI state: without them the app opens on its first-run screen.
  'auth.json',
  'Local Storage',
]) {
  const src = path.join(realData, f);
  const dest = path.join(tmp, f);
  // Timestamps are kept: the app tells files' versions by them, and its caches would never match new ones.
  if (fs.existsSync(src) && !fs.existsSync(dest))
    fs.cpSync(src, dest, {recursive: true, preserveTimestamps: true});
}

// The app moves userData to the real "n8n Loop" folder unless it was given --user-data-dir (src/main/index.ts),
// so setPath alone would run the benchmark against real data. The switch makes it keep the copy.
app.commandLine.appendSwitch('user-data-dir', tmp);
app.setPath('userData', tmp);
app.once('ready', () => {
  if (app.getPath('userData') !== tmp) {
    console.error(
      `[bench] refusing to run: userData is ${app.getPath('userData')}, not the copy in ${tmp}`,
    );

    app.exit(1);
  }
});

// BENCH_PROFILE=1: sample the main process's allocations from launch until idle, and report the biggest allocators.
const inspector = require('node:inspector');
const profiler =
  process.env.BENCH_PROFILE === '1' ? new inspector.Session() : null;

const post = (method, params) =>
  new Promise((res, rej) =>
    profiler.post(method, params, (err, r) => (err ? rej(err) : res(r))),
  );

if (profiler) {
  profiler.connect();
  void post('HeapProfiler.startSampling', {
    samplingInterval: 4096,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
}

async function allocationReport() {
  const {profile} = await post('HeapProfiler.stopSampling');
  // Attribute each sample to the nearest frame in app code (or a package), summing self sizes.
  const totals = new Map();

  const walk = (node, owner) => {
    const {url, functionName, lineNumber} = node.callFrame;
    const where = url.includes('node_modules')
      ? url.replace(
          /.*node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+).*/,
          '$1',
        )
      : url.includes('/out/main/')
        ? `${functionName || '(anon)'} main:${lineNumber + 1}`
        : null;

    const here = where ?? owner;
    if (node.selfSize)
      totals.set(
        here ?? '(electron/node internals)',
        (totals.get(here ?? '(electron/node internals)') || 0) + node.selfSize,
      );
    for (const c of node.children) walk(c, here);
  };

  walk(profile.head, null);
  // Who calls the biggest app allocator: its chain of app frames, by bytes.
  const chains = new Map();

  const trace = (node, stack) => {
    const {url, functionName} = node.callFrame;
    const next = url.includes('/out/main/')
      ? [...stack, functionName || '(anon)']
      : stack;

    if (node.selfSize && next.at(-1) === process.env.BENCH_TRACE) {
      const key = next.slice(-8).join(' > ');
      chains.set(key, (chains.get(key) || 0) + node.selfSize);
    }

    for (const c of node.children) trace(c, next);
  };

  if (process.env.BENCH_TRACE) trace(profile.head, []);
  for (const [k, v] of chains)
    console.log(`[alloc] chain ${(v / 1048576).toFixed(1)}MB ${k}`);

  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([k, v]) => `${(v / 1048576).toFixed(1)}MB ${k}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const mb = kb => Math.round((kb / 1024) * 10) / 10;
const t0 = Date.now();

async function gc(win) {
  global.gc?.();

  try {
    if (!win.webContents.debugger.isAttached())
      win.webContents.debugger.attach();
    await win.webContents.debugger.sendCommand('HeapProfiler.collectGarbage');
  } catch {}

  await sleep(300);
}

async function sample(win, stage) {
  await gc(win);
  const byType = {};
  let total = 0;

  for (const m of app.getAppMetrics()) {
    const kb = m.memory.workingSetSize;
    total += kb;
    byType[m.type] = mb((byType[m.type] || 0) * 1024 + kb);
  }

  const mainHeap = process.memoryUsage();
  const {usedSize} = await win.webContents.debugger.sendCommand(
    'Runtime.getHeapUsage',
  );

  const r = await win.webContents.executeJavaScript(
    "({ dom: document.getElementsByTagName('*').length, iframes: document.getElementsByTagName('iframe').length })",
  );

  const s = {
    stage,
    totalMB: mb(total),
    byTypeMB: byType,
    mainHeapMB: Math.round(mainHeap.heapUsed / 1048576),
    mainRssMB: Math.round(mainHeap.rss / 1048576),
    mainHeapTotalMB: Math.round(mainHeap.heapTotal / 1048576),
    mainExternalMB: Math.round(mainHeap.external / 1048576),
    mainArrayBuffersMB: Math.round(mainHeap.arrayBuffers / 1048576),
    rendererHeapMB: Math.round(usedSize / 1048576),
    domNodes: r.dom,
    iframes: r.iframes,
  };

  console.log(
    `[bench] ${stage.padEnd(22)} total ${s.totalMB}MB  mainHeap ${s.mainHeapMB}MB  rendererHeap ${s.rendererHeapMB}MB  dom ${s.domNodes}`,
  );

  return s;
}

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', () =>
    run(win).catch(e => {
      console.error(e);
      app.exit(1);
    }),
  );
});

async function run(win) {
  const loadMs = Date.now() - t0;
  await sleep(3000);

  if (profiler) {
    for (const line of await allocationReport()) console.log(`[alloc] ${line}`);
    app.exit(0);

    return;
  }

  const samples = [await sample(win, 'idle')];

  const ws = await win.webContents.executeJavaScript(
    'window.n8nWerk.getWorkspace()',
  );

  const ids = ws.threads
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, count)
    .map(t => t.id);

  const sizesMB = ids.map(id => {
    const f = path.join(tmp, 'threads', `${id}.json`);

    return fs.existsSync(f)
      ? Math.round((fs.statSync(f).size / 1048576) * 100) / 100
      : 0;
  });

  const open = async id => {
    await win.webContents.executeJavaScript(
      `window.n8nWerk.openThread(${JSON.stringify(id)})`,
    );

    await sleep(settle);
  };

  for (let i = 0; i < ids.length; i++) {
    await open(ids[i]);
    if (i === 0 || i === 4 || i === 9)
      samples.push(await sample(win, `after ${i + 1} threads`));
  }

  samples.push(await sample(win, `after ${ids.length} threads`));
  for (const id of ids) await open(id);
  samples.push(await sample(win, 'second pass'));

  // Transcript render cost for the biggest thread on its own.
  const biggest = ids[sizesMB.indexOf(Math.max(...sizesMB))];
  const t = Date.now();
  await win.webContents.executeJavaScript(
    `window.n8nWerk.openThread(${JSON.stringify(biggest)})`,
  );

  await win.webContents.executeJavaScript(
    'new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)))',
  );

  const biggestOpenMs = Date.now() - t;
  await sleep(settle);
  samples.push(await sample(win, 'biggest thread open'));

  const out = {
    label,
    date: new Date().toISOString(),
    electron: process.versions.electron,
    threadsOpened: ids.length,
    threadFileSizesMB: sizesMB,
    windowLoadMs: loadMs,
    biggestThreadMB: Math.max(...sizesMB),
    biggestOpenMs,
    samples,
  };

  const dir = path.join(root, 'bench', 'results');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, `${label}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`[bench] wrote ${file}`);
  app.exit(0);
}

require(path.join(root, 'out', 'main', 'index.js'));
