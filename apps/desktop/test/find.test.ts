import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

import {type FindEditorCommand, invokes} from '@n8n-werk/protocol/host-api/ipc';

import {FIND_VIEW, findBarBounds, findKey} from '../src/main/find-keys.ts';
import {
  editorSelection,
  type FindableEditor,
  focusedEditor,
  onEditorFindResult,
  pageFindOpen,
  runEditorFind,
  targetEditor,
  trackEditor,
} from '../src/renderer/src/features/find/editor-find.ts';
import {findShortcut} from '../src/renderer/src/features/find/find-shortcut.ts';

const input = (key: string, mods: Partial<Record<string, boolean>> = {}) => ({
  type: 'keyDown',
  key,
  meta: false,
  control: false,
  alt: false,
  shift: false,
  ...mods,
});

test('a browser page passes Cmd+F, Cmd+G, Cmd+Shift+G and Esc to find', () => {
  assert.equal(findKey(input('f', {meta: true}), 'darwin'), 'open');
  assert.equal(findKey(input('g', {meta: true}), 'darwin'), 'next');
  assert.equal(
    findKey(input('G', {meta: true, shift: true}), 'darwin'),
    'previous',
  );

  assert.equal(findKey(input('Escape'), 'darwin'), 'close');
  assert.equal(findKey(input('f', {control: true}), 'linux'), 'open');
});

test('a browser page keeps every other key', () => {
  assert.equal(findKey(input('f'), 'darwin'), null);
  assert.equal(findKey(input('f', {control: true}), 'darwin'), null);
  assert.equal(findKey(input('f', {meta: true, shift: true}), 'darwin'), null);
  assert.equal(findKey(input('f', {meta: true, alt: true}), 'darwin'), null);
  assert.equal(findKey(input('f', {meta: true}), 'win32'), null);
  assert.equal(
    findKey({...input('f', {meta: true}), type: 'keyUp'}, 'darwin'),
    null,
  );
});

test('the bar sits under the window bar at the right, or at the top right of a browser tab', () => {
  assert.deepEqual(findBarBounds({width: 1280, height: 800}, null), {
    x: 1280 - FIND_VIEW.width - 8,
    y: 40,
    width: FIND_VIEW.width,
    height: FIND_VIEW.height,
  });

  const tab = {x: 640, y: 80, width: 600, height: 700};
  assert.deepEqual(findBarBounds({width: 1280, height: 800}, tab), {
    x: 640 + 600 - FIND_VIEW.width - 8,
    y: 80,
    width: FIND_VIEW.width,
    height: FIND_VIEW.height,
  });
});

test('the bar shrinks to a narrow tab and never leaves the window', () => {
  const b = findBarBounds(
    {width: 1280, height: 800},
    {
      x: 0,
      y: 40,
      width: 200,
      height: 500,
    },
  );

  assert.equal(b.width, 200);
  assert.equal(b.x, 0);
});

test('the bar scales its bounds with the window zoom factor', () => {
  assert.deepEqual(findBarBounds({width: 1280, height: 800}, null, 0.8), {
    x: Math.round(1280 - FIND_VIEW.width * 0.8 - 8 * 0.8),
    y: Math.round(40 * 0.8),
    width: Math.round(FIND_VIEW.width * 0.8),
    height: Math.round(FIND_VIEW.height * 0.8),
  });
});

const key = (
  k: string,
  mods: Partial<KeyboardEvent> = {},
  target: unknown = null,
) =>
  ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target,
    ...mods,
  }) as KeyboardEvent;

const inside = (selector: string) => ({
  closest: (s: string) => (s.includes(selector) ? {} : null),
});

test('the app window opens find on Cmd+F, except where an editor or terminal has its own', () => {
  assert.equal(findShortcut(key('f', {metaKey: true}), true), 'open');
  assert.equal(findShortcut(key('g', {metaKey: true}), true), 'next');
  assert.equal(
    findShortcut(key('g', {metaKey: true, shiftKey: true}), true),
    'previous',
  );

  assert.equal(findShortcut(key('f', {ctrlKey: true}), false), 'open');
  assert.equal(findShortcut(key('f', {ctrlKey: true}), true), null);
  // Code editors use the app's find, not Monaco's own.
  assert.equal(
    findShortcut(key('f', {metaKey: true}, inside('.monaco-editor')), true),
    'open',
  );

  assert.equal(
    findShortcut(key('f', {metaKey: true}, inside('.xterm')), true),
    null,
  );

  assert.equal(findShortcut(key('k', {metaKey: true}), true), null);
});

test('find calls are checked for shape', () => {
  const parse = (name: keyof typeof invokes, ...args: unknown[]) =>
    invokes[name].args.parse(args);

  assert.deepEqual(parse('findOpen', null, 'dash', true), [null, 'dash', true]);
  assert.deepEqual(parse('findOpen', 'browser:abc-1', '', false), [
    'browser:abc-1',
    '',
    false,
  ]);

  assert.throws(() => parse('findOpen', 'thread-1', '', false));
  assert.throws(() => parse('findOpen', null, ''));
  assert.throws(() => parse('findEditorResult', -1, 3));
  assert.throws(() => parse('findQuery', 'x'.repeat(1001), false));
  assert.throws(() => parse('findQuery', 'x', 'yes'));
  assert.throws(() => parse('findStep', 1));
});

/** A Monaco editor and its find controller, as far as editor-find uses them, over a file of `lines`. */
function fakeEditor(lines: string[]) {
  const listeners = new Set<() => void>();

  let disposed = () => {};

  let matches: number[] = [];

  interface State {
    isRevealed: boolean;
    searchString: string;
    matchCase: boolean;
    matchesCount: number;
    matchesPosition: number;
    change(s: Partial<State>, moveCursor: boolean): void;
    onFindReplaceStateChange(l: () => void): {dispose(): void};
  }

  const state: State = {
    isRevealed: false,
    searchString: '',
    matchCase: false,
    matchesCount: 0,
    matchesPosition: 0,
    change(s, moveCursor) {
      Object.assign(state, s);
      if (!state.isRevealed) return;
      const q = state.matchCase
        ? state.searchString
        : state.searchString.toLowerCase();

      matches = q
        ? lines.flatMap((l, i) =>
            (state.matchCase ? l : l.toLowerCase()).includes(q) ? [i] : [],
          )
        : [];

      state.matchesCount = matches.length;
      state.matchesPosition = moveCursor && matches.length ? 1 : 0;
      for (const l of listeners) l();
    },
    onFindReplaceStateChange(l: () => void) {
      listeners.add(l);

      return {dispose: () => listeners.delete(l)};
    },
  };

  const step = (by: number) => {
    const n = state.matchesCount;
    if (n)
      state.matchesPosition = ((state.matchesPosition - 1 + by + n) % n) + 1;

    return true;
  };

  const calls: string[] = [];
  const controller = {
    start: async (_o: object, s: object) => {
      calls.push('start');
      state.change({...s, isRevealed: true}, false);
    },
    getState: () => state,
    moveToNextMatch: () => step(1),
    moveToPrevMatch: () => step(-1),
    closeFindWidget: () => {
      calls.push('close+focus');
      state.change({isRevealed: false}, false);
    },
  };

  let focused = false;
  const editor: FindableEditor & {focus(on: boolean): void; dispose(): void} = {
    hasTextFocus: () => focused,
    getSelection: () => ({
      isEmpty: () => false,
      startLineNumber: 2,
      endLineNumber: 2,
    }),
    getModel: () => ({getValueInRange: () => 'needle'}),
    getContribution: id =>
      id === 'editor.contrib.findController' ? controller : null,
    onDidDispose: l => {
      disposed = l;

      return {dispose: () => {}};
    },
    focus: on => (focused = on),
    dispose: () => disposed(),
  };

  return {editor, state, calls};
}

test('the find bar searches the whole of a focused code editor through its own find', async () => {
  const results: string[] = [];
  onEditorFindResult(r => results.push(`${r.active}/${r.matches}`));
  // Matches far apart: Monaco only draws the lines on screen, but its find sees them all.
  const lines = Array.from({length: 2000}, (_, i) =>
    i % 500 === 7 ? 'a Needle here' : 'hay',
  );

  const {editor, state, calls} = fakeEditor(lines);
  const other = fakeEditor(['x']);
  trackEditor(editor);
  trackEditor(other.editor);

  assert.equal(focusedEditor(), null);
  editor.focus(true);
  assert.equal(focusedEditor(), editor);
  assert.equal(editorSelection(editor), 'needle');

  targetEditor(editor);
  await runEditorFind({type: 'search', query: 'needle', matchCase: false});
  assert.deepEqual(calls, ['start']);
  assert.equal(results.at(-1), '1/4');
  await runEditorFind({type: 'step', forward: false});
  assert.equal(results.at(-1), '4/4');
  await runEditorFind({type: 'step', forward: true});
  assert.equal(results.at(-1), '1/4');
  await runEditorFind({type: 'search', query: 'needle', matchCase: true});
  assert.equal(results.at(-1), '0/0');
  // A started search isn't started again.
  assert.deepEqual(calls, ['start']);

  // Esc on the bar: the editor's search ends and it takes the focus back.
  await runEditorFind({type: 'close', focus: true});
  assert.deepEqual(calls, ['start', 'close+focus']);
  assert.equal(state.isRevealed, false);

  // With no editor targeted, a search finds nothing rather than touching another editor.
  await runEditorFind({type: 'search', query: 'x', matchCase: false});
  assert.equal(results.at(-1), '0/0');
  assert.equal(other.state.isRevealed, false);

  // The editor going away while searched ends the search.
  targetEditor(editor);
  await runEditorFind({type: 'search', query: 'needle', matchCase: false});
  assert.equal(results.at(-1), '1/4');
  editor.dispose();
  assert.equal(results.at(-1), '0/0');
  editor.focus(true);
  assert.equal(focusedEditor(), null);
  onEditorFindResult(() => {});
});

test('the window knows when its page is searched, however the find bar got there or went away', async () => {
  const nothing = () => {};

  const contents = {
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    once: (_event: string, listener: () => void) => listener(),
    findInPage: () => 1,
    ...Object.fromEntries(
      [
        'focus',
        'loadFile',
        'loadURL',
        'on',
        'send',
        'setWindowOpenHandler',
        'setZoomFactor',
        'stopFindInPage',
      ].map(name => [name, nothing]),
    ),
  };

  mock.module('electron', {
    exports: {
      BrowserWindow: class {},
      clipboard: {},
      nativeTheme: {},
      shell: {},
      WebContentsView: class {
        webContents = contents;
        setBackgroundColor() {}
        setBounds() {}
        setVisible() {}
      },
    },
  });

  const {AppFind} = await import('../src/main/find.ts');
  const find = new AppFind(
    {
      browserWindow: {
        webContents: contents,
        isDestroyed: () => false,
        getContentSize: () => [1000, 800],
        contentView: {addChildView: nothing, removeChildView: nothing},
        on: nothing,
      },
      push: (_name: string, command: FindEditorCommand) =>
        void runEditorFind(command),
    } as never,
    {
      boundsOf: () => ({x: 0, y: 0, width: 500, height: 500}),
      contents: () => contents,
    } as never,
  );

  await find.show(null, 'needle');
  assert.equal(pageFindOpen(), true);
  find.close();
  assert.equal(pageFindOpen(), false);

  // From a code editor its own find searches it, until the window shows something else.
  await find.show(null, 'needle', true);
  assert.equal(pageFindOpen(), false);
  find.refresh();
  assert.equal(pageFindOpen(), true);

  // Over a browser tab the search is that page's.
  await find.show('tab', 'needle');
  assert.equal(pageFindOpen(), false);
  find.close();
  assert.equal(pageFindOpen(), false);
});
