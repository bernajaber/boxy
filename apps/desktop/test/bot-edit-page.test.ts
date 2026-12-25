/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import type {Bot, BotInput, BotsView} from '@n8n-werk/protocol/host-api/bots';
import {type ComponentType, createElement} from 'react';

import {load, openHost, render, settle, type} from './page.ts';

let BotEditPage: ComponentType<Record<string, unknown>>;

before(async () => {
  ({BotEditPage} = await load<{BotEditPage: typeof BotEditPage}>(
    'features/bots/bot-edit-page.tsx',
  ));
});

const scout: BotInput = {
  name: 'Scout',
  job: 'Triage my inbox.',
  mcpServers: ['gmail', 'linear'],
  access: {gmail: 'auto', linear: 'read', browser: 'auto'},
  policy: 'ask',
  routines: [],
};

/** The settings page of a bot on a real host that knows the apps Gmail and Linear. */
async function openSettings({
  bot,
  start,
  listFails = false,
}: {
  bot?: BotInput;
  start?: BotInput;
  listFails?: boolean;
}) {
  const {call} = await openHost();
  const preload = window as unknown as {n8nWerk: object};
  const list = {fails: listFails};
  preload.n8nWerk = new Proxy(preload.n8nWerk, {
    get: (api, name) =>
      name === 'mcp' && list.fails
        ? async () => {
            throw new Error('The host is busy.');
          }
        : Reflect.get(api, name),
  });

  for (const name of ['gmail', 'linear'])
    await call('mcp', {type: 'mcp.save', name, config: {command: 'true'}});

  const app = (name: string, disabled: boolean) =>
    call('mcp', {type: 'mcp.setDisabled', name, disabled});

  const made = bot && ((await call('saveBot', null, bot)) as Bot);
  const saved = async () => ((await call('listBots')) as BotsView).bots[0];

  /** The page as the app draws it, with the bot as it is now. */
  const node = async () =>
    createElement(BotEditPage, {
      existing: made && (await saved()),
      taken: [],
      start,
      onSave: (input: BotInput) => call('saveBot', made?.id ?? null, input),
      onDelete: () => {},
      onCancel: () => {},
    });

  return {
    call,
    list,
    app,
    saved,
    node,
    id: made?.id,
    open: async () => {
      const page = await render(await node());

      return {
        ...page,
        rename: (name: string) =>
          type(page.find<HTMLInputElement>('input[aria-label="Name"]')!, name),
        press: (label: string) => settle(() => page.button(label).click()),
      };
    },
  };
}

// These two first: the page keeps the last list of apps it got.
test('saving before the list of apps has come keeps the apps of a bot, and makes no new bot without them', async () => {
  const s = await openSettings({bot: scout, listFails: true});
  const page = await s.open();
  await page.rename('Scout 2');
  await page.press('Save');
  const {name, mcpServers, access} = (await s.saved())!;
  assert.equal(name, 'Scout 2');
  assert.deepEqual(
    {mcpServers, access},
    {
      mcpServers: scout.mcpServers,
      access: scout.access,
    },
  );

  await page.unmount();

  const fresh = await openSettings({start: scout, listFails: true});
  const form = await fresh.open();
  await form.press('Create bot');
  assert.match(form.text(), /The host is busy/);
  assert.equal(await fresh.saved(), undefined);

  fresh.list.fails = false;
  await fresh.app('linear', true);
  await form.press('Create bot');
  assert.deepEqual((await fresh.saved())!.mcpServers, ['gmail']);
  await form.unmount();
});

test('a new bot without apps does not need the list', async () => {
  const s = await openSettings({
    start: {...scout, mcpServers: []},
    listFails: true,
  });

  const form = await s.open();
  await form.press('Create bot');
  assert.equal((await s.saved())?.name, 'Scout');
  await form.unmount();
});

test('a bot keeps an app that is off until the user removes it', async () => {
  const s = await openSettings({bot: scout});
  await s.app('gmail', true);
  const page = await s.open();
  await page.rename('Scout 2');
  await page.press('Save');
  const kept = (await s.saved())!;
  assert.equal(kept.name, 'Scout 2');
  assert.deepEqual(kept.mcpServers, scout.mcpServers);
  assert.deepEqual(kept.access, scout.access);

  await page.press('Remove gmail');
  await page.press('Save');
  const {mcpServers, access} = (await s.saved())!;
  assert.deepEqual(mcpServers, ['linear']);
  assert.deepEqual(access, {linear: 'read', browser: 'auto'});
  await page.unmount();
});
