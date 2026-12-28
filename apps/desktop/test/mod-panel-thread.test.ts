/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import type {ModRenderContext} from '@n8n-werk/protocol/host-api/mods';
import {type ComponentType, createElement} from 'react';

import {answerHost, load, render, settle, type} from './page.ts';

let ModSlotRenderer: ComponentType<Record<string, unknown>>;

before(async () => {
  ({ModSlotRenderer} = await load<{ModSlotRenderer: typeof ModSlotRenderer}>(
    'features/mods/mod-slot-renderer.tsx',
  ));
});

const A = {threadId: 'thread-a', branch: 'feat-a'};
const B = {threadId: 'thread-b', branch: 'feat-b'};

/** The panel as the right panel draws it, for a mod whose button names only its method. */
async function openPanel(context: ModRenderContext) {
  const sent: unknown[] = [];
  const held = new Map<string, () => void>();
  const hold = new Set<string>();

  answerHost({
    async modsUiRender({context: c}: {context: ModRenderContext}) {
      if (hold.has(c.threadId!))
        await new Promise<void>(resolve => held.set(c.threadId!, resolve));

      return {
        kind: 'view',
        view: {
          title: 'Branch tools',
          spec: {
            root: 'stack',
            elements: {
              stack: {
                type: 'Stack',
                props: {},
                children: ['info', 'form', 'button'],
              },
              form: {
                type: 'Form',
                props: {fields: [{name: 'reason', label: 'Reason'}]},
              },
              info: {type: 'Text', props: {text: `On ${c.branch}`}},
              button: {
                type: 'Button',
                props: {label: 'Delete branch'},
                on: {press: {action: 'rpc', params: {method: 'delete'}}},
              },
            },
          },
        },
      };
    },
    async modsRpc({
      payload,
    }: {
      payload: ModRenderContext & {values: {reason: string}};
    }) {
      sent.push([payload.threadId, payload.branch, payload.values.reason]);
    },
  });

  const panel = (c: ModRenderContext) =>
    createElement(ModSlotRenderer, {
      modId: 'branch-mod',
      kind: 'panel',
      slotId: 'main',
      title: 'Branch tools',
      context: c,
    });

  const ui = await render(panel(context));

  return {
    ...ui,
    sent,
    hold,
    release: (id: string) => settle(() => held.get(id)!()),
    show: (c: ModRenderContext) => ui.rerender(panel(c)),
    press: () => settle(() => ui.button('Delete branch').click()),
  };
}

test('a mod panel button acts on the thread on screen after a switch', async () => {
  const panel = await openPanel(A);
  await type(panel.find<HTMLInputElement>('input')!, 'merged');
  await panel.show(B);
  assert.match(panel.text(), /On feat-b/);

  await panel.press();
  assert.deepEqual(panel.sent, [['thread-b', 'feat-b', '']]);
  assert.match(panel.text(), /On feat-b/);
  await panel.unmount();
});

test("a press in the old thread's view, while the new one is drawn, acts on the old thread", async () => {
  const panel = await openPanel(A);
  await type(panel.find<HTMLInputElement>('input')!, 'merged');
  panel.hold.add('thread-b');
  await panel.show(B);
  assert.match(panel.text(), /On feat-a/);

  await panel.press();
  assert.deepEqual(panel.sent, [['thread-a', 'feat-a', 'merged']]);

  panel.hold.clear();
  await panel.release('thread-b');
  assert.match(panel.text(), /On feat-b/);
  await panel.unmount();
});
