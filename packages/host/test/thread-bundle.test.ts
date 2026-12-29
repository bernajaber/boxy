import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {zipSync} from 'fflate';

import {threadPagesRoot} from '../src/canvas/preview-files.ts';
import {testEnv} from './host-env.ts';

const enc = new TextEncoder();
let seq = 0;
const ev = (e: object) => ({sessionId: 'x', seq: seq++, ...e}) as CoreEvent;

/** Sam's app: a project in his home folder, a two-turn thread that read a file and leaked a key. */
async function samsThread() {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'loop-sam-'));
  const repo = path.join(home, 'code', 'shop');
  mkdirSync(repo, {recursive: true});
  const store = await WorkspaceStore.open(null, path.join(home, 'data'));
  const settings = await SettingsStore.open(testEnv(path.join(home, 'data')));
  const project = store.createWorkspace({
    name: 'shop',
    sources: [{kind: 'folder', path: repo}],
  });

  const thread = store.createThread(project.id, 'tests fail');
  const file = `${repo}/src/pay.ts`;
  const key = 'sk-ant-api03-' + 'a'.repeat(90);
  await store.saveThread(thread.id, {
    history: [
      {role: 'user', content: `why does ${file} fail? mail sam@example.com`},
      {role: 'assistant', content: `ANTHROPIC_API_KEY=${key} is set`},
      {role: 'user', content: 'and now?'},
      {role: 'assistant', content: 'fixed'},
    ],
    events: [
      ev({type: 'turn.started', text: `why does ${file} fail?`, at: 1}),
      ev({
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      }),
      ev({type: 'turn.started', text: 'and now?', at: 2}),
      ev({
        type: 'turn.finished',
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      }),
    ],
  });

  mkdirSync(store.attachmentsDir(thread.id), {recursive: true});
  writeFileSync(
    path.join(store.attachmentsDir(thread.id), 'shot.png'),
    Buffer.from([0x89, 0, 1, 2]),
  );

  return {home, repo, store, settings, thread, key};
}

async function exportIt(
  sam: Awaited<ReturnType<typeof samsThread>>,
  homeDir = sam.home,
) {
  const {buildThreadExport, finishExport} =
    await import('../src/thread-bundle/export.ts');

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => ({system: `cwd ${sam.repo}`}) as never,
      repo: async () => ({branch: 'main', commit: 'abc1234'}),
    },
    sam.thread.id,
  );

  return {
    bytes: await finishExport(prepared, ' tests fail after the fix\n'),
    summary: prepared.summary,
  };
}

/** My app, with one model enabled, and a project of my own. */
async function myApp() {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'loop-me-'));
  const repo = path.join(home, 'work', 'shop');
  mkdirSync(repo, {recursive: true});
  const store = await WorkspaceStore.open(null, path.join(home, 'data'));
  const project = store.createWorkspace({
    name: 'shop',
    sources: [{kind: 'folder', path: repo}],
  });

  const settings = {
    model: () => undefined,
    modelFor: () => ({id: 'mine', name: 'My model'}),
  } as never;

  return {home, repo, store, project, settings};
}

test('an export hides folders, redacts secrets, keeps binaries and flags personal data', async () => {
  const sam = await samsThread();
  const {bytes, summary} = await exportIt(sam);
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const bundle = readThreadBundle(bytes);

  const thread = new TextDecoder().decode(bundle.files.get('thread.json'));
  assert.ok(!thread.includes(sam.home), 'no home folder');
  assert.ok(thread.includes('$project/src/pay.ts'));
  assert.ok(!thread.includes(sam.key), 'no key');
  assert.ok(thread.includes('ANTHROPIC_API_KEY='));
  assert.equal(summary.secretsRedacted >= 1, true);
  assert.ok(summary.personal.some(p => p.kind === 'email address'));
  assert.deepEqual(
    [...bundle.files.get('attachments/shot.png')!],
    [0x89, 0, 1, 2],
  );

  assert.equal(bundle.manifest.turns, 2);
  assert.equal(bundle.manifest.note, 'tests fail after the fix');
  assert.deepEqual(bundle.manifest.repos, [
    {folder: '$project', branch: 'main', commit: 'abc1234'},
  ]);

  const context = new TextDecoder().decode(
    bundle.files.get('context/thread-context.json'),
  );

  assert.equal(JSON.parse(context).system, 'cwd $project');
});

test('an export cleans long text with no punctuation, and leaves image data as it is', async () => {
  const sam = await samsThread();
  const saved = 'k7Qm2Zx9Lw4Rt8Vb';

  sam.settings.secretValues = function* () {
    yield saved;
  };

  // No dot, dash or underscore, so it's made of the same characters as base64.
  const home = '/Users/sam';
  const aws = `AKIA${'Q7'.repeat(8)}`;
  const listing = `${`${home}/code/app/src\n`.repeat(300)}${saved}\n${aws}\n`;
  const image = Buffer.alloc(6000, 'image data').toString('base64');
  const blob = `${image}${saved}${image}`;
  const folders = `/opt/${'src/app/'.repeat(600)}${aws}/end`;
  const token = `TOKEN=${'Ab1'.repeat(2000)}`;
  await sam.store.saveThread(sam.thread.id, {
    history: [listing, folders, image, blob, token].map(content => ({
      role: 'user',
      content,
    })),
    events: [],
  });

  const {bytes, summary} = await exportIt(sam, home);
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const thread = JSON.parse(
    new TextDecoder().decode(readThreadBundle(bytes).files.get('thread.json')),
  ) as {history: {content: string}[]};

  const hidden = '[redacted:secret]';
  assert.deepEqual(
    thread.history.map(m => m.content),
    [
      `${'~/code/app/src\n'.repeat(300)}${hidden}\n${hidden}\n`,
      `/opt/${'src/app/'.repeat(600)}${hidden}/end`,
      image,
      `${image}${hidden}${image}`,
      `TOKEN=${hidden}`,
    ],
  );

  assert.equal(summary.secretsRedacted, 5);
});

test('an import is a new thread of mine, on my folders, with their turns kept out of my usage', async () => {
  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const me = await myApp();
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const meta = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    readThreadBundle(bytes),
    me.project.id,
  );

  assert.notEqual(meta.id, sam.thread.id);
  assert.equal(meta.modelId, 'mine');
  assert.equal(meta.inheritedTurns, 2);
  assert.equal(meta.imported?.turns, 2);
  assert.equal(meta.imported?.source, undefined);
  assert.equal(meta.imported?.note, 'tests fail after the fix');
  assert.equal(meta.placement, 'local');
  assert.equal(meta.worktreeId, null);

  const data = await me.store.loadThread(meta.id);
  assert.ok(data.events.every(e => e.sessionId === meta.id));
  const first = data.events.find(e => e.type === 'turn.started');
  assert.equal(
    first?.type === 'turn.started' && first.text,
    `why does ${me.repo}/src/pay.ts fail?`,
  );

  assert.ok(
    existsSync(path.join(me.store.attachmentsDir(meta.id), 'shot.png')),
  );

  assert.ok(
    existsSync(
      path.join(
        me.store.importedDir(meta.id),
        'context',
        'thread-context.json',
      ),
    ),
  );
});

test('a desktop link uses the bundle preview; only confirming imports a new local thread', async () => {
  const {bundleHandlers} = await import('../src/handlers/bundle-handlers.ts');
  const {bytes} = await exportIt(await samsThread());
  const me = await myApp();
  const activated: string[] = [];
  let pending: Uint8Array | null = null;
  const handlers = bundleHandlers({
    store: me.store,
    settings: me.settings,
    env: {
      homeDir: me.home,
      desktop: {takeDevHubImport: async () => pending},
    },
    activate: (project: string, id: string) => {
      assert.equal(project, me.project.id);
      activated.push(id);
    },
  } as never);

  assert.equal(await handlers.openThreadImport('devhub'), null);
  pending = zipSync({'artifact.loopthread': bytes});
  await assert.rejects(
    async () => handlers.openThreadImport('devhub'),
    /no manifest/,
  );

  pending = bytes;
  const preview = await handlers.openThreadImport('devhub');
  assert.equal(preview?.title, 'tests fail');
  assert.deepEqual(preview.source, {kind: 'conveyor'});
  await handlers.discardThreadImport(preview.token);
  await assert.rejects(
    async () => handlers.importThread(preview.token, me.project.id),
    /expired/,
  );

  const again = await handlers.openThreadImport('devhub');
  assert.ok(again);
  assert.equal(me.store.threads.length, 0);
  assert.deepEqual(activated, []);
  await handlers.importThread(again.token, me.project.id);
  assert.equal(me.store.threads.length, 1);
  const thread = me.store.threads[0];
  assert.ok(thread);
  assert.deepEqual(activated, [thread.id]);
  assert.equal(thread.title, 'tests fail');
  assert.deepEqual(thread.imported?.source, {kind: 'conveyor'});
  assert.equal(thread.worktreeId, null);
  assert.equal(thread.inheritedTurns, 2);
});

test('a damaged, foreign or newer file is refused with a reason, and nothing is left behind', async () => {
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  assert.throws(() => readThreadBundle(enc.encode('not a zip')));
  assert.throws(
    () => readThreadBundle(zipSync({'a.txt': enc.encode('hi')})),
    /no manifest/,
  );

  assert.throws(
    () =>
      readThreadBundle(
        zipSync({
          'manifest.json': enc.encode(
            JSON.stringify({formatVersion: 99, app: {version: '9.0.0'}}),
          ),
        }),
      ),
    /newer version \(9\.0\.0\)/,
  );

  // A file that would land outside the thread's folders.
  assert.throws(() =>
    readThreadBundle(zipSync({'../../evil.sh': enc.encode('x')})),
  );

  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const bundle = readThreadBundle(bytes);
  bundle.files.set('thread.json', enc.encode('{"oops":1}'));
  const me = await myApp();
  const before = me.store.threads.length;
  await assert.rejects(
    () =>
      importThreadBundle(
        {store: me.store, settings: me.settings, homeDir: me.home},
        bundle,
        me.project.id,
      ),
    /damaged/,
  );

  assert.equal(me.store.threads.length, before);
});

test('a long thread exports what one JSON.stringify of the cleaned thread gives, letting other work run meanwhile', async () => {
  const sam = await samsThread();
  const {buildThreadExport, finishExport} =
    await import('../src/thread-bundle/export.ts');

  const {Scrubber} = await import('../src/thread-bundle/scrub.ts');
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');

  // Enough repeated text, with paths, keys and email addresses, for the export to take more than one slice.
  const history = Array.from({length: 3000}, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: [
      {type: 'text', text: `step ${i} in ${sam.repo}/src/pay.ts`},
      {
        type: 'text',
        text: `ANTHROPIC_API_KEY=${sam.key} mail sam@example.com\n${'log line\n'.repeat(50)}`,
      },
    ],
  }));

  await sam.store.saveThread(sam.thread.id, {
    history: history as never,
    events: [ev({type: 'turn.started', text: 'go', at: 1})],
  });

  const context = {system: `cwd ${sam.repo}`, messages: history, usage: []};
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir: sam.home,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => context as never,
      repo: async () => ({branch: 'main', commit: 'abc1234'}),
    },
    sam.thread.id,
  );

  clearInterval(timer);
  assert.ok(ticks > 0, 'timers ran while it exported');

  // What it wrote before it was split into slices: each file cleaned and stringified whole, in the same order.
  const reference = new Scrubber(
    {
      home: sam.home,
      projects: [sam.repo],
      thread: sam.store.attachmentsDir(sam.thread.id),
    },
    [],
  );

  const whole = (value: unknown, where: string) =>
    JSON.stringify(reference.json(value, where), null, 1);

  const bundle = readThreadBundle(await finishExport(prepared, undefined));
  const text = (name: string) =>
    new TextDecoder().decode(bundle.files.get(name));

  assert.equal(
    text('thread.json'),
    whole((await sam.store.threadSources(sam.thread.id)).saved, 'thread.json'),
  );

  // The Context page's messages are the saved conversation, so they're pointed to rather than written again.
  const {messages: _, ...page} = context;
  assert.equal(
    text('context/thread-context.json'),
    whole(
      {...page, messagesIn: 'thread.json history'},
      'context/thread-context.json',
    ),
  );

  // Repeated text is cleaned once, but still counted every time it appears: once per message.
  assert.equal(prepared.summary.secretsRedacted, reference.secrets);
  assert.equal(prepared.summary.secretsRedacted, 3000);
  assert.equal(prepared.summary.personal.length, reference.personal.length);
  assert.ok(!text('thread.json').includes(sam.key));

  // The size shown is the zip's, worked out without building it.
  const {writeZipAsync} = await import('../src/thread-bundle/zip.ts');
  assert.equal(
    prepared.summary.bytes,
    (await writeZipAsync(prepared.files)).byteLength,
  );
});

test("a zip's size is worked out exactly, whatever its names and contents", async () => {
  const {writeZipAsync, zipSize} = await import('../src/thread-bundle/zip.ts');
  const files = new Map([
    ['thread.json', enc.encode('{"a":1}'.repeat(5000))],
    ['attachments/schéma größe.png', new Uint8Array([0x89, 1, 2, 3])],
    ['empty.txt', new Uint8Array()],
  ]);

  assert.equal(await zipSize(files), (await writeZipAsync(files)).byteLength);
});

test("the Context page keeps its messages when they aren't the saved conversation", async () => {
  const sam = await samsThread();
  const {buildThreadExport} = await import('../src/thread-bundle/export.ts');
  const ahead = [{role: 'user', content: 'not saved yet'}];

  const prepared = await buildThreadExport(
    {
      store: sam.store,
      settings: sam.settings,
      catalog: {} as never,
      mcp: {servers: []} as never,
      memory: {get: async () => undefined} as never,
      homeDir: sam.home,
      dataDir: path.join(sam.home, 'data'),
      app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
      context: async () => ({system: 'x', messages: ahead, usage: []}) as never,
      repo: async () => null,
    },
    sam.thread.id,
  );

  const page = JSON.parse(
    new TextDecoder().decode(prepared.files.get('context/thread-context.json')),
  );

  assert.deepEqual(page.messages, ahead);
  assert.equal(page.messagesIn, undefined);
});

test('the sliced JSON writer gives the same bytes as JSON.stringify, at every depth', async () => {
  const {Pace, prettyJsonBytes} = await import('../src/thread-bundle/pace.ts');
  const values: unknown[] = [
    {},
    [],
    'text',
    42,
    null,
    {
      a: [1, 'two\nlines', {b: []}, {}, [[]], undefined, () => 1],
      skipped: undefined,
      fn: () => 1,
      when: new Date(0),
      unicode: 'émoji 🎉 \u2028 "quoted" \\',
      ['__proto__']: {x: 1},
      nested: {deep: {deeper: {deepest: [{k: 'v'}, [1, [2, [3]]]]}}},
      n: [NaN, Infinity, -0, 1.5e300],
    },
    [undefined, {only: undefined}, {first: undefined, second: 2}],
  ];

  for (const value of values)
    for (const depth of [0, 1, 2, 3, 4, 8]) {
      const bytes = await prettyJsonBytes(value, new Pace(), depth);
      assert.equal(
        new TextDecoder().decode(bytes),
        JSON.stringify(value, null, 1) ?? '',
        `depth ${depth}: ${JSON.stringify(value)}`,
      );
    }
});

test('the paced string mapper gives what mapStrings gives, mapping strings in the same order', async () => {
  const {mapStrings, mapStringsPaced} =
    await import('../src/thread-bundle/scrub.ts');

  const {Pace} = await import('../src/thread-bundle/pace.ts');
  const value = {
    a: ['x', {b: 'y', c: [1, null, 'z']}, []],
    d: {},
    e: 'w',
    f: true,
    ['__proto__']: {g: 'v'},
  };

  const recorder = (seen: string[]) => (s: string) => {
    seen.push(s);

    return s.toUpperCase();
  };

  const syncSeen: string[] = [];
  const pacedSeen: string[] = [];
  const sync = mapStrings(value, recorder(syncSeen));
  const paced = await mapStringsPaced(value, recorder(pacedSeen), new Pace());

  assert.deepEqual(paced, sync);
  assert.deepEqual(pacedSeen, syncSeen);
  // Same keys in the same order, `__proto__` included as a key of its own.
  assert.equal(JSON.stringify(paced), JSON.stringify(sync));
});

test('re-exporting an import keeps where it came from first', async () => {
  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const me = await myApp();
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const meta = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    readThreadBundle(bytes),
    me.project.id,
  );

  const again = await exportIt({
    ...sam,
    home: me.home,
    repo: me.repo,
    store: me.store,
    settings: await SettingsStore.open(testEnv(path.join(me.home, 'data'))),
    thread: meta,
  });

  const manifest = readThreadBundle(again.bytes).manifest;
  assert.equal(manifest.importedFrom?.threadId, sam.thread.id);
  assert.equal(manifest.importedFrom?.importedFrom, undefined);
  void readFileSync;
});

test('restorePaths leaves identifiers like $workspaceName and $threadId untouched while restoring path placeholders', async () => {
  const {restorePaths} = await import('../src/thread-bundle/scrub.ts');
  const input =
    'const $workspaceName = "app"; const $project_id = 1; const $threadId = 42; ' +
    'paths: $project/src, $project2/api, $thread/img.png, ~/notes.md';

  const restored = restorePaths(input, {
    home: '/Users/bob',
    projects: ['/Users/bob/work/shop', '/Users/bob/work/api'],
    thread: '/Users/bob/data/attachments/t1',
  });

  assert.equal(
    restored,
    'const $workspaceName = "app"; const $project_id = 1; const $threadId = 42; ' +
      'paths: /Users/bob/work/shop/src, /Users/bob/work/api/api, /Users/bob/data/attachments/t1/img.png, /Users/bob/notes.md',
  );
});

test('export scrubs secrets from attachment and page filenames, disambiguates collisions, and round-trips on import', async () => {
  const sam = await samsThread();
  const {threadPagesRoot} = await import('../src/canvas/preview-files');
  const keyA = 'AKIAIOSFODNN7EXAMPLE';
  const keyB = 'AKIAI44QH8DHBEXAMPLE';
  writeFileSync(
    path.join(sam.store.attachmentsDir(sam.thread.id), `${keyA}.txt`),
    'first\n',
  );

  writeFileSync(
    path.join(sam.store.attachmentsDir(sam.thread.id), `${keyB}.txt`),
    'second\n',
  );

  const pagesDir = threadPagesRoot(sam.repo, sam.thread.id);
  mkdirSync(pagesDir, {recursive: true});
  writeFileSync(path.join(pagesDir, `${keyA}.html`), '<p>page</p>');

  const {bytes} = await exportIt(sam);
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const bundle = readThreadBundle(bytes);
  const names = [...bundle.files.keys()];

  assert.equal(
    names.some(n => n.includes(keyA) || n.includes(keyB)),
    false,
  );

  const {REDACTED_SECRET} =
    await import('@n8n-werk/protocol/host-api/thread-bundle');

  assert.ok(names.includes(`attachments/${REDACTED_SECRET}.txt`));
  assert.ok(names.includes(`attachments/${REDACTED_SECRET}-2.txt`));
  assert.ok(names.includes(`pages/${REDACTED_SECRET}.html`));

  const me = await myApp();
  const imported = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    bundle,
    me.project.id,
  );

  assert.ok(
    existsSync(
      path.join(me.store.attachmentsDir(imported.id), `${REDACTED_SECRET}.txt`),
    ),
  );

  assert.ok(
    existsSync(
      path.join(
        me.store.attachmentsDir(imported.id),
        `${REDACTED_SECRET}-2.txt`,
      ),
    ),
  );

  assert.equal(
    readFileSync(
      path.join(
        threadPagesRoot(me.repo, imported.id),
        `${REDACTED_SECRET}.html`,
      ),
      'utf8',
    ),
    '<p>page</p>',
  );
});

test('an exported thread brings its shown pages to another computer, cleaned, and lists files that are gone', async () => {
  const {deduplicatePreviewDir, readPreviewFileBytes, readPreviewManifest} =
    await import('../src/canvas/preview-cas.ts');

  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const sam = await samsThread();
  const data = path.join(sam.home, 'data');
  const shown = path.join(
    sam.store.attachmentsDir(sam.thread.id),
    'previews/0123456789abcdef',
  );

  // As show_page saves a built page, one that has a manifest.json of its own.
  mkdirSync(path.join(shown, 'assets'), {recursive: true});
  writeFileSync(path.join(shown, 'index.html'), `<p>${sam.key} ${sam.repo}`);
  writeFileSync(path.join(shown, 'manifest.json'), '{"name":"Shop"}');
  writeFileSync(path.join(shown, 'assets/a.png'), Buffer.from([0x89, 0, 7]));
  writeFileSync(path.join(shown, 'gone.js'), 'gone()');
  const {files} = await deduplicatePreviewDir(shown, data);
  rmSync(path.join(data, 'preview-assets', `${files['gone.js']!.sha256}.gz`));

  const {bytes, summary} = await exportIt(sam);
  assert.deepEqual(
    summary.missing.filter(m => m.startsWith('attachments/')),
    ['attachments/previews/0123456789abcdef/gone.js (unreadable)'],
  );

  const me = await myApp();
  const added = await importThreadBundle(
    {store: me.store, settings: me.settings, homeDir: me.home},
    readThreadBundle(bytes),
    me.project.id,
  );

  const root = path.join(
    me.store.attachmentsDir(added.id),
    'previews/0123456789abcdef',
  );

  const read = async (file: string) => readPreviewFileBytes(root, file);
  const page = String(await read('index.html'));
  assert.match(page, /^<p>/);
  assert.ok(!page.includes(sam.key) && !page.includes(sam.home), page);
  assert.deepEqual(JSON.parse(String(await read('manifest.json'))), {
    name: 'Shop',
  });

  assert.deepEqual([...(await read('assets/a.png'))!], [0x89, 0, 7]);
  assert.equal(await read('gone.js'), null);

  // Stored as show_page stores one, so clean-up knows which files it uses.
  assert.deepEqual(
    Object.keys((await readPreviewManifest(root))?.files ?? {}).sort(),
    ['assets/a.png', 'index.html', 'manifest.json'],
  );
});

test('an import whose shown page fails to save leaves nothing behind', async () => {
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const sam = await samsThread();
  const shown = path.join(
    sam.store.attachmentsDir(sam.thread.id),
    'previews/0123456789abcdef',
  );

  mkdirSync(shown, {recursive: true});
  writeFileSync(path.join(shown, 'index.html'), '<p>hi</p>');
  const {bytes} = await exportIt(sam);

  const me = await myApp();
  const data = path.join(me.home, 'data');
  // A file where the shared store goes, so saving the page fails.
  writeFileSync(path.join(data, 'preview-assets'), '');
  const before = me.store.threads.length;

  await assert.rejects(
    importThreadBundle(
      {store: me.store, settings: me.settings, homeDir: me.home},
      readThreadBundle(bytes),
      me.project.id,
    ),
    /preview-assets/,
  );

  assert.equal(me.store.threads.length, before);
  assert.deepEqual(
    readdirSync(path.join(data, 'threads')).filter(n => !n.includes('.')),
    [],
  );
});

/** My app with a second project and conversation, and Sam's thread, with a page, ready to import into the first. */
async function readyToImport() {
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const sam = await samsThread();
  const {bytes} = await exportIt(sam);
  const bundle = readThreadBundle(bytes);
  bundle.files.set('pages/index.html', enc.encode('<p>page</p>'));

  const me = await myApp();
  const data = path.join(me.home, 'data');
  const otherRepo = path.join(me.home, 'work', 'other');
  mkdirSync(otherRepo, {recursive: true});
  const other = me.store.createWorkspace({
    name: 'other',
    sources: [{kind: 'folder', path: otherRepo}],
  });

  const kept = me.store.createThread(other.id, 'keep me');
  await me.store.saveThread(kept.id, {
    history: [{role: 'user', content: 'keep me'}],
    events: [],
  });

  const keptPage = path.join(threadPagesRoot(me.repo, 'another'), 'index.html');
  mkdirSync(path.dirname(keptPage), {recursive: true});
  writeFileSync(keptPage, 'mine');

  return {
    ...me,
    run: () =>
      importThreadBundle(
        {store: me.store, settings: me.settings, homeDir: me.home},
        bundle,
        me.project.id,
      ),
    /** Runs `act` just before the imported conversation is written. */
    beforeSave(act: () => void) {
      const {files} = me.store as unknown as {
        files: {write: (...args: unknown[]) => Promise<void>};
      };

      const write = files.write.bind(files);

      files.write = async (...args) => {
        act();
        await write(...args);
      };
    },
    async assertNothingLeft() {
      await me.store.flush();
      const reopened = await WorkspaceStore.open(null, data);
      for (const store of [me.store, reopened])
        assert.deepEqual(
          store.threads.map(t => t.id),
          [kept.id],
        );

      assert.deepEqual((await reopened.loadThread(kept.id)).history, [
        {role: 'user', content: 'keep me'},
      ]);

      assert.deepEqual(
        readdirSync(path.join(data, 'threads')).filter(
          n => !n.startsWith(kept.id),
        ),
        [],
      );

      // The folder's own .gitignore stays: it's shared by every thread's pages.
      assert.deepEqual(
        readdirSync(threadPagesRoot(me.repo, '')).filter(
          n => n !== '.gitignore',
        ),
        ['another'],
      );

      assert.equal(readFileSync(keptPage, 'utf8'), 'mine');
    },
  };
}

test('deleting the project while a thread is imported into it leaves nothing behind', async () => {
  const me = await readyToImport();
  const importing = me.run();
  me.store.deleteWorkspace(me.project.id);

  await assert.rejects(importing, /Project not found/);
  await me.assertNothingLeft();
});

test('deleting the project while the imported conversation is saved leaves nothing behind', async () => {
  const me = await readyToImport();
  me.beforeSave(() => me.store.deleteWorkspace(me.project.id));

  await assert.rejects(me.run(), /deleted while it was being imported/);
  await me.assertNothingLeft();
});

test('an import that fails after writing its pages removes them from the project', async () => {
  const me = await readyToImport();
  me.beforeSave(() => {
    throw new Error('disk full');
  });

  await assert.rejects(me.run(), /disk full/);
  await me.assertNothingLeft();
});

test("a shown page's own manifest.json is never mixed up with the list of its files", async () => {
  const {deduplicatePreviewDir, previewHasFile} =
    await import('../src/canvas/preview-cas.ts');

  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const sam = await samsThread();
  const data = path.join(sam.home, 'data');
  const previews = path.join(
    sam.store.attachmentsDir(sam.thread.id),
    'previews',
  );

  const page = (key: string, manifest: string) => {
    const dir = path.join(previews, key);
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, 'index.html'), '<p>hi</p>');
    writeFileSync(path.join(dir, 'manifest.json'), manifest);

    return dir;
  };

  // One whose own manifest.json is gone from the store: the list isn't sent in its place.
  const {files} = await deduplicatePreviewDir(page('stored', '{"a":1}'), data);
  rmSync(
    path.join(data, 'preview-assets', `${files['manifest.json']!.sha256}.gz`),
  );

  // Plain folders, as imports used to leave them, with a manifest.json that looks like the list.
  const own = {
    empty: {version: 1, files: []},
    names: {version: 1, files: ['index.html']},
    paths: {version: 1, files: {'/index.html': 'assets/index.js'}},
  };

  for (const [key, manifest] of Object.entries(own))
    assert.ok(
      previewHasFile(page(key, JSON.stringify(manifest)), 'index.html'),
      key,
    );

  const {bytes, summary} = await exportIt(sam);
  const bundle = readThreadBundle(bytes);
  assert.deepEqual(
    [...bundle.files.keys()].filter(n => n.includes('/previews/')).sort(),
    [
      'attachments/previews/empty/index.html',
      'attachments/previews/empty/manifest.json',
      'attachments/previews/names/index.html',
      'attachments/previews/names/manifest.json',
      'attachments/previews/paths/index.html',
      'attachments/previews/paths/manifest.json',
      'attachments/previews/stored/index.html',
    ],
  );

  for (const [key, manifest] of Object.entries(own))
    assert.deepEqual(
      JSON.parse(
        Buffer.from(
          bundle.files.get(`attachments/previews/${key}/manifest.json`)!,
        ).toString(),
      ),
      manifest,
    );

  assert.deepEqual(
    summary.missing.filter(m => m.startsWith('attachments/')),
    ['attachments/previews/stored/manifest.json (unreadable)'],
  );
});

function initGitRepo(dir: string, remoteUrl?: string) {
  mkdirSync(dir, {recursive: true});
  const run = (...args: string[]) =>
    execFileSync('git', args, {cwd: dir, stdio: 'ignore'});

  run('init', '-q', '-b', 'main');
  run(
    '-c',
    'user.email=a@b',
    '-c',
    'user.name=a',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );

  if (remoteUrl) run('remote', 'add', 'origin', remoteUrl);
}

test('bundle export records canonical origin remote without credentials and openThreadImport matches local workspaces', async () => {
  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {bundleHandlers} = await import('../src/handlers/bundle-handlers.ts');
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');

  // Conveyor-style checkout cloned with an embedded token.
  const ciHome = mkdtempSync(path.join(tmpdir(), 'loop-ci-'));
  const ciRepo = path.join(ciHome, 'checkout');
  initGitRepo(
    ciRepo,
    'https://x-access-token:ghs_secret_token@github.com/n8n-io/n8n.git',
  );

  const ciStore = await WorkspaceStore.open(null, path.join(ciHome, 'data'));
  const ciSettings = await SettingsStore.open(
    testEnv(path.join(ciHome, 'data')),
  );

  const ciProject = ciStore.createWorkspace({
    name: 'checkout',
    sources: [{kind: 'folder', path: ciRepo}],
  });

  const ciThread = ciStore.createThread(ciProject.id, 'Fix Send and Wait');
  await ciStore.saveThread(ciThread.id, {
    history: [{role: 'user', content: 'investigate timeout'}],
    events: [ev({type: 'turn.started', text: 'investigate timeout', at: 1})],
  });

  const ciHandlers = bundleHandlers({
    store: ciStore,
    settings: ciSettings,
    catalog: {} as never,
    mcp: {view: () => ({servers: []})} as never,
    memory: {get: async () => undefined} as never,
    threads: {flush: async () => {}} as never,
    env: {
      homeDir: ciHome,
      dataDir: path.join(ciHome, 'data'),
      app: {version: '0.2.0'},
    },
  } as never);

  const prepared = await ciHandlers.prepareThreadExport(ciThread.id);
  const bytes = await ciHandlers.readThreadExport(prepared.token);
  const exported = readThreadBundle(bytes, 'devhub');

  assert.equal(exported.manifest.repos.length, 1);
  assert.equal(exported.manifest.repos[0]?.remote, 'github.com/n8n-io/n8n');
  assert.ok(
    !new TextDecoder()
      .decode(exported.files.get('manifest.json'))
      .includes('ghs_secret_token'),
    'remote credentials must never appear in manifest',
  );

  // User's desktop: DevHub is active, n8n is another local workspace, plus a bot project on n8n.
  const userHome = mkdtempSync(path.join(tmpdir(), 'loop-user-'));
  const devhubDir = path.join(userHome, 'devhub');
  const n8nDir = path.join(userHome, 'n8n');
  initGitRepo(devhubDir, 'git@github.com:n8n-io/devhub.git');
  initGitRepo(n8nDir, 'git@github.com:n8n-io/n8n.git');

  const userStore = await WorkspaceStore.open(
    null,
    path.join(userHome, 'data'),
  );

  userStore.createWorkspace({
    name: 'DevHub',
    sources: [{kind: 'folder', path: devhubDir}],
  });

  const n8n = userStore.createWorkspace({
    name: 'n8n',
    sources: [{kind: 'folder', path: n8nDir}],
  });

  const botProject = userStore.createWorkspace({
    name: 'Bot on n8n',
    sources: [{kind: 'folder', path: n8nDir}],
  });

  botProject.botId = 'bot-1';

  const userSettings = {
    model: () => undefined,
    modelFor: () => ({id: 'mine', name: 'My model'}),
  } as never;

  const userHandlers = bundleHandlers({
    store: userStore,
    settings: userSettings,
    env: {
      homeDir: userHome,
      desktop: {takeDevHubImport: async () => bytes},
    },
    activate: () => {},
  } as never);

  // Unique match: n8n matches even though DevHub is active; bot project is ignored.
  const preview = await userHandlers.openThreadImport('devhub');
  assert.ok(preview);
  assert.deepEqual(preview.matchedWorkspaceIds, [n8n.id]);
  await userHandlers.discardThreadImport(preview.token);

  // Ambiguous match: adding a second local checkout of n8n returns both IDs.
  const n8nSecondDir = path.join(userHome, 'n8n-second');
  initGitRepo(n8nSecondDir, 'https://github.com/N8N-IO/n8n.git');
  const n8nSecond = userStore.createWorkspace({
    name: 'n8n (second)',
    sources: [{kind: 'folder', path: n8nSecondDir}],
  });

  const ambiguous = await userHandlers.openThreadImport('devhub');
  assert.ok(ambiguous);
  assert.deepEqual(ambiguous.matchedWorkspaceIds, [n8n.id, n8nSecond.id]);
  await userHandlers.discardThreadImport(ambiguous.token);
});

test('matchImportProjects handles legacy bundles without remote, unmatched repos, and multi-repo bundles', async () => {
  const {matchImportProjects} = await import('../src/thread-bundle/import.ts');
  const project = (
    id: string,
    remotes: (string | null)[],
    extra?: {botId?: string; problem?: string | null},
  ) =>
    ({
      id,
      name: id,
      botId: extra?.botId,
      sources: remotes.map((remote, i) => ({
        id: `s${i}`,
        kind: 'folder' as const,
        name: `f${i}`,
        path: `/tmp/${id}/${i}`,
        problem: extra?.problem ?? null,
        repo: {remote, defaultBranch: 'main'},
      })),
      worktrees: [],
      createdAt: 0,
      cloud: null,
    }) as never;

  const projects = [
    project('devhub', ['github.com/n8n-io/devhub']),
    project('n8n', ['github.com/n8n-io/n8n']),
    project('mono', ['github.com/n8n-io/n8n', 'github.com/n8n-io/werk']),
    project('broken', ['github.com/n8n-io/n8n'], {problem: 'Folder missing'}),
    project('bot', ['github.com/n8n-io/n8n'], {botId: 'b1'}),
  ];

  // Legacy bundle (no remote): returns no match so UI requires an explicit choice.
  assert.deepEqual(
    matchImportProjects(projects, [
      {folder: '$project', branch: 'main', commit: 'abc1234'},
    ]),
    [],
  );

  // Unknown repo: returns no match.
  assert.deepEqual(
    matchImportProjects(projects, [
      {
        folder: '$project',
        branch: 'main',
        commit: 'abc1234',
        remote: 'github.com/other/repo',
      },
    ]),
    [],
  );

  // Multi-repo bundle matches only when folder positions match $project / $project2.
  assert.deepEqual(
    matchImportProjects(projects, [
      {
        folder: '$project',
        branch: 'main',
        commit: 'abc1234',
        remote: 'github.com/n8n-io/n8n',
      },
      {
        folder: '$project2',
        branch: 'main',
        commit: 'def5678',
        remote: 'git@github.com:n8n-io/werk.git',
      },
    ]),
    ['mono'],
  );

  // Reversed folder order does not match because $project would resolve to the wrong repo.
  assert.deepEqual(
    matchImportProjects(
      [
        project('reversed', [
          'github.com/n8n-io/werk',
          'github.com/n8n-io/n8n',
        ]),
      ],
      [
        {
          folder: '$project',
          branch: 'main',
          commit: 'abc1234',
          remote: 'github.com/n8n-io/n8n',
        },
      ],
    ),
    [],
  );

  // Single-label SSH host identities match cleanly.
  assert.deepEqual(
    matchImportProjects(
      [project('internal', ['gitlab/team/repo'])],
      [
        {
          folder: '$project',
          branch: 'main',
          commit: 'abc1234',
          remote: 'gitlab/team/repo',
        },
      ],
    ),
    ['internal'],
  );

  // Worktree export records both the worktree ($project) and its source checkout ($project2) with the same remote;
  // restorePaths maps extra slots back to folder 0, so a single-folder checkout of that repo still matches.
  assert.deepEqual(
    matchImportProjects(
      [project('n8n', ['github.com/n8n-io/n8n'])],
      [
        {
          folder: '$project',
          branch: 'fix/wt',
          commit: 'abc1234',
          remote: 'github.com/n8n-io/n8n',
        },
        {
          folder: '$project2',
          branch: 'main',
          commit: 'def5678',
          remote: 'github.com/n8n-io/n8n',
        },
      ],
    ),
    ['n8n'],
  );

  // Multi-digit placeholders such as $project10 are accepted.
  const tenRemotes = Array.from(
    {length: 10},
    (_, i) => `github.com/n8n-io/repo-${i + 1}`,
  );

  assert.deepEqual(
    matchImportProjects(
      [project('ten', tenRemotes)],
      tenRemotes.map((remote, i) => ({
        folder: i === 0 ? '$project' : `$project${i + 1}`,
        branch: 'main',
        commit: 'abc1234',
        remote,
      })),
    ),
    ['ten'],
  );
});
