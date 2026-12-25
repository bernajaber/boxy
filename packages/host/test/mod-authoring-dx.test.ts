import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';

import type {ModUiEffect} from '@n8n-werk/protocol/host-api/mods';

import {
  previewHandler,
  PreviewStage,
  stagedDir,
} from '../src/canvas/preview.ts';
import {fileStorage} from '../src/data/file-storage.ts';
import {KeyCipher} from '../src/key-cipher.ts';
import {ModManager} from '../src/mods/mod-manager.ts';
import {ModStore} from '../src/mods/mod-store.ts';
import {modAppTool} from '../src/mods/mod-tool.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'werk-mod-dx-test-'));
  tempDirs.push(dir);

  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, {recursive: true, force: true});
  }
});

async function createDxHarness() {
  const root = makeTempDir();
  const dataDir = join(root, 'data');
  const userDir = join(dataDir, 'mods');
  mkdirSync(userDir, {recursive: true});

  const cipher = new KeyCipher(randomBytes(32));
  const storage = fileStorage(dataDir);
  const store = await ModStore.open(storage.documents, cipher);
  const stage = new PreviewStage(stagedDir(dataDir));
  const effects: ModUiEffect[] = [];

  const manager = new ModManager(store, {
    userDir,
    workspaceRoots: () => [],
    changed: () => {},
    uiChanged: () => {},
    emitEvent: () => {},
    uiEffect: effect => {
      effects.push(effect);
    },
    stageHtml: (html, opts) => stage.page(html, opts),
    allBots: () => [],
    getBot: () => undefined,
    botOfThread: () => undefined,
    deliver: () => null,
    events: () => [],
    running: () => false,
    threadOwner: () => undefined,
    respondApproval: async () => {},
    saveAttachment: async () => {
      throw new Error('unused');
    },
    workspaceDirs: () => [],
    draftThread: () => {},
  });

  const handler = previewHandler(
    () => join(dataDir, 'threads'),
    undefined,
    undefined,
    () => stage.dir,
  );

  return {root, dataDir, userDir, manager, stage, handler, effects};
}

test('HTML mod serves sibling static assets via previewHandler and blocks sensitive/escaped paths', async () => {
  const h = await createDxHarness();
  const modDir = join(h.userDir, 'asset-mod');
  const uiDir = join(modDir, 'ui');
  const assetsDir = join(uiDir, 'assets');
  mkdirSync(assetsDir, {recursive: true});
  mkdirSync(join(modDir, 'node_modules', 'pkg'), {recursive: true});

  const outsideFile = join(h.root, 'secret.txt');
  writeFileSync(outsideFile, 'TOP_SECRET');
  writeFileSync(join(modDir, '.env'), 'SECRET_KEY=123');
  writeFileSync(join(modDir, 'helper.ts'), 'export const secret = 1;');
  writeFileSync(
    join(modDir, 'node_modules', 'pkg', 'index.js'),
    'export default 1;',
  );

  writeFileSync(join(assetsDir, 'style.css'), 'body { color: red; }');
  writeFileSync(join(assetsDir, 'data.json'), '{"hello":"world"}');
  writeFileSync(
    join(uiDir, 'panel.html'),
    '<html><head><link rel="stylesheet" href="assets/style.css"></head><body>Hi</body></html>',
  );

  // Symlinks pointing outside mod folder or to blocked internal paths (.env, node_modules).
  let hasSymlink = false;

  try {
    symlinkSync(outsideFile, join(assetsDir, 'escape.txt'));
    symlinkSync(join(modDir, '.env'), join(assetsDir, 'sneaky-env.css'));
    symlinkSync(
      join(modDir, 'node_modules', 'pkg', 'index.js'),
      join(assetsDir, 'sneaky-nm.js'),
    );

    hasSymlink = true;
  } catch {
    // Windows without Developer Mode may disallow symlinks.
  }

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'asset-mod',
      name: 'Asset Mod',
      description: 'Mod with static assets',
      host: 'host.ts',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `export default {
      onStart(ctx: any) {
        ctx.ui.registerRailPage({
          id: 'main',
          title: 'Assets',
          htmlFile: 'ui/panel.html',
        });
      },
    };`,
  );

  await h.manager.start();
  const rendered = await h.manager.renderUi({
    modId: 'asset-mod',
    kind: 'rail',
    slotId: 'main',
  });

  assert.equal(rendered.kind, 'html');
  assert.ok(
    rendered.url?.endsWith('/'),
    'staged URL should end with / for relative assets',
  );

  // 1. Main HTML loads
  const htmlRes = await h.handler(new Request(rendered.url!));
  assert.equal(htmlRes.status, 200);
  const htmlBody = await htmlRes.text();
  assert.match(htmlBody, /assets\/style\.css/);

  // 2. Relative CSS and JSON assets load with CORS header
  const cssRes = await h.handler(
    new Request(new URL('assets/style.css', rendered.url!).href),
  );

  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get('access-control-allow-origin'), '*');
  assert.match(await cssRes.text(), /color: red/);

  const jsonRes = await h.handler(
    new Request(new URL('assets/data.json', rendered.url!).href),
  );

  assert.equal(jsonRes.status, 200);
  assert.equal(await jsonRes.text(), '{"hello":"world"}');

  // 3. HTTP /_preview/ mount works identically
  const key = new URL(rendered.url!).pathname.replace(/^\/|\/$/g, '');
  const httpCssRes = await h.handler(
    new Request(
      `http://127.0.0.1:3000/_preview/pending.attachments/${key}/assets/style.css`,
    ),
  );

  assert.equal(httpCssRes.status, 200);

  // 4. Sensitive files & traversal are blocked (404)
  for (const blocked of [
    '../mod.json',
    '../host.ts',
    '../helper.ts',
    '../.env',
    '../node_modules/pkg/index.js',
    '../NODE_MODULES/pkg/index.js',
    '../../secret.txt',
    ...(hasSymlink
      ? ['assets/escape.txt', 'assets/sneaky-env.css', 'assets/sneaky-nm.js']
      : []),
  ]) {
    const res = await h.handler(
      new Request(new URL(blocked, rendered.url!).href),
    );

    assert.equal(res.status, 404, `Expected 404 for blocked path: ${blocked}`);
  }

  await h.manager.stop();
});

test('werk_mods logs, check, open, rpc truncation, and multi-file/force reload work end to end', async () => {
  const h = await createDxHarness();
  const modDir = join(h.userDir, 'dx-mod');
  mkdirSync(modDir, {recursive: true});

  writeFileSync(join(modDir, 'data.json'), JSON.stringify({version: 1}));
  writeFileSync(
    join(modDir, 'page.html'),
    '<html><body><h1>Hello Mod</h1></body></html>',
  );

  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'dx-mod',
      name: 'DX Mod',
      description: 'Test mod for DX',
      host: 'host.ts',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    let starts = 0;
    export default {
      onStart(ctx: any) {
        starts++;
        const data = JSON.parse(readFileSync(join(ctx.folderPath, 'data.json'), 'utf8'));
        ctx.log.info('started', {version: data.version, starts});
        ctx.rpc.handle('version', () => data.version);
        ctx.rpc.handle('medium', () => ({blob: 'x'.repeat(20_000)}));
        ctx.rpc.handle('huge', () => ({blob: 'y'.repeat(100_000)}));
        ctx.ui.registerRailPage({
          id: 'main',
          title: 'Main Page',
          htmlFile: 'page.html',
        });
        ctx.ui.registerPanel({
          id: 'bad-view',
          title: 'Bad View',
          render: () => ({
            title: 'Bad',
            spec: {root: 'missing', elements: {}},
          }),
        });
      },
    };`,
  );

  await h.manager.start();

  const fakePng = new Uint8Array([137, 80, 78, 71]);
  const tool = modAppTool(h.manager, {
    inspect: async ({url, width, capture}) => {
      assert.ok(url.startsWith('rokura-preview://'));
      assert.equal(width, 1200);
      assert.equal(capture, true);

      return {
        errors: [],
        issues: [],
        text: 'Hello Mod',
        screenshot: fakePng,
      };
    },
  });

  const ctx = {policy: 'yolo' as const};

  // 1. Logs capture ctx.log + UI errors and support clear
  h.manager.recordUiError('dx-mod', 'TypeError: boom in iframe');
  const logsRes = await tool.run({action: 'logs', id: 'dx-mod'}, ctx as never);
  assert.equal(logsRes.ok, true);
  assert.match(logsRes.output, /\[host\] \[INFO\] started/);
  assert.match(logsRes.output, /\[ui\] \[ERROR\] TypeError: boom in iframe/);

  const clearedRes = await tool.run(
    {action: 'logs', id: 'dx-mod', clear: true},
    ctx as never,
  );

  assert.equal(clearedRes.ok, true);
  const emptyLogs = await tool.run(
    {action: 'logs', id: 'dx-mod'},
    ctx as never,
  );

  assert.match(emptyLogs.output, /No logs recorded/);

  // 2. Check HTML slot runs inspector and returns screenshot
  const htmlCheck = await tool.run(
    {action: 'check', id: 'dx-mod', kind: 'rail'},
    ctx as never,
  );

  assert.equal(htmlCheck.ok, true);
  assert.match(htmlCheck.output, /Status: OK/);
  assert.match(htmlCheck.output, /Hello Mod/);
  assert.equal(htmlCheck.images?.length, 1);
  assert.equal(htmlCheck.images?.[0]?.mediaType, 'image/png');

  // 3. Check invalid ViewSpec slot reports problems
  const viewCheck = await tool.run(
    {action: 'check', id: 'dx-mod', kind: 'panel', slotId: 'bad-view'},
    ctx as never,
  );

  assert.equal(viewCheck.ok, true);
  assert.match(viewCheck.output, /Problems found/);

  // 4. Open slot emits open-rail UI effect
  const openRes = await tool.run({action: 'open', id: 'dx-mod'}, ctx as never);
  assert.equal(openRes.ok, true);
  assert.deepEqual(h.effects[h.effects.length - 1], {
    kind: 'open-rail',
    modId: 'dx-mod',
    modName: 'DX Mod',
    pageId: 'main',
  });

  // 5. RPC medium payload (20KB > old 8KB cap) returns full valid JSON; huge payload returns valid truncated JSON
  const medRes = await tool.run(
    {action: 'rpc', id: 'dx-mod', method: 'medium'},
    ctx as never,
  );

  assert.equal(medRes.ok, true);
  assert.equal(JSON.parse(medRes.output).blob.length, 20_000);

  const hugeRes = await tool.run(
    {action: 'rpc', id: 'dx-mod', method: 'huge'},
    ctx as never,
  );

  assert.equal(hugeRes.ok, true);
  const parsedHuge = JSON.parse(hugeRes.output);
  assert.equal(parsedHuge.truncated, true);
  assert.ok(parsedHuge.totalChars > 64_000);
  assert.equal(typeof parsedHuge.preview, 'string');

  // 6. Sibling data.json edit triggers reload via multi-file fingerprint
  assert.equal(await h.manager.callRpc('dx-mod', 'version', undefined), 1);
  writeFileSync(join(modDir, 'data.json'), JSON.stringify({version: 2}));
  await h.manager.refresh();
  assert.equal(await h.manager.callRpc('dx-mod', 'version', undefined), 2);

  // 7. Explicit reload with id force-restarts mod even with no file changes
  await tool.run({action: 'logs', id: 'dx-mod', clear: true}, ctx as never);
  const reloadRes = await tool.run(
    {action: 'reload', id: 'dx-mod'},
    ctx as never,
  );

  assert.equal(reloadRes.ok, true);
  const afterForceLogs = await tool.run(
    {action: 'logs', id: 'dx-mod'},
    ctx as never,
  );

  assert.match(afterForceLogs.output, /started/);

  await h.manager.stop();
});

test('reload picks up edited imported helper modules, check never disables a working mod, and open mod assets survive >30 staged previews', async () => {
  const h = await createDxHarness();
  const modDir = join(h.userDir, 'hardened-mod');
  mkdirSync(join(modDir, 'assets'), {recursive: true});

  writeFileSync(join(modDir, 'leaf.mjs'), 'export const leaf = "v1";\n');
  writeFileSync(
    join(modDir, 'helper.mjs'),
    'import {leaf} from "./leaf.mjs"; export const val = () => "helper:" + leaf;\n',
  );

  writeFileSync(join(modDir, 'assets', 'data.json'), '{"ok":true}');
  writeFileSync(join(modDir, 'page.html'), '<html><body>Mod</body></html>');
  writeFileSync(
    join(modDir, 'mod.json'),
    JSON.stringify({
      id: 'hardened-mod',
      name: 'Hardened Mod',
      description: 'Regression tests for DevHub findings',
      host: 'host.ts',
      permissions: ['ui.slots'],
    }),
  );

  writeFileSync(
    join(modDir, 'host.ts'),
    `import {val} from './helper.mjs';
    export default {
      onStart(ctx: any) {
        ctx.rpc.handle('val', () => val());
        ctx.ui.registerRailPage({id: 'main', title: 'Main', htmlFile: 'page.html'});
        ctx.ui.registerPanel({
          id: 'needs-thread',
          title: 'Needs Thread',
          render: (context: any) => {
            if (!context?.threadId) throw new Error('threadId required');
            return {title: 'OK', spec: {root: 't', elements: {t: {type: 'Text', props: {text: 'ok'}}}}};
          },
        });
      },
    };`,
  );

  await h.manager.start();
  const tool = modAppTool(h.manager);
  const ctx = {policy: 'yolo' as const};

  // 1. Transitive helper module edit is picked up on reload
  assert.equal(
    await h.manager.callRpc('hardened-mod', 'val', undefined),
    'helper:v1',
  );

  writeFileSync(join(modDir, 'leaf.mjs'), 'export const leaf = "v2";\n');
  await tool.run({action: 'reload', id: 'hardened-mod'}, ctx as never);
  assert.equal(
    await h.manager.callRpc('hardened-mod', 'val', undefined),
    'helper:v2',
  );

  // 2. Failing diagnostic check 4 times never trips circuit breaker or disables the mod
  for (let i = 0; i < 4; i++) {
    const res = await tool.run(
      {
        action: 'check',
        id: 'hardened-mod',
        kind: 'panel',
        slotId: 'needs-thread',
      },
      ctx as never,
    );

    assert.equal(res.ok, false);
    assert.match(res.output, /threadId required/);
  }

  const modView = h.manager.view().mods.find(m => m.id === 'hardened-mod')!;
  assert.equal(modView.status, 'active');
  assert.equal(modView.enabled, true);
  assert.equal(modView.errorCount, 0);

  // 3. Open mod page assets survive >30 newer staged previews
  const rendered = await h.manager.renderUi({
    modId: 'hardened-mod',
    kind: 'rail',
    slotId: 'main',
  });

  assert.equal(rendered.kind, 'html');

  for (let i = 0; i < 35; i++) {
    h.stage.page(`<html><body>Other preview ${i}</body></html>`);
  }

  const assetRes = await h.handler(
    new Request(new URL('assets/data.json', rendered.url!).href),
  );

  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), '{"ok":true}');

  // 4. A late render from thread A does not delete assets for thread B's rendered page
  const renderedB = await h.manager.renderUi({
    modId: 'hardened-mod',
    kind: 'rail',
    slotId: 'main',
    context: {threadId: 'thread-b'},
  });

  await h.manager.renderUi({
    modId: 'hardened-mod',
    kind: 'rail',
    slotId: 'main',
    context: {threadId: 'thread-a'},
  });

  assert.equal(renderedB.kind, 'html');
  const assetB = await h.handler(
    new Request(new URL('assets/data.json', renderedB.url!).href),
  );

  assert.equal(assetB.status, 200);
  assert.equal(await assetB.text(), '{"ok":true}');

  await h.manager.stop();
});
