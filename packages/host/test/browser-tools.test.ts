import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import type {Tool, ToolNamespace} from '@n8n-werk/core';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {browserTools, diffPageText} from '../src/browser.ts';
import {sessionTools} from '../src/composition/tools.ts';
import type {BrowserControl, BrowserPage} from '../src/env.ts';
import {createHost} from '../src/index.ts';
import {nodeShell} from '../src/node/index.ts';
import {testEnv} from './host-env.ts';

const sandbox = new LocalSandbox({root: tmpdir()});

const defaultPage: BrowserPage = {
  url: 'https://example.com/',
  title: 'Example',
};

/** A browser that records what the tools asked of it and lets tests vary the current page text. */
function fakeBrowser(initial?: {page?: BrowserPage; text?: string}) {
  const calls: unknown[][] = [];
  const state = {
    page: initial?.page ?? defaultPage,
    text: initial?.text ?? 'Hello\n[1] button "Go"',
  };

  const browser: BrowserControl = {
    open: async url => (calls.push(['open', url]), state.page),
    read: async selector => (
      calls.push(selector ? ['read', selector] : ['read']),
      {page: state.page, text: state.text}
    ),
    click: async target => (calls.push(['click', target]), state.page),
    type: async (target, text, submit) => (
      calls.push(['type', target, text, submit]),
      state.page
    ),
    go: async where => (calls.push(['go', where]), state.page),
    waitFor: async (selector, timeoutMs) => (
      calls.push(['waitFor', selector, timeoutMs]),
      state.page
    ),
    evaluate: async script => (calls.push(['eval', script]), '"eval-ok"'),
    screenshot: async () => null,
  };

  return {browser, calls, state};
}

function getNamespace(browser: BrowserControl): ToolNamespace {
  return browserTools({browser, threadDir: tmpdir()})
    .deferred?.[0] as ToolNamespace;
}

function getTools(browser: BrowserControl): Record<string, Tool> {
  return getNamespace(browser).tools;
}

function tool(browser: BrowserControl, name: string): Tool {
  const found = getTools(browser)[name];
  assert.ok(found, name);

  return found;
}

const parse = (t: Tool, input: unknown) => {
  assert.ok(t.spec.parse);

  return t.spec.parse(input);
};

const runTool = async (t: Tool | undefined, input: unknown) => {
  assert.ok(t, 'tool must exist');
  const parsed = parse(t, input);
  assert.ok(parsed.ok, (parsed as {error?: string}).error);

  return t.run(parsed.input, {sandbox} as never);
};

const outputText = (res: Awaited<ReturnType<Tool['run']>>): string =>
  (res as {output?: string}).output ?? JSON.stringify(res);

test('browser namespace exposes 4 tools (<= FULL_UP_TO) with instructions', () => {
  const {browser} = fakeBrowser();
  const ns = getNamespace(browser);

  assert.deepEqual(Object.keys(ns.tools).sort(), [
    'browser_open',
    'browser_read',
    'browser_run',
    'browser_screenshot',
  ]);

  assert.ok(ns.instructions && ns.instructions.includes('browser_run'));
});

test('browser_run executes a multi-step script and returns its value', async () => {
  const {browser, calls} = fakeBrowser();
  const run = tool(browser, 'browser_run');

  const res = await runTool(run, {
    script: `
      await page.open('https://example.com/form');
      await page.type('#first', 'Ada');
      await page.select('#role', 'Engineer');
      await page.type(12, 'Lovelace', {submit: true});
      await page.click(3);
      await page.waitFor('#done', 2000);
      const v = await page.eval((p) => document.title + p, 2);
      return {v};
    `,
  });

  assert.deepEqual(calls, [
    ['open', 'https://example.com/form'],
    ['type', '#first', 'Ada', false],
    ['type', '#role', 'Engineer', false],
    ['type', '12', 'Lovelace', true],
    ['click', '3'],
    ['waitFor', '#done', 2000],
    ['eval', '((p) => document.title + p)(...[2])'],
  ]);

  assert.equal(outputText(res), JSON.stringify({v: 'eval-ok'}, null, 2));
});

test('browser_run returns a compact diff when script returns undefined, and full text on URL change', async () => {
  const lines = [
    '# Dashboard',
    'Section A',
    'Section B',
    'Section C',
    '[1] checkbox "Alerts" (unchecked)',
    'Section D',
    'Section E',
    'Section F',
  ];

  const {browser, state} = fakeBrowser({text: lines.join('\n')});
  const tools = getTools(browser);

  // 1. Open returns the full page.
  const opened = outputText(
    await runTool(tools.browser_open, {url: 'https://example.com/'}),
  );

  assert.match(opened, /Example - https:\/\/example\.com\//);
  assert.match(opened, /Section A/);
  assert.match(opened, /\[1\] checkbox "Alerts" \(unchecked\)/);

  // 2. browser_run changing one line without returning anything returns a compact diff.
  state.text = lines
    .map(l =>
      l.includes('(unchecked)') ? '[1] checkbox "Alerts" (checked)' : l,
    )
    .join('\n');

  const clicked = outputText(
    await runTool(tools.browser_run, {script: 'await page.click(1);'}),
  );

  assert.match(clicked, /Changes since last read:/);
  assert.match(clicked, /- \[1\] checkbox "Alerts" \(unchecked\)/);
  assert.match(clicked, /\+ \[1\] checkbox "Alerts" \(checked\)/);
  assert.doesNotMatch(clicked, /Section A/);

  // 3. No-op script says no change.
  const noop = outputText(
    await runTool(tools.browser_run, {script: 'await page.click(1);'}),
  );

  assert.match(noop, /\(No change on the page\.\)/);

  // 4. browser_read with full: true returns the whole page even when unchanged.
  const full = outputText(await runTool(tools.browser_read, {full: true}));
  assert.match(full, /Section A/);
  assert.match(full, /Section F/);

  // 5. browser_read with selector scopes the read without clobbering full-page diff state.
  const scoped = outputText(
    await runTool(tools.browser_read, {selector: 'main'}),
  );

  assert.match(scoped, /\(main\)/);

  // 6. Navigating via click to a new URL returns the full new page.
  state.page = {url: 'https://example.com/next', title: 'Next'};
  state.text = '# Next page\n[2] button "Done"';
  const moved = outputText(
    await runTool(tools.browser_run, {script: 'await page.click(1);'}),
  );

  assert.match(moved, /Next - https:\/\/example\.com\/next/);
  assert.match(moved, /# Next page/);
  assert.doesNotMatch(moved, /Changes since last read:/);
});

test('browser_run uses title as summary and supports waitForText and waitForFunction', async () => {
  const {browser} = fakeBrowser();
  let evals = 0;

  browser.evaluate = async code => {
    evals++;

    if (code.includes('Order approved')) {
      return evals >= 2
        ? JSON.stringify({url: 'https://example.com/done', title: 'Done'})
        : 'false';
    }

    return evals >= 4 ? JSON.stringify({count: 3}) : 'false';
  };

  const run = tool(browser, 'browser_run');
  const res = await runTool(run, {
    title: 'Wait for approval and cart count',
    script: `
      const pageInfo = await page.waitForText('Order approved', 2000);
      const cond = await page.waitForFunction(() => window.__ready, 2000);
      return {pageInfo, cond};
    `,
  });

  assert.equal(res.summary, 'Wait for approval and cart count');
  assert.deepEqual(JSON.parse(outputText(res)), {
    pageInfo: {url: 'https://example.com/done', title: 'Done'},
    cond: {count: 3},
  });
});

test('browser_run stops promptly when aborted and blocks further page calls', async () => {
  const {browser} = fakeBrowser();
  let clicks = 0;

  browser.click = async () => {
    clicks++;

    return {url: 'https://example.com/', title: 'Example'};
  };

  const run = tool(browser, 'browser_run');
  const ac = new AbortController();

  const pending = run.run(
    {
      script: `
        await page.sleep(5000);
        await page.click(1);
      `,
    },
    {sandbox, signal: ac.signal} as never,
  );

  setTimeout(() => ac.abort(), 30);
  const started = Date.now();
  const result = await pending;

  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /cancelled/);
  assert.ok(Date.now() - started < 1000);

  // Give any stray continuation a tick to run; it must not click.
  await new Promise(r => setTimeout(r, 40));
  assert.equal(clicks, 0);
});

test('browser_run isolates script from Node globals like process and require', async () => {
  const {browser} = fakeBrowser();
  const run = tool(browser, 'browser_run');

  const res = await runTool(run, {
    script:
      'return {hasProcess: typeof process !== "undefined", hasRequire: typeof require !== "undefined"};',
  });

  assert.deepEqual(JSON.parse(outputText(res)), {
    hasProcess: false,
    hasRequire: false,
  });
});

test('diffPageText falls back to null when more than 40% of lines change', () => {
  const before = ['a', 'b', 'c', 'd', 'e'].join('\n');
  const after = ['a', 'x', 'y', 'z', 'e'].join('\n');
  assert.equal(diffPageText(before, after), null);

  const small = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
  const smallAfter = ['a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'i', 'j'].join(
    '\n',
  );

  const diff = diffPageText(small, smallAfter);
  assert.ok(diff !== null);
  assert.match(diff, /- e/);
  assert.match(diff, /\+ E/);
});

test('browser_run without a script says script is required, with an example', () => {
  const {browser} = fakeBrowser();
  const run = tool(browser, 'browser_run');

  for (const bad of [{}, {script: ''}]) {
    const parsed = parse(run, bad);
    assert.equal(parsed.ok, false);
    assert.match(
      (parsed as {error: string}).error,
      /script is required: .*page\.click/,
    );
  }
});

test('browser_screenshot with nothing captured says to open a page', async () => {
  const {browser} = fakeBrowser();
  const shot = tool(browser, 'browser_screenshot');
  const result = await shot.run({}, {} as never);

  assert.match(JSON.stringify(result), /Nothing to capture/);
});

test('the browser section tells the model to batch with browser_run and mentions direct URLs and full: true', () => {
  const {browser} = fakeBrowser();
  const {sections} = browserTools({browser, threadDir: tmpdir()});
  const body = sections?.[0]?.body ?? '';

  assert.match(body, /browser_run/);
  assert.match(body, /full: true/);
  assert.match(body, /direct URL/);
});

test('browser_run supports page.url(), page.title(), and page.clickText()', async () => {
  const {browser, calls} = fakeBrowser();
  let clickedLabel = '';
  let currentUrl = 'https://example.com/settings';
  let currentTitle = 'Settings';
  let marked = '';

  // As a real one, it answers with the page the click led to.
  browser.click = async target => {
    assert.equal(target, marked);
    clickedLabel = 'Save changes';
    currentUrl = 'https://example.com/saved';
    currentTitle = 'Saved';

    return {url: currentUrl, title: currentTitle};
  };

  browser.evaluate = async code => {
    calls.push(['eval', code]);
    const buttons = [
      {
        innerText: 'Save   changes',
        textContent: 'Save   changes',
        value: '',
        offsetParent: {},
        getAttribute: () => null,
        getClientRects: () => [{width: 80, height: 30}],
        setAttribute: (name: string, value: string) =>
          (marked = `[${name}="${value}"]`),
        addEventListener: () => {},
      },
    ];

    const fakeDoc = {
      title: currentTitle,
      querySelectorAll: () => buttons,
    };

    const fakeLoc = {
      get href() {
        return currentUrl;
      },
    };

    const fakeWin = {
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
      }),
    };

    const fn = new Function(
      'document',
      'location',
      'window',
      `return (${code});`,
    );

    const res = await fn(fakeDoc, fakeLoc, fakeWin);

    return res === undefined ? 'undefined' : JSON.stringify(res);
  };

  const run = tool(browser, 'browser_run');
  const res = await runTool(run, {
    title: 'Check url, title, and clickText',
    script: `
      await page.open('https://example.com/settings');
      const beforeUrl = await page.url();
      const title = await page.title();
      await page.type('#name', 'Ada');
      const afterClick = await page.clickText('Save changes');
      const afterUrl = await page.eval(() => location.href);
      return {beforeUrl, title, afterClick, afterUrl};
    `,
  });

  assert.equal(res.ok, true);
  assert.equal(clickedLabel, 'Save changes');
  const parsed = JSON.parse(outputText(res)) as {
    beforeUrl: string;
    title: string;
    afterClick: {url: string; title: string};
    afterUrl: string;
  };

  assert.equal(parsed.beforeUrl, 'https://example.com/settings');
  assert.equal(parsed.title, 'Settings');
  assert.deepEqual(parsed.afterClick, {
    url: 'https://example.com/saved',
    title: 'Saved',
  });

  assert.equal(parsed.afterUrl, 'https://example.com/saved');

  // Missing text throws a clear error instead of returning silently.
  const missing = await runTool(run, {
    title: 'Click missing button',
    script: `await page.clickText('Does not exist');`,
  });

  assert.equal(missing.ok, false);
  assert.match(
    outputText(missing),
    /No clickable element found matching text "Does not exist"/,
  );
});

test('page.clickText does not click any more once the run was cancelled', async () => {
  const {browser, calls} = fakeBrowser();
  const stop = new AbortController();

  browser.evaluate = async () => {
    await new Promise(resolve => setImmediate(resolve));
    stop.abort();

    return 'true';
  };

  const res = await tool(browser, 'browser_run').run(
    {title: 'Click', script: `await page.clickText('Save');`},
    {signal: stop.signal} as never,
  );

  assert.equal(res.ok, false);
  // The script goes on for a moment after the run has answered.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test('browser_screenshot hashes long tool call IDs to avoid ENAMETOOLONG', async () => {
  const {browser} = fakeBrowser();
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  browser.screenshot = async () => fakePng;

  const shot = tool(browser, 'browser_screenshot');
  const longCallId = `call_123_ts_${'a'.repeat(800)}`;
  const result = await shot.run({}, {callId: longCallId} as never);

  assert.equal(result.ok, true);
  assert.match(
    outputText(result),
    /Saved the screenshot to .*[0-9a-f]{24}\.png\./,
  );
});

test('browser_run supports page.frames() and page.evalInFrame()', async () => {
  const {browser, calls} = fakeBrowser();
  browser.frames = async () => [
    {index: 0, url: 'https://claude.ai/artifact/abc', name: ''},
    {
      index: 1,
      url: 'https://xyz.frame.claudeusercontent.com/_f/1/',
      name: 'frame-content',
    },
  ];

  browser.evaluate = async (code, frame) => {
    calls.push(frame === undefined ? ['eval', code] : ['eval', code, frame]);

    return JSON.stringify(frame === undefined ? 'main' : {frame, ok: true});
  };

  const run = tool(browser, 'browser_run');
  const res = await runTool(run, {
    title: 'Inspect iframe',
    script: `
      const frames = await page.frames();
      const byIndex = await page.evalInFrame(1, (n) => n + 1, 41);
      const byUrl = await page.evalInFrame('claudeusercontent', 'document.title');
      return {frames, byIndex, byUrl};
    `,
  });

  assert.equal(res.ok, true);
  const parsed = JSON.parse(outputText(res)) as {
    frames: Array<{index: number; url: string; name: string}>;
    byIndex: {frame: number; ok: boolean};
    byUrl: {frame: string; ok: boolean};
  };

  assert.equal(parsed.frames.length, 2);
  assert.deepEqual(parsed.byIndex, {frame: 1, ok: true});
  assert.deepEqual(parsed.byUrl, {frame: 'claudeusercontent', ok: true});
  assert.deepEqual(calls, [
    ['eval', '((n) => n + 1)(...[41])', 1],
    ['eval', 'document.title', 'claudeusercontent'],
  ]);
});

test('a browser_run script that leaves its VM reaches nothing of the host', async () => {
  const {browser} = fakeBrowser();
  const res = await runTool(tool(browser, 'browser_run'), {
    script: `
      const attempt = f => { try { return f(); } catch { return 'refused'; } };
      const proc = URL.constructor('return process')();
      const viaPage = page.open.constructor('return process')();
      return {
        pids: [proc.pid, viaPage.pid],
        read: attempt(() => proc.getBuiltinModule('node:fs').readdirSync('/')),
        command: attempt(() => proc.getBuiltinModule('node:child_process').execFileSync('/bin/echo', ['ran'])),
      };
    `,
  });

  const {pids, ...reached} = JSON.parse(outputText(res));
  assert.ok(!pids.includes(process.pid), outputText(res));
  assert.deepEqual(reached, {read: 'refused', command: 'refused'});
});

test('browser_run can be cancelled while its script loops after an await', async () => {
  const {browser} = fakeBrowser();
  const ac = new AbortController();

  browser.open = async () => {
    setTimeout(() => ac.abort(), 30);

    return defaultPage;
  };

  const res = await tool(browser, 'browser_run').run(
    {
      script: `
        await page.open('https://example.com');
        for (const end = Date.now() + 6000; Date.now() < end; );
        return 'looped';
      `,
    },
    {sandbox, signal: ac.signal} as never,
  );

  assert.match(outputText(res), /cancelled/);
});

test('a browser_run process ends with its call, whatever the script left in it', async () => {
  const {browser} = fakeBrowser();
  const res = await runTool(tool(browser, 'browser_run'), {
    script: `state.kept = true; return URL.constructor('return process.pid')();`,
  });

  const pid = Number(outputText(res));
  assert.ok(pid > 0, outputText(res));

  let running = true;

  // Left alone it would stay for its state.
  for (const end = Date.now() + 10_000; running && Date.now() < end;) {
    await delay(20);

    try {
      process.kill(pid, 0);
    } catch {
      running = false;
    }
  }

  assert.equal(running, false);
});

test("a thread's browser tools show nothing of the host's keys, however a page gets there", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-browser-'));
  const work = join(dataDir, 'work');
  mkdirSync(work);
  // Not auth.json, which the host writes itself.
  writeFileSync(join(dataDir, 'cli-session.json'), 'the-key');

  const url = (name: string, text?: string) => {
    if (text !== undefined) writeFileSync(join(work, name), text);

    return pathToFileURL(join(work, name)).href;
  };

  const shell = nodeShell({dataDir, env: {LOOP_BROWSER_HEADLESS: '1'}});
  t.after(() => shell.dispose());

  const host = await createHost({
    env: {...testEnv(dataDir), desktop: shell},
    loadCatalog: false,
  });

  t.after(() => host.dispose());
  const {settings, store} = host.context;
  const credentialId = settings.addCredential(
    {
      name: 'Fake',
      providerId: 'custom',
      adapter: 'anthropic',
      baseURL: 'https://provider.test/v1',
      apiKey: 'fake',
    },
    [],
  );

  settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Fake',
        modelId: 'fake',
        credentialId,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    {},
  );

  const project = store.createProject({
    name: 'p',
    sources: [{kind: 'folder', path: work}],
  });

  const {id} = store.createThread(project.id, 't');
  const {deferred} = await sessionTools(host.context)(project.id, id);
  const tools = deferred?.find(n => n.name === 'browser')?.tools;
  const use = (name: string, input: unknown) =>
    runTool(tools?.[name], input).then(outputText, String);

  const plain = await use('browser_open', {url: url('ok.html', 'Welcome')});
  if (/No Chromium/.test(plain)) return t.skip(plain);
  assert.match(plain, /Welcome/);

  for (const page of [
    '../cli-session.json',
    '../CLI-Session.json',
    'refresh.html',
    'later.html',
    'framed.html',
  ]) {
    const opened = await use('browser_open', {
      url: url(
        page,
        {
          'refresh.html': `<meta http-equiv="refresh" content="0;url=../cli-session.json">`,
          'later.html': `<script>setTimeout(() => (location = '../cli-session.json'), 50)</script>`,
          'framed.html': `<iframe src="../cli-session.json"></iframe>`,
        }[page],
      ),
    });

    const looked = await use('browser_run', {
      title: 'look',
      script: `
        await page.sleep(300);
        const tries = {
          waitFor: () => page.waitFor('text=the-key', 300),
          click: () => page.click('text=the-key'),
          clickText: () => page.clickText('the-key'),
          read: () => page.read(),
          eval: () => page.eval('document.body.innerText'),
          frame: () => page.evalInFrame(1, 'document.body.innerText'),
          thrown: () => page.evalInFrame(1, 'throw new Error(document.body.innerText)').catch(e => e.message),
        };
        const found = [];
        for (const [name, look] of Object.entries(tries)) {
          const got = await look().then(v => JSON.stringify(v), () => '');
          if (got.includes('the-key') || (got && /waitFor|click/.test(name))) found.push(name);
        }
        return {found};`,
    });

    assert.doesNotMatch(opened, /the-key/, page);
    assert.match(looked, /"found": ?\[\]/, page);
  }

  // The browser goes on as before.
  assert.match(await use('browser_open', {url: url('ok.html')}), /Welcome/);
});
