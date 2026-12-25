/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {before, test} from 'node:test';

import type {CredentialUpdate} from '@n8n-werk/protocol/host-api/inputs';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement} from 'react';

import {load, openHost, render, settle, type} from './page.ts';

let ModelsTab: ComponentType<Record<string, unknown>>;

before(async () => {
  ({ModelsTab} = await load<{ModelsTab: typeof ModelsTab}>(
    'features/settings/models-tab.tsx',
  ));
});

/** Settings › Models on the page of a custom connection with a saved key, saving to a real host. */
async function openConnection() {
  const {call} = await openHost();
  await call('addCredential', {
    name: 'Proxy',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: 'https://old.test/v1',
    apiKey: 'old-key',
  });

  const settings = async () => (await call('getSettings')) as AppSettings;
  const saved = async () => (await settings()).credentials[0]!;
  const {id} = await saved();

  const tab = async () =>
    createElement(ModelsTab, {
      settings: await settings(),
      blurb: '',
      open: id,
      onOpen: () => {},
      onModels: {},
      onCredentials: {
        update: async (credentialId: string, update: CredentialUpdate) => {
          await call('updateCredential', credentialId, update);
        },
      },
      onSave: async () => {},
    });

  const page = await render(await tab());
  const field = (label: string) =>
    page.find<HTMLInputElement>(`input[aria-label="${label}"]`);

  return {
    ...page,
    saved,
    field,
    /** Opens the editor of the row titled `title`. */
    edit: (title: string) =>
      settle(() => {
        const row = [...document.querySelectorAll('div.min-h-16')].find(r =>
          r.textContent?.startsWith(title),
        );

        row!.querySelector('button')!.click();
      }),
    save: () => settle(() => page.button('Save').click()),
  };
}

test('the address of a connection with a saved key changes when the key is given again', async () => {
  const page = await openConnection();
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://new.test/v1');
  assert.equal(page.button('Save').disabled, true, 'the key is still missing');

  await type(page.field('API key')!, 'new-key');
  await page.save();

  assert.equal((await page.saved()).baseURL, 'https://new.test/v1');
  assert.equal(page.field('Base URL'), null);
  await page.unmount();
});

test('a refused address stays in the editor, with the reason beside it', async () => {
  const page = await openConnection();
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'ftp://new.test');
  await type(page.field('API key')!, 'new-key');
  await page.save();

  assert.equal((await page.saved()).baseURL, 'https://old.test/v1');
  assert.equal(page.field('Base URL')?.value, 'ftp://new.test');
  assert.match(
    page.field('Base URL')!.closest('form')!.textContent ?? '',
    /http/,
  );

  await page.unmount();
});
