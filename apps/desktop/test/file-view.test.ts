/// <reference lib="dom" />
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
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {before, mock, test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';

import {LocalWorkspaceFS} from '@n8n-werk/host';
import {type ComponentType, createElement} from 'react';

import {answerHost, load, render, settle} from './page.ts';

interface Editor {
  value?: string;
  theirs?: string;
  onChange: (text: string) => void;
}

/** The editor in the tab, as it was last drawn. */
let editor: Editor;

const stub = (props: Editor) => {
  editor = props;

  return createElement('div', {'data-editor': ''});
};

const feature = (path: string) =>
  pathToFileURL(join(import.meta.dirname, '../src/renderer/src/features', path))
    .href;

// Monaco needs a real browser: what the editors are given and what the user types into them are all the tab is about.
mock.module(feature('changes/lazy-viewers.tsx'), {
  exports: {
    FileEditor: stub,
    CompareEditor: stub,
    DiffViewer: () => null,
    CodeViewer: () => null,
  },
});

mock.module(feature('artifacts/doc-editor/doc-editor.tsx'), {
  exports: {DocEditor: stub},
});

for (const css of ['sidebar/project-tree.css', 'artifacts/code-guide.css'])
  mock.module(feature(css), {exports: {}});

type Drafts =
  typeof import('../src/renderer/src/features/artifacts/file-drafts');

let FileView: ComponentType<Record<string, unknown>>;
let drafts: Drafts;

before(async () => {
  answerHost({});
  ({FileView} = await load<{FileView: typeof FileView}>(
    'features/artifacts/file-view.tsx',
  ));

  drafts = await load<Drafts>('features/artifacts/file-drafts.ts');
});

const SAVED = '# Notes\n';
const EDITED = '# Notes\n\nAn hour of work.\n';

/** A file's tab, over the host's real reads and writes of a project folder named "repo". */
async function openTab(
  t: TestContext,
  {
    path = 'repo/notes.md',
    created = false,
    text = created ? undefined : SAVED,
  }: {
    path?: string;
    /** The user is creating it: it isn't on disk until it's saved. */
    created?: boolean;
    /** What's on disk as the tab opens. */
    text?: string;
  } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'file-view-')));
  const disk = join(dir, path.replace(/^repo\//, ''));
  mkdirSync(dirname(disk), {recursive: true});
  if (text !== undefined) writeFileSync(disk, text);

  const files = new LocalWorkspaceFS([{name: 'repo', path: dir}], {
    localFile: async () => null,
    file: async () => null,
  } as never);

  let running = 0;

  const counted =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      running++;

      try {
        return await call(...args);
      } finally {
        running--;
      }
    };

  const host = {
    capabilities: {},
    readFile: counted((p: string, mode?: 'source') => files.readFile(p, mode)),
    saveFile: counted((p: string, body: string, expected: string | null) =>
      files.saveFile(p, body, expected),
    ),
    findFile: counted((p: string) => files.findFile(p)),
  };

  answerHost(host);

  /** Does it, then waits for the reads and writes it led to. */
  const act = async (action: () => unknown) => {
    await settle(action);
    while (running > 0) await settle();
    await settle();
  };

  const scope = t.name;
  if (created) drafts.startNewFile(scope, path);

  const props = {
    tab: {id: path, path, title: path},
    jump: null,
    at: 'thread',
    version: 0,
    scope,
    active: true,
    focused: false,
    pulse: 0,
    askClose: false,
  };

  const mount = async () => {
    const mounted = await render(createElement(FileView, props));
    await act(() => {});

    return mounted;
  };

  let page = await mount();

  const redraw = (next: Partial<typeof props>) =>
    act(() =>
      page.rerender(createElement(FileView, Object.assign(props, next))),
    );

  // The dialog is outside the tab. A label is the start of a button's: "Save" has its shortcut after it.
  const button = (label: string) => {
    const found = [...document.querySelectorAll('button')].find(b =>
      (b.getAttribute('aria-label') ?? b.textContent ?? '').startsWith(label),
    );

    assert.ok(found, `${label} is offered`);

    return found;
  };

  const drawn = () => (page.find('[data-editor]') ? editor : null);

  t.after(async () => {
    await page.unmount();
    rmSync(dir, {recursive: true, force: true});
  });

  return {
    dir,
    disk,
    text: () => page.text(),
    find: (selector: string) => page.find(selector),
    alert: () => page.find('[role=alert]')?.textContent ?? null,
    /** The text in the editor; null when no editor is shown. */
    shown: () => drawn()?.value ?? null,
    /** The agent's version, beside the user's in Compare. */
    theirs: () => drawn()?.theirs,
    draft: () => drafts.getDraft(props.scope, path),
    type: (next: string) => act(() => drawn()!.onChange(next)),
    press: (label: string) => act(() => button(label).click()),
    disabled: (label: string) => button(label).disabled,
    /** The agent touched a file, so the tab checks its own. */
    pulse: () => redraw({pulse: props.pulse + 1}),
    /** The file changes on disk, by whatever means the checkout's watch noticed. */
    write: (next: string) => {
      writeFileSync(disk, next);

      return redraw({version: props.version + 1});
    },
    askClose: () => redraw({askClose: true}),
    /** Another thread with the same file open, which the same tab then shows. */
    switchTo: (thread: string) => redraw({scope: thread}),
    /** Another thread and back: the tab starts over, with only the draft kept. */
    remount: async () => {
      await page.unmount();
      page = await mount();
    },
    /** Keeps the tab from hearing of the next save, though it's on disk, until what this gives is called. */
    holdSave: () => {
      const save = host.saveFile;

      let hear = () => {};

      host.saveFile = async (...args) => {
        host.saveFile = save;
        const result = await save(...args);
        await new Promise<void>(resolve => (hear = resolve));

        return result;
      };

      return () => act(() => hear());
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
  await tab.press('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), `${EDITED}More.\n`);
  assert.equal(tab.shown(), `${EDITED}More.\n`);
  assert.equal(tab.alert(), null);
  assert.equal(tab.draft(), undefined);
});

test('a save that finds the file gone says so first; the next one puts it back', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);

  await tab.press('Save');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.alert() ?? '', /isn't in this project/);

  await tab.press('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
  assert.equal(tab.alert(), null);
});

test('Save never writes over a file that came back at the path with other text', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  rmSync(tab.disk);
  await tab.pulse();
  writeFileSync(tab.disk, 'from the agent\n');

  await tab.press('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), 'from the agent\n');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);

  await tab.press("Use the agent's");
  assert.equal(tab.shown(), 'from the agent\n');
});

test('a failed save keeps the edits on screen, and a good one clears the error', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);

  await tab.press('Save');
  assert.equal(tab.shown(), EDITED);
  assert.match(tab.alert() ?? '', /permission denied/);

  chmodSync(tab.disk, 0o644);
  await tab.press('Save');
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

  await tab.press('Revert');
  assert.equal(tab.shown(), null);
  assert.match(tab.text(), /isn't in this project/);

  writeFileSync(tab.disk, SAVED);
  await tab.press('Reload');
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
  await tab.press('Revert');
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

test('an empty new file makes way for a folder with its name', async t => {
  const tab = await openTab(t, {created: true});
  mkdirSync(tab.disk);
  await tab.pulse();
  assert.equal(tab.draft(), undefined);
  assert.match(tab.text(), /notes\.md is a folder/);
});

test('Keep mine saves a new file over the one the agent made with its name', async t => {
  const tab = await openTab(t, {created: true});
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.press('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), 'from the agent\n');

  await tab.press('Keep mine');
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
  assert.equal(tab.draft(), undefined);
});

test('a save error goes away with the edits it was about', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);
  await tab.press('Save');
  assert.ok(tab.alert());

  await tab.press('Revert');
  await tab.type(EDITED);
  assert.equal(tab.alert(), null);

  await tab.press('Save');
  assert.ok(tab.alert());
  chmodSync(tab.disk, 0o644);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.press('Save');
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
  await tab.press('Save');
  assert.ok(tab.alert());

  rmSync(tab.disk);
  writeFileSync(tab.disk, 'from the agent\n');
  await tab.pulse();
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.alert(), null);
});

for (const [name, text] of [
  ['what is typed', `${EDITED}More.\n`],
  ['going back to the old text', SAVED],
] as const) {
  test(`${name} while a save runs is kept as unsaved`, async t => {
    const tab = await openTab(t);
    await tab.type(EDITED);
    const finish = tab.holdSave();
    await tab.press('Save');
    await tab.type(text);
    await finish();
    assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
    assert.equal(tab.shown(), text);

    await tab.press('Save');
    assert.equal(readFileSync(tab.disk, 'utf8'), text);
  });
}

test('a save that finds other text brings no edits back that were undone meanwhile', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  writeFileSync(tab.disk, 'from the agent\n');
  const finish = tab.holdSave();
  await tab.press('Save');
  await tab.type(SAVED);
  await finish();
  assert.equal(tab.draft(), undefined);
  assert.equal(tab.shown(), 'from the agent\n');
});

test('edits cannot be dropped while they are being saved', async t => {
  const tab = await openTab(t);
  await tab.type(EDITED);
  await tab.askClose();
  const labels = ['Revert', "Don't save"];
  assert.deepEqual(labels.map(tab.disabled), [false, false]);

  const finish = tab.holdSave();
  await tab.press('Save');
  assert.deepEqual(labels.map(tab.disabled), [true, true]);
  await finish();
});

for (const created of [false, true]) {
  test(`a read during the save of ${created ? 'a new' : 'an edited'} file keeps the saved text`, async t => {
    const tab = await openTab(t, {created});
    await tab.type(EDITED);
    const finish = tab.holdSave();
    await tab.press('Save');
    assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
    await tab.pulse();
    await finish();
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
  assert.equal(tab.disabled("Use the agent's"), false);

  const finish = tab.holdSave();
  await tab.press('Keep mine');
  assert.equal(tab.disabled("Use the agent's"), true);
  await finish();
  assert.equal(readFileSync(tab.disk, 'utf8'), EDITED);
});

test('Compare closes when Keep mine finds the file back as it was', async t => {
  const tab = await openTab(t, {path: 'repo/a.ts', text: 'v0'});
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  writeFileSync(tab.disk, 'v0');
  await tab.press('Keep mine');
  assert.equal(tab.shown(), 'mine');

  await tab.press('Save');
  assert.equal(readFileSync(tab.disk, 'utf8'), 'mine');
  await tab.type('mine 2');
  await tab.write('agent 2');
  assert.equal(tab.theirs(), undefined);
});

test('Compare closes when a save finds the file holds what the user typed meanwhile', async t => {
  const tab = await openTab(t, {path: 'repo/a.ts', text: 'v0'});
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  writeFileSync(tab.disk, 'agent 2');
  const finish = tab.holdSave();
  await tab.press('Keep mine');
  await tab.type('agent 2');
  await finish();
  assert.equal(tab.draft(), undefined);
  assert.equal(tab.theirs(), undefined);
  assert.equal(tab.shown(), 'agent 2');

  await tab.type('mine');
  await tab.write('agent 3');
  assert.equal(tab.theirs(), undefined);
});

test("Compare shows the file's newest version, however it was written", async t => {
  const tab = await openTab(t, {path: 'a.ts', text: 'v0'});
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  assert.equal(tab.theirs(), 'agent 1');

  await tab.write('agent 2');
  assert.equal(tab.theirs(), 'agent 2');
  assert.match(tab.text(), /Updated by the agent/);
});

test('Revert goes back to what the file holds, also after a conflict came and went', async t => {
  const tab = await openTab(t, {path: 'a.ts', text: 'v0'});
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.remount();

  await tab.write('v0');
  await tab.press('Revert');
  assert.equal(tab.shown(), 'v0');
});

test('a conflict that went away does not open Compare for the next one', async t => {
  const tab = await openTab(t, {path: 'a.ts', text: 'v0'});
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  await tab.write('v0');
  await tab.write('agent 2');
  assert.equal(tab.theirs(), undefined);
  assert.equal(tab.shown(), 'mine');
});

test('nor does one that went with the file, or with a folder in its place', async t => {
  const tab = await openTab(t, {path: 'a.ts', text: 'v0'});
  await tab.type('mine');

  for (const replace of [() => {}, () => mkdirSync(tab.disk)]) {
    await tab.write('agent 1');
    await tab.press('Compare');
    assert.equal(tab.theirs(), 'agent 1');
    rmSync(tab.disk);
    replace();
    await tab.pulse();
    assert.equal(tab.shown(), 'mine');
    assert.ok(tab.alert());

    rmSync(tab.disk, {recursive: true, force: true});
    await tab.write('agent 2');
    assert.equal(tab.theirs(), undefined);
    assert.equal(tab.shown(), 'mine');
    assert.equal(tab.alert(), null);
  }
});

test('Compare stays in the thread it was opened in', async t => {
  const tab = await openTab(t);
  const other = `${t.name}, other`;
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.switchTo(other);
  await tab.type('other');
  await tab.write('agent 2');
  await tab.switchTo(t.name);
  await tab.press('Compare');
  assert.equal(tab.theirs(), 'agent 2');

  await tab.switchTo(other);
  assert.match(tab.text(), /The agent changed this file/);
  assert.equal(tab.theirs(), undefined);
  assert.equal(tab.shown(), 'other');

  await tab.switchTo(t.name);
  await tab.press('Compare');
  await tab.switchTo(`${t.name}, clean`);
  assert.equal(tab.shown(), 'agent 2');
  assert.match(tab.text(), /Document/);
});

test('a save error stays in the thread it happened in', async t => {
  const tab = await openTab(t);
  await tab.switchTo(`${t.name}, other`);
  await tab.type('other');
  await tab.switchTo(t.name);
  await tab.type(EDITED);
  chmodSync(tab.disk, 0o444);
  await tab.press('Save');
  assert.match(tab.alert() ?? '', /permission denied/);

  await tab.switchTo(`${t.name}, other`);
  assert.equal(tab.shown(), 'other');
  assert.equal(tab.alert(), null);
});

test('a new file the agent made first is where the agent put it', async t => {
  const tab = await openTab(t, {
    path: 'src/new.ts',
    created: true,
    text: 'agent',
  });

  await tab.press("Use the agent's");
  assert.equal(tab.shown(), 'agent');
  assert.ok(tab.find('[title="repo/src/new.ts"]'));
});

test('a diff tab is asked about anew when only the bytes behind its text changed', async () => {
  let stamp = 'one';
  answerHost({
    capabilities: {},
    getFileDiff: async () => ({
      original: '',
      modified: 'a\uFFFD',
      additions: 1,
      deletions: 0,
      stamp,
    }),
  });

  const view = (version: number) =>
    createElement(FileView, {
      tab: {id: 'd', path: 'a.ts', title: 'a.ts', diff: 'unstaged'},
      jump: null,
      at: 'thread',
      version,
      scope: 'thread',
      active: true,
      focused: false,
      pulse: 0,
      askClose: false,
      reviewMenu: {
        review: {
          threadId: 'thread',
          comments: [],
          quotes: [],
          drafts: [],
          isViewed: (_: string, d: {stamp: string}) => d.stamp === 'one',
        },
      },
    });

  const page = await render(view(0));
  const viewed = () =>
    page.find<HTMLInputElement>('input[type=checkbox]')!.checked;

  assert.equal(viewed(), true);
  stamp = 'two';
  await page.rerender(view(1));
  assert.equal(viewed(), false);
  await page.unmount();
});
