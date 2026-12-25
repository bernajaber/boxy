import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, beforeEach, test} from 'node:test';

import {previewKey} from '@n8n-werk/protocol/host-api/preview';

import type {AppContext} from '../src/app-context.ts';
import {fileHandlers} from '../src/handlers/file-handlers.ts';
import {UserEdits} from '../src/threads/user-edits.ts';

const dir = mkdtempSync(join(tmpdir(), 'loop-file-handlers-'));
const root = join(dir, 'app');
const threadsDir = join(dir, 'threads');

after(() => rmSync(dir, {recursive: true, force: true}));

beforeEach(() => {
  rmSync(root, {recursive: true, force: true});
  rmSync(threadsDir, {recursive: true, force: true});
  mkdirSync(root, {recursive: true});
  mkdirSync(threadsDir, {recursive: true});
  writeFileSync(join(root, 'README.md'), '# app\n');
});

/** The handlers over one local folder, "app", open in thread t1. */
function setup() {
  const userEdits = new UserEdits();
  const revealed: string[] = [];
  const browserOpened: string[] = [];
  const defaultOpened: string[] = [];
  const store = {
    activeProjectId: 'p1',
    activeThreadId: 't1',
    project: () => ({id: 'p1'}),
    placement: () => 'local',
    mounts: () => [{name: 'app', path: root}],
    thread: () => ({placement: 'local'}),
    attachmentsDir: (threadId: string) => join(threadsDir, threadId),
  };

  const all = fileHandlers({
    store,
    cloud: {},
    env: {
      desktop: {
        showItemInFolder: (p: string) => revealed.push(p),
        openInBrowser: async (p: string) => {
          browserOpened.push(p);
        },
        openPath: async (p: string) => {
          defaultOpened.push(p);

          return '';
        },
      },
    },
    fileWatch: {},
    previewStage: {page: () => 'preview-url'},
    userEdits,
  } as unknown as Pick<
    AppContext,
    'store' | 'cloud' | 'env' | 'fileWatch' | 'previewStage' | 'userEdits'
  >);

  // Handlers may answer synchronously; these always do it as a promise, for assert.rejects.
  const handlers = {
    readFile: all.readFile,
    saveFile: async (...args: Parameters<typeof all.saveFile>) =>
      all.saveFile(...args),
    saveFileAsset: async (...args: Parameters<typeof all.saveFileAsset>) =>
      all.saveFileAsset(...args),
    filePath: async (...args: Parameters<typeof all.filePath>) =>
      all.filePath(...args),
    openFile: async (...args: Parameters<typeof all.openFile>) =>
      all.openFile(...args),
    pagePath: async (...args: Parameters<typeof all.pagePath>) =>
      all.pagePath(...args),
    openPage: async (...args: Parameters<typeof all.openPage>) =>
      all.openPage(...args),
  };

  return {handlers, userEdits, revealed, browserOpened, defaultOpened};
}

test('HTML defaults to a preview but source reads return the original text', async () => {
  const {handlers} = setup();
  const text = '<h1>hello</h1>\n';

  for (const name of ['index.html', 'page.htm']) {
    writeFileSync(join(root, name), text);
    const path = 'app/' + name;
    assert.equal((await handlers.readFile(path)).type, 'html');
    const source = await handlers.readFile(path, 'source');
    assert.equal(source.type, 'text');
    assert.equal(source.text, text);
  }

  writeFileSync(join(root, 'binary.html'), 'a\0b');
  assert.equal(
    (await handlers.readFile('app/binary.html', 'source')).type,
    'unsupported',
  );
});

test('saving with null creates the file and the folders above it', async () => {
  const {handlers, userEdits} = setup();
  const res = await handlers.saveFile(
    'app/src/lib/new.ts',
    'export {};\n',
    null,
  );

  assert.deepEqual(res, {saved: true});
  assert.equal(
    readFileSync(join(root, 'src/lib/new.ts'), 'utf8'),
    'export {};\n',
  );

  assert.deepEqual(userEdits.list('t1'), [
    {path: 'src/lib/new.ts', created: true},
  ]);
});

test('an empty new file is created', async () => {
  const {handlers} = setup();
  assert.deepEqual(await handlers.saveFile('app/.gitkeep', '', null), {
    saved: true,
  });

  assert.equal(readFileSync(join(root, '.gitkeep'), 'utf8'), '');
});

test('creating over a file that is there by now writes nothing and returns it', async () => {
  const {handlers, userEdits} = setup();
  writeFileSync(join(root, 'agent.ts'), 'from the agent\n');
  const res = await handlers.saveFile('app/agent.ts', 'mine\n', null);
  assert.deepEqual(res, {saved: false, text: 'from the agent\n'});
  assert.equal(
    readFileSync(join(root, 'agent.ts'), 'utf8'),
    'from the agent\n',
  );

  assert.deepEqual(userEdits.list('t1'), []);

  // Keep mine: saved over the agent's version, which is what the file holds.
  assert.deepEqual(
    await handlers.saveFile('app/agent.ts', 'mine\n', 'from the agent\n'),
    {saved: true},
  );

  assert.equal(readFileSync(join(root, 'agent.ts'), 'utf8'), 'mine\n');
});

test('creating where a folder is refuses', async () => {
  const {handlers} = setup();
  mkdirSync(join(root, 'src'));
  await assert.rejects(handlers.saveFile('app/src', 'x', null), /is a folder/);
});

test('a new file outside the project is refused', async () => {
  const {handlers} = setup();
  // Read as a path inside the folder (as the agent's paths are), which lands inside it, never above.
  await handlers.saveFile('app/../escaped.ts', 'x', null);
  assert.equal(existsSync(join(dir, 'escaped.ts')), false);
  await assert.rejects(
    handlers.saveFile('../../escaped.ts', 'x', null),
    /isn't in this project/,
  );

  await assert.rejects(
    handlers.saveFile(join(dir, 'escaped.ts'), 'x', null),
    /isn't in this project/,
  );

  assert.equal(existsSync(join(dir, 'escaped.ts')), false);
});

test('saving an existing file still needs it to exist', async () => {
  const {handlers} = setup();
  await assert.rejects(
    handlers.saveFile('app/missing.ts', 'x', ''),
    /isn't in this project/,
  );

  assert.equal(existsSync(join(root, 'missing.ts')), false);
});

test("saving over a file that isn't UTF-8 is refused and leaves it as it was", async () => {
  const {handlers} = setup();
  const latin1 = Buffer.from('café\n', 'latin1');
  writeFileSync(join(root, 'old.txt'), latin1);
  const shown = await handlers.readFile('app/old.txt');
  assert.ok(shown.type === 'text');

  await assert.rejects(
    handlers.saveFile('app/old.txt', `${shown.text}more\n`, shown.text),
    /app\/old\.txt isn't UTF-8/,
  );

  await assert.rejects(
    handlers.saveFile('app/old.txt', 'new\n', null),
    /app\/old\.txt isn't UTF-8/,
  );

  assert.deepEqual(readFileSync(join(root, 'old.txt')), latin1);
});

test('saveFileAsset writes image bytes, deduplicates collisions, and rejects non-images or escapes', async () => {
  const {handlers, userEdits} = setup();
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]).toString('base64');

  const first = await handlers.saveFileAsset('app/assets/shot.png', png);
  assert.deepEqual(first, {
    path: 'assets/shot.png',
    relative: 'assets/shot.png',
  });

  assert.equal(existsSync(join(root, 'assets/shot.png')), true);

  const second = await handlers.saveFileAsset('app/assets/shot.png', png);
  assert.deepEqual(second, {
    path: 'assets/shot-2.png',
    relative: 'assets/shot-2.png',
  });

  assert.equal(existsSync(join(root, 'assets/shot-2.png')), true);

  assert.deepEqual(userEdits.list('t1'), [
    {path: 'assets/shot.png', created: true},
    {path: 'assets/shot-2.png', created: true},
  ]);

  await assert.rejects(
    handlers.saveFileAsset('app/assets/evil.sh', png),
    /Unsupported image type/,
  );

  await assert.rejects(
    handlers.saveFileAsset('../../escaped.png', png),
    /isn't in this project/,
  );
});

test('a created file stays noted as created when saved again', async () => {
  const {handlers, userEdits} = setup();
  await handlers.saveFile('app/new.md', 'one', null);
  await handlers.saveFile('app/new.md', 'two', 'one');
  await handlers.saveFile('app/README.md', '# changed\n', '# app\n');
  assert.deepEqual(userEdits.list('t1'), [
    {path: 'new.md', created: true},
    {path: 'README.md', created: false},
  ]);

  const text = await userEdits.guidance('t1').sections![0]!.refreshContext!();
  assert.match(String(text), /- new\.md \(created\)\n- README\.md$/);
});

test('filePath returns the full path for existing and unsaved project files, and null outside', async () => {
  const {handlers} = setup();

  assert.equal(
    await handlers.filePath('app/README.md'),
    join(root, 'README.md'),
  );

  assert.equal(await handlers.filePath('README.md'), join(root, 'README.md'));

  assert.equal(
    await handlers.filePath('app/src/unsaved.html'),
    join(root, 'src/unsaved.html'),
  );

  assert.equal(await handlers.filePath('app'), root);
  assert.equal(await handlers.filePath(join(dir, 'outside.html')), null);
});

test('openFile reveals an existing file or the nearest existing parent of an unsaved new file', async () => {
  const {handlers, revealed, browserOpened} = setup();
  writeFileSync(join(root, 'index.html'), '<h1>hi</h1>\n');

  await handlers.openFile('app/index.html', 'reveal');
  await handlers.openFile('app/index.html', 'browser');
  mkdirSync(join(root, 'src'), {recursive: true});
  await handlers.openFile('app/src/nested/new.html', 'reveal');

  assert.deepEqual(revealed, [join(root, 'index.html'), join(root, 'src')]);
  assert.deepEqual(browserOpened, [join(root, 'index.html')]);

  await assert.rejects(
    handlers.openFile('app/src/nested/new.html', 'browser'),
    /isn't in this project/,
  );
});

test('pagePath and openPage resolve snapshotted show_page files and reject escapes or missing pages', async () => {
  const {handlers, revealed, browserOpened} = setup();
  const previewDir = join(threadsDir, 't1', 'previews', previewKey('call_1'));
  mkdirSync(join(previewDir, 'sub'), {recursive: true});
  const indexHtml = join(previewDir, 'index.html');
  const optionHtml = join(previewDir, 'sub', 'option-b.htm');
  writeFileSync(indexHtml, '<!doctype html><title>A</title>');
  writeFileSync(optionHtml, '<!doctype html><title>B</title>');
  writeFileSync(join(previewDir, 'asset.js'), 'console.log(1);');

  assert.equal(
    await handlers.pagePath('t1', 'call_1', 'index.html'),
    indexHtml,
  );

  assert.equal(
    await handlers.pagePath('t1', 'call_1', 'sub/option-b.htm'),
    optionHtml,
  );

  // Non-HTML files, missing files, and path traversal are rejected.
  assert.equal(await handlers.pagePath('t1', 'call_1', 'asset.js'), null);
  assert.equal(await handlers.pagePath('t1', 'call_1', 'missing.html'), null);
  assert.equal(
    await handlers.pagePath('t1', 'call_1', '../../escaped.html'),
    null,
  );

  await handlers.openPage('t1', 'call_1', 'index.html', 'browser');
  await handlers.openPage('t1', 'call_1', 'sub/option-b.htm', 'reveal');
  assert.deepEqual(browserOpened, [indexHtml]);
  assert.deepEqual(revealed, [optionHtml]);

  await assert.rejects(
    handlers.openPage('t1', 'call_1', 'missing.html', 'browser'),
    /isn't saved on disk/,
  );
});
