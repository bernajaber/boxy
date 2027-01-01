/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {after, before, mock, test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {act, type ComponentType, createElement} from 'react';
import type {Root} from 'react-dom/client';

const CHANGES = join(
  import.meta.dirname,
  '../src/renderer/src/features/changes',
);

const file = (name: string) => pathToFileURL(join(CHANGES, name)).href;

/** A text model as Monaco's: it holds a text, and says when it changes. */
class Model {
  private listeners: (() => void)[] = [];
  constructor(private text: string) {
    models.push(this);
  }
  getValue() {
    return this.text;
  }
  setValue(text: string) {
    this.text = text;
    for (const listener of this.listeners) listener();
  }
  onDidChangeContent(listener: () => void) {
    this.listeners.push(listener);

    return {dispose() {}};
  }
  dispose() {}
}

const models: Model[] = [];

// Monaco needs a browser, so its editor is left out and only the texts it's given are kept.
mock.module(file('monaco.ts'), {
  exports: {
    languageFor: () => 'plaintext',
    monaco: {
      KeyMod: {CtrlCmd: 1, WinCtrl: 2, Shift: 4, Alt: 8},
      KeyCode: {KeyS: 16},
      editor: {
        createModel: (text: string) => new Model(text),
        createDiffEditor: () => ({
          createViewModel: () => ({dispose() {}}),
          setModel() {},
          getModifiedEditor: () => ({
            addCommand() {},
            onKeyDown: () => ({dispose() {}}),
          }),
          dispose() {},
        }),
      },
    },
  },
});

mock.module(file('file-editor.css'), {exports: {}});
mock.module(file('code-theme.ts'), {exports: {codeEditorOptions: () => ({})}});
mock.module('@/features/comments/offer', {exports: {offerSelection() {}}});
mock.module('@/features/voice/active-selection', {
  exports: {getActiveEditorSelection() {}, setActiveEditorSelection() {}},
});

const node = (): Record<string, unknown> => ({
  nodeType: 1,
  tagName: 'DIV',
  namespaceURI: 'http://www.w3.org/1999/xhtml',
  textContent: '',
  style: {},
  ownerDocument: doc,
  addEventListener() {},
  setAttribute() {},
  appendChild() {},
  removeChild() {},
});

const doc = {nodeType: 9, addEventListener() {}, createElement: () => node()};

let root: Root;
let CompareEditor: ComponentType<Record<string, unknown>>;

before(async () => {
  Object.assign(globalThis, {
    window: globalThis,
    document: doc,
    HTMLIFrameElement: class {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const {createRoot} = await import('react-dom/client');
  ({CompareEditor} = (await import(join(CHANGES, 'file-editor.tsx'))) as {
    CompareEditor: typeof CompareEditor;
  });

  root = createRoot(node() as unknown as Element);
});

after(() => act(async () => root.unmount()));

test("Compare follows the agent's version while it's open, and leaves the user's alone", async () => {
  const typed: string[] = [];
  const show = (theirs: string, mine: string) =>
    act(async () =>
      root.render(
        createElement(CompareEditor, {
          path: 'a.ts',
          theirs,
          mine,
          onChange: (text: string) => typed.push(text),
          onSave() {},
        }),
      ),
    );

  await show('agent 1', 'mine');
  const [original, modified] = models;
  await act(async () => modified!.setValue('mine, edited'));
  await show('agent 2', 'mine, edited');

  assert.equal(original!.getValue(), 'agent 2');
  assert.equal(modified!.getValue(), 'mine, edited');
  assert.deepEqual(typed, ['mine, edited']);
  assert.equal(models.length, 2, 'the editor was not built again');
});
