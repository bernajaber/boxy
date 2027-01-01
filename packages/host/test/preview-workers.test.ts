import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';

import {
  previewHttpUrl,
  previewKey,
  previewUrl,
} from '@n8n-werk/protocol/host-api/preview';
import {type Browser, chromium, firefox, webkit} from 'playwright-core';

import {previewHandler, PreviewStage} from '../src/canvas/preview.ts';

const THREAD = '0b9f3a52-7c1d-4e8a-9f00-2d6c1e5a7b10';
const TICKET = 'secretTicket'.padEnd(43, 'x');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'werk-workers-')));
const root = join(dir, 'previews', previewKey('call1'));
mkdirSync(join(root, 'assets'), {recursive: true});

const write = (file: string, body: string | Uint8Array) =>
  writeFileSync(join(root, file), body);

// The smallest WebAssembly module: a header and nothing in it.
write('assets/empty.wasm', new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
write('assets/dep.js', 'export const dep = "dep";');
write('assets/classic-dep.js', 'self.dep = "dep";');

write(
  'assets/module.js',
  `import {dep} from './dep.js';
onmessage = async e => {
  const wasm = await WebAssembly.instantiateStreaming(fetch(new URL('empty.wasm', import.meta.url)));
  postMessage([e.data, dep, wasm.instance instanceof WebAssembly.Instance].join());
};`,
);

write(
  'assets/classic.js',
  `importScripts('classic-dep.js');
onmessage = async e => {
  const viaLocation = await fetch(new URL('empty.wasm', self.location.href));
  const relative = await fetch('empty.wasm');
  postMessage([e.data, dep, viaLocation.ok, relative.ok].join());
};`,
);

write(
  'assets/nested.js',
  `const inner = new Worker('module.js', {type: 'module'});
inner.onmessage = e => postMessage(e.data);
onmessage = e => inner.postMessage(e.data);`,
);

write('assets/broken.js', `throw new Error('worker broke');`);

// Every way a script may ask for a file beside it, and one from the preview's root.
write(
  'assets/paths.js',
  `const xhr = url => new Promise((resolve, reject) => {
  const req = new XMLHttpRequest();
  req.open('GET', url);
  req.onload = () => resolve({ok: req.status === 200});
  req.onerror = reject;
  req.send();
});
const folder = self.location.href.replace(/[^/]*$/, '');
Promise.all([
  fetch('empty.wasm'),
  fetch(new URL('empty.wasm', self.location)),
  fetch(new Request('empty.wasm')),
  fetch(folder + 'empty.wasm'),
  fetch('/assets/empty.wasm'),
  xhr('empty.wasm'),
].map(p => p.then(r => r.ok, () => false))).then(r => postMessage(r.join()));`,
);

write('index.html', '<!doctype html><title>Page</title><h1>Hi</h1>');

/** A site the page must not reach; it would let anyone read it. */
let outsideHits = 0;
const outside = createServer((_req, res) => {
  outsideHits += 1;
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('content-type', 'text/javascript');
  res.end('postMessage("loaded")');
});

const stage = new PreviewStage(join(dir, 'staged'));
const modPage = stage.page('<!doctype html><h1>Mod</h1>', {assetsDir: root});
const handler = previewHandler(
  () => dir,
  undefined,
  undefined,
  () => stage.dir,
);

/** A route of the app's own that would answer anyone, so only the sandbox keeps a worker from it. */
let appHits = 0;

const app = createServer((req, res) => {
  void (async () => {
    const url = `http://${req.headers.host}${req.url}`;

    if (req.url === '/' || req.url === '/mod') {
      // Under a ticket, as the server sends a frame there.
      const src = previewHttpUrl(
        req.url === '/mod'
          ? modPage
          : previewUrl(THREAD, 'call1', 'index.html'),
      ).replace('/_preview/', `/_preview/~${TICKET}/`);

      res.setHeader('content-type', 'text/html');
      res.end(
        `<iframe sandbox="allow-scripts allow-forms" src="${src}"></iframe>
<script>window.errors = []; onmessage = e => e.data.type === 'error' && errors.push(e.data.message);</script>`,
      );

      return;
    }

    if (req.url === '/api/x') {
      appHits += 1;
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('content-type', 'text/javascript');
      res.end('export default 1');

      return;
    }

    const reply = await handler(new Request(url));
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  })();
});

const listen = (server: typeof app) =>
  new Promise<string>(resolve =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

let appUrl = '';
let outsideUrl = '';

before(async () => {
  [appUrl, outsideUrl] = await Promise.all([listen(app), listen(outside)]);
});

after(() => {
  app.close();
  outside.close();
});

/** Runs a script in the page's sandboxed frame. */
async function inFrame(browser: Browser, script: string, path = '/') {
  const page = await browser.newPage();
  await page.goto(appUrl + path);
  const frame = page.frames()[1]!;
  await frame.locator('h1').waitFor();
  const value = (await frame.evaluate(script)) as unknown;

  const errors = async () => {
    await page.waitForTimeout(100);

    return (await page.evaluate('window.errors')) as string[];
  };

  return {value, errors};
}

const ask = (
  file: string,
  options = '{}',
) => `new Promise((resolve, reject) => {
  const worker = new Worker(${JSON.stringify(file)}, ${options});
  worker.onmessage = e => resolve(e.data);
  worker.onerror = e => reject(new Error(e.message || 'did not load'));
  worker.postMessage('hi');
})`;

for (const type of [chromium, firefox, webkit]) {
  test(`web workers in a sandboxed page in ${type.name()}`, async t => {
    let browser: Browser;

    try {
      // CI has Chrome, not Playwright's own Chromium.
      browser = await type
        .launch()
        .catch(err =>
          type === chromium
            ? type.launch({channel: 'chrome'})
            : Promise.reject(err),
        );
    } catch (err) {
      // Not installed here (`npx playwright-core install`).
      return t.skip(String(err).split('\n')[0]);
    }

    t.after(() => browser.close());
    const run = (script: string) => inFrame(browser, script);

    await t.test(
      'module, classic and nested ones load their files',
      async () => {
        assert.equal((await run('self.origin')).value, 'null');

        const module = await run(ask('assets/module.js', '{type: "module"}'));
        assert.equal(module.value, 'hi,dep,true');
        assert.deepEqual(await module.errors(), []);

        const classic = await run(ask('assets/classic.js'));
        assert.equal(classic.value, 'hi,dep,true,true');

        const nested = await run(ask('assets/nested.js'));
        assert.equal(nested.value, 'hi,dep,true');
      },
    );

    await t.test('files are found however they are asked for', async () => {
      for (const options of ['{}', '{type: "module"}'])
        for (const file of ['assets/paths.js', '/assets/paths.js'])
          assert.equal(
            (await run(ask(file, options))).value,
            'true,true,true,true,true,true',
            `${file} ${options}`,
          );
    });

    await t.test('one from the page’s own blob still starts', async () => {
      const {value} = await run(
        `new Promise(resolve => {
  const url = URL.createObjectURL(new Blob(['postMessage("blob")']));
  const worker = new Worker(url);
  worker.onmessage = e => resolve(e.data + (worker instanceof Worker));
})`,
      );

      assert.equal(value, 'blobtrue');
    });

    await t.test(
      'they reach no more than the page: no network, no app',
      async () => {
        // import() and a worker from a blob keep the address as given; the page's workers have theirs resolved in the preview.
        write(
          'assets/reach.js',
          `const urls = [${JSON.stringify(outsideUrl)}, ${JSON.stringify(appUrl)} + '/api/x'];
const plain = \`onmessage = e => fetch(e.data).then(() => postMessage('reached'), () => postMessage('blocked'))\`;
const viaBlob = url => new Promise(resolve => {
  const worker = new Worker(URL.createObjectURL(new Blob([plain])));
  worker.onmessage = e => resolve(e.data);
  worker.postMessage(url);
});
const tries = urls.flatMap(url => [import(url).then(() => 'reached', () => 'blocked'), viaBlob(url)]);
Promise.all(tries).then(r => postMessage([self.origin, ...r].join()));`,
        );

        // The route does answer, and is counted, when nothing stands in the way.
        appHits = 0;
        assert.equal((await fetch(`${appUrl}/api/x`)).status, 200);
        assert.equal(appHits, 1);
        appHits = 0;
        outsideHits = 0;

        for (const options of ['{}', '{type: "module"}']) {
          const reach = await run(ask('assets/reach.js', options));
          assert.equal(reach.value, 'null,blocked,blocked,blocked,blocked');

          // Firefox says nothing when a module worker's script doesn't load.
          const {value} = await run(
            `Promise.race([${ask(`${outsideUrl}/w.js`, options)}.catch(() => 'blocked'),
  new Promise(resolve => setTimeout(resolve, 1000, 'blocked'))])`,
          );

          assert.equal(value, 'blocked');
        }

        assert.equal(outsideHits, 0);
        assert.equal(appHits, 0);
      },
    );

    await t.test(
      'a module worker gets early messages and the page’s blobs',
      async () => {
        write(
          'assets/blobs.js',
          `await new Promise(resolve => setTimeout(resolve, 100));
const got = [];
onmessage = async e => {
  got.push(typeof e.data === 'string' ? await (await fetch(e.data)).text() : e.ports.length);
  if (got.length === 2) postMessage(got.join());
};`,
        );

        const {value} = await run(`new Promise((resolve, reject) => {
  const worker = new Worker('assets/blobs.js', {type: 'module'});
  worker.onmessage = e => resolve(e.data);
  worker.onerror = e => reject(new Error(e.message));
  worker.postMessage(0, [new MessageChannel().port1]);
  worker.postMessage(URL.createObjectURL(new Blob(['blob'])));
})`);

        assert.equal(value, '1,blob');
      },
    );

    await t.test(
      'a module worker may wait for a message as it starts',
      async () => {
        const waits = {
          onmessage: 'onmessage = e => resolve(e.data);',
          listener: `addEventListener('message', e => resolve(e.data), {once: true});`,
        };

        for (const [name, listen] of Object.entries(waits)) {
          write(
            `assets/${name}.js`,
            `postMessage(await new Promise(resolve => { ${listen} }));`,
          );

          const {value} = await run(
            ask(`assets/${name}.js`, '{type: "module"}'),
          );

          assert.equal(value, 'hi', name);
        }
      },
    );

    await t.test('early messages arrive one at a time, in order', async () => {
      write(
        'assets/sequence.js',
        `const next = () => new Promise(resolve => addEventListener('message', e => resolve(e.data), {once: true}));
const got = [];
while (got.at(-1) !== 'end') got.push(await next());
postMessage(got.join());`,
      );

      const {value} = await run(`new Promise(resolve => {
  const worker = new Worker('assets/sequence.js', {type: 'module'});
  worker.onmessage = e => resolve(e.data);
  for (let i = 0; i < 20; i++) worker.postMessage(i);
  worker.postMessage('end');
  setTimeout(resolve, 3000, 'hung');
})`);

      assert.equal(value, [...Array(20).keys(), 'end'].join());

      write(
        'assets/order.js',
        `const got = [];
onmessage = e => { if (e.data === 'end') postMessage(got.join()); else got.push(e.data); };`,
      );

      // Sent before, while and after the script starts listening.
      const order = await run(`new Promise(resolve => {
  const worker = new Worker('assets/order.js', {type: 'module'});
  worker.onmessage = e => resolve(e.data);
  let i = 0;
  const send = () => {
    for (let n = 0; n < 5; n++) worker.postMessage(i++);
    if (i < 500) setTimeout(send, 1); else worker.postMessage('end');
  };
  send();
  setTimeout(resolve, 5000, 'hung');
})`);

      assert.equal(order.value, [...Array(500).keys()].join());
    });

    await t.test('starting a script again keeps no more blobs', async () => {
      const {value} = await run(`(async () => {
  let made = 0;
  const create = URL.createObjectURL;
  URL.createObjectURL = blob => (made++, create.call(URL, blob));
  const answers = [];
  for (let i = 0; i < 5; i++) {
    answers.push(await new Promise((resolve, reject) => {
      const worker = new Worker('assets/module.js', {type: 'module'});
      worker.onmessage = e => { worker.terminate(); resolve(e.data); };
      worker.onerror = e => reject(new Error(e.message));
      worker.postMessage(i);
    }));
  }
  return [made, ...answers].join(' ');
})()`);

      assert.equal(
        value,
        '1 0,dep,true 1,dep,true 2,dep,true 3,dep,true 4,dep,true',
      );
    });

    await t.test('a mod’s page starts one by a root path', async () => {
      const {value} = await inFrame(
        browser,
        ask('/assets/module.js', '{type: "module"}'),
        '/mod',
      );

      assert.equal(value, 'hi,dep,true');
    });

    await t.test('a failure is reported once, without the ticket', async () => {
      for (const options of ['{}', '{type: "module"}'])
        for (const file of ['broken', 'gone']) {
          const failing = async (handled: string) =>
            (
              await run(`new Promise(resolve => {
  const worker = new Worker('assets/${file}.js', ${options});
  worker.onerror = e => { ${handled} resolve(null); };
})`)
            ).errors();

          const errors = await failing('');
          assert.equal(errors.length, 1, errors.join());
          assert.match(
            errors[0]!,
            new RegExp(`The web worker /assets/${file}\\.js didn't start`),
          );

          assert.ok(!errors[0]!.includes(TICKET), errors[0]);
          assert.deepEqual(await failing('e.preventDefault();'), []);
        }
    });
  });
}
