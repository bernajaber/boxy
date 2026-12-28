import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {test} from 'node:test';

const require = createRequire(import.meta.url);
const React = require('react');
const {createRoot} = require('react-dom/client');

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {HTMLIFrameElement: class {}}),
  IS_REACT_ACT_ENVIRONMENT: true,
});

interface El {
  type: unknown;
  props: Record<string, unknown>;
}

function elements(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== 'object' || node === null || !('props' in node))
    return [];

  const el = node as El;

  return [el, ...elements(el.props.children)];
}

/**
 * The toolbar over a selection in an editor that only has what the toolbar reads. There is no DOM here: a probe calls
 * BubbleBar, and moves the focus into the link field at the moment a browser does, as the field is added to the page.
 */
async function openBar() {
  // By path, since the tests are type-checked without JSX.
  const {BubbleBar} = (await import(
    join(
      import.meta.dirname,
      '../src/renderer/src/features/artifacts/doc-editor/bubble-bar.tsx',
    )
  )) as {BubbleBar: (props: object) => unknown};

  const editor = Object.assign(new EventEmitter(), {
    state: {
      selection: {empty: false, from: 1, to: 5},
      doc: {textBetween: () => 'text'},
    },
    view: {coordsAtPos: () => ({top: 100, left: 10, right: 50})},
    isActive: () => false,
    getAttributes: () => ({}),
  });

  const text = {};
  Object.assign(editor.view, {
    dom: {contains: (node: unknown) => node === text},
  });

  const containerRef = {
    current: {getBoundingClientRect: () => ({top: 0, left: 0, width: 800})},
  };

  const blurTo = (relatedTarget: unknown) =>
    editor.emit('blur', {event: {relatedTarget}});

  let tree: unknown;
  const field = () => elements(tree).find(e => e.type === 'input');

  const Probe = () => {
    tree = BubbleBar({editor, containerRef});
    const opened = !!field();

    React.useLayoutEffect(() => {
      const input = {};
      const ref = elements(tree)[0]?.props.ref as {current: unknown};
      if (ref) ref.current = {contains: (node: unknown) => node === input};
      if (opened) blurTo(input);
    }, [opened]);

    return null;
  };

  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      ownerDocument: Object.assign(new EventTarget(), {nodeType: 9}),
      textContent: '',
    }),
  );

  const act = (fn: () => void) => React.act(async () => fn());
  await act(() => root.render(React.createElement(Probe)));
  await act(() => editor.emit('selectionUpdate'));

  return {
    editor,
    field,
    shown: () => tree !== null,
    blurTo: (node: unknown) => act(() => blurTo(node)),
    text,
    /** The focus goes from the link field to `relatedTarget`; `stays` when the whole window loses it. */
    leaveField: (relatedTarget: unknown, stays = false) =>
      act(() => {
        const target = {};
        Object.assign(globalThis, {
          document: {activeElement: stays ? target : null},
        });

        (elements(tree)[0]!.props.onBlur as (e: object) => void)({
          target,
          relatedTarget,
        });
      }),
    clickLink: () =>
      act(
        elements(tree).find(e => e.props.label === 'Link')!.props
          .onClick as () => void,
      ),
    close: () => act(() => root.unmount()),
  };
}

test('the Link button opens the address field, which takes the focus and stays', async () => {
  const bar = await openBar();
  assert.equal(bar.shown(), true);
  await bar.clickLink();
  assert.ok(bar.field());
  await bar.close();
  assert.equal(bar.editor.listenerCount('blur'), 0);
});

test('the toolbar goes away when the focus leaves the editor for something else', async () => {
  const bar = await openBar();
  await bar.blurTo(null);
  assert.equal(bar.shown(), false);
  await bar.close();
});

test('the toolbar goes away when the focus leaves the link field, but not with the window', async () => {
  const bar = await openBar();
  await bar.clickLink();
  await bar.leaveField(null, true);
  assert.ok(bar.field());
  await bar.leaveField(bar.text);
  assert.equal(bar.field(), undefined);
  assert.equal(bar.shown(), true);
  await bar.clickLink();
  await bar.leaveField(null);
  assert.equal(bar.shown(), false);
  await bar.close();
});
