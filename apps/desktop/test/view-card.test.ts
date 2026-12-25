import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import {type ComponentType, type Context, createElement} from 'react';

import {answerHost, load, render, settle} from './page.ts';

let ViewCard: ComponentType<Record<string, unknown>>;
let ArtifactsContext: Context<unknown>;

before(async () => {
  answerHost({});
  ({ViewCard} = await load<{ViewCard: typeof ViewCard}>(
    'features/views/view-card.tsx',
  ));

  ({ArtifactsContext} = await load<{
    ArtifactsContext: typeof ArtifactsContext;
  }>('features/artifacts/context.ts'));
});

const input = {
  title: 'Ready?',
  spec: {
    root: 'ship',
    elements: {
      ship: {
        type: 'Button',
        props: {label: 'Ship it'},
        on: {press: {action: 'reply', params: {text: 'Ship it'}}},
      },
    },
  },
};

test('a reply button of a view drawn during a turn sends as the thread is when it is pressed', async () => {
  const sent: string[] = [];
  const card = (state: string) =>
    createElement(
      ArtifactsContext.Provider,
      {
        value: {
          fix: {send: (text: string) => sent.push(`${state}: ${text}`)},
        },
      },
      createElement(ViewCard, {callId: 'c1', input}),
    );

  const page = await render(card('running'));
  await page.rerender(card('idle'));
  await settle(() => page.button('Ship it').click());

  assert.deepEqual(sent, ['idle: Ship it']);
  await page.unmount();
});
