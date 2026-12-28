import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {mock, test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {SHOW_PAGE} from '@n8n-werk/protocol/host-api/canvas';
import {
  canOpenInBrowser,
  pageFrameUrl,
  previewKey,
  previewPages,
  previewThumbUrl,
  previewUrl,
  SHOW_PREVIEW,
} from '@n8n-werk/protocol/host-api/preview';

import {revealLabel} from '../src/renderer/src/components/file-paths.ts';

// The protocol handler is captured, so the tests can ask it for files the way a preview frame would.
let handler: ((req: Request) => Promise<Response>) | undefined;
mock.module('electron', {
  namedExports: {
    protocol: {
      registerSchemesAsPrivileged: () => {},
      handle: (_scheme: string, fn: (req: Request) => Promise<Response>) => {
        handler = fn;
      },
    },
  },
});

// Loaded after the mock, so they get it.
const load = async () => ({
  ...(await import('@n8n-werk/host')),
  ...(await import('../src/main/preview-scheme.ts')),
  ...(await import('../src/renderer/src/features/transcript/group-items.ts')),
  ...(await import('../src/renderer/src/features/transcript/transcript-reducer.ts')),
});

const THREAD = '0d84a5f2-10b6-4e73-8e31-2cc8aeb30bad';

type Inspect = (opts: {
  url: string;
  width: number;
  script: string;
}) => Promise<{errors: string[]; issues: string[]; text?: string} | null>;

async function setup({
  inspect,
  before,
}: {inspect?: Inspect; before?: (project: string) => void} = {}) {
  const {pageTools, threadPagesRoot} = await load();
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'werk-preview-')));

  const project = path.join(base, 'project');
  const data = path.join(base, 'data');
  mkdirSync(project, {recursive: true});
  before?.(project);
  const mounts = [{name: 'project', path: project}];
  const sandbox = {mounts, resolve: (p: string) => path.resolve(project, p)};
  const {tools, sections} = pageTools({
    threadId: THREAD,
    threadDir: path.join(data, THREAD),
    sandbox: sandbox as never,
    ...(inspect && {inspect}),
  });

  const tool = tools[SHOW_PAGE]!;

  const run = (input: unknown, callId = 'toolu_01AbC') => {
    const parsed = tool.spec.parse(input);
    if (!parsed.ok) throw new Error(parsed.error);

    return tool.run(parsed.input, {sandbox, callId} as never);
  };

  const build = (name: string, files: Record<string, string>) => {
    const dir = path.join(threadPagesRoot(project, THREAD), name);

    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
      writeFileSync(path.join(dir, file), text);
    }

    return path.relative(project, dir);
  };

  return {project, data, run, build, sections};
}

test('preview keys are stable lowercase hex, so they survive as hosts', () => {
  assert.equal(previewKey('toolu_01AbC'), previewKey('toolu_01AbC'));
  assert.notEqual(previewKey('toolu_01AbC'), previewKey('toolu_01abc'));
  assert.match(previewKey('call_XyZ'), /^[0-9a-f]{16}$/);
  assert.equal(
    previewUrl(THREAD.toUpperCase(), 'c1', './sub dir/a.html'),
    `werk-preview://${THREAD}.${previewKey('c1')}/sub%20dir/a.html`,
  );
});

test('previewPages falls back to index.html under the title', () => {
  assert.deepEqual(previewPages({title: 'Sidebar'}), {
    title: 'Sidebar',
    group: 'Sidebar',
    pages: [{file: 'index.html', label: 'Sidebar'}],
    inline: false,
  });

  // A page written as HTML is shown in the chat itself.
  assert.equal(previewPages({title: 'Flow', html: '<p>x</p>'}).inline, true);

  assert.deepEqual(
    previewPages({
      title: 'X',
      pages: [{file: 'a.html', label: 'A', width: 264}, {nope: 1}],
    }).pages,
    [{file: 'a.html', label: 'A', width: 264}],
  );
});

test('previewPages groups iterations by their group, or else their title', () => {
  assert.equal(
    previewPages({title: 'Sidebar v2', group: ' sidebar '}).group,
    'sidebar',
  );

  assert.equal(previewPages({title: 'Sidebar', group: '  '}).group, 'Sidebar');
});

test('loading the tool keeps the pages folder out of git', async () => {
  const {project, sections} = await setup();
  assert.equal(
    readFileSync(path.join(project, '.boxy/pages/.gitignore'), 'utf8')
      .split('\n')
      .at(-2),
    '*',
  );

  assert.match(
    sections?.[0]?.context ?? '',
    /pages folder: `\.boxy\/pages\/0d84a5f2-[^`]+\/`/,
  );
});

test('pages built in the old previews folder move to the pages folder', async () => {
  const {project} = await setup({
    before: p => {
      const old = path.join(p, '.n8n-loop/previews', THREAD, 'one');
      mkdirSync(old, {recursive: true});
      writeFileSync(path.join(old, 'index.html'), '<p>1</p>');
    },
  });

  assert.equal(existsSync(path.join(project, '.n8n-loop/previews')), false);
  assert.equal(
    readFileSync(
      path.join(project, '.n8n-loop/pages', THREAD, 'one/index.html'),
      'utf8',
    ),
    '<p>1</p>',
  );
});

test('a page is html or dir, never both or neither', async () => {
  const {run, build} = await setup();
  const dir = build('one', {'index.html': '<p>1</p>'});
  const both = await run({title: 'X', html: '<h1>x</h1>', dir});
  assert.equal(both.ok, false);
  assert.match(both.output, /not both/);
  const neither = await run({title: 'X'});
  assert.equal(neither.ok, false);
  assert.match(neither.output, /Give html .* or dir/);
});

test("a canvas is written onto the kit under the thread's data", async () => {
  const {readPreviewFileBytes} = await load();
  const {data, run} = await setup();
  const result = await run({
    title: 'Flow',
    html: '<h1>How it flows</h1><p class="lead">A to B.</p>',
  });

  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /Showing the page inside your reply/);
  // No desktop here to draw it.
  assert.match(result.output, /couldn't be drawn here/);
  const savedBytes = await readPreviewFileBytes(
    path.join(data, THREAD, 'previews', previewKey('toolu_01AbC')),
    'index.html',
  );

  assert.ok(savedBytes, 'saved canvas index.html should be readable');
  const saved = savedBytes.toString('utf8');

  assert.match(saved, /window\.canvas = /);
  assert.match(saved, /<h1>How it flows<\/h1>/);
  // The mode the frame's address gives is set before any style applies.
  assert.ok(saved.indexOf('dataset.mode') < saved.indexOf('<style>'));
});

test('a canvas that throws is never shown, and one with lesser problems is held back once', async () => {
  const calls: {url: string; width: number}[] = [];
  let found: {errors: string[]; issues: string[]} = {
    errors: ['nope is not defined'],
    issues: [],
  };

  const {run} = await setup({
    inspect: async ({url, width}) => {
      calls.push({url, width});

      return found;
    },
  });

  const html = '<div id="d"></div>';
  const thrown = await run({title: 'Flow', html});
  assert.equal(thrown.ok, false);
  assert.match(thrown.output, /Not shown to the user/);
  assert.match(thrown.output, /Script errors:\n- nope is not defined/);
  // Checked the way it's shown: in the chat's column, as part of the reply.
  assert.deepEqual(calls[0], {
    url: pageFrameUrl(previewUrl(THREAD, 'toolu_01AbC', 'index.html'), {
      mode: 'light',
      inline: true,
    }),
    width: 772,
  });

  assert.equal((await run({title: 'Flow', html}, 'toolu_02')).ok, false);

  found = {errors: [], issues: ['Text is cut off: "A".']};
  const first = await run({title: 'Chart', html}, 'toolu_03');
  assert.equal(first.ok, false);
  assert.match(first.output, /Text is cut off/);
  const second = await run({title: 'Chart', html}, 'toolu_04');
  assert.equal(second.ok, true, second.output);
  assert.match(second.output, /shown with these left/);

  found = {errors: [], issues: []};
  const clean = await run({title: 'Other', html}, 'toolu_05');
  assert.equal(clean.ok, true, clean.output);
  assert.match(clean.output, /no problems found/);
});

test('only the last page of a turn shows in the chat, and one written as HTML shows inline', async () => {
  const {collectArtifacts, supersededInTurn} =
    await import('../src/renderer/src/features/artifacts/model.ts');

  const user = (id: string, steered = false) => ({
    kind: 'user' as const,
    id,
    text: 'x',
    threadId: THREAD,
    attachments: [],
    steered,
  });

  const page = (id: string, input: object) => ({
    kind: 'tool' as const,
    id,
    tool: SHOW_PAGE,
    input: {title: 'Memory', ...input},
    output: '',
    status: 'ok' as const,
  });

  const artifact = collectArtifacts([
    user('u1'),
    page('a', {html: '<p>1</p>'}),
    // Steering the turn doesn't start a new one.
    user('u2', true),
    page('b', {html: '<p>2</p>'}),
    user('u3'),
    page('c', {dir: 'x'}),
  ]).byGroup.get('Memory')!;

  const [a, b, c] = artifact.versions;
  assert.deepEqual(
    [a, b, c].map(v => v!.kind === 'page' && v!.inline),
    [true, true, false],
  );

  // The first try was replaced before the turn ended; the second stands for that turn even after a later one.
  assert.equal(supersededInTurn(artifact, a!), true);
  assert.equal(supersededInTurn(artifact, b!), false);
  assert.equal(supersededInTurn(artifact, c!), false);
});

test('an app mockup sent as a canvas is turned away to the prototype skill', async () => {
  const {run} = await setup();
  const html =
    '<nav><button>Home</button><button>Settings</button></nav><aside><input placeholder="Search"><button>New</button></aside><main><button>Save</button><select><option>A</option></select></main>';

  const result = await run({title: 'Settings', html});
  assert.equal(result.ok, false);
  assert.match(result.output, /prototype skill/);
  assert.match(result.output, /\.boxy\/pages\//);
});

test('a built page is loaded out of sight, and what broke comes back with its text', async () => {
  const calls: {url: string; width: number}[] = [];
  const {run, build} = await setup({
    inspect: async ({url, width, script}) => {
      calls.push({url, width});
      assert.match(script, /__pageReport/);

      return url.endsWith('b.html')
        ? {
            errors: ['TypeError: x is undefined'],
            issues: ['1 file failed to load: /assets/b.css'],
            text: 'Sidebar B',
          }
        : {errors: [], issues: [], text: 'Sidebar now'};
    },
  });

  const dir = build('sidebar', {
    'now.html': '<p>now</p>',
    'b.html': '<p>b</p>',
  });

  const result = await run({
    title: 'Sidebar',
    dir,
    pages: [
      {file: 'now.html', label: 'Now'},
      {file: 'b.html', label: 'B', width: 264},
    ],
  });

  // A broken try is held back, so the user doesn't see it.
  assert.equal(result.ok, false);
  assert.match(result.output, /Not shown to the user/);
  assert.deepEqual(calls, [
    {url: previewUrl(THREAD, 'toolu_01AbC', 'now.html'), width: 1280},
    {url: previewUrl(THREAD, 'toolu_01AbC', 'b.html'), width: 264},
  ]);

  assert.match(
    result.output,
    /b\.html \(B\): script errors:\n- TypeError: x is undefined/,
  );

  assert.match(
    result.output,
    /b\.html \(B\): problems the user will see:\n- 1 file failed/,
  );

  assert.match(result.output, /Sidebar now/);
  assert.match(result.output, /Fix them, rebuild/);

  // The same again is shown as it is: a check that's wrong about a page can't keep it from the user.
  const again = await run(
    {
      title: 'Sidebar',
      dir,
      pages: [
        {file: 'now.html', label: 'Now'},
        {file: 'b.html', label: 'B', width: 264},
      ],
    },
    'toolu_03',
  );

  assert.equal(again.ok, true, again.output);
  assert.match(again.output, /2 versions side by side/);
  assert.match(again.output, /shown with these left/);

  const clean = await run(
    {title: 'Sidebar', dir, pages: [{file: 'now.html', label: 'Now'}]},
    'toolu_02',
  );

  assert.match(clean.output, /loaded and checked: no errors/);
});

test("a preview is copied to the thread's data and served from its own host", async () => {
  const {data, run, build} = await setup();
  const {handlePreviews} = await load();
  handlePreviews(
    id => path.join(data, id),
    () => undefined,
  );

  const dir = build('sidebar', {
    'now.html':
      '<!doctype html><html><head><title>Now</title></head><body></body></html>',
    'b.html': '<p>B</p>',
    'assets/app.js': 'console.log(1)',
  });

  const result = await run({
    title: 'Sidebar',
    dir,
    pages: [
      {file: 'now.html', label: 'Now'},
      {file: 'b.html', label: 'B'},
    ],
  });

  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /2 versions side by side: Now, B/);

  const get = (url: string) => handler!(new Request(url));
  const page = await get(previewUrl(THREAD, 'toolu_01AbC', 'now.html'));
  assert.equal(page.status, 200);
  const html = await page.text();
  // The reporter goes first in the head, before the page's own scripts.
  assert.match(html, /^<!doctype html><html><head><script>\(\(\) => \{/);
  assert.match(
    page.headers.get('content-security-policy') ?? '',
    /^default-src werk-preview: data: blob:/,
  );

  // Root-relative paths resolve inside the preview.
  const host = `werk-preview://${THREAD}.${previewKey('toolu_01AbC')}`;
  const js = await get(`${host}/assets/app.js`);
  assert.equal(
    js.headers.get('content-type'),
    'text/javascript; charset=utf-8',
  );

  assert.equal(await js.text(), 'console.log(1)');

  assert.equal((await get(`${host}/%2e%2e/%2e%2e/${THREAD}.json`)).status, 404);
  assert.equal(
    (await get(`werk-preview://not-a-thread.${previewKey('x')}/now.html`))
      .status,
    404,
  );

  // A thumbnail already made is served from beside the snapshot, without capturing the page again.
  const thumbs = path.join(
    data,
    THREAD,
    'previews',
    `${previewKey('toolu_01AbC')}.thumbs`,
  );

  mkdirSync(thumbs, {recursive: true});
  writeFileSync(path.join(thumbs, 'now.html.1280.png'), 'png');
  const thumb = await get(
    previewThumbUrl(THREAD, 'toolu_01AbC', {file: 'now.html', label: 'Now'}),
  );

  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/png');
  assert.equal(await thumb.text(), 'png');
  // Only the preview's own pages have thumbnails.
  assert.equal((await get(`${host}/__thumb__/assets/app.js`)).status, 404);
  assert.equal((await get(`${host}/__thumb__/missing.html`)).status, 404);
  assert.equal(
    (await get(`${host}/__thumb__/%2e%2e/%2e%2e/${THREAD}.html`)).status,
    404,
  );
});

test("previews only come from the thread's own folder", async () => {
  const {project, run, build} = await setup();
  mkdirSync(path.join(project, 'dist'), {recursive: true});
  writeFileSync(path.join(project, 'dist/index.html'), '<p>app</p>');
  const outside = await run({title: 'App', dir: 'dist'});
  assert.equal(outside.ok, false);
  assert.match(
    outside.output,
    /this thread's pages folder, \.boxy\/pages\/0d84a5f2/,
  );

  const other = path.join(
    project,
    '.boxy/pages/11111111-1111-1111-1111-111111111111/x',
  );

  mkdirSync(other, {recursive: true});
  writeFileSync(path.join(other, 'index.html'), '<p>x</p>');
  assert.equal(
    (await run({title: 'X', dir: path.relative(project, other)})).ok,
    false,
  );

  const dir = build('one', {'index.html': '<p>1</p>'});
  assert.match(
    (
      await run({
        title: 'One',
        dir,
        pages: [{file: '../one/../../x.html', label: 'X'}],
      })
    ).output,
    /isn't an HTML file/,
  );

  assert.match(
    (
      await run({
        title: 'One',
        dir,
        pages: [{file: 'missing.html', label: 'M'}],
      })
    ).output,
    /isn't an HTML file/,
  );

  assert.equal((await run({title: 'One', dir})).ok, true);
});

test('snapshots skip symlinks and refuse folders over the limits', async () => {
  const {snapshotFolder} = await load();
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-snap-')));
  const src = path.join(base, 'src');
  mkdirSync(src);
  writeFileSync(path.join(src, 'index.html'), 'x'.repeat(10));
  writeFileSync(path.join(base, 'secret.txt'), 'secret');
  symlinkSync(path.join(base, 'secret.txt'), path.join(src, 'link.txt'));
  assert.equal(await snapshotFolder(src, path.join(base, 'dest')), 1);
  assert.equal(existsSync(path.join(base, 'dest/link.txt')), false);
  await assert.rejects(
    snapshotFolder(src, path.join(base, 'd2'), {maxBytes: 5, maxFiles: 10}),
    /over the/,
  );

  await assert.rejects(
    snapshotFolder(src, path.join(base, 'd3'), {maxBytes: 100, maxFiles: 0}),
    /more than 0 files/,
  );
});

test('injectScript puts the script at the start of the head, or of the page', async () => {
  const {injectScript, isInside} = await load();
  assert.equal(
    injectScript('<html><head lang="en"><title>t</title>', 's'),
    '<html><head lang="en"><script>s</script><title>t</title>',
  );

  assert.equal(
    injectScript('<!DOCTYPE html><p>x</p>', 's'),
    '<!DOCTYPE html><script>s</script><p>x</p>',
  );

  assert.equal(injectScript('<p>x</p>', 's'), '<script>s</script><p>x</p>');
  assert.equal(isInside('/a/b', '/a/b/c'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
});

test('a shown preview stays out of the folded work, a failed one stays a tool row', async () => {
  const {emptyTranscript, groupItems, reduce} = await load();
  let seq = 0;
  const ev = (e: object) =>
    ({sessionId: THREAD, seq: seq++, ...e}) as CoreEvent;

  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  const events: CoreEvent[] = [
    ev({type: 'turn.started', text: 'show me', at: 1}),
    ev({
      type: 'tool.started',
      callId: 'p1',
      tool: SHOW_PAGE,
      input: {title: 'A', dir: 'x'},
    }),
    ev({
      type: 'tool.finished',
      callId: 'p1',
      ok: true,
      summary: 'A',
      output: '',
    }),
    ev({
      type: 'tool.started',
      callId: 'p2',
      tool: SHOW_PREVIEW,
      input: {title: 'B', dir: 'y'},
    }),
    ev({
      type: 'tool.finished',
      callId: 'p2',
      ok: false,
      summary: 'no',
      output: 'Error: no',
    }),
    ev({type: 'assistant.delta', text: 'Here it is.'}),
    ev({type: 'turn.finished', status: 'completed', usage}),
  ];

  const grouped = groupItems(
    reduce(emptyTranscript, {type: 'load', events}).items,
  );

  assert.deepEqual(
    grouped.map(g => g.kind),
    ['user', 'worked', 'preview', 'assistant', 'fork-point'],
  );

  const worked = grouped[1];
  assert.equal(worked?.kind === 'worked' && worked.items[0]?.kind, 'activity');
});

test('canOpenInBrowser distinguishes browser-viewable files from source and text files, and revealLabel names the platform folder app', () => {
  for (const name of [
    'app/index.html',
    'page.htm',
    'guide.pdf',
    'logo.svg',
    'photo.png',
    'clip.webm',
    'voice.mp3',
  ]) {
    assert.equal(canOpenInBrowser(name), true, name);
  }

  for (const name of [
    'app/src/app.tsx',
    'README.md',
    'notes.txt',
    'package.json',
    'data.csv',
    'Makefile',
  ]) {
    assert.equal(canOpenInBrowser(name), false, name);
  }

  assert.equal(revealLabel('darwin'), 'Reveal in Finder');
  assert.equal(revealLabel('win32'), 'Show in Explorer');
  assert.equal(revealLabel('linux'), 'Show in folder');
});

test('handlePreviews with localFirst serves local previews from disk and falls back to remote on 404', async () => {
  const {handlePreviews} = await load();
  const {data, run} = await setup();
  const res = await run(
    {title: 'Local Canvas', html: '<h1>From local</h1>'},
    'toolu_local1',
  );

  assert.equal(res.ok, true, res.output);

  const fetched: {url: string; auth: string | null}[] = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const auth = new Headers(init?.headers).get('authorization');
    fetched.push({url, auth});

    return new Response('<h1>From cloud</h1>', {
      status: 200,
      headers: {'content-type': 'text/html; charset=utf-8'},
    });
  }) as typeof fetch;

  try {
    handlePreviews(
      id => path.join(data, id),
      () => undefined,
      () => ({
        serverUrl: 'https://cloud.example',
        token: 'tok-123',
        localFirst: true,
      }),
    );

    // Local preview is served from disk without hitting the remote server.
    const localUrl = previewUrl(THREAD, 'toolu_local1', 'index.html');
    assert.ok(handler);
    const localRes = await handler(new Request(localUrl));
    assert.equal(localRes.status, 200);
    assert.match(await localRes.text(), /From local/);
    assert.equal(fetched.length, 0);

    // Missing preview falls back to the cloud server with Bearer auth.
    const cloudUrl = previewUrl(THREAD, 'toolu_cloud1', 'index.html');
    const cloudRes = await handler(new Request(cloudUrl));
    assert.equal(cloudRes.status, 200);
    assert.match(await cloudRes.text(), /From cloud/);
    assert.equal(fetched.length, 1);
    assert.equal(
      fetched[0]?.url,
      `https://cloud.example/_preview/${THREAD}.${previewKey('toolu_cloud1')}/index.html`,
    );

    assert.equal(fetched[0]?.auth, 'Bearer tok-123');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('pageTools stores local-sandbox previews locally only, and uploads cloud-sandbox previews to blobs', async () => {
  const {pageTools} = await load();
  const {CloudSandbox} = await import('@n8n-werk/sandbox');
  const base = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'werk-preview-blobs-')),
  );

  const data = path.join(base, 'data');
  const uploaded = new Map<string, Buffer>();
  const blobs = {
    get: async (key: string) => uploaded.get(key),
    put: async (key: string, bytes: Uint8Array) => {
      uploaded.set(key, Buffer.from(bytes));
    },
    delete: async (key: string) => {
      uploaded.delete(key);
    },
    list: async (prefix: string) =>
      [...uploaded.keys()].filter(k => k.startsWith(prefix)).sort(),
    deletePrefix: async (prefix: string) => {
      for (const k of uploaded.keys()) {
        if (k.startsWith(prefix)) uploaded.delete(k);
      }
    },
  };

  // Local sandbox: never uploads to blobs.
  const localSandbox = {mounts: [], resolve: (p: string) => p};
  const localTool = pageTools({
    threadId: THREAD,
    threadDir: path.join(data, 'threads', THREAD),
    sandbox: localSandbox as never,
    blobs,
  }).tools[SHOW_PAGE];

  assert.ok(localTool);
  const localParsed = localTool.spec.parse({
    title: 'Local',
    html: '<p>local</p>',
  });

  assert.equal(localParsed.ok, true);
  const localResult = await localTool.run(localParsed.input, {
    sandbox: localSandbox,
    callId: 'toolu_local_only',
  } as never);

  assert.equal(localResult.ok, true, localResult.output);
  assert.equal(uploaded.size, 0);

  // Cloud sandbox: uploads manifest.json and CAS asset to blobs.
  const cloudSandbox = Object.assign(Object.create(CloudSandbox.prototype), {
    mounts: [],
    resolve: (p: string) => p,
  });

  const cloudTool = pageTools({
    threadId: THREAD,
    threadDir: path.join(data, 'threads', THREAD),
    sandbox: cloudSandbox,
    blobs,
  }).tools[SHOW_PAGE];

  assert.ok(cloudTool);
  const cloudParsed = cloudTool.spec.parse({
    title: 'Cloud',
    html: '<p>cloud</p>',
  });

  assert.equal(cloudParsed.ok, true);
  const cloudResult = await cloudTool.run(cloudParsed.input, {
    sandbox: cloudSandbox,
    callId: 'toolu_cloud_only',
  } as never);

  assert.equal(cloudResult.ok, true, cloudResult.output);
  const manifestKey = `threads/${THREAD}/previews/${previewKey('toolu_cloud_only')}/manifest.json`;
  const manifestBuf = uploaded.get(manifestKey);
  assert.ok(manifestBuf, 'expected manifest.json in blobs');
  const manifest = JSON.parse(manifestBuf.toString('utf8')) as {
    files: Record<string, {sha256: string}>;
  };

  const hash = manifest.files['index.html']?.sha256;
  assert.ok(hash);
  assert.ok(
    uploaded.has(`preview-assets/${hash}.gz`),
    'expected CAS asset in blobs',
  );
});

test('previewSrc normalizes legacy rokura-preview:// URLs for desktop and rewrites both schemes for web', async () => {
  const {previewSrc} = await import('../src/renderer/src/lib/host.ts');
  const origWindow = (globalThis as {window?: unknown}).window;

  try {
    (globalThis as {window: unknown}).window = {
      n8nWerk: {capabilities: {local: true}},
    };

    assert.equal(
      previewSrc('rokura-preview://stage/123/file.png'),
      'werk-preview://stage/123/file.png',
    );

    assert.equal(
      previewSrc('werk-preview://mod/foo/index.html'),
      'werk-preview://mod/foo/index.html',
    );

    (globalThis as {window: unknown}).window = {
      n8nWerk: {capabilities: {local: false}},
    };

    assert.equal(
      previewSrc('rokura-preview://stage/123/file.png'),
      '/_preview/stage/123/file.png',
    );

    assert.equal(
      previewSrc('werk-preview://mod/foo/index.html'),
      '/_preview/mod/foo/index.html',
    );
  } finally {
    (globalThis as {window?: unknown}).window = origWindow;
  }
});
