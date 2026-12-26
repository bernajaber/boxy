import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import type {Tool} from '@n8n-werk/core';
import {previewKey, previewUrl} from '@n8n-werk/protocol/host-api/preview';
import {LocalSandbox} from '@n8n-werk/sandbox';
import type {BrowserContext, Page} from 'playwright-core';

import {browserTools} from '../src/browser.ts';
import {previewHandler, stagedDir} from '../src/canvas/preview.ts';
import {sandboxBrowser} from '../src/cloud/sandbox-browser.ts';
import {PlaywrightBrowser} from '../src/node/index.ts';
import {isPrivateUrl} from '../src/private-paths.ts';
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
  refuses: url => isPrivateUrl(url, dataDir),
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

test('an action answers with the page it led to, however long that takes to come', async t => {
  if (missing) return t.skip(missing);

  const server = createServer((req, res) => {
    const {pathname} = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('content-type', 'text/html');

    if (pathname === '/')
      return void res.end(`<!doctype html><title>Home</title>
<form action="/done"><input name="q"></form>
<a id="link" href="/done">Next</a>
<a id="moved" href="/moved">Moved</a>
<a id="nothing" href="/nothing">Nothing</a>
<a id="file" href="/file">File</a>
<a id="nowhere" href="/nowhere">Nowhere</a>
<button id="busy" onclick="afterWork(() => (location = '/done'))">Busy</button>
<button id="busy-form" onclick="afterWork(() => document.forms[0].requestSubmit())">Busy form</button>
<button id="renamed" onclick="afterWork(() => {
  document.forms[0].requestSubmit();
  setTimeout(() => history.pushState({}, '', '/renamed'), 100);
})">Renamed</button>
<button id="twice" onclick="location = '/nowhere'; setTimeout(() => (location = '/done'), 150)">Twice</button>
<script>
function afterWork(next) {
  setTimeout(() => {
    for (const end = Date.now() + 400; Date.now() < end; );
    next();
  });
}
</script>`);

    // Never answered.
    if (pathname === '/nowhere') return;

    setTimeout(() => {
      if (pathname === '/moved') res.writeHead(302, {location: '/done'}).end();
      else if (pathname === '/nothing') res.writeHead(204).end();
      else if (pathname === '/file')
        res.writeHead(200, {'content-disposition': 'attachment'}).end('text');
      else res.end('<!doctype html><title>Done</title>');
    }, 300);
  });

  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const {port} = server.address() as AddressInfo;
  const start = `http://127.0.0.1:${port}/`;
  const tab = browser.forThread('slow');

  for (const [target, path] of [
    ['#link', 'done'],
    ['#moved', 'done'],
    ['#busy', 'done'],
    ['#busy-form', 'done?q='],
    ['#renamed', 'done?q='],
    ['#twice', 'done'],
  ] as const) {
    await tab.open(start);
    assert.deepEqual(
      await tab.click(target),
      {url: start + path, title: 'Done'},
      target,
    );
  }

  await tab.open(start);
  assert.deepEqual(await tab.type('input', 'n8n', true), {
    url: `${start}done?q=n8n`,
    title: 'Done',
  });

  // These leave the page where it is, so there is no new one to wait for.
  for (const target of ['#nothing', '#file']) {
    await tab.open(start);
    const before = Date.now();
    assert.deepEqual(
      await tab.click(target),
      {url: start, title: 'Home'},
      target,
    );

    assert.ok(Date.now() - before < 15_000, target);
  }

  // It gives up on a page that never comes, so the agent can go on.
  await tab.open(start);
  assert.equal((await tab.click('#nowhere')).url, start);
  assert.equal((await tab.open(start)).title, 'Home');
});

test('a form that a slow page sends late still leads to its page', async t => {
  if (missing) return t.skip(missing);

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(
      req.url === '/'
        ? `<!doctype html><title>Home</title><form action="/done"></form>
<button id="busy" onclick="afterWork(send)">Busy</button>
<button id="later" onclick="afterWork(() => {
  const {port1, port2} = new MessageChannel();
  port1.onmessage = send;
  port2.postMessage(0);
})">Busy, then later</button>
<button id="clock" onclick="window.setTimeout = () => 1">Stop the clock</button>
<script>
const send = () => document.forms[0].requestSubmit();
function afterWork(next) {
  setTimeout(() => {
    for (const end = Date.now() + 120; Date.now() < end; );
    next();
  });
}
</script>`
        : '<!doctype html><title>Done</title>',
    );
  });

  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const {port} = server.address() as AddressInfo;
  const start = `http://127.0.0.1:${port}/`;
  const tab = browser.forThread('slow page');
  await tab.open(start);

  // Slows this page down, not the computer.
  const {page} = await (
    browser as unknown as {tabs: Map<string, Promise<{page: Page}>>}
  ).tabs.get('slow page')!;

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: 10});

  // Asked again without another wait, the page answers too early to most of these.
  for (const target of ['#busy', '#later']) {
    for (let i = 0; i < 6; i++) {
      await tab.open(start);
      assert.equal((await tab.click(target)).title, 'Done', `${target} ${i}`);
    }
  }

  // Nor does it take a page's word for the time.
  await tab.open(start);
  const before = Date.now();
  assert.equal((await tab.click('#clock')).title, 'Home');
  assert.ok(Date.now() - before < 15_000);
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
    {
      sandbox: new LocalSandbox({root: dataDir}),
      callId: 'c2',
      signal: new AbortController().signal,
    } as never,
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
    {
      sandbox: new LocalSandbox({root: dataDir}),
      callId: 'c3',
      signal: new AbortController().signal,
    } as never,
  );

  const {ok, output} = result as {ok: boolean; output: string};
  assert.equal(ok, true, output);
  assert.deepEqual(JSON.parse(output), ['Text closed saved', 0, 'Done']);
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

/** The browser of a cloud sandbox, whose state the test can change. It ends with the test. */
function cloudBrowser(t: TestContext, name: string) {
  const id = `${name}-${process.pid}`;
  const dir = `/tmp/loop-browser/${id}`;
  const state = join(dir, 'state.json');
  // With the name of its machine, as every cloud sandbox has: without one, a call that fails runs twice.
  const cloud = sandboxBrowser(
    Object.assign(new LocalSandbox({root: site, isolation: 'none'}), {
      box: 'machine',
    }),
    id,
  );

  mkdirSync(dir, {recursive: true});
  t.after(async () => {
    await cloud.close();
    rmSync(dir, {recursive: true, force: true, maxRetries: 10});
  });

  return {
    cloud,
    url: pathToFileURL(join(site, 'done.html')).href,
    keep: (value: object) => writeFileSync(state, JSON.stringify(value)),
    pid: (): number => {
      try {
        return JSON.parse(readFileSync(state, 'utf8')).pid;
      } catch {
        return 0;
      }
    },
  };
}

/** Opens a page with a browser that never gets ready and doesn't listen to SIGTERM; resolves once it runs. */
async function openStuck(
  t: TestContext,
  {cloud, url, pid}: ReturnType<typeof cloudBrowser>,
) {
  const chrome = process.env.CHROME_PATH;

  const restoreChrome = () => {
    if (chrome === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = chrome;
  };

  t.after(restoreChrome);
  const stuck = join(dataDir, 'stuck-chromium');
  writeFileSync(stuck, `#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 1; done\n`, {
    mode: 0o755,
  });

  process.env.CHROME_PATH = stuck;
  const answer = cloud.open(url).then(() => 'opened', String);

  for (const end = Date.now() + 10_000; !pid() && Date.now() < end;)
    await delay(20);
  restoreChrome();
  assert.ok(pid());

  return {answer};
}

test('a browser that never got ready in a cloud sandbox gives way to the next one', async t => {
  const browser = cloudBrowser(t, 'stuck');
  const {answer} = await openStuck(t, browser);

  try {
    assert.equal((await browser.cloud.open(browser.url)).title, 'Done');
  } catch (err) {
    if (/No Chromium binary/.test(String(err))) return t.skip(String(err));
    throw err;
  }

  assert.match(await answer, /ended while it started \(SIGKILL\)/);
});

test('closing the browser of a cloud sandbox ends one that hangs', async t => {
  const browser = cloudBrowser(t, 'hangs');
  const {answer} = await openStuck(t, browser);
  await browser.cloud.close();
  assert.match(await answer, /ended while it started \(SIGKILL\)/);
});

test("another process that has the old browser's number in a cloud sandbox is left alone", async t => {
  const {cloud, url, keep} = cloudBrowser(t, 'reused');
  const other = spawn('sleep', ['60'], {detached: true, stdio: 'ignore'});
  t.after(() => other.kill());
  const runs = () => other.exitCode === null && other.signalCode === null;

  // As after the sandbox slept: nothing listens on the port, and the number belongs to something else.
  keep({port: 1, pid: other.pid});

  try {
    assert.equal((await cloud.open(url)).title, 'Done');
  } catch (err) {
    if (/No Chromium binary/.test(String(err))) return t.skip(String(err));
    throw err;
  }

  assert.ok(runs());
  await cloud.close();
  assert.equal((await cloud.open(url)).title, 'Done', 'opens after a close');
  await cloud.close();
  keep({port: 1, pid: other.pid});
  await cloud.close();
  await delay(100);
  assert.ok(runs());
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
    {
      sandbox: new LocalSandbox({root: dataDir}),
      callId: 'c1',
      signal: new AbortController().signal,
    } as never,
  );

  const {ok, output} = result as {ok: boolean; output?: string};
  assert.equal(ok, true, output);
  assert.equal(output, 'loop');
});

test('a file the browser refuses never loads, for any of its methods', async t => {
  if (missing) return t.skip(missing);
  const own = join(dataDir, 'auth.json');
  writeFileSync(own, 'the-key');
  symlinkSync(own, join(site, 'link.txt'));

  const page = (name: string, html: string) => {
    writeFileSync(join(site, name), html);

    return pathToFileURL(join(site, name)).href;
  };

  const tab = browser.forThread('t5');
  const leads = {
    'the file itself': pathToFileURL(own).href,
    'a link to it': pathToFileURL(join(site, 'link.txt')).href,
    'a script': page('to.html', `<script>location = '../auth.json'</script>`),
    'a refresh': page(
      'refresh.html',
      `<meta http-equiv="refresh" content="0;url=../auth.json">`,
    ),
    'a frame in a process of its own': page(
      'apart.html',
      `<iframe src="http://127.0.0.1:1/"></iframe><script>
        setTimeout(() => (document.querySelector('iframe').src = '../auth.json'), 200);
      </script>`,
    ),
    'another window': page(
      'window.html',
      `<script>open('../auth.json')</script>`,
    ),
    'a page that keeps swapping a frame': page(
      'swap.html',
      `<iframe></iframe><script>
        const frame = document.querySelector('iframe');
        let n = 0;
        setInterval(() => (frame.src = ++n % 2 ? '../auth.json' : 'about:blank'), 50);
      </script>`,
    ),
  };

  for (const [how, url] of Object.entries(leads)) {
    await tab.open(url).catch(() => undefined);
    await delay(how.includes('process') ? 500 : 0);
    const got: string[] = [];

    for (let n = 0; n < (how.includes('swapping') ? 8 : 2); n++)
      for (const [name, method] of Object.entries(tab)) {
        const args = {
          open: ['about:blank'],
          evaluate: ['document.body.innerText', n % 2],
          read: [],
          type: ['text=the-key', '', false],
          go: ['reload'],
        }[name] ?? ['text=the-key', 1];

        // Going elsewhere would end the look at this page.
        if (name === 'open' || name === 'go') continue;
        const answer = await (method as (...a: unknown[]) => Promise<unknown>)(
          ...args,
        ).then(
          value => JSON.stringify(value),
          () => '',
        );

        if (answer?.includes('the-key') || (name === 'waitFor' && answer))
          got.push(name);
      }

    assert.deepEqual(got, [], how);
  }

  const {context} = browser as unknown as {context: Promise<BrowserContext>};

  for (const open of (await context).pages())
    assert.doesNotMatch(await open.content(), /the-key/, open.url());

  await tab.open(home);
  assert.match((await tab.read()).text, /Welcome/);
});

test("a script runs in one of the page's frames, by its place or address", async t => {
  if (missing) return t.skip(missing);
  const framed = join(site, 'framed.html');
  writeFileSync(
    framed,
    `<title>Framed</title><iframe src="done.html"></iframe>`,
  );

  const tab = browser.forThread('t6');
  await tab.open(pathToFileURL(framed).href);
  assert.equal(await tab.evaluate('document.title', 0), '"Framed"');
  assert.equal(await tab.evaluate('document.title', 1), '"Done"');
  assert.equal(await tab.evaluate('document.title', 'done.html'), '"Done"');
  await assert.rejects(tab.evaluate('1', 9), /No frame matches 9/);
  await assert.rejects(tab.evaluate(`(() => { throw new Error('no') })()`), {
    message: /^no\b/,
  });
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
