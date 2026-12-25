/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {before, beforeEach, mock, test} from 'node:test';
import {pathToFileURL} from 'node:url';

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

  return null;
};

const feature = (path: string) =>
  pathToFileURL(join(import.meta.dirname, '../src/renderer/src/features', path))
    .href;

// Monaco needs a real browser: what it's given and what the user types into it are all the tab is about here.
mock.module(feature('changes/lazy-viewers.tsx'), {
  exports: {
    FileEditor: stub,
    CompareEditor: stub,
    DiffViewer: () => null,
    CodeViewer: () => null,
  },
});

for (const css of ['sidebar/project-tree.css', 'artifacts/code-guide.css'])
  mock.module(feature(css), {exports: {}});

let FileView: ComponentType<Record<string, unknown>>;
let startNewFile: (scope: string, path: string) => void;

before(async () => {
  answerHost({});
  ({FileView} = await load<{FileView: typeof FileView}>(
    'features/artifacts/file-view.tsx',
  ));

  ({startNewFile} = await load<{startNewFile: typeof startNewFile}>(
    'features/artifacts/file-drafts.ts',
  ));
});

let disk: string;
let scope = 0;

beforeEach(() => {
  disk = 'v0';
  scope++;
  answerHost({
    capabilities: {},
    readFile: async (path: string) => ({
      type: 'text',
      folder: 'repo',
      relative: path,
      text: disk,
    }),
  });
});

async function open(path = 'a.ts') {
  let version = 0;
  const view = () =>
    createElement(FileView, {
      tab: {id: path, path, title: path},
      jump: null,
      at: 'thread',
      version,
      scope: `thread-${scope}`,
      active: true,
      focused: false,
      pulse: 0,
      askClose: false,
    });

  const page = await render(view());

  return {
    ...page,
    type: (text: string) => settle(() => editor.onChange(text)),
    press: (label: string) => settle(() => page.button(label).click()),
    /** The file changes on disk, by whatever means the checkout's watch noticed. */
    write: async (text: string) => {
      disk = text;
      version++;
      await page.rerender(view());
    },
  };
}

test("Compare shows the file's newest version, however it was written", async () => {
  const tab = await open();
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  assert.equal(editor.theirs, 'agent 1');

  await tab.write('agent 2');
  assert.equal(editor.theirs, 'agent 2');
  assert.match(tab.text(), /Updated by the agent/);
  await tab.unmount();
});

test('Revert goes back to what the file holds, also after a conflict came and went', async () => {
  const first = await open();
  await first.type('mine');
  await first.write('agent 1');
  await first.unmount();

  const tab = await open();
  await tab.write('v0');
  await tab.press('Revert');
  assert.equal(editor.value, 'v0');
  await tab.unmount();
});

test('a conflict that went away does not open Compare for the next one', async () => {
  const tab = await open();
  await tab.type('mine');
  await tab.write('agent 1');
  await tab.press('Compare');
  await tab.write('v0');
  await tab.write('agent 2');
  assert.equal(editor.theirs, undefined);
  assert.equal(editor.value, 'mine');
  await tab.unmount();
});

test('a new file the agent made first is where the agent put it', async () => {
  startNewFile(`thread-${scope}`, 'src/new.ts');
  disk = 'agent';
  const tab = await open('src/new.ts');
  await tab.press("Use the agent's");
  assert.equal(editor.value, 'agent');
  assert.ok(tab.find('[title="repo/src/new.ts"]'));
  await tab.unmount();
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
