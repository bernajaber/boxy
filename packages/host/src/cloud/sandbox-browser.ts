import type {Sandbox} from '@n8n-werk/protocol';

import type {BrowserControl, BrowserPage} from '../env';

const SH = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * Headless browser driven inside a thread's sandbox over a small Node/Playwright-or-Chromium script.
 * Works on any cloud sandbox (Daytona or local container) that has Chromium or Playwright available,
 * without touching the host's network or filesystem.
 */
const RUNNER = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawn} = require('node:child_process');

const stateFile = process.argv[2];
const reqFile = process.argv[3];
const resFile = process.argv[4];
const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
const profile = path.join(path.dirname(stateFile), 'profile');

function findPlaywrightChromium() {
  const dirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/root/.cache/ms-playwright',
    '/home/daytona/.cache/ms-playwright',
  ].filter(Boolean);
  for (const base of dirs) {
    let entries;
    try { entries = fs.readdirSync(base); } catch { continue; }
    for (const entry of entries.sort().reverse()) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        path.join(entry, 'chrome-linux', 'chrome'),
        path.join(entry, 'chrome-linux64', 'chrome'),
        path.join(entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ]) {
        const full = path.join(base, rel);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

function findChromium() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return findPlaywrightChromium();
}

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return {}; }
}

function writeState(s) {
  fs.mkdirSync(path.dirname(stateFile), {recursive: true});
  fs.writeFileSync(stateFile, JSON.stringify(s));
}

async function httpJson(url) {
  const res = await fetch(url, {signal: AbortSignal.timeout(5000)});
  return res.json();
}

// Whether the process still is this profile's browser. After the sandbox slept, another process can have its number.
function isBrowser(pid) {
  if (!pid) return false;
  try {
    const args = fs.existsSync('/proc/self/cmdline')
      ? fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8')
      : execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], {encoding: 'utf8'});
    return args.includes('--user-data-dir=' + profile);
  } catch { return false; }
}

// Ends the browser and what it started, by force if it hangs, and waits until its profile is free.
async function endBrowser(pid) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!isBrowser(pid)) return;
    try { process.kill(-pid, signal); } catch {}
    for (let i = 0; i < 40 && isBrowser(pid); i++) await new Promise(r => setTimeout(r, 50));
  }
}

async function ensureBrowser() {
  const st = readState();
  if (st.port) {
    try {
      const targets = await httpJson('http://127.0.0.1:' + st.port + '/json/list');
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return {port: st.port, wsUrl: page.webSocketDebuggerUrl};
    } catch {}
    // It ended, hangs or never got ready. While it runs, no other browser can use its profile.
    await endBrowser(st.pid);
  }

  const bin = findChromium();
  if (!bin) {
    throw new Error('No Chromium binary is installed in this cloud sandbox (install chromium or set CHROME_PATH).');
  }

  const port = 19222 + Math.floor(Math.random() * 10000);
  fs.mkdirSync(profile, {recursive: true});

  const child = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--window-size=1280,800',
    'about:blank',
  ], {detached: true, stdio: 'ignore'});
  child.unref();
  // Written before it is ready, so the next call can use or end it if this one gives up.
  writeState({port, pid: child.pid});

  // The first start in a new sandbox can take 10 s and more.
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 150));
    try {
      const targets = await httpJson('http://127.0.0.1:' + port + '/json/list');
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return {port, wsUrl: page.webSocketDebuggerUrl};
    } catch {}
    const ended = child.exitCode ?? child.signalCode;
    if (ended !== null) throw new Error('Headless Chromium ended while it started (' + ended + ').');
  }
  throw new Error('Headless Chromium did not start in time.');
}

async function withCdp(wsUrl, fn) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, {once: true});
    ws.addEventListener('error', reject, {once: true});
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  const rejectAll = err => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  ws.addEventListener('close', () => {
    rejectAll(new Error('Headless Chromium connection closed unexpectedly.'));
  });

  ws.addEventListener('error', () => {
    rejectAll(new Error('Headless Chromium connection errored.'));
  });

  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const cb of listeners.get(msg.method)) cb(msg.params);
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {resolve, reject});
    ws.send(JSON.stringify({id, method, params}));
  });

  const once = (method, timeoutMs = 15000) => new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const set = listeners.get(method) || new Set();
    const cb = params => {
      clearTimeout(timer);
      set.delete(cb);
      resolve(params);
    };
    set.add(cb);
    listeners.set(method, set);
  });

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    return await fn({send, once});
  } finally {
    ws.close();
  }
}

async function evalJs(send, expression) {
  const r = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Script error');
  }
  return r.result?.value;
}

const READ_JS = [
  '(() => {',
  '  const interactive = "a[href],button,input,textarea,select,[role=button],[role=link],[tabindex]";',
  '  let idx = 1;',
  '  for (const el of document.querySelectorAll("[data-loop-ref]")) el.removeAttribute("data-loop-ref");',
  '  const lines = [];',
  '  const walk = (node) => {',
  '    if (node.nodeType === 3) {',
  '      const t = node.textContent.replace(/\\\\s+/g, " ").trim();',
  '      if (t) lines.push(t);',
  '      return;',
  '    }',
  '    if (node.nodeType !== 1) return;',
  '    const tag = node.tagName.toLowerCase();',
  '    if (tag === "script" || tag === "style" || tag === "noscript") return;',
  '    const style = getComputedStyle(node);',
  '    if (style.display === "none" || style.visibility === "hidden") return;',
  '    if (node.matches(interactive)) {',
  '      const ref = String(idx++);',
  '      node.setAttribute("data-loop-ref", ref);',
  '      const label = (node.innerText || node.getAttribute("aria-label") || node.getAttribute("placeholder") || (node.type !== "password" && node.value) || tag).replace(/\\\\s+/g, " ").trim().slice(0, 120);',
  '      lines.push("[" + ref + "] " + tag + ": " + label);',
  '      return;',
  '    }',
  '    for (const c of node.childNodes) walk(c);',
  '  };',
  '  walk(document.body || document.documentElement);',
  '  return {url: location.href, title: document.title || "", text: lines.join("\\\\n")};',
  '})()',
].join('\\n');

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('URL is empty');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  if (/^(localhost|127\\.0\\.0\\.1|\\[::1\\])(:|\\/|\\?|$)/i.test(s)) return 'http://' + s;
  return 'https://' + s;
}

(async () => {
  if (req.op === 'close') {
    const st = readState();
    await endBrowser(st.pid);
    try { fs.unlinkSync(stateFile); } catch {}
    const payload = JSON.stringify({closed: true});
    if (resFile) fs.writeFileSync(resFile, payload, 'utf8');
    else process.stdout.write(payload);
    return;
  }
  const {wsUrl} = await ensureBrowser();
  const out = await withCdp(wsUrl, async ({send, once}) => {
    const pageInfo = () => evalJs(send, '({url: location.href, title: document.title || ""})');

    if (req.op === 'open') {
      const loaded = once('Page.loadEventFired', 20000);
      const nav = await send('Page.navigate', {url: normalizeUrl(req.url)});
      if (nav && nav.errorText) throw new Error(nav.errorText);
      await loaded;
      return await pageInfo();
    }
    if (req.op === 'read') {
      return await evalJs(send, READ_JS);
    }
    if (req.op === 'click') {
      const sel = /^\\d+$/.test(req.target) ? '[data-loop-ref="' + req.target + '"]' : req.target;
      const expr = [
        '(() => {',
        '  const el = document.querySelector(' + JSON.stringify(sel) + ');',
        '  if (!el) throw new Error("Element not found: " + ' + JSON.stringify(req.target) + ');',
        '  el.scrollIntoView({block: "center"});',
        '  el.click();',
        '})()',
      ].join('\\n');
      await evalJs(send, expr);
      await new Promise(r => setTimeout(r, 300));
      return await pageInfo();
    }
    if (req.op === 'type') {
      const sel = /^\\d+$/.test(req.target) ? '[data-loop-ref="' + req.target + '"]' : req.target;
      const expr = [
        '(() => {',
        '  const el = document.querySelector(' + JSON.stringify(sel) + ');',
        '  if (!el) throw new Error("Element not found: " + ' + JSON.stringify(req.target) + ');',
        '  el.focus();',
        '  const val = ' + JSON.stringify(req.text) + ';',
        '  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {',
        '    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;',
        '    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;',
        '    if (setter) setter.call(el, val);',
        '    else el.value = val;',
        '  } else if ("value" in el) {',
        '    el.value = val;',
        '  } else {',
        '    el.textContent = val;',
        '  }',
        '  el.dispatchEvent(new Event("input", {bubbles: true}));',
        '  el.dispatchEvent(new Event("change", {bubbles: true}));',
        '  if (' + JSON.stringify(Boolean(req.submit)) + ') {',
        '    const form = el.closest && el.closest("form");',
        '    if (form) form.requestSubmit ? form.requestSubmit() : form.submit();',
        '    else el.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}));',
        '  }',
        '})()',
      ].join('\\n');
      await evalJs(send, expr);
      await new Promise(r => setTimeout(r, 300));
      return await pageInfo();
    }
    if (req.op === 'go') {
      if (req.where === 'reload') {
        const loaded = once('Page.loadEventFired', 15000);
        await send('Page.reload');
        await loaded;
      } else {
        await evalJs(send, req.where === 'back' ? 'history.back()' : 'history.forward()');
        await new Promise(r => setTimeout(r, 400));
      }
      return await pageInfo();
    }
    if (req.op === 'evaluate') {
      const code = String(req.script || '');
      const wrapped = '(async () => { ' + code + ' })()';
      let val;
      try {
        val = await evalJs(send, code);
      } catch (e) {
        if (/Illegal return statement|Unexpected token/i.test(String(e && e.message || e))) {
          val = await evalJs(send, wrapped);
        } else {
          throw e;
        }
      }
      return {result: val === undefined ? 'undefined' : JSON.stringify(val)};
    }
    if (req.op === 'screenshot') {
      const shot = await send('Page.captureScreenshot', {format: 'png'});
      const data = shot.data || '';
      if (req.outPath && data) {
        fs.writeFileSync(req.outPath, Buffer.from(data, 'base64'));
        return {path: req.outPath};
      }
      return {png: data};
    }
    throw new Error('Unknown browser op: ' + req.op);
  });
  const payload = JSON.stringify(out);
  if (resFile) fs.writeFileSync(resFile, payload, 'utf8');
  else process.stdout.write(payload);
})().catch(err => {
  process.stderr.write(String(err && err.message || err));
  process.exit(1);
});
`;

/**
 * How long one call can take. The most a call waits for: 9 s to end a browser that hangs, 25 s for the next one to start
 * and 20 s for the page to load.
 */
const CALL_MS = 60_000;

type CloudLikeSandbox = Sandbox & {
  readonly box?: string;
  readAbsolute?: (abs: string) => Promise<string>;
  readAbsoluteBytes?: (abs: string) => Promise<Uint8Array>;
};

export interface SandboxBrowserControl extends BrowserControl {
  /** Stops the headless Chromium process running inside the sandbox, if any. */
  close(): Promise<void>;
}

/**
 * A `BrowserControl` backed by headless Chromium running inside a cloud sandbox.
 * Each thread gets its own isolated Chromium profile under `/tmp/loop-browser/<threadId>`.
 */
export function sandboxBrowser(
  sandbox: Sandbox,
  threadId: string,
): SandboxBrowserControl {
  const cloud = sandbox as CloudLikeSandbox;
  const safeId = threadId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = `/tmp/loop-browser/${safeId}`;
  const runnerPath = `${dir}/runner.cjs`;
  const statePath = `${dir}/state.json`;
  const reqPath = `${dir}/req.json`;
  const resPath = `${dir}/result.json`;
  let installedForBox: string | undefined;

  async function ensureInstalled(): Promise<void> {
    const currentBox = cloud.box;

    if (installedForBox !== undefined && installedForBox === currentBox) {
      return;
    }

    const b64 = Buffer.from(RUNNER, 'utf8').toString('base64');
    await sandbox.exec(
      `mkdir -p ${SH(dir)} && printf %s ${SH(b64)} | base64 -d > ${SH(runnerPath)}`,
      {timeoutMs: 15_000},
    );

    installedForBox = cloud.box ?? '';
  }

  async function run<T>(payload: Record<string, unknown>): Promise<T> {
    await ensureInstalled();

    const reqB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64',
    );

    const readAbsolute =
      typeof cloud.readAbsolute === 'function'
        ? (p: string) => cloud.readAbsolute?.(p)
        : undefined;

    const cmd = readAbsolute
      ? `printf %s ${SH(reqB64)} | base64 -d > ${SH(reqPath)} && rm -f ${SH(resPath)} && node ${SH(runnerPath)} ${SH(statePath)} ${SH(reqPath)} ${SH(resPath)}`
      : `printf %s ${SH(reqB64)} | base64 -d > ${SH(reqPath)} && node ${SH(runnerPath)} ${SH(statePath)} ${SH(reqPath)}`;

    const res = await sandbox.exec(cmd, {timeoutMs: CALL_MS});

    if (res.exitCode !== 0) {
      // If the box was replaced mid-flight and runner.cjs vanished, re-install once and retry.
      if (
        installedForBox !== cloud.box ||
        /Cannot find module|ENOENT.*runner\.cjs/i.test(res.output)
      ) {
        installedForBox = undefined;
        await ensureInstalled();
        const retry = await sandbox.exec(cmd, {timeoutMs: CALL_MS});

        if (retry.exitCode === 0) {
          const jsonText = readAbsolute
            ? ((await readAbsolute(resPath)) ?? retry.output)
            : retry.output;

          return JSON.parse(jsonText) as T;
        }

        throw new Error(
          retry.output.trim() ||
            `Sandbox browser failed (exit ${retry.exitCode}).`,
        );
      }

      throw new Error(
        res.output.trim() || `Sandbox browser failed (exit ${res.exitCode}).`,
      );
    }

    const jsonText = readAbsolute
      ? ((await readAbsolute(resPath)) ?? res.output)
      : res.output;

    return JSON.parse(jsonText) as T;
  }

  return {
    open(url) {
      return run<BrowserPage>({op: 'open', url});
    },
    async read() {
      const r = await run<{url: string; title: string; text: string}>({
        op: 'read',
      });

      return {page: {url: r.url, title: r.title}, text: r.text};
    },
    click(target) {
      return run<BrowserPage>({op: 'click', target});
    },
    type(target, text, submit) {
      return run<BrowserPage>({op: 'type', target, text, submit});
    },
    go(where) {
      return run<BrowserPage>({op: 'go', where});
    },
    async waitFor(selector, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;

      while (true) {
        const found = await run<{result: string}>({
          op: 'evaluate',
          script: `return Boolean(document.querySelector(${JSON.stringify(selector)}))`,
        });

        if (found.result === 'true') {
          const r = await run<{url: string; title: string; text: string}>({
            op: 'read',
          });

          return {url: r.url, title: r.title};
        }

        if (Date.now() >= deadline)
          throw new Error(
            `Timed out waiting for selector ${selector} after ${timeoutMs}ms.`,
          );

        await new Promise(resolve => setTimeout(resolve, 100));
      }
    },
    async evaluate(script) {
      const r = await run<{result: string}>({op: 'evaluate', script});

      return r.result;
    },
    async screenshot() {
      const shotPath = `${dir}/shot.png`;
      const r = await run<{path?: string; png?: string}>({
        op: 'screenshot',
        outPath: shotPath,
      });

      if (r.path && cloud.readAbsoluteBytes) {
        const bytes = await cloud.readAbsoluteBytes(r.path);

        return Buffer.from(bytes);
      }

      return r.png ? Buffer.from(r.png, 'base64') : null;
    },
    async close() {
      if (installedForBox === undefined) return;
      await run<{closed: boolean}>({op: 'close'}).catch(() => undefined);
    },
  };
}
