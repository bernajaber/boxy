/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {type ComponentType, type Context, createElement} from 'react';

import {answerHost, load, render, until} from './page.ts';
import './diff-page.ts';

test('an artifact shows a comment the agent settled once the transcript moves on', async () => {
  const {ArtifactCard} = await load<{
    ArtifactCard: ComponentType<{callId: string}>;
  }>('features/artifacts/artifact-card.tsx');

  const {ArtifactsContext, CommentsRevisionContext} = await load<{
    ArtifactsContext: Context<object>;
    CommentsRevisionContext: Context<string>;
  }>('features/artifacts/context.ts');

  let open = 2;
  answerHost({
    listComments: async () =>
      Array.from({length: 2}, (_, i) => ({
        id: `${i}`,
        group: 'g',
        status: i < open ? 'open' : 'resolved',
      })),
  });

  const version = {n: 1, callId: 'c', title: 'Page', kind: 'page', pages: []};
  const artifacts = {
    threadId: 't',
    artifacts: {
      byGroup: new Map([['g', {versions: [version]}]]),
      groupOf: new Map([['c', 'g']]),
    },
    open() {},
  };

  const at = (revision: string) =>
    createElement(
      ArtifactsContext.Provider,
      {value: artifacts},
      createElement(
        CommentsRevisionContext.Provider,
        {value: revision},
        createElement(ArtifactCard, {callId: 'c'}),
      ),
    );

  const page = await render(at('1'));
  await until(() => page.text().includes('2'));
  open = 1;
  await page.rerender(at('2'));
  assert.ok(page.text().includes('1'), page.text());
  await page.unmount();
});
