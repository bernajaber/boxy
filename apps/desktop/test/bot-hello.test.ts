/// <reference lib="dom" />
import {test} from 'node:test';

import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import {type ComponentType, createElement, Fragment} from 'react';

import {load, openHost, render, settle, until} from './page.ts';

test('a routine that cannot start from the greeting of a bot says why', async () => {
  const {call} = await openHost();
  const {BotHello} = await load<{
    BotHello: ComponentType<Record<string, unknown>>;
  }>('features/bots/bot-hello.tsx');

  const {useNotices, dismissAllNotices} = await load<{
    useNotices(): unknown[];
    dismissAllNotices(): void;
  }>('lib/notify.tsx');

  // A host without a model.
  const bot = (await call('saveBot', null, {
    name: 'Scout',
    job: 'Triage my inbox.',
    mcpServers: [],
    policy: 'ask',
    routines: [
      {
        prompt: 'Brief me',
        schedule: {kind: 'daily', time: '09:00'},
        enabled: true,
      },
    ],
  })) as Bot;

  const Notices = () =>
    createElement('output', null, JSON.stringify(useNotices()));

  const page = await render(
    createElement(
      Fragment,
      null,
      createElement(BotHello, {bot, composer: null, onSettings: () => {}}),
      createElement(Notices),
    ),
  );

  await settle(() =>
    page.find<HTMLButtonElement>('button[title="Run it now"]')!.click(),
  );

  await until(() => /No models are enabled/.test(page.text()));
  await settle(dismissAllNotices);
  await page.unmount();
});
