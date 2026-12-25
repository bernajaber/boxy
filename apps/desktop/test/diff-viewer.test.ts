/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from 'node:assert/strict';
import {afterEach, before, test} from 'node:test';

import type {FindEditorCommand} from '@n8n-werk/protocol/host-api/ipc';
import {type ComponentType, createElement} from 'react';

import {
  layout,
  LINE,
  moved,
  scroller,
  scrollTo,
  START,
  topOf,
  VIEW,
} from './diff-page.ts';
import {answerHost, load, render, settle, until} from './page.ts';

let DiffViewer: ComponentType<Record<string, unknown>>;
let monaco: typeof import('monaco-editor');
let runEditorFind: (command: FindEditorCommand) => Promise<void>;
let page: Awaited<ReturnType<typeof render>>;

before(async () => {
  answerHost({});
  ({DiffViewer} = await load<{DiffViewer: typeof DiffViewer}>(
    'features/changes/diff-viewer.tsx',
  ));

  ({monaco} = await load<{monaco: typeof monaco}>(
    'features/changes/monaco.ts',
  ));

  ({runEditorFind} = await load<{runEditorFind: typeof runEditorFind}>(
    'features/find/editor-find.ts',
  ));
});

afterEach(async () => {
  Object.assign(layout, {start: START, hidden: false});
  await page.unmount();
});

const text = (from: number, to: number, word = 'line') =>
  Array.from({length: to - from + 1}, (_, i) => `${word} ${from + i}\n`).join(
    '',
  );

/** The lines of code drawn, by their place in the window. */
const drawn = () =>
  [...page.find('.review-diff')!.querySelectorAll('.view-line')].flatMap(el =>
    el.closest('.editor.original, [style*="display: none"]')
      ? []
      : [{top: topOf(el), text: el.textContent!.replaceAll('\u00a0', ' ')}],
  );

/** What the window shows of the diff, from its top down. */
const seen = () =>
  drawn()
    .filter(l => l.top >= 0 && l.top + LINE <= VIEW)
    .sort((a, b) => a.top - b.top)
    .map(l => l.text);

async function open(props: Record<string, unknown>) {
  page = await render(
    createElement(
      'div',
      {id: 'scroller', style: {overflowY: 'auto'}},
      createElement(DiffViewer, {path: 'a.txt', ...props}),
    ),
  );

  await until(
    () =>
      page.find('.review-diff')!.style.visibility === '' && drawn().length > 0,
  );
}

/** The lines of a file of `line 1`, `line 2`, ... that belong in the window with the page scrolled to `top`. */
const inView = (top: number) => {
  const first = Math.max(0, Math.ceil((top - layout.start) / LINE));
  const last = Math.floor((top + VIEW - layout.start) / LINE);

  return text(first + 1, last)
    .trim()
    .split('\n');
};

test('a tall file opens with only the lines near the view drawn, and they follow the page', async () => {
  await open({original: '', modified: text(1, 8000)});
  assert.equal(page.find('.review-diff')!.style.height, `${8001 * LINE}px`);

  for (const top of [0, 30, 5000, 5400, 90_000, 159_000, 400, 0]) {
    scrollTo(top);
    assert.deepEqual(seen(), inView(top), `at ${top}`);
    assert.ok(drawn().length < 300, `${drawn().length} lines drawn`);
  }

  // The file above it folds: nothing scrolled, and the diff is elsewhere.
  scrollTo(90_000);
  layout.start -= 50_000;
  moved();
  assert.deepEqual(seen(), inView(90_000));
});

test('a diff in a tab that is hidden and shown again has not moved', async () => {
  await open({original: '', modified: text(1, 8000)});
  scrollTo(90_000);
  layout.hidden = true;
  moved();
  layout.hidden = false;
  assert.deepEqual(seen(), inView(90_000));
});

test('the page goes to the cursor when the code gets the focus, unless it shows already', async () => {
  await open({original: '', modified: text(1, 8000)});
  const code = page.find('.review-diff .inputarea')!;
  scrollTo(150);
  await settle(() => code.focus());
  assert.equal(scroller().scrollTop, 150);
  await settle(() => code.blur());

  monaco.editor.getEditors()[0]!.setPosition({lineNumber: 6000, column: 1});
  await settle(() => code.focus());
  assert.ok(seen().includes('line 6000'));
});

test('Monaco going to a line leaves the page where it is, with the lines that belong there', async () => {
  await open({original: '', modified: text(1, 8000)});
  scrollTo(20_000);
  const [editor] = monaco.editor.getEditors();
  editor!.setPosition({lineNumber: 6000, column: 1});
  editor!.revealLine(6000);
  editor!.render(true);
  assert.deepEqual(seen(), inView(20_000));
});

test('while the find bar searches the page, the whole file is in it', async () => {
  await open({original: '', modified: text(1, 2000)});
  await runEditorFind({type: 'page', searching: true});
  assert.equal(drawn().length, 2001);

  // A file opened, or scrolled, during the search.
  scrollTo(9000);
  assert.equal(drawn().length, 2001);
  await runEditorFind({type: 'page', searching: false});
  assert.ok(drawn().length < 300);
  assert.deepEqual(seen(), inView(9000));
});

test('a diff that is open when a screen reader is turned on or off follows it', async t => {
  const {setAccessibility} = await load<{
    setAccessibility(change: {screenReader: boolean}): void;
  }>('lib/accessibility.ts');

  t.after(() => setAccessibility({screenReader: false}));
  await open({original: '', modified: text(1, 500)});
  await settle(() => setAccessibility({screenReader: true}));
  assert.equal(drawn().length, 501);
  await settle(() => setAccessibility({screenReader: false}));
  assert.ok(drawn().length < 300);
});

test('the page goes to a comment far from the view when it gets the focus, or is typed in', async () => {
  const drafts = [6000, 8001].map(line => ({
    key: `${line}`,
    path: 'a.txt',
    side: 'new',
    startLine: line,
    endLine: line,
    anchor: line,
    code: '',
    text: 'mine',
  }));

  await open({original: '', modified: text(1, 8000), drafts});
  const [box, last] = page
    .find('.review-diff')!
    .querySelectorAll<HTMLElement>('textarea[placeholder]');

  await settle(() => last!.focus());
  assert.ok(seen().includes('line 8000'));
  await settle(() => box!.focus());
  assert.ok(seen().includes('line 6000') && seen().includes('line 6001'));

  // Scrolled away, it keeps the focus, also through a visit to another app, and the page stays.
  scrollTo(0);
  assert.equal(document.activeElement, box);
  document.hasFocus = () => false;
  box!.dispatchEvent(new window.FocusEvent('focusout', {bubbles: true}));
  document.hasFocus = () => true;
  box!.dispatchEvent(new window.FocusEvent('focusin', {bubbles: true}));
  assert.deepEqual(seen(), inView(0));

  box!.dispatchEvent(new window.InputEvent('beforeinput', {bubbles: true}));
  assert.ok(seen().includes('line 6000'));
});

test('a comment started on lines removed from the end of a file takes the focus below them', async () => {
  const kept = text(1, 20).trim();
  await open({
    original: `${kept}\n${text(1, 900, 'old').trim()}`,
    modified: kept,
    drafts: [
      {
        key: 'd',
        path: 'a.txt',
        side: 'old',
        startLine: 21,
        endLine: 21,
        anchor: 20,
        code: 'old 1',
        text: '',
      },
    ],
  });

  assert.ok(document.activeElement?.matches('textarea[placeholder]'));
  assert.ok(seen().includes('old 900'));
});

test('a comment on a line that is folded away is out of reach until the line is not', async () => {
  const comment = (line: number) => ({
    id: `${line}`,
    path: 'a.txt',
    side: 'new',
    startLine: line,
    endLine: line,
    anchor: line,
    code: '',
    text: 'mine',
  });

  await open({
    original: text(1, 3000),
    modified: `${text(1, 3000)}changed\n`,
    comments: [comment(1000), comment(3001)],
  });

  // Hidden for the keyboard, the find bar and a screen reader, not just out of sight.
  const [folded, shown] = page
    .find('.review-diff')!
    .querySelectorAll<HTMLElement>('.review-zone');

  assert.equal(folded!.style.visibility, 'hidden');
  assert.equal(shown!.style.visibility, '');

  await settle(() =>
    page.find('.diff-hidden-lines a[title="Show Unchanged Region"]')!.click(),
  );

  assert.equal(folded!.style.visibility, '');
});

test('any line of a tall block of removed lines can be commented on', async () => {
  const started: {startLine: number; anchor: number; code: string}[] = [];
  await open({
    original: `${text(1, 10)}${text(1, 900, 'old')}${text(11, 20)}${text(1, 3, 'gone')}${text(21, 30)}`,
    modified: `${text(1, 10)}${text(1, 5, 'new')}${text(11, 30)}`,
    onStartDraft: (d: (typeof started)[number]) => started.push(d),
  });

  for (const [top, line] of [
    [9000, 'old'],
    [18_000, 'gone'],
  ] as const) {
    scrollTo(top);
    const row = drawn().find(l => l.top > 200 && l.text.startsWith(line))!;
    await settle(() =>
      page.find('.review-diff')!.dispatchEvent(
        new window.MouseEvent('mousemove', {
          bubbles: true,
          clientY: row.top + 5,
        }),
      ),
    );

    await settle(() => page.button('Comment on this removed line').click());
    assert.equal(started.at(-1)?.code, row.text);
  }
});
