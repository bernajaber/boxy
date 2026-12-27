/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {afterEach, before, test} from 'node:test';

import type {CredentialUpdate} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AppSettings,
  CatalogModelSummary,
} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement, useEffect, useState} from 'react';

import {load, openHost, render, settle, type, until} from './page.ts';

let ModelsTab: ComponentType<Record<string, unknown>>;

// Pages still mounted when a test ends, even one that failed, are unmounted before the next starts.
const mounted = new Set<() => Promise<void>>();

afterEach(async () => {
  // Each unmount takes itself out of the set, which iteration allows.
  for (const unmount of mounted) await unmount();
});

before(async () => {
  ({ModelsTab} = await load<{ModelsTab: typeof ModelsTab}>(
    'features/settings/models-tab.tsx',
  ));
});

/** A save the host holds until the test answers it, as a slow host would. */
interface HeldSave {
  id: string;
  update: CredentialUpdate;
  succeed: () => Promise<void>;
  refuse: (message: string) => Promise<void>;
}

/** A model discovery the host holds until the test answers it. */
interface HeldDiscovery {
  id: string;
  answer: (models: string[]) => Promise<void>;
  refuse: (message: string) => Promise<void>;
}

/**
 * Settings › Models on the page of a connection, saving to a real host the way the app does: each save's answer
 * becomes the settings the tab is given. With `holdSaves`, saves wait for the test; Bifrost's model discovery
 * always waits for the test, as it would reach the network.
 */
async function openConnection({
  holdSaves = false,
  bifrost = false,
  bifrostKey = true,
}: {holdSaves?: boolean; bifrost?: boolean; bifrostKey?: boolean} = {}) {
  const {call} = await openHost();
  const added = (await call('addCredential', {
    name: 'Proxy',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: 'https://old.test/v1',
    apiKey: 'old-key',
  })) as AppSettings;
  const proxyId = added.credentials[0]!.id;

  await call('addCredential', {
    name: 'Gateway',
    providerId: 'bifrost',
    adapter: 'openai-compatible',
    baseURL: 'https://gw-old.test',
    apiKey: 'old-vk',
  });

  const settings = async () => (await call('getSettings')) as AppSettings;
  const credentials = (await settings()).credentials;
  const gatewayId = credentials.find(c => c.providerId === 'bifrost')!.id;
  const saved = async (id = bifrost ? gatewayId : proxyId) =>
    (await settings()).credentials.find(c => c.id === id)!;

  const held: HeldSave[] = [];
  const discoveries: HeldDiscovery[] = [];
  const real = window.n8nWerk as unknown as Record<string, unknown>;

  Object.assign(window, {
    n8nWerk: new Proxy(real, {
      get: (api, name: string) =>
        name === 'discoverCredentialModels'
          ? (id: string) =>
              new Promise<CatalogModelSummary[]>((resolve, reject) =>
                discoveries.push({
                  refuse: message => settle(() => reject(new Error(message))),
                  id,
                  answer: models =>
                    settle(() =>
                      resolve(
                        models.map(m => ({
                          id: m,
                          name: m,
                          contextWindow: 128_000,
                          reasoning: null,
                          releaseDate: '2026-01-01',
                        })),
                      ),
                    ),
                }),
              )
          : api[name],
    }),
  });

  const save = (id: string, update: CredentialUpdate) =>
    holdSaves
      ? new Promise<AppSettings>((resolve, reject) =>
          held.push({
            id,
            update,
            succeed: () =>
              settle(async () =>
                resolve(
                  (await call('updateCredential', id, update)) as AppSettings,
                ),
              ),
            refuse: message => settle(() => reject(new Error(message))),
          }),
        )
      : (call('updateCredential', id, update) as Promise<AppSettings>);

  let show: (id: string) => void = () => {};
  let replace: (next: AppSettings) => void = () => {};
  let latest: AppSettings | undefined;

  /** The settings page's part: it keeps the settings and the open page, as main-page and settings-page do. */
  function Settings({initial}: {initial: AppSettings}) {
    const [current, setCurrent] = useState(initial);
    const [open, setOpen] = useState<string | null>(
      bifrost ? gatewayId : proxyId,
    );
    // Hands the test the page's controls once rendered, not while rendering.
    useEffect(() => {
      show = setOpen;
      replace = setCurrent;
      latest = current;
    }, [current]);

    return createElement(ModelsTab, {
      settings: current,
      blurb: '',
      open,
      onOpen: setOpen,
      onModels: {},
      onCredentials: {
        update: async (id: string, update: CredentialUpdate) =>
          void setCurrent(await save(id, update)),
      },
      onSave: async () => {},
    });
  }

  // The host keeps a key for every Bifrost gateway, but the page also takes settings from other hosts and older
  // data; a gateway with no key is given to it as such settings would.
  const keyless = (all: AppSettings): AppSettings => ({
    ...all,
    credentials: all.credentials.map(c =>
      c.id === gatewayId ? {...c, hasKey: false} : c,
    ),
  });

  const page = await render(
    createElement(Settings, {
      initial: bifrostKey ? await settings() : keyless(await settings()),
    }),
  );

  const field = (label: string) =>
    page.find<HTMLInputElement>(`input[aria-label="${label}"]`);

  const row = (title: string) =>
    [...document.querySelectorAll('div.min-h-16')].find(r =>
      r.textContent?.startsWith(title),
    );

  let gone = false;
  const unmount = async () => {
    if (gone) return;
    gone = true;
    mounted.delete(unmount);
    await page.unmount();
  };

  mounted.add(unmount);

  return {
    ...page,
    unmount,
    saved,
    field,
    held,
    discoveries,
    proxyId,
    gatewayId,
    show: (id: string) => settle(() => show(id)),
    /** Changes the connection outside this page (another window, the agent), as the host's settings push would. */
    changeOutside: async (id: string, update: CredentialUpdate) => {
      const next = (await call('updateCredential', id, update)) as AppSettings;
      await settle(() => replace(next));
    },
    /** Settings in which the gateway has lost its key, as another host's push could bring. */
    dropGatewayKey: () => settle(() => replace(keyless(latest!))),
    /** Settings in which the gateway has its key again. */
    restoreGatewayKey: () =>
      settle(() =>
        replace({
          ...latest!,
          credentials: latest!.credentials.map(c =>
            c.id === gatewayId ? {...c, hasKey: true} : c,
          ),
        }),
      ),
    refreshing: () => {
      const button = page.button('Refresh model catalog');

      return {
        disabled: button.disabled,
        spinning: button.querySelector('.animate-spin') !== null,
      };
    },
    alert: () => page.find('[role="alert"]')?.textContent ?? null,
    /** Opens the editor of the row titled `title`. */
    edit: (title: string) =>
      settle(() => {
        row(title)!.querySelector('button')!.click();
      }),
    save: () => settle(() => page.button('Save').click()),
    cancel: () => settle(() => page.button('Cancel').click()),
    escape: () =>
      settle(() => {
        page
          .find('form')!
          .dispatchEvent(
            new window.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}),
          );
      }),
  };
}

type Page = Awaited<ReturnType<typeof openConnection>>;

/** Saves address A, cancels while the host still holds it, and starts typing address B. */
async function abandonAForB(page: Page) {
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://a.test/v1');
  await type(page.field('API key')!, 'key-a');
  await page.save();
  assert.equal(page.held.length, 1, 'A is with the host');
  await page.cancel();
  assert.equal(page.field('Base URL'), null);

  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://b.test/v1');
  await type(page.field('API key')!, 'key-b');
}

test('the address of a connection with a saved key changes when the key is given again', async () => {
  const page = await openConnection();
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://new.test/v1');
  assert.equal(page.button('Save').disabled, true, 'the key is still missing');

  await type(page.field('API key')!, 'new-key');
  await page.save();

  await until(
    async () => (await page.saved()).baseURL === 'https://new.test/v1',
  );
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

test('an earlier save that succeeds late leaves the address being typed open and as typed', async () => {
  const page = await openConnection({holdSaves: true});
  await abandonAForB(page);

  await page.held[0]!.succeed();

  assert.equal((await page.saved()).baseURL, 'https://a.test/v1');
  assert.match(
    page.text(),
    /https:\/\/a\.test\/v1/,
    'the row shows what was saved',
  );
  assert.equal(page.field('Base URL')?.value, 'https://b.test/v1');
  assert.equal(page.field('API key')?.value, 'key-b');
  assert.equal(page.alert(), null);
  assert.equal(page.button('Save').disabled, false);
  await page.unmount();
});

test('an earlier save refused late shows nothing in the address being typed', async () => {
  const page = await openConnection({holdSaves: true});
  await abandonAForB(page);

  await page.held[0]!.refuse('A is unreachable');

  assert.equal(page.field('Base URL')?.value, 'https://b.test/v1');
  assert.equal(page.field('API key')?.value, 'key-b');
  assert.equal(page.alert(), null);
  await page.unmount();
});

test('the address being typed still shows why its own save was refused, and saves once', async () => {
  const page = await openConnection({holdSaves: true});
  await abandonAForB(page);
  await page.held[0]!.refuse('A is unreachable');

  await page.save();
  await page.save();
  assert.equal(
    page.held.length,
    2,
    'a second Save while B is with the host sends nothing',
  );

  await page.held[1]!.refuse('B is unreachable');
  assert.equal(page.alert(), 'B is unreachable');
  assert.equal(page.field('Base URL')?.value, 'https://b.test/v1');

  await page.save();
  await page.held[2]!.succeed();
  assert.equal(page.field('Base URL'), null, 'B saved closes the editor');
  assert.equal((await page.saved()).baseURL, 'https://b.test/v1');
  await page.unmount();
});

test('Escape while a save is with the host closes the editor, and its late answer leaves it closed', async () => {
  const page = await openConnection({holdSaves: true});
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://a.test/v1');
  await type(page.field('API key')!, 'key-a');
  await page.save();
  await page.escape();
  assert.equal(page.field('Base URL'), null);

  await page.held[0]!.refuse('A is unreachable');
  assert.equal(page.field('Base URL'), null);
  assert.equal(page.alert(), null);

  await page.edit('Base URL');
  assert.equal(page.field('Base URL')?.value, 'https://old.test/v1');
  assert.equal(page.alert(), null);
  await page.unmount();
});

test('a save answered after its page has gone changes nothing on the page shown next', async () => {
  const page = await openConnection({holdSaves: true});
  await page.edit('Base URL');
  await type(page.field('Base URL')!, 'https://a.test/v1');
  await type(page.field('API key')!, 'key-a');
  await page.save();

  await page.show(page.gatewayId);
  assert.equal(page.field('Base URL'), null);
  assert.equal(
    page.field('Gateway URL'),
    null,
    'another connection starts with no editor open',
  );

  await page.edit('Gateway URL');
  assert.equal(page.field('Gateway URL')?.value, 'https://gw-old.test');
  await page.held[0]!.refuse('A is unreachable');
  assert.equal(page.alert(), null);
  assert.equal(page.field('Gateway URL')?.value, 'https://gw-old.test');
  await page.unmount();
});

test('a Bifrost gateway asks for its models again when its address changes', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);
  assert.match(page.text(), /old-model/);

  await page.edit('Gateway URL');
  await type(page.field('Gateway URL')!, 'https://gw-new.test');
  await type(page.field('Virtual key')!, 'new-vk');
  await page.save();

  await until(() => page.discoveries.length === 2);
  assert.doesNotMatch(page.text(), /old-model/, 'the old address’s models go');
  assert.match(page.text(), /Discovering models/);
  await page.discoveries[1]!.answer(['new-model']);
  assert.match(page.text(), /new-model/);
  assert.doesNotMatch(page.text(), /old-model/);
  await page.unmount();
});

test('a Bifrost gateway asks for its models once a key is added', async () => {
  const page = await openConnection({bifrost: true, bifrostKey: false});
  await settle();
  assert.equal(page.discoveries.length, 0, 'no key, nothing to ask');
  assert.doesNotMatch(page.text(), /Discovering models/);

  await page.edit('Virtual key');
  await type(page.field('Virtual key')!, 'first-vk');
  await page.save();

  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['keyed-model']);
  assert.match(page.text(), /keyed-model/);
  await page.unmount();
});

test('a Bifrost gateway whose key is removed shows no old models and is not left discovering', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);
  assert.match(page.text(), /old-model/);

  // A refresh is on its way when the key goes.
  await settle(() => page.button('Refresh model catalog').click());
  assert.equal(page.discoveries.length, 2);
  await page.dropGatewayKey();

  assert.doesNotMatch(page.text(), /old-model/);
  assert.doesNotMatch(page.text(), /Discovering models/);
  await page.discoveries[1]!.answer(['late-model']);
  assert.doesNotMatch(
    page.text(),
    /late-model/,
    'the refresh asked for the old key',
  );
  assert.equal(page.discoveries.length, 2, 'nothing asked without a key');
  await page.unmount();
});

test('a Bifrost gateway whose first discovery is cut short by a removed key is not left discovering', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  assert.match(page.text(), /Discovering models/);

  await page.dropGatewayKey();
  assert.doesNotMatch(page.text(), /Discovering models/);

  await page.discoveries[0]!.answer(['old-model']);
  assert.doesNotMatch(page.text(), /old-model/);
  assert.doesNotMatch(page.text(), /Discovering models/);
  await page.unmount();
});

test('an answer for the old address that comes after the new one does not replace it', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);

  await page.changeOutside(page.gatewayId, {
    baseURL: 'https://gw-new.test',
    apiKey: 'new-vk',
  });
  await until(() => page.discoveries.length === 2);
  await page.discoveries[1]!.answer(['new-model']);
  await page.discoveries[0]!.answer(['old-model']);

  assert.match(page.text(), /new-model/);
  assert.doesNotMatch(page.text(), /old-model/);
  await page.unmount();
});

test('a refresh for the old address that comes after the new one does not replace it', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);

  await settle(() => page.button('Refresh model catalog').click());
  assert.equal(page.discoveries.length, 2);
  await page.changeOutside(page.gatewayId, {
    baseURL: 'https://gw-new.test',
    apiKey: 'new-vk',
  });
  await until(() => page.discoveries.length === 3);
  await page.discoveries[2]!.answer(['new-model']);
  await page.discoveries[1]!.answer(['refreshed-old-model']);

  assert.match(page.text(), /new-model/);
  assert.doesNotMatch(page.text(), /old-model/);
  await page.unmount();
});

test('a new gateway address is saved with the key given again', async () => {
  const page = await openConnection({bifrost: true, holdSaves: true});
  await page.edit('Gateway URL');
  await type(page.field('Gateway URL')!, 'https://gw-new.test');
  await type(page.field('Virtual key')!, 'typed-vk');
  await page.save();

  assert.deepEqual(
    page.held.map(h => h.update),
    [{baseURL: 'https://gw-new.test', apiKey: 'typed-vk'}],
  );
  await page.unmount();
});

test('a key typed for a new gateway address is not sent once the gateway has lost its key', async () => {
  const page = await openConnection({bifrost: true, holdSaves: true});
  await page.edit('Gateway URL');
  await type(page.field('Gateway URL')!, 'https://gw-new.test');
  await type(page.field('Virtual key')!, 'typed-vk');

  await page.dropGatewayKey();
  assert.equal(page.field('Virtual key'), null, 'no key is asked for');
  assert.equal(page.field('Gateway URL')?.value, 'https://gw-new.test');

  await page.save();
  assert.deepEqual(
    page.held.map(h => h.update),
    [{baseURL: 'https://gw-new.test'}],
  );
  await page.unmount();
});

test('a key typed before its field was hidden does not come back with the field', async () => {
  const page = await openConnection({bifrost: true, holdSaves: true});
  await page.edit('Gateway URL');
  await type(page.field('Gateway URL')!, 'https://gw-new.test');
  await type(page.field('Virtual key')!, 'typed-vk');

  await page.dropGatewayKey();
  await page.restoreGatewayKey();

  assert.equal(page.field('Virtual key')?.value, '');
  assert.equal(
    page.button('Save').disabled,
    true,
    'the key is asked for again',
  );
  await page.save();
  assert.equal(page.held.length, 0);
  await page.unmount();
});

test('a refresh finishes, and the refresh button comes back, when its answer comes', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);

  await settle(() => page.button('Refresh model catalog').click());
  assert.deepEqual(page.refreshing(), {disabled: true, spinning: true});
  await page.discoveries[1]!.answer(['refreshed-model']);

  assert.deepEqual(page.refreshing(), {disabled: false, spinning: false});
  assert.match(page.text(), /refreshed-model/);
  await page.unmount();
});

test('a refresh on its way when the key goes stops at once, and its late answer changes nothing', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);
  await settle(() => page.button('Refresh model catalog').click());

  await page.dropGatewayKey();
  assert.deepEqual(page.refreshing(), {disabled: false, spinning: false});

  await page.discoveries[1]!.answer(['late-model']);
  assert.doesNotMatch(page.text(), /late-model|old-model/);
  assert.deepEqual(page.refreshing(), {disabled: false, spinning: false});
  await page.unmount();
});

test('a refresh on its way when the address changes stops waiting, and its late failure changes nothing', async () => {
  const page = await openConnection({bifrost: true});
  await until(() => page.discoveries.length === 1);
  await page.discoveries[0]!.answer(['old-model']);
  await settle(() => page.button('Refresh model catalog').click());

  await page.changeOutside(page.gatewayId, {
    baseURL: 'https://gw-new.test',
    apiKey: 'new-vk',
  });
  await until(() => page.discoveries.length === 3);
  await page.discoveries[2]!.answer(['new-model']);
  assert.deepEqual(
    page.refreshing(),
    {disabled: false, spinning: false},
    'the new address’s models are in while the old refresh is still out',
  );

  await page.discoveries[1]!.refuse('old gateway failed');
  assert.doesNotMatch(page.text(), /old gateway failed/);
  assert.match(page.text(), /new-model/);
  assert.deepEqual(page.refreshing(), {disabled: false, spinning: false});

  await settle(() => page.button('Refresh model catalog').click());
  assert.equal(page.discoveries.length, 4, 'a new refresh can start');
  await page.unmount();
});
