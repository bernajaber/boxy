import {createHash} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  decideMcp,
  type ExtraTools,
  fail,
  ok,
  type ScriptFunction,
  ScriptProcess,
  type Tool,
  toolFromDef,
  type ToolImage,
  type ToolNamespace,
} from '@n8n-werk/core';
import type {Sandbox} from '@n8n-werk/protocol';
import {BROWSER_APP} from '@n8n-werk/protocol/host-api/bots';
import {z} from 'zod';

import {toUrl} from './browser-scripts';
import type {BrowserControl, BrowserPage} from './env';

/** The namespace of the tool catalog holding the browser tools. */
const NAMESPACE = 'browser';

/**
 * How the browser's calls show on approval cards: like an MCP server's, since they act outside the workspace. It is also
 * the app a bot's access setting for the browser is kept under.
 */
const SERVER = BROWSER_APP;
/** Most page text handed to the model in one read. */
const MAX_READ = 40_000;
/** Default timeout for page.waitForText / page.waitForFunction. */
const WAIT_DEFAULT_MS = 5_000;
/** Poll interval for page.waitForText / page.waitForFunction. */
const WAIT_POLL_MS = 100;
/** Hard wall-clock limit for one `browser_run` script. */
const RUN_TIMEOUT_MS = 60_000;
/** Marks the element a `page.clickText` found, for the browser to click; each call has its own number. */
const CLICK_MARK = 'data-loop-click';
let clicks = 0;
/**
 * When more than this fraction of lines changed between reads on the same URL, return the whole page rather than a
 * diff that is harder to read than the page itself.
 */
const DIFF_MAX_CHANGE = 0.4;

interface DiffOp {
  kind: 'same' | 'del' | 'add';
  line: string;
}

const DIFF_PREFIX: Record<DiffOp['kind'], string> = {
  add: '+ ',
  del: '- ',
  same: '  ',
};

function lcsOps(aMid: string[], bMid: string[]): DiffOp[] {
  const m = aMid.length;
  const n = bMid.length;
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * stride + j] =
        aMid[i] === bMid[j]
          ? (dp[(i + 1) * stride + j + 1] ?? 0) + 1
          : Math.max(
              dp[(i + 1) * stride + j] ?? 0,
              dp[i * stride + j + 1] ?? 0,
            );
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    const ai = aMid[i] ?? '';
    const bj = bMid[j] ?? '';

    if (ai === bj) {
      ops.push({kind: 'same', line: ai});
      i++;
      j++;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
    ) {
      ops.push({kind: 'del', line: ai});
      i++;
    } else {
      ops.push({kind: 'add', line: bj});
      j++;
    }
  }

  while (i < m) ops.push({kind: 'del', line: aMid[i++] ?? ''});
  while (j < n) ops.push({kind: 'add', line: bMid[j++] ?? ''});

  return ops;
}

function renderHunks(ops: DiffOp[]): string {
  const keep = new Uint8Array(ops.length);

  for (let k = 0; k < ops.length; k++) {
    if (ops[k]?.kind !== 'same') {
      keep[k] = 1;
      if (k > 0) keep[k - 1] = 1;
      if (k + 1 < ops.length) keep[k + 1] = 1;
    }
  }

  const out: string[] = [];
  let skipping = false;

  for (let k = 0; k < ops.length; k++) {
    if (!keep[k]) {
      if (!skipping && out.length > 0) out.push('…');
      skipping = true;
      continue;
    }

    skipping = false;
    const op = ops[k];
    if (op) out.push(`${DIFF_PREFIX[op.kind]}${op.line}`);
  }

  return out.join('\n');
}

/**
 * Computes a compact line diff between two page reads, or returns `null` when a full read is clearer (too much changed).
 * Keeps one line of context around each change so the model can locate new or updated refs.
 */
export function diffPageText(before: string, after: string): string | null {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');

  // Trim common prefix and suffix first to keep LCS fast on long pages.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++;

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);

  // Bail out to full read if the changed middle is huge (avoids O(n*m) blowup on massive rewrites).
  if (aMid.length * bMid.length > 250_000) return null;

  const midOps = lcsOps(aMid, bMid);
  let changed = 0;
  for (const op of midOps) if (op.kind !== 'same') changed++;
  const total = Math.max(a.length, b.length, 1);
  if (changed / total > DIFF_MAX_CHANGE) return null;

  const ops: DiffOp[] = [
    ...a.slice(0, pre).map(line => ({kind: 'same' as const, line})),
    ...midOps,
    ...a.slice(a.length - suf).map(line => ({kind: 'same' as const, line})),
  ];

  return renderHunks(ops);
}

const SCRIPT_REQUIRED =
  'script is required: an async JavaScript body using the `page` helper, e.g. `await page.click("12");` or `return await page.eval(() => document.title);`.';

const BROWSER_INSTRUCTIONS = `Drive the built-in browser with these 4 tools:
- \`browser_open\`: open an unknown URL and read the page with numbered [ref] elements (skip this when you already know the selectors and can open inside \`browser_run\`).
- \`browser_read\`: read the current page (returns a compact diff on the same URL unless \`full: true\`; pass \`selector\` to read just one region, e.g. "main").
- \`browser_run\`: run an async JavaScript script on the host with a \`page\` helper to batch multi-step flows into as few calls as possible. Always pass a short \`title\`.
  - \`await page.open(url)\` -> \`{url, title}\`
  - \`await page.click(target)\` (ref number or CSS selector) -> \`{url, title}\`
  - \`await page.clickText(text)\` (click visible button/link/element matching \`text\`) -> \`{url, title}\`
  - \`await page.type(target, text, {submit?: boolean})\` (inputs, textareas, and selects) -> \`{url, title}\`
  - \`await page.select(target, value)\` (select a \`<select>\` option) -> \`{url, title}\`
  - \`await page.go('back' | 'forward' | 'reload')\` -> \`{url, title}\`
  - \`await page.waitFor(selector, timeoutMs?)\` -> \`{url, title}\`
  - \`await page.waitForText(text, timeoutMs?)\` (wait until visible page text includes \`text\`) -> \`{url, title}\`
  - \`await page.waitForFunction(fnOrScript, timeoutMs?)\` (poll in-page predicate until truthy; returns its value)
  - \`await page.read({selector?})\` -> \`{url, title, text}\`
  - \`await page.url()\` -> current URL string; \`await page.title()\` -> current page title string
  - \`await page.eval(fnOrScript, ...args)\` -> parsed JSON value from inside the page (pass a function like \`(n) => document.title + n\` with JSON args, an \`async () => { ... }\`, or a JS string)
  - \`await page.frames()\` -> list of \`{index, url, name}\` frames in the tab (0 is the main frame; 1..N are iframes, including cross-origin iframes)
  - \`await page.evalInFrame(frame, fnOrScript, ...args)\` -> run \`fnOrScript\` inside a specific iframe (by frame index from \`page.frames()\` or URL/name substring)
  - \`await page.sleep(ms)\` (last resort only - prefer \`waitFor\`, \`waitForText\`, or \`waitForFunction\` instead of fixed sleeps)
  Return any value from the script to get it back directly; if you don't return a value, \`browser_run\` returns what changed on the page (or the full new page if it navigated).
- \`browser_screenshot\`: capture a PNG of the visible viewport.

Batch aggressively: combine \`page.open(url)\`, form fills, clicks, pagination loops, modal confirmations, waits, and DOM extraction into a single \`browser_run\` call instead of splitting sequential steps across turns. Avoid \`page.sleep()\`; wait on real DOM signals.`;

const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, max)}\n… (${text.length - max} more characters cut)`;

const describePage = (p: BrowserPage) =>
  `${p.title || '(untitled)'} - ${p.url}`;

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

const asTarget = (target: string | number): string => {
  const s = typeof target === 'number' ? String(target) : String(target ?? '');
  if (!s.trim())
    throw new Error(
      'target is required: a ref number from browser_read, e.g. "12", or a CSS selector.',
    );

  return s;
};

/**
 * Runs an async browser script in a process of its own, with only `page` and safe builtins.
 * Calls through `BrowserControl` so it works identically on Electron and cloud CDP adapters.
 */
async function runBrowserScript(
  script: string,
  browser: BrowserControl,
  sandbox: Sandbox,
  onNavigated: () => void,
  signal?: AbortSignal,
): Promise<unknown> {
  let stopReason: string | null = signal?.aborted
    ? 'browser_run cancelled.'
    : null;

  const stopWaiters = new Set<() => void>();

  const triggerStop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
    for (const wake of stopWaiters) wake();
    stopWaiters.clear();
  };

  const checkActive = () => {
    if (stopReason) throw new Error(stopReason);
  };

  const waitDelay = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (stopReason) {
        reject(new Error(stopReason));

        return;
      }

      const onStop = () => {
        clearTimeout(t);
        reject(new Error(stopReason ?? 'browser_run cancelled.'));
      };

      const t = setTimeout(() => {
        stopWaiters.delete(onStop);
        resolve();
      }, ms);

      stopWaiters.add(onStop);
    });

  const evalInTarget = async (
    frame: number | string | undefined,
    fnOrScript: string | ScriptFunction,
    ...args: unknown[]
  ): Promise<unknown> => {
    checkActive();
    const code =
      typeof fnOrScript === 'object'
        ? `(${fnOrScript.function})(...${JSON.stringify(args)})`
        : String(fnOrScript);

    const raw =
      frame === undefined
        ? await browser.evaluate(code)
        : await browser.evaluate(code, frame);

    if (raw === 'undefined') return undefined;

    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };

  const evalInPage = (
    fnOrScript: string | ScriptFunction,
    ...args: unknown[]
  ): Promise<unknown> => evalInTarget(undefined, fnOrScript, ...args);

  const pollUntil = async <T>(
    check: () => Promise<T | false | null | undefined>,
    timeoutMs: number | undefined,
    what: string,
  ): Promise<T> => {
    const limit = Math.max(
      100,
      Math.min(Number(timeoutMs) || WAIT_DEFAULT_MS, 30_000),
    );

    const deadline = Date.now() + limit;

    while (true) {
      checkActive();
      const value = await check();
      if (value) return value;

      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${limit}ms waiting for ${what}.`);
      }

      await waitDelay(WAIT_POLL_MS);
    }
  };

  const pageApi = Object.freeze({
    open: async (url: string) => {
      checkActive();
      const p = await browser.open(String(url));
      onNavigated();

      return p;
    },
    read: async (opts?: {selector?: string}) => {
      checkActive();
      const {page, text} = await browser.read(opts?.selector);

      return {url: page.url, title: page.title, text};
    },
    url: async () => String((await evalInPage('location.href')) ?? ''),
    title: async () => String((await evalInPage('document.title')) ?? ''),
    click: async (target: string | number) => {
      checkActive();

      return browser.click(asTarget(target));
    },
    clickText: async (text: string) => {
      const needle = String(text ?? '').trim();
      if (!needle)
        throw new Error('clickText requires a non-empty text string.');

      const mark = String(++clicks);
      const found = await evalInPage(
        `(() => {
          const needle = ${JSON.stringify(needle)};
          const lower = needle.toLowerCase();
          const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
            if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
            return Boolean(el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0));
          };
          const labelOf = (el) => {
            const raw = (el.innerText || el.textContent || el.value || (el.getAttribute && el.getAttribute('aria-label')) || '');
            return String(raw).replace(/\\s+/g, ' ').trim();
          };
          const interactive = Array.from(document.querySelectorAll('a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="option"],input[type="submit"],input[type="button"],summary,label')).filter(isVisible);
          const pick = (list) => {
            const exact = list.filter(el => labelOf(el) === needle);
            if (exact.length) return exact[exact.length - 1];
            const ciExact = list.filter(el => labelOf(el).toLowerCase() === lower);
            if (ciExact.length) return ciExact[ciExact.length - 1];
            const sub = list.filter(el => labelOf(el).toLowerCase().includes(lower));
            if (sub.length) {
              sub.sort((a, b) => labelOf(a).length - labelOf(b).length);
              return sub[0];
            }
            return null;
          };
          let target = pick(interactive);
          if (!target) {
            const all = Array.from(document.querySelectorAll('*')).filter(isVisible);
            const exact = all.filter(el => labelOf(el) === needle);
            target = exact.length ? exact[exact.length - 1] : null;
          }
          if (!target) return false;
          target.setAttribute('${CLICK_MARK}', '${mark}');
          target.addEventListener('click', () => target.removeAttribute('${CLICK_MARK}'), {once: true, capture: true});
          return true;
        })()`,
      );

      if (!found) {
        throw new Error(
          `No clickable element found matching text ${JSON.stringify(needle)}.`,
        );
      }

      checkActive();

      return browser.click(`[${CLICK_MARK}="${mark}"]`);
    },
    type: async (
      target: string | number,
      text: string,
      opts?: boolean | {submit?: boolean},
    ) => {
      checkActive();
      const submit =
        typeof opts === 'boolean' ? opts : Boolean(opts?.submit ?? false);

      return browser.type(asTarget(target), String(text), submit);
    },
    select: async (target: string | number, value: string) => {
      checkActive();

      return browser.type(asTarget(target), String(value), false);
    },
    go: async (where: 'back' | 'forward' | 'reload') => {
      checkActive();
      const p = await browser.go(where);
      onNavigated();

      return p;
    },
    waitFor: async (selector: string, timeoutMs?: number) => {
      checkActive();

      return browser.waitFor(String(selector), timeoutMs);
    },
    waitForText: async (text: string, timeoutMs?: number) => {
      const needle = String(text ?? '');
      if (!needle)
        throw new Error('waitForText requires a non-empty text string.');

      return pollUntil(
        async () => {
          const hit = await evalInPage(
            `(() => { const b = document.body; if (!b) return false; if (!(b.innerText || b.textContent || '').includes(${JSON.stringify(needle)})) return false; return {url: location.href, title: document.title}; })()`,
          );

          return hit && typeof hit === 'object' ? (hit as BrowserPage) : false;
        },
        timeoutMs,
        `text ${JSON.stringify(needle)}`,
      );
    },
    waitForFunction: async (
      fnOrScript: string | ScriptFunction,
      timeoutMs?: number,
    ) =>
      pollUntil(
        async () => {
          try {
            const val = await evalInPage(fnOrScript);

            return val ? val : false;
          } catch (err) {
            if (stopReason) throw err;

            return false;
          }
        },
        timeoutMs,
        'condition',
      ),
    eval: evalInPage,
    frames: async () => {
      checkActive();

      return (await browser.frames?.()) ?? [];
    },
    evalInFrame: (
      frame: number | string,
      fnOrScript: string | ScriptFunction,
      ...args: unknown[]
    ) => evalInTarget(frame, fnOrScript, ...args),
    sleep: async (ms: number) => {
      const clamped = Math.max(0, Math.min(Number(ms) || 0, 10_000));
      await waitDelay(clamped);
    },
  });

  checkActive();

  const scripts = new ScriptProcess();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const promise = scripts.run(
      sandbox,
      {
        code: script,
        filename: 'browser_run.js',
        api: {page: pageApi, browser: pageApi},
      },
      signal,
    );

    // Avoid unhandled rejections if the script rejects after a timeout or cancellation.
    void promise.catch(() => undefined);

    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        const failWith = (reason: string) => {
          triggerStop(reason);
          reject(new Error(reason));
        };

        timer = setTimeout(
          () =>
            failWith(`browser_run timed out after ${RUN_TIMEOUT_MS / 1000}s.`),
          RUN_TIMEOUT_MS,
        );

        if (signal) {
          onAbort = () => failWith('browser_run cancelled.');
          signal.addEventListener('abort', onAbort, {once: true});
        }
      }),
    ]);
  } finally {
    scripts.dispose();
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function summarizeRun(script: string, title?: string): string {
  const clean = title?.trim();
  if (clean) return clean.length > 80 ? `${clean.slice(0, 77)}…` : clean;

  const first =
    script
      .split('\n')
      .map(l => l.trim())
      .find(l => l && !l.startsWith('//')) ?? 'Run browser script';

  return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

/**
 * One browser tool. Opening, reading and looking at pages are reads, which skip the question under every policy but
 * read-only, so a bot's routine can read the web while nobody watches. Acting on a page (clicking, typing, running a
 * script) is asked about like a write, so it follows the thread's approval policy, and a bot's access to the browser.
 */
function browserTool<S extends z.ZodType>(
  name: string,
  readOnly: boolean,
  def: {
    description: string;
    schema: S;
    /** The text for the model, with images for it to look at when there are any. */
    run: (
      input: z.infer<S>,
      ctx: {sandbox: Sandbox; callId?: string; signal?: AbortSignal},
    ) => Promise<string | {text: string; images: ToolImage[]}>;
    summary: (input: z.infer<S>) => string;
  },
): Tool {
  return toolFromDef({
    description: def.description,
    schema: def.schema,
    async approval(input, {policy, parentPolicy}) {
      return {
        decision: decideMcp(policy, readOnly, parentPolicy),
        readOnly,
        action: {kind: 'mcp', server: SERVER, tool: name, input},
      };
    },
    async run(input, ctx) {
      try {
        const out = await def.run(input, ctx);

        return typeof out === 'string'
          ? ok(out, def.summary(input))
          : {...ok(out.text, def.summary(input)), images: out.images};
      } catch (err) {
        return fail(errorText(err));
      }
    },
  });
}

/** The tools that let the agent drive the browser built into the app, in a deferred catalog namespace. */
/** The same browser, except that it doesn't open or read a file that is `refused`, in one of the page's frames either. */
export function withoutFiles(
  browser: BrowserControl,
  refused: (path: string) => boolean,
): BrowserControl {
  const check = (url: string) => {
    const file = /^(?:view-source:)?(file:.*)/is.exec(url)?.[1];
    if (file && refused(fileURLToPath(file)))
      throw new Error(
        `Boxy keeps its own keys and data in ${url}, so its browser can't open it for you.`,
      );
  };

  const checkPage = async () => {
    for (const frame of (await browser.frames?.()) ?? []) check(frame.url);
  };

  const checked = async <T>(work: () => Promise<T>): Promise<T> => {
    await checkPage();

    try {
      return await work();
    } finally {
      // The page can have gone there meanwhile, and an error says what is on it too.
      await checkPage();
    }
  };

  return {
    ...browser,
    open: async url => {
      check(toUrl(url));

      return browser.open(url);
    },
    read: selector => checked(() => browser.read(selector)),
    evaluate: (script, frame) => checked(() => browser.evaluate(script, frame)),
    screenshot: () => checked(() => browser.screenshot()),
  };
}

export function browserTools({
  browser,
  onOpen,
}: {
  browser: BrowserControl;
  /** @deprecated Screenshots now go to the OS temp dir to avoid double-storing in threadDir. */
  threadDir?: string;
  onOpen?: () => void;
}): ExtraTools {
  let lastRead: {url: string; text: string} | null = null;

  const readPage = async (full = false, selector?: string): Promise<string> => {
    const {page, text} = await browser.read(selector);

    if (selector) {
      return `${describePage(page)} (${selector})\n\n${clip(text, MAX_READ)}`;
    }

    const prev = lastRead;
    lastRead = {url: page.url, text};

    if (!full && prev && prev.url === page.url) {
      const diff = diffPageText(prev.text, text);

      if (diff === '') {
        return `${describePage(page)}\n\n(No change on the page.)`;
      }

      if (diff !== null) {
        return `${describePage(page)}\n\nChanges since last read:\n${clip(diff, MAX_READ)}`;
      }
    }

    return `${describePage(page)}\n\n${clip(text, MAX_READ)}`;
  };

  const tools: Record<string, Tool> = {
    browser_open: browserTool('browser_open', true, {
      description:
        "Open a URL in the app's built-in browser (which the user sees in a tab of this thread) and return the page text with numbered [ref] elements. Sign-ins persist between sessions. Go straight to the target URL when you know it; use browser_read instead of re-opening the same URL just to read it again.",
      schema: z.object({
        url: z
          .string()
          .min(1)
          .max(8192)
          .describe('The address, e.g. https://example.com or localhost:3000.'),
      }),
      run: async ({url}) => {
        await browser.open(url);
        onOpen?.();
        lastRead = null;

        return readPage(true);
      },
      summary: ({url}) => url,
    }),
    browser_read: browserTool('browser_read', true, {
      description:
        'Read the page open in the built-in browser: its text, with interactive elements numbered as [ref] for browser_run (plus states like checked, disabled, expanded, dropdown options, and open dialogs). Returns only changes since the last read on the same URL unless full is true. Pass selector to read only one region (e.g. "main").',
      schema: z.object({
        full: z
          .boolean()
          .optional()
          .describe('Return the full page text instead of only changes.'),
        selector: z
          .string()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            'Optional CSS selector to read only that subtree, e.g. "main" or "#results".',
          ),
      }),
      run: async ({full, selector}) => readPage(full ?? false, selector),
      summary: ({selector}) => (selector ? `Read ${selector}` : 'Read page'),
    }),
    browser_run: browserTool('browser_run', false, {
      description:
        'Run an async JavaScript script on the host with a `page` helper to batch multi-step browser work into one call (open pages, fill forms, click, loop through pagination, confirm modals, wait for results, and extract data). Methods on `page`: open(url), click(target) (ref or CSS selector), clickText(text), type(target, text, {submit?}), select(target, value), go("back"|"forward"|"reload"), waitFor(selector, timeoutMs?), waitForText(text, timeoutMs?), waitForFunction(fnOrScript, timeoutMs?), read({selector?}), url(), title(), eval(fnOrScript, ...args), frames(), evalInFrame(frame, fnOrScript, ...args), and sleep(ms) (last resort only - prefer waitFor/waitForText/waitForFunction over fixed sleeps). Return any value to get it back directly, or return nothing to get what changed on the page.',
      schema: z.object({
        title: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe(
            'Short label for the transcript (always provide one, e.g. "Log in and scan P1 incidents").',
          ),
        script: z
          .string({error: SCRIPT_REQUIRED})
          .min(1, {error: SCRIPT_REQUIRED})
          .max(100_000)
          .describe(
            'Async JS body using `page`, e.g. `await page.open(url); await page.type("#q", "n8n", {submit: true}); await page.waitFor(".results"); return await page.eval(() => document.title);`.',
          ),
      }),
      run: async ({script}, ctx) => {
        const result = await runBrowserScript(
          script,
          browser,
          ctx.sandbox,
          () => {
            lastRead = null;
          },
          ctx.signal,
        );

        if (result === undefined) return readPage(false);

        const formatted =
          typeof result === 'string' ? result : JSON.stringify(result, null, 2);

        return clip(formatted, MAX_READ);
      },
      summary: ({script, title}) => summarizeRun(script, title),
    }),
    browser_screenshot: browserTool('browser_screenshot', true, {
      description:
        "Take a screenshot of the visible part of the built-in browser's page: you get the image to look at, and the path of the PNG it's saved to, e.g. to show the user.",
      schema: z.object({}),
      run: async (_input, {callId}) => {
        const png = await browser.screenshot();
        if (!png)
          throw new Error(
            "Nothing to capture: the browser isn't showing a page. Open one with browser_open first.",
          );
        // Write scratch copy to tmpdir instead of threadDir/browser so screenshots aren't
        // stored twice in the thread's data dir (the runtime already persists the returned image).
        const dir = join(tmpdir(), 'n8n-werk-browser');
        await mkdir(dir, {recursive: true});
        // Model tool call IDs can exceed OS filename limits (e.g. Gemini thought-signature IDs > 255 bytes).
        let fileName: string;

        if (!callId) {
          fileName = `${Date.now()}.png`;
        } else if (/^[\w.-]{1,64}$/.test(callId) && !callId.startsWith('.')) {
          fileName = `${callId}.png`;
        } else {
          fileName = `${createHash('sha256').update(callId).digest('hex').slice(0, 24)}.png`;
        }

        const file = join(dir, fileName);
        await writeFile(file, png);

        return {
          text: `Saved the screenshot to ${file}.`,
          images: [{data: png, mediaType: 'image/png'}],
        };
      },
      summary: () => 'Screenshot',
    }),
  };

  const namespace: ToolNamespace = {
    name: NAMESPACE,
    summary:
      "The app's built-in browser, which the user sees in a tab of this thread: open pages, read them, run multi-step browser scripts (click, type, navigate, wait, eval), take screenshots",
    instructions: BROWSER_INSTRUCTIONS,
    tools,
  };

  return {
    tools: {},
    deferred: [namespace],
    sections: [
      {
        slot: 'app',
        title: 'Browser',
        body: `Boxy has a built-in browser the user sees in a tab of this thread, with persistent sign-ins. Drive it with the 4 tools in the tool catalog's ${NAMESPACE} namespace (\`browser_open\`, \`browser_read\`, \`browser_run\`, \`browser_screenshot\`):
- Prefer \`browser_run\` to batch multi-step flows into as few calls as possible. Combine \`page.open(url)\`, form fills, clicks, pagination loops, modal confirmations, waits, and DOM extraction in one script instead of splitting them across turns. Always pass a short \`title\`.
- Wait on real DOM signals with \`page.waitFor\`, \`page.waitForText\`, or \`page.waitForFunction\` instead of \`page.sleep()\`; avoid fixed sleeps.
- Use \`browser_open\` when you need to inspect an unknown page first before deciding what to do, and \`browser_read\` (returns only changes on the same URL unless \`full: true\`, with optional \`selector\`) to re-read without re-opening. Go straight to a direct URL when you know it.
- Never use the browser for a service that has a connected MCP server (even if its sign-in expired - call \`werk_mcp\` with \`action: "sign_in"\` so the user can sign in here), unless the task specifically needs the page itself (e.g. visual inspection, or a step the MCP tools don't support). Use the browser for web apps you're working on, pages to read, sites with no connected MCP or API, or UI-only steps.`,
      },
    ],
  };
}
