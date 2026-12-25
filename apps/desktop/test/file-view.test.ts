import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {before, mock, test, type TestContext} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

import {LocalWorkspaceFS} from '@n8n-werk/host';

/**
 * The real FileView and draft store, run by React, over the host's real file reads and writes in a temp folder.
 * There is no DOM here: a probe calls FileView, so its state and effects run, and the tests read the elements it returns
 * and call the handlers it gave them.
 */
const RENDERER = join(import.meta.dirname, '../src/renderer/src');
const url = (path: string) => pathToFileURL(join(RENDERER, path)).href;

interface El {
  props: Record<string, unknown>;
}

const isEl = (v: unknown): v is El =>
  typeof v === 'object' && v !== null && '$$typeof' in v && 'props' in v;

function elements(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isEl(node)) return [];

  return [node, ...Object.values(node.props).flatMap(elements)];
}

function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isEl(node)) return textOf(node.props.children);

  return typeof node === 'string' ? node : '';
}

const PATH = 'proj/notes.md';
const SAVED = '# Notes\n';
const EDITED = '# Notes\n\nAn hour of work.\n';

let files: LocalWorkspaceFS;

const bridge: Record<string, unknown> = {
  readFile: (path: string, mode?: 'source') => files.readFile(path, mode),
  saveFile: (path: string, text: string, expected: string | null) =>
    files.saveFile(path, text, expected),
  findFile: (path: string) => files.findFile(path),
};

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {
    n8nWerk: bridge,
    HTMLIFrameElement: class {},
  }),
  IS_REACT_ACT_ENVIRONMENT: true,
});

for (const css of [
  'features/sidebar/project-tree.css',
  'features/artifacts/code-guide.css',
  'features/artifacts/doc-editor/doc-editor.css',
  'features/changes/file-editor.css',
  'features/changes/diff-viewer.css',
  'features/changes/monaco.css',
])
  mock.module(url(css), {exports: {}});

// These read what only Vite provides.
mock.module(url('features/settings/provider-avatar.tsx'), {
  namedExports: {ProviderAvatar: () => null},
});

mock.module(url('features/onboarding/import-step.tsx'), {
  namedExports: {ImportPicker: () => null, ImportStep: () => null},
});

mock.module(url('lib/telemetry.ts'), {
  namedExports: {telemetry: {}, TelemetrySync: () => null},
});

const require = createRequire(import.meta.url);
const React = require('react');
const {createRoot} = require('react-dom/client');

let FileView: (props: object) => unknown;
let drafts: typeof import('../src/renderer/src/features/artifacts/file-drafts');

before(async () => {
  ({FileView} = await import(url('features/artifacts/file-view.tsx')));
  drafts = await import(url('features/artifacts/file-drafts.ts'));
});

async function openTab(
  t: TestContext,
  {created = false, path = PATH}: {created?: boolean; path?: string} = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'file-view-')));
  const disk = join(dir, path.slice('proj/'.length));
  if (!created) writeFileSync(disk, SAVED);
  files = new LocalWorkspaceFS([{name: 'proj', path: dir}], {
    localFile: async () => null,
    file: async () => null,
  } as never);

  const scope = t.name;
  if (created) drafts.startNewFile(scope, path);

  const calls: string[] = [];
  let tree: unknown;
  let props: Record<string, unknown> = {
    tab: {kind: 'file', id: `file:${path}`, path, title: 'notes.md'},
    jump: null,
    at: null,
    version: 0,
    scope,
    active: true,
    pulse: 0,
    onClose: () => calls.push('close'),
    onCancelClose: () => calls.push('stay'),
    onCreated: () => calls.push('created'),
  };

  const Probe = (p: object) => {
    tree = FileView(p);

    return null;
  };

  const mount = () =>
    createRoot(
      Object.assign(new EventTarget(), {
        nodeType: 1,
        nodeName: 'DIV',
        tagName: 'DIV',
        ownerDocument: Object.assign(new EventTarget(), {nodeType: 9}),
        textContent: '',
      }),
    );

  let root = mount();

  // The host's file calls are real, so wait until none is left running.
  let running = 0;

  for (const name of ['readFile', 'saveFile', 'findFile'] as const) {
    bridge[name] = async (...args: never[]) => {
      running++;

      try {
        return await (files[name] as (...a: never[]) => Promise<unknown>)(
          ...args,
        );
      } finally {
        running--;
      }
    };
  }

  const act = async (fn: () => void) => {
    await React.act(async () => fn());
    // Effects start the reads once that act is over.
    do await React.act(async () => tick());
    while (running > 0);
  };

  const render = (next: Record<string, unknown> = {}) => {
    props = {...props, ...next};

    return act(() => root.render(React.createElement(Probe, props)));
  };

  await render();

  t.after(async () => {
    await act(() => root.unmount());
    drafts.setDraft(scope, path, null);
    chmodSync(dir, 0o755);
    rmSync(dir, {recursive: true, force: true});
  });

  const editor = () =>
    elements(tree).find(
      e =>
        typeof e.props.value === 'string' &&
        typeof e.props.onSave === 'function',
    );

  const edit = (text: string) =>
    (editor()!.props.onChange as (s: string) => void)(text);

  const alert = () => elements(tree).find(e => e.props.role === 'alert');

  return {
    dir,
    disk,
    calls,
    alert: () => (alert() ? textOf(alert()) : null),
    text: () => textOf(tree),
    /** The text in the editor; null when no editor is shown. */
    shown: () => editor()?.props.value ?? null,
    draft: () => drafts.getDraft(scope, path),
    edit,
    type: (text: string) => act(() => edit(text)),
    click: (label: string) => {
      const button = elements(tree).find(
        e =>
          typeof e.props.onClick === 'function' &&
          (e.props.label === label || textOf(e).startsWith(label)),
      );

      assert.ok(button, `${label} is offered`);

      return act(button.props.onClick as () => void);
    },
    disabled: (label: string) =>
      !!elements(tree).find(
        e =>
          typeof e.props.onClick === 'function' && textOf(e).startsWith(label),
      )?.props.disabled,
    /** The agent touched a file, so the tab checks its own. */
    pulse: () => render({pulse: (props.pulse as number) + 1}),
    /** Another thread and back: the tab starts over, with only the draft kept. */
    remount: async () => {
      await act(() => root.unmount());
      root = mount();
      await render();
    },
  };
}

test('edits stay on screen when the file is moved away, and Save puts it back', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  renameSync(tab.disk, join(tab.dir, 'moved.md'));
  await tab.pulse();

  assert.equal(tab.shown(), EDITED);
  assert.match(tab.alert() ?? '', /isn't in this project/);

  await tab.remount();
  assert.equal(tab.shown(), EDITED);

  await tab.type(`${EDITED}More.\n`);
  await tab.click('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), `${EDITED}More.\n`);
  assert.equal(tab.shown(), `${EDITED}More.\n`);
  assert.equal(tab.alert(), null);
  assert.equal(tab.draft(), undefined);
});

test('a save that finds the file gone says so first; the next one puts it back', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);

  await tab.click('Save');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.alert() ?? '', /isn't in this project/);

  await tab.click('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
  assert.equal(tab.alert(), null);
});

test('Save never writes over a file that came back at the path with other text', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);
  await tab.pulse();
  writeFileSync(tab.disk, 'from the agent\n');

  await tab.click('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), 'from the agent\n');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);

  await tab.click("Use the agent's");
  assert.equal(tab.shown(), 'from the agent\n');
});

test('a failed save keeps the edits on screen, and a good one clears the error', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);

  await tab.click('Save');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.alert() ?? '', /permission denied/);

  chmodSync(tab.disk, 0o644);
  await tab.click('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
  assert.equal(tab.shown(), EDITED);
  assert.doesNotMatch(tab.text(), /permission denied/);

  await tab.type(`${EDITED}More.\n`);
  assert.equal(tab.alert(), null);
});

test('without unsaved edits, a file that is gone shows only the error', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);
  await tab.pulse();

  await tab.click('Revert');
  assert.equal(tab.shown(), null);
  assert.match(tab.text(), /isn't in this project/);

  writeFileSync(tab.disk, SAVED);
  await tab.click('Reload');
  assert.equal(tab.shown(), SAVED);
  assert.doesNotMatch(tab.text(), /isn't in this project/);
});

test('edits stay on screen when a folder takes the place of the file', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);
  mkdirSync(tab.disk);
  await tab.pulse();

  assert.equal(tab.shown(), EDITED);
  assert.ok(tab.alert());

  rmSync(tab.disk, {recursive: true});
  writeFileSync(tab.disk, SAVED);
  await tab.pulse();
  assert.equal(tab.shown(), EDITED);
  assert.equal(tab.alert(), null);

  rmSync(tab.disk);
  mkdirSync(tab.disk);
  await tab.pulse();
  await tab.click('Revert');
  assert.match(tab.text(), /notes\.md is a folder/);
});

test("a new file's text stays when the agent makes a folder with its name", async t => {
  const tab = await openTab(t, {created: true});
  await tab.type(EDITED);
  mkdirSync(tab.disk);
  await tab.pulse();

  assert.equal(tab.shown(), EDITED);
  assert.ok(tab.alert());
});

test('Keep mine saves a new file over the one the agent made with its name', async t => {
  const tab = await openTab(t, {created: true});
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.click('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), 'from the agent\n');

  await tab.click('Keep mine');
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
  assert.equal(tab.draft(), undefined);
});

test('a save error goes away with the edits it was about', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);
  await tab.click('Save');
  assert.ok(tab.alert());

  await tab.click('Revert');
  await tab.type(EDITED);
  assert.equal(tab.alert(), null);

  await tab.click('Save');
  assert.ok(tab.alert());
  chmodSync(tab.disk, 0o644);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.click('Save');
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);
});

test('a file that comes back with other text asks which version to keep', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);
  mkdirSync(tab.disk);
  await tab.pulse();

  rmSync(tab.disk, {recursive: true});
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.pulse();
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);
});

test("the agent's version is no longer offered once it is gone", async t => {
  const tab = await openTab(t, {created: true});
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.pulse();
  assert.match(tab.text(), /The agent created this file/);

  rmSync(tab.disk);
  mkdirSync(tab.disk);
  await tab.pulse();
  assert.equal(tab.shown(), EDITED);
  assert.doesNotMatch(tab.text(), /The agent created this file/);
  assert.ok(tab.alert());
});

test('a save error makes way for the question which version to keep', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);
  await tab.click('Save');
  assert.ok(tab.alert());

  rmSync(tab.disk);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.pulse();
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);
});

/** Has the user change the text once the next save has reached the disk, before the tab hears of it. */
function typeDuringSave(change: () => void) {
  const save = bridge.saveFile as (...args: unknown[]) => Promise<unknown>;

  bridge.saveFile = async (...args: unknown[]) => {
    const result = await save(...args);
    bridge.saveFile = save;
    change();

    return result;
  };
}

for (const [name, text] of [
  ['what is typed', `${EDITED}More.\n`],
  ['going back to the old text', SAVED],
] as const) {
  test(`${name} while a save runs is kept as unsaved`, async t => {
    const tab = await openTab(t);
    await tab.type(EDITED);
    typeDuringSave(() => tab.edit(text));

    await tab.click('Save');
    assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
    assert.equal(tab.shown(), text);

    await tab.click('Save');
    assert.equal(readFileSync(tab.disk, 'utf8'), text);
  });
}

test('a save that finds other text brings no edits back that were undone meanwhile', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  typeDuringSave(() => tab.edit(SAVED));

  await tab.click('Save');
  assert.equal(tab.draft(), undefined);
  assert.equal(tab.shown(), 'from the agent\n');
});

test('edits cannot be dropped while they are being saved', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  const offered: string[] = [];

  typeDuringSave(() => {
    for (const label of ['Revert', "Don't save"])
      if (!tab.disabled(label)) offered.push(label);
  });

  await tab.click('Save');
  assert.deepEqual(offered, []);
});

for (const created of [false, true]) {
  test(`a read during the save of ${created ? 'a new' : 'an edited'} file keeps the saved text`, async t => {
    const tab = await openTab(t, {created});
    await tab.type(EDITED);
    const save = bridge.saveFile as (...args: unknown[]) => Promise<unknown>;

    let finish = () => {};

    bridge.saveFile = async (...args: unknown[]) => {
      const result = await save(...args);
      await new Promise<void>(resolve => (finish = resolve));

      return result;
    };

    await tab.click('Save');
    assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
    await tab.pulse();
    finish();
    await tab.pulse();
    assert.equal(tab.shown(), EDITED);
    assert.equal(tab.draft(), undefined);
  });
}

test("the agent's version cannot be taken while the user's is being saved", async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.pulse();
  let disabled: unknown;
  typeDuringSave(() => (disabled = tab.disabled("Use the agent's")));
  await tab.click('Keep mine');
  assert.equal(disabled, true);
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
});
