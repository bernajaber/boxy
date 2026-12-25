import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import {type ComponentType, createElement} from 'react';

import type {PricedEntry} from '../src/renderer/src/features/usage/aggregate.ts';
import {answerHost, load, render} from './page.ts';

let UsagePage: ComponentType<Record<string, unknown>>;

before(async () => {
  answerHost({});
  ({UsagePage} = await load<{UsagePage: typeof UsagePage}>(
    'features/usage/usage-page.tsx',
  ));
});

const today = new Date();
const day = [
  today.getFullYear(),
  String(today.getMonth() + 1).padStart(2, '0'),
  String(today.getDate()).padStart(2, '0'),
].join('-');

const call = (subscription: boolean): PricedEntry => ({
  day,
  feature: 'agent',
  threadId: 't1',
  projectId: 'p1',
  modelId: 'claude-opus',
  modelName: 'Claude Opus',
  usage: {
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  },
  cost: {
    total: 3,
    input: 2,
    cacheRead: 0,
    cacheWrite: 0,
    output: 1,
    estimated: false,
  },
  calls: 1,
  unreported: 0,
  approximate: false,
  ...(subscription ? {subscription} : {}),
});

/** The Models row of Claude Opus, with a Claude plan that offers it connected in Settings. */
async function opusRow(entries: PricedEntry[]) {
  const page = await render(
    createElement(UsagePage, {
      entries,
      hourlyEntries: [],
      error: null,
      workspace: {projects: [], threads: []},
      bots: [],
      onOpenThread: () => {},
      settings: {
        credentials: [{id: 'plan', authKind: 'claude-subscription'}],
        models: [
          {
            id: 'm1',
            name: 'Claude Opus',
            modelId: 'claude-opus',
            credentialId: 'plan',
          },
        ],
      },
    }),
  );

  const row = [...document.querySelectorAll('button')].find(
    b => b.textContent?.includes('Claude Opus') && b.matches('.grid'),
  );

  const text = row?.textContent ?? '';
  await page.unmount();

  return text;
}

test('a model paid with an API key is not marked as covered by the plan', async () => {
  const row = await opusRow([call(false)]);
  assert.match(row, /Claude Opus/);
  assert.doesNotMatch(row, /Plan/);
});

test('a model used only on the plan is marked, and one used both ways is not', async () => {
  assert.match(await opusRow([call(true)]), /Plan/);
  assert.doesNotMatch(await opusRow([call(true), call(false)]), /Plan/);
});
