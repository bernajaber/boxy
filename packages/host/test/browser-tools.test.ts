import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {test} from 'node:test';

import type {Tool, ToolNamespace} from '@n8n-werk/core';

import {browserTools, diffPageText} from '../src/browser.ts';
import type {BrowserControl, BrowserPage} from '../src/env.ts';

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

  return t.run(parsed.input, {} as never);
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
    {signal: ac.signal} as never,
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

test('browser_run supports page.evaluate as an alias for page.eval', async () => {
  const {browser, calls} = fakeBrowser();
  const run = tool(browser, 'browser_run');

  const res = await runTool(run, {
    script: `
      const fnResult = await page.evaluate((p) => document.title + p, 2);
      const strResult = await page.evaluate('document.title');
      return {fnResult, strResult};
    `,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(calls, [
    ['eval', '((p) => document.title + p)(...[2])'],
    ['eval', 'document.title'],
  ]);

  assert.equal(
    outputText(res),
    JSON.stringify({fnResult: 'eval-ok', strResult: 'eval-ok'}, null, 2),
  );
});
