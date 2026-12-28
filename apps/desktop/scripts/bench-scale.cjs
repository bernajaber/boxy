// Scale benchmark: runs the built app (out/) against a throwaway copy of the user's data and times the heavy paths
// (startup, workspace-wide operations, opening threads by size, scrolling back through the biggest one, a streamed
// turn from a local fake model, a terminal flood, git and search), with main-process event-loop use and renderer long
// tasks for each. BENCH_SCALE=k clones every thread k times, to see how the app grows with thread count.
// Usage: pnpm build && BENCH_LABEL=x BENCH_SCALE=1 pnpm bench:scale
// Nothing reaches a real model: every model role is pointed at the fake server before a turn runs.
process.env.TELEMETRY_DISABLED = '1';
process.env.DO_NOT_TRACK = '1';
process.env.WERK_TEST = '1';
const {app} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {monitorEventLoopDelay, performance} = require('node:perf_hooks');

const label = process.env.BENCH_LABEL || 'scale';
const scale = Number(process.env.BENCH_SCALE || 1);
const only = (process.env.BENCH_ONLY || '').split(',').filter(Boolean);
const root = path.resolve(__dirname, '..');
const werkData = path.join(app.getPath('appData'), 'Boxy');
const realData = fs.existsSync(werkData)
  ? werkData
  : path.join(app.getPath('appData'), 'n8n Loop');

const tmp = path.join(os.tmpdir(), `n8n-werk-bench-scale-${scale}`);
// BENCH_COLD_USAGE=1 leaves the usage cache and ledger behind, so launch rereads every thread file and imports their
// usage into a new ledger, as the first launch after the ledger shipped did.
const coldUsage = process.env.BENCH_COLD_USAGE === '1';

// --- Data copy -----------------------------------------------------------------------------------------------------
fs.rmSync(tmp, {recursive: true, force: true});
fs.mkdirSync(tmp, {recursive: true});
fs.writeFileSync(path.join(tmp, 'telemetry-disabled'), '1\n', 'utf8');

for (const f of [
  'settings.json',
  'workspace.json',
  'models-catalog.json',
  ...(coldUsage ? [] : ['usage-cache.json', 'usage']),
  'threads',
  'memory',
  // Saved keys and the renderer's UI state: without them the app opens on its first-run screen and renders no
  // threads. No model is ever called with the keys; every role is pointed at the fake server first.
  'auth.json',
  'Local Storage',
]) {
  const src = path.join(realData, f);
  if (fs.existsSync(src))
    fs.cpSync(src, path.join(tmp, f), {
      recursive: true,
      preserveTimestamps: true,
    });
}

if (scale > 1) {
  const wsFile = path.join(tmp, 'workspace.json');
  const ws = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
  const originals = ws.threads.slice();

  for (let k = 1; k < scale; k++) {
    for (const t of originals) {
      const src = path.join(tmp, 'threads', `${t.id}.json`);
      if (!fs.existsSync(src)) continue;
      const id = crypto.randomUUID();
      fs.linkSync(src, path.join(tmp, 'threads', `${id}.json`));
      ws.threads.push({...t, id, title: `${t.title} (${k})`});
    }
  }

  fs.writeFileSync(wsFile, JSON.stringify(ws));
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

const t0 = performance.now();
const cpu0 = process.cpuUsage();

// Where startup's time goes: when Electron was ready, the window was created, and its page loaded.
const bootMarks = {};
const bootMark = name =>
  (bootMarks[name] ??= Math.round(performance.now() - t0));

app.once('ready', () => bootMark('appReady'));

// BENCH_PROFILE_BOOT=1: a CPU profile of the main process from here until startup settles (including the work
// that runs after the window loads), summarised by function.
const profileBoot = process.env.BENCH_PROFILE_BOOT === '1';
const inspector = profileBoot
  ? new (require('node:inspector').Session)()
  : null;

if (inspector) {
  inspector.connect();
  inspector.post('Profiler.enable');
  inspector.post('Profiler.setSamplingInterval', {interval: 500});
  inspector.post('Profiler.start');
}

function stopBootProfile() {
  if (!inspector) return Promise.resolve();

  return win.webContents.debugger
    .sendCommand('Profiler.stop')
    .then(({profile}) => summarise('renderer', profile))
    .then(
      () =>
        new Promise(res =>
          inspector.post('Profiler.stop', (err, out) => {
            if (!err) summarise('main', out.profile);
            res();
          }),
        ),
    );
}

// BENCH_PROFILE_STREAM=1: a renderer CPU profile around opening the large threads (7MB and up) and the streamed turn
// in the biggest one, summarised by function, to see what the long tasks there are made of.
const profileStream = process.env.BENCH_PROFILE_STREAM === '1';

/** Runs `fn` with the renderer's CPU profiler on (when BENCH_PROFILE_STREAM is set) and summarises it as `name`. */
async function profiled(name, fn) {
  if (!profileStream) return fn();
  const dbg = win.webContents.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  await dbg.sendCommand('Profiler.enable');
  await dbg.sendCommand('Profiler.setSamplingInterval', {interval: 250});
  await dbg.sendCommand('Profiler.start');

  try {
    return await fn();
  } finally {
    const {profile} = await dbg.sendCommand('Profiler.stop');
    summarise(name, profile, 'step');
  }
}

/** Saves a CPU profile and prints its heaviest functions, by time including what they call and by their own time. */
function summarise(name, profile, kind = 'boot') {
  fs.writeFileSync(
    path.join(
      __dirname,
      '..',
      'bench',
      'results',
      `${label}-${kind}-${name.replace(/[^\w.-]+/g, '_')}.cpuprofile`,
    ),
    JSON.stringify(profile),
  );

  const busyIn = samples => {
    const self = new Map();

    for (const i of samples) {
      const id = profile.samples[i];
      self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0));
    }

    return self;
  };

  const all = profile.samples.map((_, i) => i);
  summariseSelf(`[${kind} profile ${name}]`, profile, busyIn(all));

  if (kind !== 'step') return;
  // The longest run of samples with no idle between them: in a step, that's the long task the bench reports.
  const idle = new Set(
    profile.nodes
      .filter(n => n.callFrame.functionName === '(idle)')
      .map(n => n.id),
  );

  let best = {start: 0, end: 0};
  let start = 0;

  for (const i of all) {
    if (idle.has(profile.samples[i])) start = i + 1;
    else if (i + 1 - start > best.end - best.start) best = {start, end: i + 1};
  }

  summariseSelf(
    `[${kind} profile ${name}] longest busy run`,
    profile,
    busyIn(all.slice(best.start, best.end)),
  );
}

/** Prints the heaviest functions of some samples (`self`: time per profile node), inclusive and by their own time. */
function summariseSelf(title, profile, self) {
  // Time per function including what it calls, so a slow boot step shows as the step, not as JSON.parse.
  const parent = new Map();
  for (const n of profile.nodes)
    for (const c of n.children ?? []) parent.set(c, n.id);
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const total = new Map();
  const selfFn = new Map();
  const key = n =>
    `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').slice(-3).join('/')}:${n.callFrame.lineNumber + 1}`;

  for (const [id, us] of self) {
    const n = byId.get(id);
    if (['(idle)', '(program)', '(root)'].includes(n.callFrame.functionName))
      continue;
    selfFn.set(key(n), (selfFn.get(key(n)) ?? 0) + us);
    const seen = new Set();

    for (let p = id; p !== undefined; p = parent.get(p)) {
      const k = key(byId.get(p));
      if (seen.has(k)) continue;
      seen.add(k);
      total.set(k, (total.get(k) ?? 0) + us);
    }
  }

  const top = (m, n) =>
    [...m]
      .filter(([k]) => !k.startsWith('(root)'))
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, v]) => `  ${String(Math.round(v / 1000)).padStart(6)}ms  ${k}`)
      .join('\n');

  const busy = [...selfFn.values()].reduce((a, b) => a + b, 0);
  console.log(
    `${title} busy ${Math.round(busy / 1000)}ms; total (inclusive)\n${top(total, 30)}\n${title} self\n${top(selfFn, 20)}`,
  );
}

// --- Measuring -----------------------------------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r1 = n => Math.round(n * 10) / 10;
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const loop = monitorEventLoopDelay({resolution: 10});
loop.enable();

// Installed in the renderer once: long tasks and frame gaps since the last mark, and a wait for it to go quiet.
const RENDERER_PROBE = `(() => {
  if (window.__bench) return;
  const b = window.__bench = {long: [], frames: [], t: performance.now()};
  new PerformanceObserver(l => { for (const e of l.getEntries()) b.long.push([e.startTime, e.duration]); })
    .observe({type: 'longtask', buffered: false});
  let last = performance.now();
  const tick = t => { b.frames.push(t - last); last = t; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  b.mark = () => { b.long = []; b.frames = []; b.t = performance.now(); };
  // Resolves once nothing long has run for quietMs (or after maxMs): when the last long task ended, from the mark.
  b.settle = (quietMs = 600, maxMs = 60000) => new Promise(res => {
    const check = () => {
      const now = performance.now();
      const lastEnd = b.long.reduce((m, [s, d]) => Math.max(m, s + d), b.t);
      if (now - lastEnd >= quietMs || now - b.t > maxMs) res(lastEnd - b.t);
      else setTimeout(check, 100);
    };
    setTimeout(check, 100);
  });
  b.read = () => {
    const long = b.long.map(([, d]) => d);
    const f = b.frames.slice(1);
    return {
      longTasks: long.length,
      longTotalMs: Math.round(long.reduce((a, x) => a + x, 0)),
      longMaxMs: Math.round(Math.max(0, ...long)),
      frames: f.length,
      worstFrameMs: Math.round(Math.max(0, ...f)),
      jankFrames: f.filter(x => x > 50).length,
      dom: document.getElementsByTagName('*').length,
    };
  };
})()`;

let win;
const js = (code, ms = 240000) =>
  Promise.race([
    win.webContents.executeJavaScript(code),
    sleep(ms).then(() => {
      throw new Error(`timed out after ${ms}ms: ${code.slice(0, 80)}`);
    }),
  ]);

async function rendererHeapMB() {
  try {
    if (!win.webContents.debugger.isAttached())
      win.webContents.debugger.attach();
    const {usedSize} = await win.webContents.debugger.sendCommand(
      'Runtime.getHeapUsage',
    );

    return Math.round(usedSize / 1048576);
  } catch {
    return null;
  }
}

async function memory(stage) {
  global.gc?.();

  try {
    await win.webContents.debugger.sendCommand('HeapProfiler.collectGarbage');
  } catch {}

  await sleep(300);
  const byType = {};
  let total = 0;

  for (const m of app.getAppMetrics()) {
    total += m.memory.workingSetSize;
    byType[m.type] = Math.round(
      (byType[m.type] || 0) + m.memory.workingSetSize / 1024,
    );
  }

  const s = {
    stage,
    totalMB: Math.round(total / 1024),
    byTypeMB: byType,
    mainHeapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
    rendererHeapMB: await rendererHeapMB(),
    dom: await js("document.getElementsByTagName('*').length"),
  };

  console.log(
    `[mem] ${stage.padEnd(28)} total ${s.totalMB}MB main ${s.mainHeapMB}MB renderer ${s.rendererHeapMB}MB dom ${s.dom}`,
  );

  return s;
}

// Runs one operation from the renderer (as the UI calls it) and reports its round trip, main-thread use while it ran,
// and what the renderer did until it went quiet.
async function measure(name, code, {settle = true, quietMs} = {}) {
  await js('window.__bench.mark()');
  loop.reset();
  const c0 = process.cpuUsage();
  const start = performance.now();
  let error = null;
  let bytes = null;

  try {
    bytes = await js(
      `Promise.resolve(${code}).then(r => { try { return r === undefined ? 0 : JSON.stringify(r).length } catch { return -1 } })`,
    );
  } catch (e) {
    error = String(e.message || e).slice(0, 200);
  }

  const ipcMs = performance.now() - start;
  const c = process.cpuUsage(c0);
  const quietAfterMs = settle
    ? await js(`window.__bench.settle(${quietMs ?? 600})`)
    : null;

  const renderer = await js('window.__bench.read()');
  const out = {
    name,
    ipcMs: r1(ipcMs),
    rendererQuietMs: quietAfterMs == null ? null : Math.round(quietAfterMs),
    mainCpuMs: Math.round((c.user + c.system) / 1000),
    mainLagMaxMs: Math.round(loop.max / 1e6),
    resultKB: bytes > 0 ? Math.round(bytes / 1024) : bytes,
    ...renderer,
    ...(error ? {error} : {}),
  };

  console.log(
    `[op] ${name.padEnd(40)} ipc ${String(out.ipcMs).padStart(8)}ms  quiet ${String(out.rendererQuietMs).padStart(6)}ms  mainCpu ${String(out.mainCpuMs).padStart(6)}ms  lagMax ${String(out.mainLagMaxMs).padStart(5)}ms  long ${out.longTotalMs}ms/${out.longTasks}  worstFrame ${out.worstFrameMs}ms  ${out.resultKB ?? ''}KB${error ? `  ERROR ${error}` : ''}`,
  );

  return out;
}

async function repeat(name, code, n = 3, opts) {
  const runs = [];
  for (let i = 0; i < n; i++)
    runs.push(await measure(`${name} #${i + 1}`, code, opts));

  return {
    name,
    runs,
    medianIpcMs: median(runs.map(r => r.ipcMs)),
    firstIpcMs: runs[0].ipcMs,
  };
}

// --- Fake model ----------------------------------------------------------------------------------------------------
// An OpenAI-compatible server. A turn calls run_script TOOL_STEPS times, then streams a long markdown answer.
const TOOL_STEPS = Number(process.env.BENCH_TOOL_STEPS || 8);
const ANSWER_CHARS = Number(process.env.BENCH_ANSWER_CHARS || 40000);
const CHUNK = 12;
const CHUNK_MS = 3;
const fake = {requests: [], streamMs: 0};

function answerText() {
  const parts = [];
  let i = 0;

  while (parts.join('').length < ANSWER_CHARS) {
    i++;
    parts.push(
      `## Section ${i}\n\nThis paragraph explains **step ${i}** with \`inline code\`, a [link](https://example.com/${i}) and a list:\n\n- first point about the transcript reducer\n- second point about IPC batching\n- third point about \`workspace.json\`\n\n\`\`\`ts\nexport function step${i}(items: Item[]): Item[] {\n  const out = items.filter(x => x.id !== ${i});\n  return out.map(x => ({...x, seen: true}));\n}\n\`\`\`\n\n| key | value |\n| --- | --- |\n| a | ${i} |\n| b | ${i * 2} |\n\n`,
    );
  }

  return parts.join('').slice(0, ANSWER_CHARS);
}

const ANSWER = answerText();

function sse(res, delta, finish) {
  res.write(
    `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{index: 0, delta, finish_reason: finish ?? null}]})}\n\n`,
  );
}

async function streamTurn(body, res) {
  res.writeHead(200, {'content-type': 'text/event-stream'});
  const msgs = body.messages || [];
  let lastUser = -1;
  msgs.forEach((m, i) => {
    if (m.role === 'user') lastUser = i;
  });

  const toolResults = msgs
    .slice(lastUser + 1)
    .filter(m => m.role === 'tool').length;

  const hasTools = (body.tools || []).some(
    t => t.function?.name === 'run_script',
  );

  const start = performance.now();
  sse(res, {role: 'assistant', content: ''});

  if (hasTools && toolResults < TOOL_STEPS) {
    for (const w of `Reading file ${toolResults + 1} of ${TOOL_STEPS}. `.match(
      /.{1,12}/g,
    )) {
      sse(res, {content: w});
      await sleep(CHUNK_MS);
    }

    sse(res, {
      tool_calls: [
        {
          index: 0,
          id: `call_${crypto.randomUUID().slice(0, 8)}`,
          type: 'function',
          function: {
            name: 'run_script',
            arguments: JSON.stringify({
              title: `Read transcript-view.tsx chunk ${toolResults + 1}`,
              code: `return await fs.read('apps/desktop/src/renderer/src/features/transcript/transcript-view.tsx', {offset: ${1 + toolResults * 200}, limit: 200});`,
            }),
          },
        },
      ],
    });

    sse(res, {}, 'tool_calls');
  } else {
    for (let i = 0; i < ANSWER.length; i += CHUNK) {
      sse(res, {content: ANSWER.slice(i, i + CHUNK)});
      await sleep(CHUNK_MS);
    }

    sse(res, {}, 'stop');
  }

  res.write(
    `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [], usage: {prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500}})}\n\n`,
  );

  res.end('data: [DONE]\n\n');
  fake.streamMs += performance.now() - start;
}

function startFake() {
  return new Promise(res => {
    const server = http.createServer((req, resp) => {
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', () => {
        let body = {};

        try {
          body = JSON.parse(raw);
        } catch {}

        fake.requests.push({
          url: req.url,
          stream: !!body.stream,
          messages: body.messages?.length ?? 0,
          requestKB: Math.round(raw.length / 1024),
          tools: body.tools?.length ?? 0,
        });

        if (body.stream) return void streamTurn(body, resp);
        resp.writeHead(200, {'content-type': 'application/json'});
        resp.end(
          JSON.stringify({
            id: 'c',
            object: 'chat.completion',
            created: 0,
            model: 'fake',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'Bench title'},
                finish_reason: 'stop',
              },
            ],
            usage: {prompt_tokens: 10, completion_tokens: 2, total_tokens: 12},
          }),
        );
      });
    });

    server.listen(0, '127.0.0.1', () => res(server));
  });
}

// --- The run -------------------------------------------------------------------------------------------------------
app.on('browser-window-created', (_e, w) => {
  if (win) return;
  win = w;
  bootMark('windowCreated');

  if (profileBoot) {
    // The renderer's side of startup, from before its first script runs.
    w.webContents.debugger.attach('1.3');
    void w.webContents.debugger.sendCommand('Profiler.enable');
    void w.webContents.debugger.sendCommand('Profiler.setSamplingInterval', {
      interval: 500,
    });

    void w.webContents.debugger.sendCommand('Profiler.start');
  }

  // A window behind others would otherwise get no frames and slowed timers, and the numbers would measure that.
  w.webContents.setBackgroundThrottling(false);
  w.webContents.once('did-finish-load', () =>
    run().catch(e => {
      console.error(e);
      app.exit(1);
    }),
  );
});

const want = s => !only.length || only.includes(s);

async function run() {
  const loadMs = Math.round(performance.now() - t0);
  bootMark('windowLoaded');
  console.log(`[boot] ${JSON.stringify(bootMarks)}`);
  // The page's own timeline, from when its request started: what made it slow to load.
  console.log(
    `[boot page] ${await js(`(() => {
      const n = performance.getEntriesByType('navigation')[0];
      const r = performance.getEntriesByType('resource').sort((a, b) => b.duration - a.duration).slice(0, 8)
        .map(e => Math.round(e.startTime) + '+' + Math.round(e.duration) + 'ms ' + e.name.split('/').pop().slice(0, 50));
      const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
      return JSON.stringify({response: Math.round(n.responseEnd), domInteractive: Math.round(n.domInteractive), dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), fcp: fcp && Math.round(fcp), timeOrigin: Math.round(performance.timeOrigin), resources: r});
    })()`)} (bench clock now ${Math.round(performance.timeOrigin + performance.now())})`,
  );

  await js(RENDERER_PROBE);
  const startupQuietMs = await js('window.__bench.settle(1500, 60000)');
  // Lets the requests the UI makes at launch (usage, worktree status) finish too.
  await sleep(3000);
  await stopBootProfile();
  const startupLag = Math.round(loop.max / 1e6);
  const startupCpu = process.cpuUsage(cpu0);
  const startupCpuMs = Math.round((startupCpu.user + startupCpu.system) / 1000);
  const result = {
    label,
    scale,
    coldUsage,
    date: new Date().toISOString(),
    electron: process.versions.electron,
    windowLoadMs: loadMs,
    startup: {
      loadMs,
      rendererQuietMs: Math.round(startupQuietMs),
      mainCpuMs: startupCpuMs,
      mainLagMaxMs: startupLag,
    },
    memory: [await memory('idle')],
    ops: [],
  };

  console.log(
    `[startup] window ${loadMs}ms, renderer quiet after +${Math.round(startupQuietMs)}ms, main cpu ${startupCpuMs}ms, main lag max ${startupLag}ms`,
  );

  const ws = await js('window.n8nWerk.getAppState()');
  const sizes = new Map();

  for (const t of ws.threads) {
    const f = path.join(tmp, 'threads', `${t.id}.json`);
    if (fs.existsSync(f)) sizes.set(t.id, fs.statSync(f).size);
  }

  const bySize = [...sizes].sort((a, b) => a[1] - b[1]);
  const biggest = bySize.at(-1)[0];
  const threadOf = id => ws.threads.find(t => t.id === id);
  const project = name => ws.workspaces.find(p => p.name === name);
  const loop_ = project('Loop');
  const n8n = project('n8n');
  result.data = {
    threads: ws.threads.length,
    threadFiles: sizes.size,
    totalThreadMB: Math.round(
      [...sizes.values()].reduce((a, b) => a + b, 0) / 1048576,
    ),
    biggestMB: r1(bySize.at(-1)[1] / 1048576),
  };

  const ops = result.ops;
  const all = JSON.stringify(ws.threads.map(t => t.id));

  // Workspace-wide operations: each scales with the number of threads.
  if (want('workspace')) {
    ops.push(await repeat('getAppState', 'window.n8nWerk.getAppState()'));
    ops.push(await repeat('getUsage', 'window.n8nWerk.getUsage()'));
    ops.push(
      await repeat(
        'markThreadsRead(all)',
        `window.n8nWerk.markThreadsRead(${all}, true)`,
      ),
    );

    ops.push(
      await repeat(
        'renameThread',
        `window.n8nWerk.renameThread(${JSON.stringify(biggest)}, 'bench ' + Math.random())`,
      ),
    );
  }

  // Opening threads by size, coldest first: each is opened once, in growing order.
  if (want('open')) {
    const picks = [];
    const n = bySize.length;
    for (const q of [0.1, 0.3, 0.5, 0.7, 0.8, 0.9, 0.95, 0.98, 1])
      picks.push(bySize[Math.min(n - 1, Math.floor(q * (n - 1)))]);
    const uniq = [
      ...new Map([...picks, ...bySize.slice(-5)].map(p => [p[0], p])).values(),
    ].sort((a, b) => a[1] - b[1]);

    result.opens = [];

    for (const [id, bytes] of uniq) {
      const name = `open ${r1(bytes / 1048576)}MB`;
      const step = () =>
        measure(name, `window.n8nWerk.openThread(${JSON.stringify(id)})`, {
          quietMs: 800,
        });

      const o =
        bytes >= 7 * 1048576 ? await profiled(name, step) : await step();

      const session = await js('window.n8nWerk.getSession()');
      result.opens.push({
        id,
        archived: !!threadOf(id)?.archivedAt,
        fileMB: r1(bytes / 1048576),
        events: session?.events?.length ?? null,
        rendererHeapMB: await rendererHeapMB(),
        ...o,
      });
    }

    result.opens.push({
      warm: true,
      fileMB: r1(bySize.at(-1)[1] / 1048576),
      ...(await profiled('reopen biggest (warm)', () =>
        measure(
          'reopen biggest (warm)',
          `window.n8nWerk.openThread(${JSON.stringify(biggest)})`,
          {quietMs: 800},
        ),
      )),
    });

    result.memory.push(await memory('after size sweep'));
  }

  // Scrolling back through the biggest thread, 20 turns at a time.
  if (want('scroll')) {
    await js(`window.n8nWerk.openThread(${JSON.stringify(biggest)})`);
    await js('window.__bench.settle(800)');
    result.scroll = [];

    for (let i = 0; i < 40; i++) {
      const turns =
        "(document.querySelector('.group\\\\/turn')?.parentElement?.querySelectorAll(':scope > .group\\\\/turn').length ?? 0)";

      const before = await js(turns);
      const step = await measure(
        `scroll back #${i + 1}`,
        `(() => { const content = document.querySelector('.group\\\\/turn')?.parentElement; let el = content?.parentElement; while (el && !/auto|scroll|overlay/.test(getComputedStyle(el).overflowY)) el = el.parentElement; if (el) el.scrollTop = 0; content?.firstElementChild?.scrollIntoView(); })()`,
        {quietMs: 800},
      );

      const after = await js(turns);
      result.scroll.push({...step, turnsBefore: before, turnsAfter: after});
      if (after === before && i > 0) break;
    }

    result.memory.push(await memory('after scroll back'));
  }

  // Everything else that does real work per call.
  if (want('misc')) {
    const n8nThread =
      ws.threads.find(t => t.workspaceId === n8n?.id && !t.archivedAt) ||
      ws.threads.find(t => t.workspaceId === n8n?.id);

    const b = JSON.stringify(biggest);
    ops.push(
      await repeat(
        'threadEventsSince(biggest,-1)',
        `window.n8nWerk.threadEventsSince(${b}, -1)`,
        2,
        {settle: false},
      ),
    );

    ops.push(
      await repeat(
        'getThreadContext(biggest)',
        `window.n8nWerk.getThreadContext(${b})`,
        2,
        {settle: false},
      ),
    );

    ops.push(
      await repeat(
        'memoryLearned(biggest)',
        `window.n8nWerk.memoryLearned(${b})`,
        2,
        {settle: false},
      ),
    );

    ops.push(
      await repeat(
        'memoryFind(user, text)',
        `window.n8nWerk.memoryFind({scopes: [{kind: 'user'}], text: 'memory model thread', limit: 50})`,
        3,
        {settle: false},
      ),
    );

    ops.push(
      await repeat(
        'memoryFind(user, all)',
        `window.n8nWerk.memoryFind({scopes: [{kind: 'user'}], all: true, limit: 500})`,
        3,
        {settle: false},
      ),
    );

    ops.push(
      await repeat(
        'prepareThreadExport(biggest)',
        `window.n8nWerk.prepareThreadExport(${b}).then(s => window.n8nWerk.discardThreadExport(s.token).then(() => s))`,
        1,
        {settle: false},
      ),
    );

    if (loop_) {
      ops.push(
        await repeat(
          'listWorkspaceArtifacts(Loop)',
          `window.n8nWerk.listWorkspaceArtifacts(${JSON.stringify(loop_.id)}, null)`,
          2,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'getWorktreeStatus(Loop)',
          `window.n8nWerk.getWorktreeStatus(${JSON.stringify(loop_.id)})`,
          2,
          {settle: false},
        ),
      );
    }

    if (n8n && n8nThread) {
      await js(`window.n8nWerk.openThread(${JSON.stringify(n8nThread.id)})`);
      await js('window.__bench.settle(800)');
      const dir = JSON.stringify(n8n.sources[0].name);
      const pid = JSON.stringify(n8n.id);
      ops.push(
        await repeat(
          'searchFiles(n8n)',
          `window.n8nWerk.searchFiles(${dir}, 'nodeexec')`,
          3,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'searchCode(n8n)',
          `window.n8nWerk.searchCode(${dir}, 'getNodeParameter')`,
          3,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'listBranches(n8n, "")',
          `window.n8nWerk.listBranches(${pid}, '')`,
          3,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'listBranches(n8n, "fix")',
          `window.n8nWerk.listBranches(${pid}, 'fix')`,
          3,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'listLocalBranches(n8n)',
          `window.n8nWerk.listLocalBranches(${pid})`,
          3,
          {settle: false},
        ),
      );

      ops.push(
        await repeat(
          'getWorktreeStatus(n8n)',
          `window.n8nWerk.getWorktreeStatus(${pid})`,
          2,
          {settle: false},
        ),
      );
    }
  }

  // A terminal printing fast: every chunk is pushed to the renderer unbatched.
  if (want('terminal') && loop_) {
    try {
      const place = JSON.stringify({workspaceId: loop_.id, worktreeId: null});
      // Owned by a new thread's page in the project, as the terminal button there opens it.
      const owner = JSON.stringify(`new:${loop_.id}`);
      const tab = await js(
        `window.n8nWerk.openTerminalTab(${place}, ${owner})`,
      );

      await sleep(1500);
      await js(
        `(() => { window.__termEnd = 0; window.__termChunks = 0; window.__termDone = new Promise(r => { const off = window.n8nWerk.onTerminalData(d => { if (d.id !== ${JSON.stringify(tab.id)}) return; window.__termChunks++; window.__termTail = ((window.__termTail || '') + d.data).slice(-200); if (window.__termTail.includes('BENCH_2END')) { off(); r(); } }); setTimeout(r, 60000); }); })()`,
      );

      const t = await measure(
        'terminal flood (seq 1 300000)',
        `window.n8nWerk.terminalWrite(${JSON.stringify(tab.id)}, 'seq 1 300000; echo BENCH_$((1+1))END\\r').then(() => window.__termDone)`,
      );

      result.terminal = {...t, chunks: await js('window.__termChunks')};
      await js(`window.n8nWerk.closeTab(${place}, ${JSON.stringify(tab.id)})`);
    } catch (e) {
      result.terminal = {error: String(e.message || e)};
    }
  }

  // A streamed turn from the fake model: in a new thread, then appended to the biggest one.
  if (want('stream') && loop_) {
    const server = await startFake();
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    let settings = await js(
      `window.n8nWerk.addCredential({name: 'Bench fake', providerId: 'custom', adapter: 'openai-compatible', baseURL: ${JSON.stringify(baseURL)}, apiKey: 'bench'})`,
    );

    // Match on this run's address: the copied settings may hold stale 'Bench fake' entries from older runs.
    const cred = settings.credentials.find(c => c.baseURL === baseURL);
    settings = await js(
      `window.n8nWerk.addModels([{kind: 'custom', name: 'Bench fake', modelId: 'fake', credentialId: ${JSON.stringify(cred.id)}, contextWindow: 200000, reasoning: []}])`,
    );

    const model = settings.models.find(m => m.credentialId === cred.id);
    const mid = JSON.stringify(model.id);
    await js(
      `window.n8nWerk.updateSettings({defaultModelId: ${mid}, smallModelId: ${mid}, subagentModelId: ${mid}, observerModelId: ${mid}, policy: 'yolo'})`,
    );

    const turn = async (name, open) => {
      // With profiling on, when each step ended and the long tasks so far, on the renderer's clock.
      const trace = async step => {
        if (profileStream)
          console.log(
            `[stream] ${name} after ${step}: now ${await js('Math.round(performance.now())')} long ${await js('JSON.stringify(window.__bench.long.map(([s, d]) => [Math.round(s), Math.round(d)]))')}`,
          );
      };

      await trace('start');
      await js(open);
      await trace('open');
      await js('window.__bench.settle(800)');
      await trace('settle');
      await js(`window.n8nWerk.selectModel(${mid})`);
      await trace('selectModel');
      fake.requests = [];
      fake.streamMs = 0;
      await js(
        "window.__turnEvents = []; window.__turnDone = new Promise(r => { const off = window.n8nWerk.onEvent(e => { const t = e?.type ?? e?.event?.type; if (window.__turnEvents.length < 400) window.__turnEvents.push(t === 'turn.finished' || /error|fail/.test(t) ? JSON.stringify(e).slice(0, 300) : t); if (t === 'turn.finished') { off(); r(); } }); setTimeout(r, 180000); })",
      );

      const t = await measure(
        name,
        "window.n8nWerk.sendMessage({text: 'Benchmark turn: read the transcript view and explain it.', attachments: []}).then(() => window.__turnDone)",
      );

      await trace('turn');

      const reqs = fake.requests;
      const events = await js('window.__turnEvents');
      const counts = {};
      for (const e of events) counts[e] = (counts[e] || 0) + 1;
      console.log(
        `[stream] ${name}: ${reqs.length} requests, events ${JSON.stringify(counts).slice(0, 1500)}`,
      );

      return {
        ...t,
        events: counts,
        fakeStreamMs: Math.round(fake.streamMs),
        requests: reqs.length,
        maxRequestKB: Math.max(0, ...reqs.map(r => r.requestKB)),
        streamedRequests: reqs.filter(r => r.stream).length,
      };
    };

    result.stream = [];
    result.stream.push(
      await turn(
        'turn in new thread',
        `window.n8nWerk.newThread(${JSON.stringify(loop_.id)})`,
      ),
    );

    // Profiled from the open on: a long task the open leaves behind can land in the turn's numbers.
    result.stream.push(
      await profiled('turn in biggest thread', () =>
        turn(
          'turn in biggest thread',
          `window.n8nWerk.openThread(${JSON.stringify(biggest)})`,
        ),
      ),
    );

    server.close();
    result.memory.push(await memory('after streaming'));
  }

  const dir = path.join(root, 'bench', 'results');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, `scale-${label}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(`[bench] wrote ${file}`);
  app.exit(0);
}

require(path.join(root, 'out', 'main', 'index.js'));
