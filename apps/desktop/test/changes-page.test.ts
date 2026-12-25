/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from 'node:assert/strict';
import {afterEach, before, beforeEach, test} from 'node:test';

import {EMPTY_REVIEW} from '@n8n-werk/protocol/host-api/review';
import {type ComponentType, createElement, useMemo} from 'react';

import {moved} from './diff-page.ts';
import {
  answerHost,
  load,
  render,
  settle,
  type as typeOver,
  until,
} from './page.ts';

// The Changes page over the app's own review state, with the real diff viewers in its cards.

const FILES = ['a.txt', 'b.txt'];

interface Review {
  startDraft(path: string, draft: object): void;
}

/** Each file's text, and how often its card was drawn: only a card asks whether its diff is binary. */
let diffs: Map<string, object>;
let draws: Record<string, number>;
let review: Review;
let page: Awaited<ReturnType<typeof render>>;
let Page: ComponentType<{diffs: Map<string, object>}>;

const diffOf = (path: string, modified: string) => ({
  original: 'one\ntwo\n',
  modified,
  additions: 1,
  deletions: 1,
  stamp: modified,
  get binary() {
    draws[path]!++;

    return undefined;
  },
});

before(async () => {
  const {ChangesPage} = await load<{ChangesPage: ComponentType<object>}>(
    'features/changes/changes-page.tsx',
  );

  const {useReview} = await load<{
    useReview: (id: string, diffs: object, paths: string[]) => Review;
  }>('features/changes/use-review.ts');

  const {TooltipProvider} = await load<{TooltipProvider: ComponentType}>(
    'components/ui/tooltip.tsx',
  );

  const changes = FILES.map(path => ({
    path,
    written: false,
    hunks: [{removed: [], added: []}],
    additions: 1,
    deletions: 1,
  }));

  Page = props => {
    review = useReview('t', props.diffs, FILES);
    const git = useMemo(() => ({state: null, busy: null, error: null}), []);

    return createElement(
      TooltipProvider,
      null,
      createElement(
        'div',
        {id: 'scroller', style: {overflowY: 'auto'}},
        createElement(ChangesPage, {
          ...props,
          changes,
          review,
          git,
          mode: 'files',
          running: false,
          onMode() {},
          onSend() {},
          onSelect() {},
          onAskAgent() {},
        } as object),
      ),
    );
  };
});

const card = (path: string) =>
  [...document.querySelectorAll('section')].find(s =>
    s.textContent!.startsWith(path),
  )!;

const press = (path: string, label: string) =>
  settle(() =>
    [...card(path).querySelectorAll('button')]
      .find(b =>
        [b.title, b.getAttribute('aria-label'), b.textContent].includes(label),
      )!
      .click(),
  );

beforeEach(async () => {
  draws = {'a.txt': 0, 'b.txt': 0};
  diffs = new Map(FILES.map(path => [path, diffOf(path, 'one\n2\n')]));
  answerHost({
    getReview: async () => ({
      ...EMPTY_REVIEW,
      findings: {
        fingerprint: '',
        summary: '',
        findings: [
          {
            id: 'f',
            path: 'b.txt',
            startLine: 2,
            endLine: 2,
            severity: 'should',
            title: 'Wrong number',
            comment: 'It says 2.',
          },
        ],
      },
    }),
  });

  page = await render(createElement(Page, {diffs}));
  await settle(moved);
  await until(() => card('b.txt').textContent!.includes('Wrong number'));
});

afterEach(() => page.unmount());

const fieldIn = (path: string) =>
  card(path).querySelector<HTMLTextAreaElement>('textarea[placeholder]');

test('a card is drawn again only when what it shows changes, while the page is drawn over and over', async () => {
  await settle(() => page.rerender(createElement(Page, {diffs})));
  Object.assign(draws, {'a.txt': 0, 'b.txt': 0});
  for (let i = 0; i < 3; i++) await page.rerender(createElement(Page, {diffs}));
  assert.deepEqual(draws, {'a.txt': 0, 'b.txt': 0});

  await press('a.txt', 'Collapse file');
  assert.equal(card('a.txt').querySelector('.review-diff'), null);
  assert.equal(draws['b.txt'], 0);
  await press('a.txt', 'Expand file');
  await settle(moved);
  assert.ok(card('a.txt').querySelector('.review-diff'));
  await settle(() => card('a.txt').querySelector('input')!.click());
  assert.equal(card('a.txt').querySelector('input')!.checked, true);
  assert.equal(draws['b.txt'], 0);

  // The agent changes b.
  diffs = new Map(diffs).set('b.txt', diffOf('b.txt', 'one\nthree\n'));
  Object.assign(draws, {'a.txt': 0, 'b.txt': 0});
  await page.rerender(createElement(Page, {diffs}));
  await until(() => card('b.txt').textContent!.includes('three'));
  assert.equal(draws['a.txt'], 0);
});

test('a card follows its comments and the ones being edited', async () => {
  await settle(() => {
    for (const code of ['first', 'second'])
      review.startDraft('a.txt', {
        side: 'new',
        startLine: 1,
        endLine: 1,
        anchor: 1,
        code,
      });
  });

  await typeOver(fieldIn('a.txt')!, 'why?');
  await press('a.txt', 'Add comment');
  await until(() => card('a.txt').textContent!.includes('why?'));
  assert.equal(fieldIn('a.txt'), null);

  await press('a.txt', 'Edit comment');
  await typeOver(fieldIn('a.txt')!, 'why not?');
  await press('a.txt', 'Save');
  await until(() => card('a.txt').textContent!.includes('why not?'));
  assert.equal(fieldIn('a.txt'), null);

  await press('a.txt', 'Edit comment');
  await press('a.txt', 'Cancel');
  assert.equal(fieldIn('a.txt'), null);
  await press('a.txt', 'Delete comment');
  assert.ok(!card('a.txt').textContent!.includes('why not?'));
});

test('a card follows what is decided on its findings', async () => {
  await press('b.txt', 'Dismiss');
  assert.ok(card('b.txt').textContent!.includes('Undo'));
  await press('b.txt', 'Undo');
  await press('b.txt', 'Add to review');
  await until(() => card('b.txt').textContent!.includes('Pending'));
});
