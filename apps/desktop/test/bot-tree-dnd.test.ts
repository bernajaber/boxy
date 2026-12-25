/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import {
  createElement,
  Fragment,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import type {FlatBotNode} from '../src/renderer/src/features/bots/bot-tree.ts';
import type {BotTreeDrag} from '../src/renderer/src/features/bots/use-bot-tree-dnd.ts';
import {load, render, settle} from './page.ts';

interface Dnd {
  drag: BotTreeDrag | null;
  ref(id: string): (node: HTMLElement | null) => void;
  slotRef(node: HTMLElement | null): void;
  onPointerDown(id: string, event: ReactPointerEvent): void;
}

type Move = [id: string, index: number, parentId: string | null];

let useBotTreeDnd: (
  bots: readonly Bot[],
  rows: readonly FlatBotNode[],
  onMove: (...move: Move) => void,
) => Dnd;

let tree: typeof import('../src/renderer/src/features/bots/bot-tree.ts');

const ROW = 40;
const SLOT = 30;

before(async () => {
  ({useBotTreeDnd} = await load<{useBotTreeDnd: typeof useBotTreeDnd}>(
    'features/bots/use-bot-tree-dnd.ts',
  ));

  tree = await load<typeof tree>('features/bots/bot-tree.ts');

  // The document lays nothing out: each element is as tall as it says, right below the one before it.
  const height = (el: Element): number =>
    Number(el.getAttribute('data-height')) ||
    [...el.children].reduce((sum, child) => sum + height(child), 0);

  HTMLElement.prototype.getBoundingClientRect = function () {
    const above = this.hasAttribute('data-height')
      ? [...this.parentElement!.children].slice(
          0,
          [...this.parentElement!.children].indexOf(this),
        )
      : [];

    const top = above.reduce((sum, el) => sum + height(el), 0);

    return new DOMRect(0, top, 240, height(this));
  };
});

const bots = [
  {id: 'lead'},
  {id: 'first', parentId: 'lead'},
  {id: 'last', parentId: 'lead'},
  {id: 'solo'},
  {id: 'other'},
] as Bot[];

/** The list of bots, with the slot it opens below the row a drop would land after. */
async function list() {
  const moves: Move[] = [];
  const rows = tree.flattenBotTree(tree.buildBotTree(bots), new Set());
  let dnd!: Dnd;
  let slot: HTMLElement | null = null;

  function List() {
    dnd = useBotTreeDnd(bots, rows, (...move) => moves.push(move));
    const drop = dnd.drag?.drop;

    return createElement(
      'div',
      null,
      rows.map(({bot: {id}}) =>
        createElement(
          Fragment,
          {key: id},
          createElement('div', {ref: dnd.ref(id), 'data-height': ROW}),
          drop?.kind === 'after' &&
            drop.targetId === id &&
            createElement('div', {
              'data-height': SLOT,
              ref: (node: HTMLElement | null) => {
                slot = node;
                dnd.slotRef(node);
              },
            }),
        ),
      ),
    );
  }

  const page = await render(createElement(List));
  const point = (clientY: number) => ({
    button: 0,
    pointerId: 1,
    clientX: 60,
    clientY,
  });

  return {
    moves,
    unmount: page.unmount,
    slot: () => slot?.getBoundingClientRect(),
    grab: (id: string) =>
      settle(() => dnd.onPointerDown(id, point(0) as ReactPointerEvent)),
    pointer: (type: 'pointermove' | 'pointerup', y: number) =>
      settle(() => window.dispatchEvent(new PointerEvent(type, point(y)))),
  };
}

// Below the slot is the row of "solo": another bot's, and the dragged one's own.
for (const id of ['other', 'solo'])
  test(`"${id}" let go in the slot below the last bot of a team joins that team`, async () => {
    const s = await list();
    await s.grab(id);
    await s.pointer('pointermove', 3 * ROW - 2);
    const {top, height} = s.slot()!;
    assert.deepEqual([top, height], [3 * ROW, SLOT]);

    await s.pointer('pointermove', top + SLOT / 2);
    assert.ok(s.slot(), 'the slot stays open under the pointer');
    await s.pointer('pointerup', top + SLOT / 2);
    assert.deepEqual(s.moves, [[id, 2, 'lead']]);
    assert.equal(s.slot(), undefined);
    await s.unmount();
  });
