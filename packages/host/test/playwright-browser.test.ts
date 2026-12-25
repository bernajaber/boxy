import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {pathToFileURL} from 'node:url';

import type {Tool} from '@n8n-werk/core';
import {previewKey, previewUrl} from '@n8n-werk/protocol/host-api/preview';
import {isPrivate, LocalSandbox} from '@n8n-werk/sandbox';

import {browserTools, withoutFiles} from '../src/browser.ts';
import {previewHandler, stagedDir} from '../src/canvas/preview.ts';
import {sandboxBrowser} from '../src/cloud/sandbox-browser.ts';
import {PlaywrightBrowser} from '../src/node/index.ts';
import {threadAttachmentsDir} from '../src/stores/workspace/thread-files.ts';

const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-pw-')));
const site = join(dataDir, 'site');
mkdirSync(site);

writeFileSync(
  join(site, 'index.html'),
  `<!doctype html><title>Home</title>
<h1>Welcome</h1>
<form action="done.html"><input name="q" placeholder="Search"><button>Go</button></form>
<a href="done.html">Next page</a>
<script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p id="late">Loaded later</p>'), 300)</script>`,
);

writeFileSync(
  join(site, 'done.html'),
  `<!doctype html><title>Done</title><p>Done: <span id="q"></span></p>
<script>document.getElementById('q').textContent = new URLSearchParams(location.search).get('q') ?? ''</script>`,
);

writeFileSync(
  join(site, 'sign-in.html'),
  `<!doctype html><title>Sign in</title>
<label for="a">Work email</label><input id="a" placeholder="you@example.com" value="sam@example.com">
<label>Password <input type="password" value="hunter2"></label>
<input type="password" placeholder="Repeat password" value="hunter2">
<input type="password" name="pin" value="hunter2">
<input type="password" value="hunter2">
<label for="b"> <svg width="9" height="9"></svg> </label><input id="b" placeholder="Team">
<input type="submit" value="Sign in">`,
);

const home = pathToFileURL(join(site, 'index.html')).href;

const browser = new PlaywrightBrowser({
  profileDir: join(dataDir, 'cli-browser'),
  headless: true,
  preview: previewHandler(
    id => threadAttachmentsDir(dataDir, id),
    undefined,
    undefined,
    () => stagedDir(dataDir),
  ),
});

/** Why the tests are skipped: no Chromium here (`npx playwright-core install chromium`). */
let missing: string | undefined;

before(async () => {
  try {
    await browser.forThread('probe').open('about:blank');
  } catch (err) {
    missing = String(err);
  }
});

after(() => browser.close());

test('the browser opens, reads with refs, types, submits and waits, as the app’s does', async t => {
  if (missing) return t.skip(missing);
  const tab = browser.forThread('t1');

  assert.deepEqual(await tab.open(home), {url: home, title: 'Home'});
  const {text} = await tab.read();
  assert.match(text, /# Welcome/);
  const field = /\[(\d+)\] text field "Search"/.exec(text)?.[1];
  const link = /\[(\d+)\] link "Next page"/.exec(text)?.[1];
  assert.ok(field && link, text);

  assert.equal((await tab.waitFor('#late', 3_000)).title, 'Home');
  await assert.rejects(tab.waitFor('#never', 200), /Timed out after 200ms/);
  assert.equal(await tab.evaluate('document.title'), '"Home"');
  assert.equal(await tab.evaluate('return 1 + 1;'), '2');

  const done = await tab.type(field, 'n8n', true);
  assert.equal(done.title, 'Done');
  assert.match((await tab.read()).text, /Done: n8n/);
  // A ref from the page before is said to be stale.
  await assert.rejects(tab.click(link), /previous page/);

  assert.equal((await tab.go('back')).title, 'Home');
  const png = await tab.screenshot();
  assert.ok(png && png.subarray(1, 4).toString() === 'PNG');

  // Another thread has its own tab.
  assert.equal(await browser.forThread('t2').screenshot(), null);
});

test('a read names fields by their label and never shows a password', async t => {
  if (missing) return t.skip(missing);
  const tab = browser.forThread('t4');
  await tab.open(pathToFileURL(join(site, 'sign-in.html')).href);
  const {text} = await tab.read();

  assert.doesNotMatch(text, /hunter2/);
  assert.match(text, /text field "Work email" = "sam@example.com"/);
  assert.match(text, /password field "Password"/);
  assert.match(text, /password field "Repeat password"/);
  assert.match(text, /password field "pin"/);
  assert.match(text, /password field ""/);
  assert.match(text, /text field "Team"/);
  assert.match(text, /submit field "Sign in"/);
});

test('nor does a read by the browser in a cloud sandbox', async t => {
  const id = `test-${process.pid}`;
  const cloud = sandboxBrowser(
    new LocalSandbox({root: site, isolation: 'none'}),
    id,
  );

  t.after(async () => {
    await cloud.close();
    rmSync(`/tmp/loop-browser/${id}`, {
      recursive: true,
      force: true,
      maxRetries: 10,
    });
  });

  try {
    await cloud.open(pathToFileURL(join(site, 'sign-in.html')).href);
  } catch (err) {
    if (/No Chromium binary/.test(String(err))) return t.skip(String(err));
    throw err;
  }

  const {text} = await cloud.read();
  assert.doesNotMatch(text, /hunter2/);
  assert.match(text, /input: Repeat password/);
  assert.match(text, /input: Sign in/);
});

test('a script gets the value of any function or expression it runs in the page', async t => {
  if (missing) return t.skip(missing);
  const {deferred} = browserTools({browser: browser.forThread('eval')});
  const run = deferred?.[0]?.tools.browser_run as Tool;

  const result = await run.run(
    {
      title: 'Values',
      script: `await page.open(${JSON.stringify(home)});
return [
  await page.eval(n => { return document.title + n; }, 1),
  await page.eval(async n => { return document.title + n; }, 2),
  await page.eval((n) => { return document.title + n; }, 3),
  await page.eval(n => document.title + n, 4),
  await page.eval(function (n) { return document.title + n; }, 5),
  await page.eval('document.title;'),
  await page.eval('document.title // the name'),
  await page.eval('"a;b".length'),
  await page.eval('({a: 1})'),
  await page.eval('await Promise.resolve(6)'),
  await page.eval('const n = 7; return n;'),
  await page.eval('(() => { return 8; })()'),
  await page.waitForFunction(x => { return document.title; }, 1_000),
];`,
    },
    {callId: 'c2', signal: new AbortController().signal} as never,
  );

  const {ok, output} = result as {ok: boolean; output: string};
  assert.equal(ok, true, output);
  assert.deepEqual(JSON.parse(output), [
    'Home1',
    'Home2',
    'Home3',
    'Home4',
    'Home5',
    'Home',
    'Home',
    3,
    {a: 1},
    6,
    7,
    8,
    'Home',
  ]);
});

test('clickText clicks the element with the text, also when two are clicked at once', async t => {
  if (missing) return t.skip(missing);
  const {deferred} = browserTools({browser: browser.forThread('text')});
  const run = deferred?.[0]?.tools.browser_run as Tool;
  const page = join(site, 'text.html');
  writeFileSync(
    page,
    `<!doctype html><title>Text</title>
<button onclick="document.title += ' saved'">Save  changes</button>
<button onclick="document.title += ' closed'">Close</button>
<a href="done.html">Next page</a>`,
  );

  const result = await run.run(
    {
      title: 'Click',
      script: `await page.open(${JSON.stringify(pathToFileURL(page).href)});
await Promise.all([page.clickText('Save changes'), page.clickText('close')]);
const left = await page.eval('document.querySelectorAll("[data-loop-click]").length');
const title = await page.title();
return [title.split(' ').sort().join(' '), left, (await page.clickText('next')).title];`,
    },
    {callId: 'c3', signal: new AbortController().signal} as never,
  );

  const {ok, output} = result as {ok: boolean; output: string};
  assert.equal(ok, true, output);
  assert.deepEqual(JSON.parse(output), ['Text closed saved', 0, 'Done']);
});

test('browser_run drives the page through the same script API', async t => {
  if (missing) return t.skip(missing);
  const {deferred} = browserTools({browser: browser.forThread('t3')});
  const run = deferred?.[0]?.tools.browser_run as Tool;

  const result = await run.run(
    {
      title: 'Search',
      script: `await page.open(${JSON.stringify(home)});
await page.waitForText('Loaded later');
await page.type('input[name=q]', 'loop', {submit: true});
await page.waitFor('#q');
return await page.eval(() => document.getElementById('q').textContent);`,
    },
    {callId: 'c1', signal: new AbortController().signal} as never,
  );

  const {ok, output} = result as {ok: boolean; output?: string};
  assert.equal(ok, true, output);
  assert.equal(output, 'loop');
});

test("a page that leads to a file of Boxy's own shows the agent nothing of it", async t => {
  const own = join(dataDir, 'auth.json');
  writeFileSync(own, 'the-key');
  const redirect = join(site, 'redirect.html');
  const frame = join(site, 'frame.html');
  writeFileSync(redirect, `<script>location = '../auth.json'</script>`);
  writeFileSync(
    frame,
    `<title>Framed</title><iframe name="f" src="../auth.json"></iframe>`,
  );

  const plain = browser.forThread('t5');
  const page = withoutFiles(plain, path => isPrivate(path, [own]));

  try {
    await page.open(pathToFileURL(frame).href);
  } catch (err) {
    if (/No Chromium binary/.test(String(err))) return t.skip(String(err));
    throw err;
  }

  // The unguarded browser shows that it is really there.
  assert.match(await plain.evaluate('document.body.innerText', 'auth'), /key/);
  assert.equal(await plain.evaluate('document.title', 0), '"Framed"');
  await assert.rejects(plain.evaluate('1', 9), /No frame matches 9/);
  await assert.rejects(plain.evaluate(`(() => { throw new Error('no') })()`), {
    message: /^no\b/,
  });

  await assert.rejects(page.evaluate('document.body.innerText', 1), /keys and/);
  await assert.rejects(page.read(), /keys and data/);
  await assert.rejects(page.screenshot(), /keys and data/);

  await page.open(pathToFileURL(redirect).href);
  assert.match((await plain.read()).text, /the-key/);
  await assert.rejects(page.read(), /keys and data/);
  await page.open(home);
  assert.match((await page.read()).text, /Welcome/);
});

test('inspectPage draws a saved page from its preview files, offline, and captures it', async t => {
  if (missing) return t.skip(missing);
  const threadId = '0b9f3a52-7c1d-4e8a-9f00-2d6c1e5a7b10';
  const dir = join(
    threadAttachmentsDir(dataDir, threadId),
    'previews',
    previewKey('call1'),
  );

  mkdirSync(dir, {recursive: true});
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><title>Page</title><h1>Hello page</h1><img src="https://example.com/x.png">',
  );

  const drawn = await browser.inspectPage({
    url: previewUrl(threadId, 'call1', 'index.html'),
    width: 1280,
    script:
      '({errors: [], issues: [...document.images].filter(i => !i.naturalWidth).map(i => "broken " + i.src), text: document.body.innerText})',
    capture: true,
  });

  assert.ok(drawn);
  assert.equal(drawn.text, 'Hello page');
  assert.deepEqual(drawn.issues, ['broken https://example.com/x.png']);
  assert.ok(drawn.screenshot && drawn.screenshot.length > 100);
});
