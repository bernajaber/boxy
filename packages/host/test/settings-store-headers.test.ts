import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import {carriesApiKey} from '@n8n-werk/protocol';

import {AppContext} from '../src/app-context.ts';
import {settingsHandlers} from '../src/handlers/settings-handlers.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'werk-headers-'));
const env = testEnv(dir);
const catalog = snapshotCatalog();
const providers = listProviders(catalog);
const opened: SettingsStore[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(s => s.flush()));
});

async function openStore(): Promise<SettingsStore> {
  const s = await SettingsStore.open(env);
  opened.push(s);

  return s;
}

test('custom headers are encrypted in auth.json, never in settings.json, and wired through connection/probe/discovery', async () => {
  const store = await openStore();
  const id = store.addCredential(
    {
      name: 'LiteLLM Proxy',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://litellm.example.com/v1',
      apiKey: 'sk-litellm-123456',
      headers: {
        'CF-Access-Client-Id': 'cf-client-id-1234',
        'CF-Access-Client-Secret': 'cf-super-secret-token',
        'X-Env': 'prod',
      },
    },
    providers,
  );

  await store.flush();

  const settingsJson = readFileSync(path.join(dir, 'settings.json'), 'utf8');
  const authJson = readFileSync(path.join(dir, 'auth.json'), 'utf8');

  assert.equal(settingsJson.includes('cf-super-secret-token'), false);
  assert.equal(settingsJson.includes('CF-Access-Client-Secret'), false);
  assert.equal(authJson.includes('cf-super-secret-token'), false);
  assert.ok(authJson.includes('credentialHeaders'));

  const pub = store.toPublic(catalog);
  const summary = pub.credentials.find(c => c.id === id);
  assert.deepEqual(summary?.headerNames, [
    'CF-Access-Client-Id',
    'CF-Access-Client-Secret',
    'X-Env',
  ]);

  assert.equal('headers' in (summary ?? {}), false);
  assert.equal(JSON.stringify(pub).includes('cf-super-secret-token'), false);

  const expectedHeaders = {
    'CF-Access-Client-Id': 'cf-client-id-1234',
    'CF-Access-Client-Secret': 'cf-super-secret-token',
    'X-Env': 'prod',
  };

  const target = store.credentialDiscoveryTarget(id);
  assert.deepEqual(target?.headers, expectedHeaders);

  // Add a custom model bound to this credential and verify connection() & credentialProbe() carry headers.
  store.addModels(
    [
      {
        kind: 'custom',
        name: 'Proxy Claude',
        modelId: 'claude-sonnet-4-5',
        reasoning: 'toggle',
        contextWindow: 200_000,
        credentialId: id,
      },
    ],
    catalog,
  );

  const modelId = store.models.find(m => m.credentialId === id)!.id;
  const conn = store.connection(modelId);
  assert.deepEqual(conn?.keys.headers, expectedHeaders);

  const probe = store.credentialProbe(id, catalog);
  assert.deepEqual(probe?.keys.headers, expectedHeaders);

  // secretValues() includes long header values (>= 8 chars) and skips short flags like "prod".
  const secrets = [...store.secretValues()];
  assert.ok(secrets.includes('cf-super-secret-token'));
  assert.ok(secrets.includes('cf-client-id-1234'));
  assert.equal(secrets.includes('prod'), false);

  // Updating headers changes fingerprint and updates stored headers; {} clears them.
  const fpBefore = target!.fingerprint;
  store.updateCredential(id, {headers: {'X-Team': 'platform-team'}});
  const fpAfter = store.credentialDiscoveryTarget(id)!.fingerprint;
  assert.notEqual(fpAfter, fpBefore);
  assert.deepEqual(store.credentialDiscoveryTarget(id)?.headers, {
    'X-Team': 'platform-team',
  });

  store.updateCredential(id, {headers: {}});
  assert.equal(store.credentialDiscoveryTarget(id)?.headers, undefined);
  assert.equal(
    store.toPublic(catalog).credentials.find(c => c.id === id)?.headerNames,
    undefined,
  );

  // Re-add headers then remove credential: auth.json entry is cleaned up.
  store.updateCredential(id, {headers: {'X-Temp': 'temp-value-1234'}});
  store.removeCredential(id);
  await store.flush();
  const authAfterRemove = JSON.parse(
    readFileSync(path.join(dir, 'auth.json'), 'utf8'),
  ) as {credentialHeaders?: Record<string, string>};

  assert.equal(authAfterRemove.credentialHeaders?.[id], undefined);
});

test('changing endpoint URL requires re-entering or clearing saved custom headers', async () => {
  const store = await openStore();
  const id = store.addCredential(
    {
      name: 'Keyless Proxy',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://proxy-a.internal/v1',
      headers: {'X-API-Key': 'secret-header-token'},
    },
    providers,
  );

  assert.throws(
    () =>
      store.updateCredential(id, {
        baseURL: 'https://proxy-b.internal/v1',
      }),
    /Re-enter or clear custom headers/,
  );

  // Explicitly clearing headers allows the endpoint change.
  store.updateCredential(id, {
    baseURL: 'https://proxy-b.internal/v1',
    headers: {},
  });

  assert.equal(store.credentialDiscoveryTarget(id)?.headers, undefined);

  // Re-adding headers and providing them explicitly also allows the endpoint change.
  store.updateCredential(id, {headers: {'X-API-Key': 'token-b'}});
  store.updateCredential(id, {
    baseURL: 'https://proxy-c.internal/v1',
    headers: {'X-API-Key': 'token-c'},
  });

  assert.deepEqual(store.credentialDiscoveryTarget(id)?.headers, {
    'X-API-Key': 'token-c',
  });
});

test('changing custom headers on a Bifrost credential clears cached gatewayModelIds', async () => {
  const store = await openStore();
  store.setCatalog(catalog);

  const id = store.addCredential(
    {
      name: 'Bifrost',
      providerId: 'bifrost',
      adapter: 'openai-compatible',
      baseURL: 'https://bifrost.internal',
      apiKey: 'sk-bf-1',
      headers: {'x-bf-vk': 'tenant-a'},
    },
    providers,
  );

  const fingerprint = store.credentialDiscoveryTarget(id)?.fingerprint;
  const sample = catalog.openai?.models[0];
  assert.ok(fingerprint && sample);

  const route = {...sample, id: 'openai/tenant-a-model'};
  store.setCredentialCheck(id, {ok: true, fingerprint, models: [route]});

  assert.equal(
    store.toPublic(catalog).models.some(m => m.modelId === route.id),
    true,
  );

  store.updateCredential(id, {headers: {'x-bf-vk': 'tenant-b'}});

  assert.equal(
    store.toPublic(catalog).models.some(m => m.modelId === route.id),
    false,
  );
});

test('carriesApiKey rejects custom headers in agent proposals', () => {
  assert.equal(
    carriesApiKey({
      type: 'settings.addCredential',
      credential: {
        name: 'Proxy',
        providerId: 'custom',
        headers: {'X-Token': 'secret'},
      },
    }),
    true,
  );

  assert.equal(
    carriesApiKey({
      type: 'settings.updateCredential',
      credentialId: 'cred-1',
      update: {headers: {'X-Token': 'secret'}},
    }),
    true,
  );

  assert.equal(
    carriesApiKey({
      type: 'settings.updateCredential',
      credentialId: 'cred-1',
      update: {headers: {}},
    }),
    false,
  );
});

test('getSettings and settingsChanged omit header values while getCredentialHeaders reads only the requested credential', async () => {
  const store = await openStore();
  store.setCatalog(catalog);

  const events: Array<{
    event: string;
    payload: ReturnType<SettingsStore['toPublic']>;
  }> = [];

  const fakeCtx = {
    settings: store,
    catalog,
    events: {
      push(event: string, payload: ReturnType<SettingsStore['toPublic']>) {
        events.push({event, payload});
      },
    },
  };

  const handler = settingsHandlers({
    settings: store,
    catalog,
    threads: {invalidateAll() {}},
    async syncFromDisk() {},
    broadcastSettings() {
      AppContext.prototype.broadcastSettings.call(fakeCtx as never);
    },
    broadcastSession() {},
    telemetry: {track() {}},
  } as unknown as AppContext);

  const afterAdd = await handler.addCredential({
    name: 'Scoped Header Proxy',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: 'https://proxy.example.com/v1',
    headers: {'X-Secret-Header': 'super-secret-header-value'},
  });

  await handler.addCredential({
    name: 'Second Header Proxy',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: 'https://proxy2.example.com/v1',
    headers: {'X-Other-Header': 'other-secret-header-value'},
  });

  const cred = afterAdd.credentials.find(c => c.name === 'Scoped Header Proxy');
  assert.ok(cred);
  assert.deepEqual(cred.headerNames, ['X-Secret-Header']);
  assert.equal(
    JSON.stringify(afterAdd).includes('super-secret-header-value'),
    false,
  );

  const fetched = await handler.getSettings();
  assert.equal(
    JSON.stringify(fetched).includes('super-secret-header-value'),
    false,
  );

  assert.equal(
    JSON.stringify(fetched).includes('other-secret-header-value'),
    false,
  );

  const lastEvent = events.at(-1);
  assert.ok(lastEvent, 'Expected settingsChanged event to be emitted');
  assert.equal(lastEvent.event, 'settingsChanged');
  const eventCred = lastEvent.payload.credentials.find(c => c.id === cred.id);
  assert.deepEqual(eventCred?.headerNames, ['X-Secret-Header']);
  assert.equal('headers' in (eventCred ?? {}), false);
  assert.equal(
    JSON.stringify(lastEvent.payload).includes('super-secret-header-value'),
    false,
  );

  assert.equal(
    JSON.stringify(lastEvent.payload).includes('other-secret-header-value'),
    false,
  );

  assert.deepEqual(await handler.getCredentialHeaders(cred.id), {
    'X-Secret-Header': 'super-secret-header-value',
  });

  assert.throws(
    () => handler.getCredentialHeaders('missing-cred'),
    /Credential not found/,
  );
});
