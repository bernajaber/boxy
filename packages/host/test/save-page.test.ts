import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {previewKey} from '@n8n-werk/protocol/host-api/preview';

import type {AppContext} from '../src/app-context.ts';
import {canvasDocument} from '../src/canvas/canvas-kit.ts';
import {standalonePage} from '../src/canvas/save-page.ts';
import {fileHandlers} from '../src/handlers/file-handlers.ts';

const dir = mkdtempSync(join(tmpdir(), 'loop-save-page-'));
after(() => rmSync(dir, {recursive: true, force: true}));

test('a built page takes in its scripts, stylesheets, images and their fonts, and leaves the web alone', async () => {
  const root = join(dir, 'built');
  mkdirSync(join(root, 'assets'), {recursive: true});
  writeFileSync(
    join(root, 'index.html'),
    `<!doctype html><html><head>
<script type="module" crossorigin src="/assets/app.js"></script>
<link rel="stylesheet" href="./assets/app.css">
<link rel="stylesheet" href="https://example.com/x.css">
</head><body><img src="assets/logo.png" alt=""><a href="#top">top</a></body></html>`,
  );

  writeFileSync(
    join(root, 'assets', 'app.js'),
    'document.title = "</script>";',
  );

  writeFileSync(
    join(root, 'assets', 'app.css'),
    '@font-face{src:url(./font.woff2)} body{color:red}',
  );

  writeFileSync(join(root, 'assets', 'font.woff2'), 'FONT');
  writeFileSync(join(root, 'assets', 'logo.png'), 'PNG');

  const html = await standalonePage(root, 'index.html');

  assert.match(
    html,
    /<script type="module">document\.title = "<\\\/script>";<\/script>/,
  );

  assert.match(
    html,
    /<style>@font-face\{src:url\("data:font\/woff2;base64,Rk9OVA=="\)\} body\{color:red\}<\/style>/,
  );

  assert.match(html, /<img src="data:image\/png;base64,UE5H"/);
  assert.match(html, /href="https:\/\/example\.com\/x\.css"/);
  assert.match(html, /href="#top"/);
});

test('a code-split build links its chunks through an import map, lazy ones and their CSS included', async () => {
  const root = join(dir, 'split');
  mkdirSync(join(root, 'assets'), {recursive: true});
  writeFileSync(
    join(root, 'index.html'),
    `<!doctype html><html><head>
<script type="module" crossorigin src="./assets/main.js"></script>
<link rel="modulepreload" crossorigin href="./assets/shared.js">
</head><body></body></html>`,
  );

  // As Vite writes them: a shared chunk, a lazy one that imports back into the entry, its CSS preloaded by name.
  writeFileSync(
    join(root, 'assets', 'main.js'),
    `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./lazy.js","./lazy.css"])))=>i.map(i=>d[i]);
import{s}from"./shared.js";export const x=1;const u=new URL("./logo.svg",import.meta.url);p(()=>import("./lazy.js"),__vite__mapDeps([0,1]),import.meta.url);const t="import x from './missing.js'";`,
  );

  writeFileSync(join(root, 'assets', 'shared.js'), 'export const s=1;');
  writeFileSync(
    join(root, 'assets', 'lazy.js'),
    'import{x}from"./main.js";import"./shared.js";',
  );

  writeFileSync(join(root, 'assets', 'lazy.css'), '.lazy{color:red}');

  const html = await standalonePage(root, 'index.html');
  const map = JSON.parse(
    /<script type="importmap">(.*?)<\/script>/.exec(html)![1]!,
  ) as {imports: Record<string, string>};

  const code = (key: string) =>
    Buffer.from(map.imports[key]!.split(',')[1]!, 'base64').toString('utf8');

  assert.deepEqual(Object.keys(map.imports).sort(), [
    '@page/assets/lazy.js',
    '@page/assets/main.js',
    '@page/assets/shared.js',
  ]);

  assert.match(
    html,
    /<script type="module">import "@page\/assets\/main\.js";<\/script>/,
  );

  assert.ok(html.indexOf('type="importmap"') < html.indexOf('import "@page/'));
  assert.ok(!html.includes('modulepreload'));
  assert.match(html, /<style>\.lazy\{color:red\}<\/style>/);

  const main = code('@page/assets/main.js');
  assert.match(main, /from"@page\/assets\/shared\.js"/);
  assert.match(main, /import\("@page\/assets\/lazy\.js"\),\[\],/);
  assert.match(
    main,
    /new URL\("\.\/logo\.svg",new URL\("\.\/assets\/main\.js", document\.baseURI\)\.href\)/,
  );

  // Text that only looks like an import of a file that isn't there stays as it was.
  assert.match(main, /import x from '\.\/missing\.js'/);
  assert.match(code('@page/assets/lazy.js'), /from"@page\/assets\/main\.js"/);
});

test("a canvas page gets the kit's font, and a diagram library only when it draws one", async () => {
  const root = join(dir, 'canvas');
  mkdirSync(root, {recursive: true});
  const kitDir = join(dir, 'kit');
  mkdirSync(kitDir, {recursive: true});
  // Shipped beside the app under the packages' own file names (canvas-assets.ts).
  writeFileSync(join(kitDir, 'inter-latin-wght-normal.woff2'), 'INTER');
  writeFileSync(join(kitDir, 'mermaid.min.js'), 'MERMAID');
  writeFileSync(join(kitDir, 'elk.bundled.js'), 'ELK');

  writeFileSync(
    join(root, 'index.html'),
    canvasDocument('Plain', '<h1>Plain</h1>'),
  );

  const plain = await standalonePage(root, 'index.html', kitDir);
  assert.ok(!plain.includes('rokura-preview://kit/inter.woff2'));
  assert.ok(plain.includes(Buffer.from('INTER').toString('base64')));
  assert.ok(!plain.includes(Buffer.from('MERMAID').toString('base64')));

  writeFileSync(
    join(root, 'index.html'),
    canvasDocument('Chart', '<pre class="mermaid">graph LR; a-->b</pre>'),
  );

  const drawn = await standalonePage(root, 'index.html', kitDir);
  assert.ok(!drawn.includes('rokura-preview://kit/mermaid.js'));
  assert.ok(drawn.includes(Buffer.from('MERMAID').toString('base64')));
  assert.ok(drawn.includes('rokura-preview://kit/elk.js'));

  // Every kit call that lays out boxes and arrows brings the layout library.
  for (const call of [
    'canvas.diagram("#el", graph)',
    'canvas.flowchart("#el", graph)',
    'canvas.compare("#el", {before: {diagram: graph}, after: {html: ""}})',
  ]) {
    writeFileSync(
      join(root, 'index.html'),
      canvasDocument('Boxes', `<div id="el"></div><script>${call}</script>`),
    );

    const boxes = await standalonePage(root, 'index.html', kitDir);
    assert.ok(boxes.includes(Buffer.from('ELK').toString('base64')), call);
    assert.ok(!boxes.includes('rokura-preview://kit/elk.js'), call);
  }
});

test('savePage asks where in Downloads under the title and writes the page there', async () => {
  const threadsDir = join(dir, 'threads');
  const previewDir = join(threadsDir, 't1', 'previews', previewKey('call_1'));
  mkdirSync(previewDir, {recursive: true});
  writeFileSync(join(previewDir, 'index.html'), '<!doctype html><p>hi</p>');
  const target = join(dir, 'saved.html');
  const asked: unknown[] = [];

  const handlers = fileHandlers({
    store: {
      thread: () => ({placement: 'local'}),
      attachmentsDir: (id: string) => join(threadsDir, id),
    },
    cloud: {},
    env: {
      homeDir: '/home/u',
      desktop: {
        pickSaveFile: async (...args: unknown[]) => {
          asked.push(args);

          return target;
        },
      },
    },
    previewStage: {},
    fileWatch: {},
  } as unknown as Pick<
    AppContext,
    'store' | 'cloud' | 'env' | 'previewStage' | 'fileWatch'
  >);

  assert.equal(
    await handlers.savePage('t1', 'call_1', 'index.html', 'MCP: a/b vs master'),
    target,
  );

  assert.deepEqual(asked, [
    [
      '/home/u/Downloads/MCP  a b vs master.html',
      {name: 'Web page', extensions: ['html']},
      'Save page',
    ],
  ]);

  assert.equal(readFileSync(target, 'utf8'), '<!doctype html><p>hi</p>');

  await assert.rejects(
    async () => handlers.savePage('t1', 'call_1', 'missing.html', 'x'),
    /isn't saved on disk/,
  );
});
