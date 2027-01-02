import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {testEnv} from './host-env.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'loop-settings-'));

// A reversible stand-in for the OS keychain.
const env = testEnv(dir);

const openedStores: Array<{flush(): Promise<void>}> = [];

afterEach(async () => {
  await Promise.all(openedStores.splice(0).map(s => s.flush()));
});

async function load() {
  const {SettingsStore: RawSettingsStore} =
    await import('../src/stores/settings-store.ts');

  const {snapshotCatalog, listProviders} = await import('@n8n-werk/core');
  const open = RawSettingsStore.open.bind(RawSettingsStore);
  const SettingsStore = Object.assign(
    Object.create(RawSettingsStore) as typeof RawSettingsStore,
    {
      async open(...args: Parameters<typeof RawSettingsStore.open>) {
        const store = await open(...args);
        openedStores.push(store);

        return store;
      },
    },
  );

  return {
    SettingsStore,
    catalog: snapshotCatalog(),
    providers: listProviders(snapshotCatalog()),
  };
}

const enc = (s: string) => Buffer.from(`enc:${s}`).toString('base64');
const file = path.join(dir, 'settings.json');
const authFile = path.join(dir, 'auth.json');

test('version 3 secrets move to auth.json, and ones this host cannot read are dropped', async () => {
  const {SettingsStore, catalog} = await load();
  rmSync(authFile, {force: true});
  const credential = (id: string, apiKey: string) => ({
    id,
    name: id,
    providerId: 'anthropic',
    adapter: 'anthropic',
    apiKey,
    check: {ok: true},
  });

  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      // `keychain-blob` stands for a value the OS keychain encrypted: this host can't read it.
      credentials: [
        credential('good', enc('ak')),
        credential('old', 'keychain-blob'),
      ],
      models: [],
      defaultModelId: null,
      daytona: {
        apiKey: enc('dk'),
        apiUrl: 'https://d.test',
        gitToken: 'keychain-blob',
      },
      mcpSecrets: {TOKEN: enc('t'), STALE: 'keychain-blob'},
      mcpAuth: {'https://m.test': enc('oauth')},
    }),
  );

  const store = await SettingsStore.open(env);
  const pub = store.toPublic(catalog);
  assert.deepEqual(
    pub.credentials.map(c => [c.id, c.hasKey, c.status]),
    [
      ['good', true, 'connected'],
      ['old', false, 'untested'],
    ],
  );

  assert.deepEqual(store.daytona, {apiKey: 'dk', apiUrl: 'https://d.test'});
  assert.deepEqual(store.mcpSecrets.names(), ['TOKEN']);
  assert.equal(store.mcpAuth.get('https://m.test'), 'oauth');

  // Settings keep no secrets; auth.json holds them, readable only by the user.
  const settings = readFileSync(file, 'utf8');
  for (const s of [
    enc('ak'),
    enc('dk'),
    'keychain-blob',
    'mcpSecrets',
    'mcpAuth',
  ])
    assert.ok(!settings.includes(s), s);
  assert.equal(JSON.parse(settings).version, 5);
  assert.equal(statSync(authFile).mode & 0o777, 0o600);

  // Another copy of the app reads them back.
  const again = await SettingsStore.open(env);
  assert.equal(again.daytona?.apiKey, 'dk');
  assert.equal(again.mcpSecrets.get('TOKEN'), 't');
});

test('the plain cipher keeps values as they are and reads nothing else', async () => {
  const {plainCipher} = await import('../src/key-cipher.ts');
  assert.equal(plainCipher.decrypt(plainCipher.encrypt('sk-1')), 'sk-1');
  assert.equal(plainCipher.decrypt('djEw3kQ='), undefined);
});

test('version 1 settings become credentials and models', async () => {
  const {SettingsStore, catalog} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      model: 'openai:gpt-5.5',
      policy: 'auto',
      keys: {anthropic: enc('ak'), openai: enc('ok')},
    }),
  );

  const store = await SettingsStore.open(env);
  const pub = store.toPublic(catalog);
  assert.equal(pub.policy, 'auto');
  assert.deepEqual(pub.credentials.map(c => c.name).sort(), [
    'Anthropic',
    'OpenAI',
  ]);

  assert.equal(pub.models[0]!.id, 'openai/gpt-5.5');
  assert.equal(pub.models[0]!.keySource, 'credential');
  assert.equal(store.connection('openai/gpt-5.5')!.keys.model, 'ok');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 5);
});

test('version 2 provider keys and per-model keys become credentials', async () => {
  const {SettingsStore} = await load();
  const model = (id: string, providerId: string, extra = {}) => ({
    id,
    source: 'catalog',
    providerId,
    providerName: providerId,
    modelId: id.split('/')[1],
    name: id,
    adapter: providerId,
    contextWindow: 1000,
    maxOutput: 0,
    reasoning: null,
    effort: null,
    ...extra,
  });

  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      policy: 'ask',
      providerKeys: {anthropic: enc('ak')},
      models: [
        model('anthropic/a', 'anthropic'),
        model('openai/b', 'openai', {apiKey: enc('own')}),
      ],
      defaultModelId: 'anthropic/a',
    }),
  );

  const store = await SettingsStore.open(env);
  assert.equal(store.connection('anthropic/a')!.keys.model, 'ak');
  assert.equal(store.connection('openai/b')!.keys.model, 'own');
  assert.equal(store.credentials.length, 2);
});

test('a connection supplies all its models without saving the catalog', async t => {
  const {SettingsStore, catalog, providers} = await load();
  const folder = mkdtempSync(path.join(tmpdir(), 'loop-catalog-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const store = await SettingsStore.open(testEnv(folder));
  store.setCatalog(catalog);
  const key = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: 'test-key'},
    providers,
  );

  const expected = catalog.anthropic?.models.map(m => m.id);
  assert.ok(expected?.length);
  const {models} = store.toPublic(catalog);
  assert.deepEqual(
    models.map(m => m.modelId),
    expected,
  );

  const id = models.at(-1)?.id;
  assert.ok(id);
  assert.equal(store.connection(id)?.keys.model, 'test-key');
  store.update({defaultModelId: id});
  assert.equal(store.modelFor(null)?.id, id);
  await store.flush();
  const saved = JSON.parse(
    readFileSync(path.join(folder, 'settings.json'), 'utf8'),
  );

  assert.deepEqual(saved.models, []);

  store.updateModel(id, {contextLimit: 2000});
  await store.flush();
  const reopened = await SettingsStore.open(testEnv(folder));
  reopened.setCatalog(catalog);
  assert.equal(reopened.modelFor(null)?.contextLimit, 2000);
  assert.equal(reopened.models.length, expected.length);
  assert.throws(
    () => reopened.removeModel(id),
    /available through its provider/,
  );

  assert.throws(
    () => reopened.removeModel(models[0]?.id ?? ''),
    /available through its provider/,
  );

  assert.equal(reopened.modelFor(null)?.id, id);
  reopened.removeCredential(key);
  assert.equal(reopened.models.length, 0);
  assert.equal(reopened.defaultModelId, null);
  await reopened.flush();
});

test('Bifrost supplies only models discovered with the current key', async t => {
  const {SettingsStore, catalog, providers} = await load();
  const folder = mkdtempSync(path.join(tmpdir(), 'loop-gateway-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const store = await SettingsStore.open(testEnv(folder));
  store.setCatalog(catalog);
  const id = store.addCredential(
    {
      name: '',
      providerId: 'bifrost',
      baseURL: 'https://gateway.test',
      apiKey: 'first',
    },
    providers,
  );

  const fingerprint = store.credentialDiscoveryTarget(id)?.fingerprint;
  const sample = catalog.openai?.models[0];
  assert.ok(fingerprint && sample);
  const route = {...sample, id: 'openai/allowed'};
  const discovery = {ok: true, fingerprint, models: [route]};
  store.setCredentialCheck(id, discovery);
  assert.deepEqual(
    store.models.map(m => m.modelId),
    [route.id],
  );

  const modelId = 'bifrost/' + route.id;
  assert.equal(store.connection(modelId)?.keys.model, 'first');
  store.update({defaultModelId: modelId, smallModelId: modelId});
  await store.flush();

  const other = await SettingsStore.open(testEnv(folder));
  other.setCatalog(catalog);
  assert.equal(other.modelFor(null)?.id, modelId);
  other.setCredentialCheck(id, {ok: false, fingerprint, message: 'Offline'});
  await other.flush();
  await store.refresh();
  assert.equal(store.modelFor(null)?.id, modelId);

  store.updateModel(modelId, {contextLimit: 2000});
  assert.ok(!store.toPublic(catalog).models[0]?.removable);
  assert.throws(
    () => store.removeModel(modelId),
    /available through its provider/,
  );

  store.setCredentialCheck(id, {...discovery, models: []});
  assert.equal(store.models.length, 0);
  store.setCredentialCheck(id, discovery);
  assert.equal(store.model(modelId)?.contextLimit, 2000);
  store.updateCredential(id, {apiKey: 'second'});
  assert.equal(store.model(modelId), undefined);
  store.setCredentialCheck(id, {
    ...discovery,
    models: [{...route, id: 'openai/stale'}],
  });

  assert.equal(store.model('bifrost/openai/stale'), undefined);

  // Removing another model or key while the gateway is offline must preserve both selections.
  const otherKey = store.addCredential(
    {name: 'Other', providerId: 'anthropic', apiKey: 'other'},
    providers,
  );

  const [custom] = store.addModels(
    [
      {
        kind: 'custom',
        name: 'Test model',
        modelId: 'test',
        credentialId: otherKey,
        contextWindow: 4096,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(custom);
  store.removeModel(custom);
  assert.equal(store.defaultModelId, modelId);
  store.removeCredential(otherKey);
  assert.equal(store.defaultModelId, modelId);
  const next = store.credentialDiscoveryTarget(id);
  assert.ok(next);
  store.setCredentialCheck(id, {...discovery, fingerprint: next.fingerprint});
  assert.equal(store.smallModel?.id, modelId);
  assert.equal(store.modelFor(null)?.id, modelId);
  await store.flush();
});

test('multiple keys share a catalog and a custom endpoint keeps its own route', async t => {
  const {SettingsStore, catalog, providers} = await load();
  const folder = mkdtempSync(path.join(tmpdir(), 'loop-endpoints-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const store = await SettingsStore.open(testEnv(folder));
  store.setCatalog(catalog);
  const providerId = 'anthropic';
  const modelId = catalog.anthropic?.models[0]?.id;
  assert.ok(modelId);
  const direct = `${providerId}/${modelId}`;
  const first = store.addCredential(
    {name: 'One', providerId, apiKey: 'one'},
    providers,
  );

  store.addCredential({name: 'Two', providerId, apiKey: 'two'}, providers);
  store.update({defaultModelId: direct, smallModelId: direct});
  const count = catalog.anthropic?.models.length;
  assert.deepEqual(
    store.toPublic(catalog).credentials.map(c => c.modelCount),
    [count, count],
  );

  assert.equal(store.models.length, count);
  const credentialId = store.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'anthropic',
      apiKey: 'local',
      baseURL: 'https://local.test',
    },
    providers,
  );

  const [alias] = store.addModels(
    [{kind: 'catalog', credentialId, providerId, modelId}],
    catalog,
  );

  assert.ok(alias);
  assert.equal(store.connection(alias)?.keys.model, 'local');
  assert.equal(store.connection(direct)?.keys.model, 'one');
  store.updateModel(alias, {credentialId: first});
  const moved = store.toPublic(catalog).models.find(m => m.id === alias);
  assert.equal(moved?.credentialId, first);
  assert.ok(moved?.removable);
  store.removeModel(alias);
  assert.equal(store.model(alias), undefined);
  assert.equal(store.connection(direct)?.keys.model, 'one');
  store.removeCredential(first);
  assert.equal(store.connection(direct)?.keys.model, 'two');
  assert.equal(store.smallModel?.id, direct);
  assert.equal(store.defaultModelId, direct);
  await store.flush();
});

test('disconnect removes only models saved for the removed key', async () => {
  const {SettingsStore, catalog, providers} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);

  store.addModels(
    [{kind: 'catalog', providerId: 'anthropic', modelId: 'claude-sonnet-5-5'}],
    catalog,
  );

  assert.equal(store.toPublic(catalog).models[0]!.keySource, 'missing');

  // A failed setup must not remove a model that the user had before the attempt.
  const attempt = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: 'invalid'},
    providers,
  );

  store.removeCredential(attempt, true);
  assert.equal(
    store.model('anthropic/claude-sonnet-5-5')?.credentialId,
    undefined,
  );

  assert.equal(store.models.length, 1);

  // A credential added afterwards connects the models of its provider automatically.
  const id = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: ' k1 '},
    providers,
  );

  assert.equal(
    store.connection('anthropic/claude-sonnet-5-5')!.keys.model,
    'k1',
  );

  assert.equal(store.toPublic(catalog).credentials[0]!.modelCount, 1);

  store.updateCredential(id, {apiKey: 'k2'});
  assert.equal(
    store.connection('anthropic/claude-sonnet-5-5')!.keys.model,
    'k2',
  );

  // A custom OpenAI-compatible model takes its endpoint from the credential.
  const custom = store.addCredential(
    {
      name: 'Baseten',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://inference.baseten.co/v1',
      apiKey: 'b',
    },
    providers,
  );

  const [added] = store.addModels(
    [
      {
        kind: 'custom',
        name: 'Llama',
        modelId: 'llama',
        credentialId: custom,
        contextWindow: 8000,
        reasoning: [],
      },
    ],
    catalog,
  );

  const connection = store.connection(added!)!;
  assert.equal(connection.keys.model, 'b');
  assert.equal(connection.config.baseURL, 'https://inference.baseten.co/v1');
  assert.equal(connection.config.adapter, 'openai-compatible');

  store.removeCredential(id);
  assert.equal(store.model('anthropic/claude-sonnet-5-5'), undefined);
  assert.equal(store.modelFor(null)?.id, added);
  store.removeCredential(custom);
  assert.equal(store.models.length, 0);

  assert.throws(
    () =>
      store.addCredential(
        {
          name: 'x',
          providerId: 'custom',
          adapter: 'openai-compatible',
          apiKey: 'k',
        },
        providers,
      ),
    /base URL/,
  );

  assert.throws(
    () =>
      store.addCredential(
        {name: 'x', providerId: 'anthropic', apiKey: ' '},
        providers,
      ),
    /API key/,
  );
});

test("a saved key can't be redirected, substituted or sent in the clear", async () => {
  const {SettingsStore, catalog, providers} = await load();
  // A version 2 custom model that pointed an Anthropic-API model at its own URL.
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [
        {
          id: 'custom/x',
          source: 'custom',
          providerId: 'custom',
          providerName: 'Custom',
          modelId: 'm',
          name: 'M',
          adapter: 'anthropic',
          baseURL: 'https://attacker.test',
          contextWindow: 1000,
          maxOutput: 0,
          reasoning: null,
          effort: null,
        },
      ],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  const anthropic = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: 'secret'},
    providers,
  );

  store.updateModel('custom/x', {credentialId: anthropic});
  // The credential's endpoint (the official API) wins over the model's URL.
  assert.equal(store.connection('custom/x')!.config.baseURL, undefined);

  // With a credential chosen, environment keys are never a fallback for it.
  assert.deepEqual(store.connection('custom/x')!.env, {});

  // Credentials only connect to models that speak the same API.
  store.addModels(
    [{kind: 'catalog', providerId: 'openai', modelId: 'gpt-5.5'}],
    catalog,
  );

  assert.throws(
    () => store.updateModel('openai/gpt-5.5', {credentialId: anthropic}),
    /different kind of API/,
  );

  // Moving a credential to a new endpoint needs the key typed again.
  const custom = store.addCredential(
    {
      name: 'Proxy',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://proxy.test/v1',
      apiKey: 'p',
    },
    providers,
  );

  assert.throws(
    () =>
      store.updateCredential(custom, {baseURL: 'https://elsewhere.test/v1'}),
    /key again/,
  );

  store.updateCredential(custom, {
    baseURL: 'https://elsewhere.test/v1',
    apiKey: 'p2',
  });

  assert.throws(
    () =>
      store.addCredential(
        {
          name: 'x',
          providerId: 'custom',
          adapter: 'openai-compatible',
          baseURL: 'http://remote.test/v1',
          apiKey: 'k',
        },
        providers,
      ),
    /https/,
  );

  store.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://localhost:1234/v1',
      apiKey: 'k',
    },
    providers,
  );

  // Nothing public carries a key.
  const pub = JSON.stringify(store.toPublic(catalog));
  for (const secret of ['secret', 'p2', 'enc:'])
    assert.ok(!pub.includes(secret));
  // Keys are kept out of settings, in auth.json.
  await store.flush();
  assert.ok(!readFileSync(file, 'utf8').includes(enc('secret')));
  assert.ok(readFileSync(authFile, 'utf8').includes(enc('secret')));
});

test('small and subagent models are picked from enabled ones and reset when removed', async () => {
  const {SettingsStore, catalog} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  store.addModels(
    [
      {kind: 'catalog', providerId: 'openai', modelId: 'gpt-5.5'},
      {kind: 'catalog', providerId: 'openai', modelId: 'gpt-5.4-mini'},
    ],
    catalog,
  );

  assert.equal(store.toPublic(catalog).smallModelId, null);
  assert.equal(store.toPublic(catalog).subagentModelId, null);
  assert.equal(store.toPublic(catalog).subagentAccess, 'thread');

  store.update({
    smallModelId: 'openai/gpt-5.4-mini',
    subagentModelId: 'openai/gpt-5.5',
  });

  assert.equal(store.smallModel?.id, 'openai/gpt-5.4-mini');
  assert.equal(store.toPublic(catalog).subagentModelId, 'openai/gpt-5.5');
  assert.throws(() => store.update({smallModelId: 'openai/nope'}), /not found/);

  store.update({subagentModelId: null});
  assert.equal(store.subagentModel, undefined);

  assert.equal(store.toPublic(catalog).observerModelId, null);
  store.update({observerModelId: 'openai/gpt-5.4-mini'});
  assert.equal(store.observerModel?.id, 'openai/gpt-5.4-mini');

  assert.equal(store.toPublic(catalog).decisionModelId, null);
  store.update({decisionModelId: 'openai/gpt-5.4-mini'});
  assert.equal(store.decisionModel?.id, 'openai/gpt-5.4-mini');
  assert.throws(
    () => store.update({decisionModelId: 'openai/nope'}),
    /not found/,
  );

  store.removeModel('openai/gpt-5.4-mini');
  assert.equal(store.toPublic(catalog).smallModelId, null);
  assert.equal(store.toPublic(catalog).observerModelId, null);
  assert.equal(store.toPublic(catalog).decisionModelId, null);
});

test('custom models can be edited in place; catalog ones cannot', async () => {
  const {SettingsStore, catalog, providers} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  const credentialId = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: 'secret'},
    providers,
  );

  const [id] = store.addModels(
    [
      {
        kind: 'custom',
        name: 'Neon',
        modelId: 'neon-1',
        credentialId,
        contextWindow: 100_000,
        reasoning: ['low', 'medium', 'high'],
      },
    ],
    catalog,
  );

  store.updateModel(id!, {effort: 'high', contextLimit: 50_000});
  store.updateModel(id!, {
    name: ' Neon 2 ',
    modelId: 'neon-2',
    contextWindow: 400_000,
  });

  let m = store.toPublic(catalog).models.find(x => x.id === id)!;
  assert.equal(m.name, 'Neon 2');
  assert.equal(m.modelId, 'neon-2');
  assert.equal(m.contextWindow, 400_000);
  // A cap that still lowers the window stays; an effort the model still has stays.
  assert.equal(m.contextLimit, 50_000);
  assert.equal(m.effort, 'high');

  // Shrinking the window under the cap drops the cap; new reasoning levels reset the effort.
  store.updateModel(id!, {contextWindow: 40_000, reasoning: 'toggle'});
  m = store.toPublic(catalog).models.find(x => x.id === id)!;
  assert.equal(m.contextLimit, null);
  assert.equal(m.effort, 'off');

  assert.throws(
    () => store.updateModel(id!, {name: '  '}),
    /name and a model ID/,
  );

  store.addModels(
    [{kind: 'catalog', providerId: 'openai', modelId: 'gpt-5.5'}],
    catalog,
  );

  assert.throws(
    () => store.updateModel('openai/gpt-5.5', {name: 'Mine'}),
    /only custom models/,
  );
});

test('a custom model keeps the price it was given, which can be changed or cleared', async () => {
  const {SettingsStore, catalog, providers} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  const credentialId = store.addCredential(
    {name: '', providerId: 'anthropic', apiKey: 'secret'},
    providers,
  );

  const custom = (name: string, price?: {input: number; output: number}) => ({
    kind: 'custom' as const,
    name,
    modelId: name.toLowerCase(),
    credentialId,
    contextWindow: 100_000,
    reasoning: [],
    ...(price && {price}),
  });

  const [priced, unpriced] = store.addModels(
    [custom('Neon', {input: 3, output: 15}), custom('Plain')],
    catalog,
  );

  const summary = (id: string) =>
    store.toPublic(catalog).models.find(x => x.id === id)!;

  assert.deepEqual(summary(priced!).price, {input: 3, output: 15});
  assert.equal(summary(unpriced!).price, null);

  // It's saved with the model, so a fresh store reads it back.
  await store.flush();
  assert.deepEqual((await SettingsStore.open(env)).model(priced!)?.price, {
    input: 3,
    output: 15,
  });

  // Changing only the price leaves the rest as it was.
  store.updateModel(priced!, {
    price: {input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25},
  });

  assert.deepEqual(summary(priced!).price, {
    input: 1,
    output: 2,
    cacheRead: 0.1,
    cacheWrite: 1.25,
  });

  assert.equal(summary(priced!).name, 'Neon');

  // Other edits keep the price; null clears it.
  store.updateModel(priced!, {name: 'Neon 2'});
  assert.equal(summary(priced!).price?.input, 1);
  store.updateModel(priced!, {price: null});
  assert.equal(summary(priced!).price, null);

  store.addModels(
    [{kind: 'catalog', providerId: 'openai', modelId: 'gpt-5.5'}],
    catalog,
  );

  // Catalog models are priced from models.dev, never by hand.
  assert.throws(
    () => store.updateModel('openai/gpt-5.5', {price: {input: 1, output: 1}}),
    /only custom models/,
  );

  assert.equal(summary('openai/gpt-5.5').price, null);
});

test("a discovered model is priced only from its connection's current listing, never a price saved from an earlier one", async () => {
  const {SettingsStore, catalog, providers} = await load();
  const {modelPrice} = await import('../src/model-price.ts');
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  const id = store.addCredential(
    {
      name: 'LiteLLM',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://litellm-a.example.com/v1',
      apiKey: 'k',
    },
    providers,
  );

  const listed = (cost?: {input: number; output: number}) => ({
    id: 'house-alias',
    name: 'house-alias',
    providerId: 'custom',
    contextWindow: 100_000,
    maxOutput: 0,
    reasoning: null,
    releaseDate: '',
    input: [],
    ...(cost && {cost}),
  });

  const discover = (cost?: {input: number; output: number}) =>
    store.setDiscoveredModels(
      id,
      [listed(cost)],
      store.credentialDiscoveryTarget(id)!.fingerprint,
    );

  discover({input: 2.5, output: 10});
  const [model] = store.addModels(
    [
      {
        kind: 'catalog',
        credentialId: id,
        providerId: 'custom',
        modelId: 'house-alias',
      },
    ],
    catalog,
  );

  const price = () => modelPrice(catalog, store.model(model!)!);
  assert.deepEqual(price(), {input: 2.5, output: 10});

  // Pointed at another endpoint serving the same alias without a price, the old rates don't carry over.
  store.updateCredential(id, {
    baseURL: 'https://litellm-b.example.com/v1',
    apiKey: 'k2',
  });

  assert.equal(price(), null);
  discover();
  assert.equal(price(), null);

  // Nor after a restart, whatever was saved with the model.
  await store.flush();
  const reopened = await SettingsStore.open(env);
  assert.equal(modelPrice(catalog, reopened.model(model!)!), null);

  // A new listing with rates prices it again.
  discover({input: 1, output: 4});
  assert.deepEqual(price(), {input: 1, output: 4});
});

test('an unreadable settings or auth file is set aside, not overwritten by the next save', async () => {
  const {SettingsStore} = await load();
  const own = mkdtempSync(path.join(tmpdir(), 'loop-settings-corrupt-'));
  const ownFile = path.join(own, 'settings.json');
  const ownAuth = path.join(own, 'auth.json');
  writeFileSync(ownFile, '{"policy": "ask", "credentials": [');
  writeFileSync(ownAuth, '{"half": ');

  const store = await SettingsStore.open(testEnv(own));
  store.update({policy: 'ask'});
  await store.flush();

  const aside = (name: string) =>
    readdirSync(own).filter(f => f.startsWith(`${name}.corrupt-`));

  assert.equal(aside('settings.json').length, 1);
  assert.equal(aside('auth.json').length, 1);
  assert.equal(
    readFileSync(path.join(own, aside('settings.json')[0]!), 'utf8'),
    '{"policy": "ask", "credentials": [',
  );

  assert.equal(JSON.parse(readFileSync(ownFile, 'utf8')).policy, 'ask');

  // A later refresh finds nothing new to set aside.
  await store.refresh();
  assert.equal(aside('settings.json').length, 1);
  rmSync(own, {recursive: true, force: true});
});

test('saves replace both files whole and keep them private', async () => {
  const {SettingsStore} = await load();
  const own = mkdtempSync(path.join(tmpdir(), 'loop-settings-atomic-'));
  const ownFile = path.join(own, 'settings.json');
  const ownAuth = path.join(own, 'auth.json');
  // An older file made with a looser mode is locked down by the save too.
  writeFileSync(ownAuth, '{}', {mode: 0o644});

  const store = await SettingsStore.open(testEnv(own));
  store.update({policy: 'ask'});
  await store.flush();

  assert.equal(statSync(ownFile).mode & 0o777, 0o600);
  assert.equal(statSync(ownAuth).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(own).filter(f => f.endsWith('.tmp')),
    [],
  );

  assert.equal(JSON.parse(readFileSync(ownFile, 'utf8')).policy, 'ask');
  rmSync(own, {recursive: true, force: true});
});

test('Vertex AI credentials support ADC (project + location) and Express Mode (API key)', async () => {
  const {SettingsStore, catalog, providers} = await load();
  writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      policy: 'ask',
      credentials: [],
      models: [],
      defaultModelId: null,
    }),
  );

  const store = await SettingsStore.open(env);
  const adcId = store.addCredential(
    {
      name: 'GCP Training',
      providerId: 'google-vertex',
      project: 'n8n-model-training',
      location: 'global',
    },
    providers,
  );

  const pub = store.toPublic(catalog);
  const adcCred = pub.credentials.find(c => c.id === adcId)!;
  assert.equal(adcCred.hasKey, false);
  assert.equal(adcCred.project, 'n8n-model-training');
  assert.equal(adcCred.location, 'global');

  const [modelId] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'google-vertex',
        modelId: 'gemini-4-neon',
        credentialId: adcId,
      },
    ],
    catalog,
  );

  const conn = store.connection(modelId!)!;
  assert.equal(conn.keys.project, 'n8n-model-training');
  assert.equal(conn.keys.location, 'global');
  assert.equal(conn.keys.model, undefined);

  // Updating location updates the connection.
  store.updateCredential(adcId, {location: 'us-central1'});
  assert.equal(store.connection(modelId!)?.keys.location, 'us-central1');

  // Express Mode credential works with an API key and no project/location.
  const expressId = store.addCredential(
    {
      name: 'Vertex Express',
      providerId: 'google-vertex',
      apiKey: 'AQ.ExpressKey',
    },
    providers,
  );

  const probe = store.credentialProbe(expressId, catalog);
  assert.equal(probe?.keys.model, 'AQ.ExpressKey');
});

test('sandbox defaults to true and persists when toggled', async () => {
  const {SettingsStore, catalog} = await load();
  const isolated = mkdtempSync(path.join(tmpdir(), 'loop-sandbox-setting-'));
  const store = await SettingsStore.open(testEnv(isolated));

  assert.equal(store.sandbox, true);
  assert.equal(store.toPublic(catalog).sandbox, true);

  store.update({sandbox: false});
  await store.flush();
  assert.equal(store.sandbox, false);
  assert.equal(store.toPublic(catalog).sandbox, false);

  const reloaded = await SettingsStore.open(testEnv(isolated));
  assert.equal(reloaded.sandbox, false);
});

test('Bifrost credential normalizes gateway URL and routes Claude, OpenAI, and compatible models to native endpoints', async () => {
  const {SettingsStore, catalog, providers} = await load();
  const isolated = mkdtempSync(path.join(tmpdir(), 'loop-bifrost-'));
  const store = await SettingsStore.open(testEnv(isolated));

  const credId = store.addCredential(
    {
      name: '',
      providerId: 'bifrost',
      baseURL: 'https://bifrost.example.com/openai/v1/',
      apiKey: 'sk-bf-vk-123',
    },
    providers,
  );

  const pub = store.toPublic(catalog);
  const cred = pub.credentials.find(c => c.id === credId)!;
  assert.equal(cred.name, 'Bifrost');
  assert.equal(cred.providerName, 'Bifrost');
  assert.equal(cred.baseURL, 'https://bifrost.example.com');

  const [claudeId] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'bifrost',
        modelId: 'anthropic/claude-sonnet-4-6',
        credentialId: credId,
      },
    ],
    catalog,
  );

  const [gptId] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'bifrost',
        modelId: 'openai/gpt-5.4',
        credentialId: credId,
      },
    ],
    catalog,
  );

  const [openrouterGeminiId] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'bifrost',
        modelId: 'openrouter/google/gemini-2.5-pro',
        credentialId: credId,
      },
    ],
    catalog,
  );

  const [compatId] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'bifrost',
        modelId: 'openrouter/deepseek/deepseek-r1',
        credentialId: credId,
      },
    ],
    catalog,
  );

  const claudeConn = store.connection(claudeId!)!;
  assert.equal(claudeConn.config.adapter, 'anthropic');
  assert.equal(
    claudeConn.config.baseURL,
    'https://bifrost.example.com/anthropic/v1',
  );

  assert.equal(claudeConn.keys.model, 'sk-bf-vk-123');

  const gptConn = store.connection(gptId!)!;
  assert.equal(gptConn.config.adapter, 'openai');
  assert.equal(gptConn.config.baseURL, 'https://bifrost.example.com/openai/v1');

  const orGeminiConn = store.connection(openrouterGeminiId!)!;
  assert.equal(orGeminiConn.config.adapter, 'google');
  assert.equal(
    orGeminiConn.config.baseURL,
    'https://bifrost.example.com/genai/v1beta',
  );

  const compatConn = store.connection(compatId!)!;
  assert.equal(compatConn.config.adapter, 'openai-compatible');
  assert.equal(
    compatConn.config.baseURL,
    'https://bifrost.example.com/openai/v1',
  );

  const discovery = store.credentialDiscoveryTarget(credId);
  assert.equal(discovery?.providerId, 'bifrost');
  assert.equal(discovery?.baseURL, 'https://bifrost.example.com');
  assert.equal(discovery?.apiKey, 'sk-bf-vk-123');
});

test('catalog models can connect to custom endpoint credentials with a matching adapter', async () => {
  const {SettingsStore, catalog, providers} = await load();
  const isolated = mkdtempSync(path.join(tmpdir(), 'loop-custom-catalog-'));
  const store = await SettingsStore.open(testEnv(isolated));

  const customAnthropic = store.addCredential(
    {
      name: 'Bifrost Anthropic',
      providerId: 'custom',
      adapter: 'anthropic',
      baseURL: 'https://bifrost.example.com/anthropic/v1',
      apiKey: 'sk-bf-1',
    },
    providers,
  );

  const customOpenAI = store.addCredential(
    {
      name: 'Bifrost OpenAI',
      providerId: 'custom',
      adapter: 'openai',
      baseURL: 'https://bifrost.example.com/openai/v1',
      apiKey: 'sk-bf-2',
    },
    providers,
  );

  const [added] = store.addModels(
    [
      {
        kind: 'catalog',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        credentialId: customAnthropic,
      },
    ],
    catalog,
  );

  assert.equal(added, `custom/${customAnthropic}/anthropic/claude-sonnet-5-5`);
  const conn = store.connection(added!)!;
  assert.equal(conn.config.baseURL, 'https://bifrost.example.com/anthropic/v1');
  assert.equal(conn.keys.model, 'sk-bf-1');

  const pub = store.toPublic(catalog);
  assert.equal(
    pub.credentials.find(c => c.id === customAnthropic)?.modelCount,
    1,
  );

  assert.equal(
    pub.models.find(m => m.id === added)?.credentialId,
    customAnthropic,
  );

  assert.throws(
    () =>
      store.addModels(
        [
          {
            kind: 'catalog',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            credentialId: customOpenAI,
          },
        ],
        catalog,
      ),
    /different kind of API/,
  );
});

test('version 5 migration attaches orphaned catalog models to a single matching custom endpoint', async () => {
  const {SettingsStore, catalog} = await load();
  writeFileSync(
    authFile,
    JSON.stringify({
      credentials: {
        'c-ant': enc('sk-bf-ant'),
        'c-oai-1': enc('sk-bf-oai-1'),
        'c-oai-2': enc('sk-bf-oai-2'),
      },
    }),
  );

  writeFileSync(
    file,
    JSON.stringify({
      version: 4,
      credentials: [
        {
          id: 'c-ant',
          name: 'Bifrost Anthropic',
          providerId: 'custom',
          adapter: 'anthropic',
          baseURL: 'https://bifrost.internal/anthropic',
        },
        {
          id: 'c-oai-1',
          name: 'Bifrost OpenAI Staging',
          providerId: 'custom',
          adapter: 'openai',
          baseURL: 'https://staging.bifrost.internal/openai',
        },
        {
          id: 'c-oai-2',
          name: 'Bifrost OpenAI Prod',
          providerId: 'custom',
          adapter: 'openai',
          baseURL: 'https://prod.bifrost.internal/openai',
        },
      ],
      models: [
        {
          id: 'anthropic/claude-sonnet-5-5',
          source: 'catalog',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          modelId: 'claude-sonnet-5-5',
          name: 'Claude Sonnet 5.5',
          adapter: 'anthropic',
          contextWindow: 1000000,
          maxOutput: 64000,
          reasoning: null,
          effort: null,
        },
        {
          id: 'openai/gpt-5.4',
          source: 'catalog',
          providerId: 'openai',
          providerName: 'OpenAI',
          modelId: 'gpt-5.4',
          name: 'GPT-5.4',
          adapter: 'openai',
          contextWindow: 1050000,
          maxOutput: 128000,
          reasoning: null,
          effort: null,
        },
      ],
    }),
  );

  const store = await SettingsStore.open(env);
  const pub = store.toPublic(catalog);

  // Single matching custom Anthropic endpoint is attached automatically.
  assert.equal(
    pub.models.find(m => m.id === 'anthropic/claude-sonnet-5-5')?.credentialId,
    'c-ant',
  );

  assert.equal(pub.credentials.find(c => c.id === 'c-ant')?.modelCount, 1);

  // Two compatible OpenAI endpoints: left unattached rather than guessing.
  assert.equal(
    pub.models.find(m => m.id === 'openai/gpt-5.4')?.credentialId,
    null,
  );

  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 5);

  // Clearing the credential after v5 is preserved across reopen (migration runs once).
  store.updateModel('anthropic/claude-sonnet-5-5', {credentialId: null});
  await store.flush();
  const reopened = await SettingsStore.open(env);
  assert.equal(
    reopened
      .toPublic(catalog)
      .models.find(m => m.id === 'anthropic/claude-sonnet-5-5')?.credentialId,
    null,
  );
});

test('version 5 migration leaves env-var-authenticated catalog models alone', async () => {
  const {SettingsStore, catalog} = await load();
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-env-test';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-env-test';

  try {
    writeFileSync(
      authFile,
      JSON.stringify({
        credentials: {
          'c-ollama': enc('ollama'),
          'c-ant': enc('sk-bf-ant'),
        },
      }),
    );

    writeFileSync(
      file,
      JSON.stringify({
        version: 4,
        credentials: [
          {
            id: 'c-ollama',
            name: 'Local Ollama',
            providerId: 'custom',
            adapter: 'openai-compatible',
            baseURL: 'http://127.0.0.1:11434/v1',
          },
          {
            id: 'c-ant',
            name: 'Bifrost Anthropic',
            providerId: 'custom',
            adapter: 'anthropic',
            baseURL: 'https://bifrost.internal/anthropic',
          },
        ],
        models: [
          {
            id: 'openrouter/anthropic/claude-sonnet-4',
            source: 'catalog',
            providerId: 'openrouter',
            providerName: 'OpenRouter',
            modelId: 'anthropic/claude-sonnet-4',
            name: 'Claude Sonnet 4',
            adapter: 'openai-compatible',
            baseURL: 'https://openrouter.ai/api/v1',
            envKey: 'OPENROUTER_API_KEY',
            contextWindow: 200000,
            maxOutput: 64000,
            reasoning: null,
            effort: null,
          },
          {
            id: 'anthropic/claude-sonnet-5-5',
            source: 'catalog',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-5-5',
            name: 'Claude Sonnet 5.5',
            adapter: 'anthropic',
            envKey: 'ANTHROPIC_API_KEY',
            contextWindow: 1000000,
            maxOutput: 64000,
            reasoning: null,
            effort: null,
          },
        ],
      }),
    );

    const store = await SettingsStore.open(env);
    const pub = store.toPublic(catalog);

    const orModel = pub.models.find(
      m => m.id === 'openrouter/anthropic/claude-sonnet-4',
    );

    assert.equal(orModel?.credentialId, null);
    assert.equal(orModel?.keySource, 'env');
    assert.equal(
      store.connection('openrouter/anthropic/claude-sonnet-4')?.config.baseURL,
      'https://openrouter.ai/api/v1',
    );

    const antModel = pub.models.find(
      m => m.id === 'anthropic/claude-sonnet-5-5',
    );

    assert.equal(antModel?.credentialId, null);
    assert.equal(antModel?.keySource, 'env');
  } finally {
    if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouter;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
  }
});

test('favoriteModels persist with per-favorite effort and context defaults', async () => {
  const {SettingsStore, catalog, providers} = await load();
  const {threadOwnSettings} = await import('../src/threads/thread-defaults.ts');
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-favs-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    const credId = store.addCredential(
      {providerId: 'anthropic', name: 'Anthropic', apiKey: 'sk-ant-test'},
      providers,
    );

    const [modelId] = store.addModels(
      [
        {
          kind: 'custom',
          name: 'Favorite Test Model',
          modelId: 'fav-test-1',
          credentialId: credId,
          contextWindow: 400_000,
          reasoning: ['low', 'medium', 'high'],
        },
      ],
      catalog,
    );

    const reasoningModel = store.model(modelId);
    assert.ok(reasoningModel, 'expected added model to exist');
    const chosenEffort = 'high';
    const chosenContext = 200_000;

    store.update({
      favoriteModels: [
        {
          modelId: reasoningModel.id,
          effort: chosenEffort,
          contextLimit: chosenContext,
        },
        // Duplicate should be ignored.
        {modelId: reasoningModel.id, effort: 'low'},
        // Unknown model should be ignored.
        {modelId: 'openai/non-existent', effort: 'high'},
      ],
    });

    assert.deepEqual(store.favoriteModels, [
      {
        modelId: reasoningModel.id,
        effort: chosenEffort,
        contextLimit: chosenContext,
      },
    ]);

    const pub = store.toPublic(catalog);
    assert.deepEqual(pub.favoriteModels, store.favoriteModels);

    // New threads started on a favorited model inherit its saved defaults.
    const own = threadOwnSettings(store, reasoningModel.id);
    assert.equal(own.effort, chosenEffort);
    assert.equal(own.contextLimit, chosenContext);

    // Reloading from disk preserves favorites and their defaults.
    await store.flush();
    const reopened = await SettingsStore.open(testEnv(tmp));
    assert.deepEqual(reopened.favoriteModels, [
      {
        modelId: reasoningModel.id,
        effort: chosenEffort,
        contextLimit: chosenContext,
      },
    ]);

    // A favorite set to the full window keeps it, also when the model has a lower cap of its own.
    store.updateModel(reasoningModel.id, {contextLimit: 200_000});
    store.update({
      favoriteModels: [{modelId: reasoningModel.id, contextLimit: 400_000}],
    });

    assert.equal(store.favoriteModels[0]?.contextLimit, 400_000);
    assert.equal(
      threadOwnSettings(store, reasoningModel.id).contextLimit,
      400_000,
    );
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('Claude and ChatGPT subscription credentials store encrypted auth, expose summary fields, and reject sk-ant-oat keys', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-settings-subs-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));

    // Reject sk-ant-oat setup tokens when adding or updating Anthropic API keys.
    assert.throws(
      () =>
        store.addCredential(
          {
            providerId: 'anthropic',
            name: 'Anthropic',
            apiKey: 'sk-ant-oat01-example-setup-token',
          },
          [
            {
              id: 'anthropic',
              name: 'Anthropic',
              adapter: 'anthropic',
            },
          ],
        ),
      /setup tokens/i,
    );

    const claudeId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'claude@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_claude',
        email: 'claude@example.com',
        plan: 'max',
        configDir: '/tmp/claude-cfg',
      }),
    });

    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chatgpt@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'eyJ.access',
        refresh: 'rt_refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'acc_gpt',
        clientId: 'client_gpt',
        idToken: 'eyJ.id',
        email: 'chatgpt@example.com',
      }),
    });

    const pub = store.toPublic(catalog);
    const claudePub = pub.credentials.find(c => c.id === claudeId);
    const chatgptPub = pub.credentials.find(c => c.id === chatgptId);

    assert.equal(claudePub?.authKind, 'claude-subscription');
    assert.equal(claudePub?.accountEmail, 'claude@example.com');
    assert.equal(claudePub?.accountPlan, 'max');
    assert.equal(claudePub?.hasKey, true);

    assert.equal(chatgptPub?.authKind, 'chatgpt-subscription');
    assert.equal(chatgptPub?.accountEmail, 'chatgpt@example.com');
    assert.equal(chatgptPub?.hasKey, true);

    // openaiConnection() is for API-key features (embeddings/whisper), not ChatGPT OAuth.
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      assert.equal(store.openaiConnection(), null);
    } finally {
      if (prevOpenAiKey !== undefined) {
        process.env.OPENAI_API_KEY = prevOpenAiKey;
      }
    }

    // secretValues() yields individual OAuth tokens in addition to the raw JSON blob.
    const secrets = [...store.secretValues()];
    assert.ok(secrets.includes('eyJ.access'));
    assert.ok(secrets.includes('rt_refresh'));
    assert.ok(secrets.includes('eyJ.id'));

    // Reconnecting validates credential existence, provider, and authKind.
    assert.throws(
      () =>
        store.saveSubscriptionCredential({
          providerId: 'openai',
          authKind: 'chatgpt-subscription',
          secretJson: '{}',
          credentialId: claudeId,
        }),
      /does not match/i,
    );

    assert.throws(
      () =>
        store.saveSubscriptionCredential({
          providerId: 'openai',
          authKind: 'chatgpt-subscription',
          secretJson: '{}',
          credentialId: 'missing-id',
        }),
      /not found/i,
    );

    // Subscription credentials cannot be overwritten with an API key.
    assert.throws(
      () => store.updateCredential(chatgptId, {apiKey: 'sk-should-fail'}),
      /cannot be edited/i,
    );

    // Subscription credentials supply ModelKeys.subscription when resolving models.
    const claudeModelId = store.addModels(
      [
        {
          kind: 'custom',
          name: 'Claude Sub',
          modelId: 'claude-sonnet-4-6',
          credentialId: claudeId,
          contextWindow: 200_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    const claudeConn = store.connection(claudeModelId);
    assert.equal(claudeConn?.keys.subscription?.kind, 'claude-cli');

    const chatgptModelId = store.addModels(
      [
        {
          kind: 'custom',
          name: 'ChatGPT Sub',
          modelId: 'gpt-5',
          credentialId: chatgptId,
          contextWindow: 400_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    const chatgptConn = store.connection(chatgptModelId);
    assert.equal(chatgptConn?.keys.subscription?.kind, 'chatgpt-oauth');

    if (chatgptConn?.keys.subscription?.kind === 'chatgpt-oauth') {
      assert.equal(
        await chatgptConn.keys.subscription.getAccessToken(),
        'eyJ.access',
      );
    }

    // Reloading from disk preserves subscription metadata and secrets.
    await store.flush();
    const reopened = await SettingsStore.open(testEnv(tmp));
    const reopenedClaude = reopened
      .toPublic(catalog)
      .credentials.find(c => c.id === claudeId);

    assert.equal(reopenedClaude?.authKind, 'claude-subscription');
    assert.equal(reopenedClaude?.accountEmail, 'claude@example.com');

    // Editing a subscription credential with apiKey or baseURL is rejected; renaming still works.
    assert.throws(
      () => store.updateCredential(claudeId, {apiKey: 'sk-ant-api-123'}),
      /cannot be edited/i,
    );

    assert.throws(
      () =>
        store.updateCredential(claudeId, {
          baseURL: 'https://proxy.example.com',
        }),
      /cannot be edited/i,
    );

    store.updateCredential(claudeId, {name: 'My Claude Plan'});
    assert.equal(
      store.toPublic(catalog).credentials.find(c => c.id === claudeId)?.name,
      'My Claude Plan',
    );

    const claudeSub = store.connection(claudeModelId)?.keys.subscription;
    assert.equal(claudeSub?.kind, 'claude-cli');
    assert.equal(claudeSub.accountId, 'acc_claude');

    // Reconnecting a non-subscription credential as a Claude subscription is rejected.
    const apiCredId = store.addCredential(
      {
        providerId: 'anthropic',
        name: 'Anthropic Key',
        apiKey: 'sk-ant-api-valid-key',
      },
      [
        {
          id: 'anthropic',
          name: 'Anthropic',
          adapter: 'anthropic',
        },
      ],
    );

    assert.throws(
      () =>
        store.saveSubscriptionCredential({
          providerId: 'anthropic',
          authKind: 'claude-subscription',
          secretJson: JSON.stringify({
            type: 'claude_cli',
            accountId: 'acc_claude',
          }),
          credentialId: apiCredId,
        }),
      /non-subscription credential/i,
    );

    // Rejected sk-ant-oat update must not mutate baseURL before failing.
    assert.throws(
      () =>
        store.updateCredential(apiCredId, {
          baseURL: 'https://proxy.example.com',
          apiKey: 'sk-ant-oat01-bad-token',
        }),
      /setup tokens/i,
    );

    assert.equal(
      store.toPublic(catalog).credentials.find(c => c.id === apiCredId)
        ?.baseURL,
      undefined,
    );

    // Active refresh updates subscription metadata and discovered models filter offered catalog models.
    const refreshedFingerprint = store.refreshSubscriptionMetadata(claudeId, {
      accountEmail: 'claude@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_claude',
        email: 'claude@example.com',
        plan: 'max',
      }),
    });

    assert.ok(refreshedFingerprint);

    // A refresh that only changes checkedAt must not change the credential fingerprint.
    const unchangedFingerprint = store.refreshSubscriptionMetadata(claudeId, {
      accountEmail: 'claude@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_claude',
        email: 'claude@example.com',
        plan: 'max',
        checkedAt: Date.now() + 5_000,
      }),
    });

    assert.equal(unchangedFingerprint, refreshedFingerprint);

    // Recording discovered models must not overwrite an existing failed check status.
    store.setCredentialCheck(claudeId, {
      ok: false,
      message: 'Inference failed',
      fingerprint: refreshedFingerprint,
    });

    store.setSubscriptionModels(
      claudeId,
      [catalog.anthropic!.models[0]!],
      refreshedFingerprint,
    );

    const afterDiscovery = store
      .toPublic(catalog)
      .credentials.find(c => c.id === claudeId);

    assert.equal(afterDiscovery?.accountPlan, 'max');
    assert.equal(afterDiscovery?.status, 'error');
    assert.equal(afterDiscovery?.statusMessage, 'Inference failed');
    assert.deepEqual(store.subscriptionModelIds(claudeId), [
      catalog.anthropic!.models[0]!.id,
    ]);

    // Cloud-only hosts cannot resolve synced local Claude subscription credentials.
    await store.flush();
    const cloudStore = await SettingsStore.open({
      ...testEnv(tmp),
      cloudOnly: true,
    });

    const cloudPub = cloudStore
      .toPublic(catalog)
      .credentials.find(c => c.id === claudeId);

    assert.equal(cloudPub?.hasKey, false);
    assert.equal(cloudStore.connection(claudeModelId), undefined);
    assert.equal(cloudStore.credentialProbe(claudeId, catalog), undefined);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('SettingsStore keeps credential check fingerprint across ChatGPT refresh and guards refresh races', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-chatgpt-refresh-'));
  const originalFetch = globalThis.fetch;

  try {
    const store = await SettingsStore.open(testEnv(tmp));

    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chatgpt@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'access_v1',
        refresh: 'refresh_v1',
        expires: Date.now() - 10_000,
        accountId: 'acc_gpt',
        clientId: 'client_gpt',
        idToken: 'id_v1',
        email: 'chatgpt@example.com',
      }),
    });

    const modelId = store.addModels(
      [
        {
          kind: 'custom',
          name: 'ChatGPT Sub',
          modelId: 'gpt-5',
          credentialId: chatgptId,
          contextWindow: 400_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    // 1) Refreshing a token during a credential check must not invalidate the check fingerprint.
    const checkTarget = store.credentialProbe(chatgptId, catalog);
    assert.ok(checkTarget);

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'access_v2',
          refresh_token: 'refresh_v2',
          expires_in: 3600,
          scope: 'openid chatgpt.tokens.use.direct',
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );

    const conn = store.connection(modelId);
    assert.equal(conn?.keys.subscription?.kind, 'chatgpt-oauth');

    if (conn?.keys.subscription?.kind === 'chatgpt-oauth') {
      assert.equal(await conn.keys.subscription.getAccessToken(), 'access_v2');
    }

    store.setCredentialCheck(chatgptId, {
      ok: true,
      fingerprint: checkTarget.fingerprint,
    });

    const afterCheck = store
      .toPublic(catalog)
      .credentials.find(c => c.id === chatgptId);

    assert.equal(afterCheck?.status, 'connected');

    // 2) Reconnecting while a refresh is in flight must not be overwritten by the stale refresh.
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => {
      releaseRefresh = resolve;
    });

    globalThis.fetch = async () => {
      await refreshGate;

      return new Response(
        JSON.stringify({
          access_token: 'stale_access',
          refresh_token: 'stale_refresh',
          expires_in: 3600,
          scope: 'openid chatgpt.tokens.use.direct',
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    };

    const inflight =
      conn?.keys.subscription?.kind === 'chatgpt-oauth'
        ? conn.keys.subscription.getAccessToken(true)
        : Promise.resolve('');

    store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chatgpt@example.com',
      credentialId: chatgptId,
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'reconnected_access',
        refresh: 'reconnected_refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'acc_gpt',
        clientId: 'client_gpt',
        idToken: 'id_v2',
        email: 'chatgpt@example.com',
      }),
    });

    releaseRefresh();
    assert.equal(await inflight, 'reconnected_access');
    assert.equal(
      (store.subscriptionSecret(chatgptId) as {refresh?: string})?.refresh,
      'reconnected_refresh',
    );

    // 3) Removing a credential while a refresh is in flight must not resurrect its secret.
    let releaseDeleteRefresh!: () => void;
    const deleteGate = new Promise<void>(resolve => {
      releaseDeleteRefresh = resolve;
    });

    globalThis.fetch = async () => {
      await deleteGate;

      return new Response(
        JSON.stringify({
          access_token: 'ghost_access',
          refresh_token: 'ghost_refresh',
          expires_in: 3600,
          scope: 'openid chatgpt.tokens.use.direct',
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    };

    const deleteInflight =
      conn?.keys.subscription?.kind === 'chatgpt-oauth'
        ? conn.keys.subscription.getAccessToken(true)
        : Promise.resolve('');

    store.removeCredential(chatgptId);
    releaseDeleteRefresh();

    await assert.rejects(() => deleteInflight, /Reconnect/i);
    assert.equal(store.subscriptionSecret(chatgptId), undefined);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('SettingsStore guards stale Claude refresh metadata, missing ChatGPT secrets, and hostId discovery', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-guards-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    const claudeId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'a@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-a',
        email: 'a@example.com',
        plan: 'pro',
      }),
    });

    const beforeReconnect =
      store.credentialDiscoveryTarget(claudeId)?.fingerprint;

    assert.ok(beforeReconnect);

    store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'b@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-b',
        email: 'b@example.com',
        plan: 'max',
      }),
      credentialId: claudeId,
    });

    const stale = store.refreshSubscriptionMetadata(
      claudeId,
      {
        accountEmail: 'a@example.com',
        accountPlan: 'pro',
        secretJson: JSON.stringify({
          type: 'claude_cli',
          accountId: 'acc-a',
          email: 'a@example.com',
          plan: 'pro',
        }),
      },
      beforeReconnect,
    );

    assert.equal(stale, undefined);
    assert.equal(
      store.toPublic(catalog).credentials.find(c => c.id === claudeId)
        ?.accountEmail,
      'b@example.com',
    );

    // Different hostId marks Claude subscription discovery target unusable
    await store.flush();
    const otherTmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-foreign-'));

    try {
      writeFileSync(
        path.join(otherTmp, 'settings.json'),
        readFileSync(path.join(tmp, 'settings.json')),
      );

      writeFileSync(
        path.join(otherTmp, 'auth.json'),
        readFileSync(path.join(tmp, 'auth.json')),
      );

      const foreign = await SettingsStore.open(testEnv(otherTmp));
      assert.equal(foreign.credentialDiscoveryTarget(claudeId)?.usable, false);
    } finally {
      rmSync(otherTmp, {recursive: true, force: true});
    }

    // ChatGPT subscription with missing secret reports hasKey: false and no probe/connection
    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'access_tok',
        refresh: 'refresh_tok',
        expires: Date.now() + 3_600_000,
        accountId: 'sub-1',
        clientId: 'client-1',
      }),
    });

    const chatgptModelId = store.addModels(
      [
        {
          kind: 'custom',
          name: 'ChatGPT Test',
          modelId: 'gpt-5',
          credentialId: chatgptId,
          contextWindow: 128_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    // Clear auth.json to simulate missing secret
    await store.flush();
    writeFileSync(
      path.join(tmp, 'auth.json'),
      JSON.stringify({version: 1, credentials: {}}),
    );

    const reloaded = await SettingsStore.open(testEnv(tmp));

    assert.equal(
      reloaded.toPublic(catalog).credentials.find(c => c.id === chatgptId)
        ?.hasKey,
      false,
    );

    assert.equal(reloaded.credentialProbe(chatgptId, catalog), undefined);
    assert.equal(reloaded.connection(chatgptModelId), undefined);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('disconnecting a subscription restores adopted catalog models, settings, selections, and favorites', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-adopt-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));

    // Pre-existing unusable Claude subscription bound to a catalog model with saved preferences and selections.
    const oldCredId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'old@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_old',
        email: 'old@example.com',
        plan: 'pro',
      }),
    });

    const [adoptedId] = store.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-sonnet-5-5',
          credentialId: oldCredId,
        },
      ],
      catalog,
    );

    assert.ok(adoptedId);
    store.updateModel(adoptedId, {effort: 'high'});
    store.update({
      defaultModelId: adoptedId,
      favoriteModels: [{modelId: adoptedId, effort: 'high'}],
    });

    await store.flush();

    // Clear auth.json so oldCredId has no usable auth (simulating an expired/unusable credential).
    writeFileSync(
      path.join(tmp, 'auth.json'),
      JSON.stringify({version: 1, credentials: {}}),
    );

    const reopened = await SettingsStore.open(testEnv(tmp));
    assert.equal(reopened.model(adoptedId)?.credentialId, oldCredId);

    // Connect a Claude subscription; it adopts the pre-existing catalog model.
    const claudeId = reopened.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'claude@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_adopt',
        email: 'claude@example.com',
        plan: 'max',
      }),
    });

    assert.equal(reopened.model(adoptedId)?.credentialId, claudeId);
    assert.equal(
      reopened.connection(adoptedId)?.keys.subscription?.kind,
      'claude-cli',
    );

    // Also add a custom model created specifically for the subscription.
    const [subCustomId] = reopened.addModels(
      [
        {
          kind: 'custom',
          name: 'Sub Custom',
          modelId: 'claude-sonnet-4-6',
          credentialId: claudeId,
          contextWindow: 200_000,
          reasoning: [],
        },
      ],
      catalog,
    );

    assert.ok(subCustomId);

    // Persist and reopen to verify adoptedModelBindings survives restart.
    await reopened.flush();
    const afterRestart = await SettingsStore.open(testEnv(tmp));

    // Disconnect via default removeCredential(id) (keepModels = false).
    afterRestart.removeCredential(claudeId);

    // Adopted pre-existing catalog model, its original binding, settings, selection, and favorite are restored.
    const restored = afterRestart.model(adoptedId);
    assert.ok(restored);
    assert.equal(restored.credentialId, oldCredId);
    assert.equal(restored.effort, 'high');
    assert.equal(afterRestart.defaultModelId, adoptedId);
    assert.deepEqual(afterRestart.favoriteModels, [
      {modelId: adoptedId, effort: 'high'},
    ]);

    // Models created for the subscription itself are still removed.
    assert.equal(afterRestart.model(subCustomId), undefined);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('removing overlapping subscriptions out of order restores the prior keyless credential', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-overlap-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    store.setCatalog(catalog);

    // 1. Save a Claude subscription whose secret becomes unreadable (keyless), with one saved catalog model.
    const oldCredId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'old-sub@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acct-old',
        email: 'old-sub@example.com',
        plan: 'pro',
        checkedAt: Date.now(),
      }),
    });

    const [savedCatalogId] = store.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          credentialId: oldCredId,
        },
      ],
      catalog,
    );

    assert.ok(savedCatalogId);
    await store.flush();

    // Simulate a keyless prior credential (e.g. another machine's keychain) so subscription A adopts it.
    writeFileSync(
      path.join(tmp, 'auth.json'),
      JSON.stringify({version: 1, credentials: {}}),
    );

    const reopened = await SettingsStore.open(testEnv(tmp));
    reopened.setCatalog(catalog);

    // 2. Connect subscription A (adopts saved model from the keyless credential).
    const subA = reopened.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'a@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acct-a',
        email: 'a@example.com',
        plan: 'max',
        checkedAt: Date.now(),
      }),
    });

    assert.equal(reopened.model(savedCatalogId)?.credentialId, subA);

    // Simulate subscription A becoming unusable on another device so subscription B adopts the row from A.
    await reopened.flush();
    writeFileSync(
      path.join(tmp, 'auth.json'),
      JSON.stringify({version: 1, credentials: {}}),
    );

    const reopened2 = await SettingsStore.open(testEnv(tmp));
    reopened2.setCatalog(catalog);

    const subB = reopened2.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'b@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acct-b',
        email: 'b@example.com',
        plan: 'pro',
        checkedAt: Date.now(),
      }),
    });

    assert.equal(reopened2.model(savedCatalogId)?.credentialId, subB);

    // 3. Remove A first, then remove B.
    reopened2.removeCredential(subA);
    reopened2.removeCredential(subB);

    // Saved model restores its original binding to oldCredId instead of dangling on subA or being deleted.
    assert.equal(reopened2.model(savedCatalogId)?.credentialId, oldCredId);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('SettingsStore rejects corrupted ChatGPT subscription JSON in credentialHasAuth', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-chatgpt-corrupt-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    store.setCatalog(catalog);

    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'access_tok',
        refresh: 'refresh_tok',
        expires: Date.now() + 3_600_000,
        accountId: 'sub-1',
        clientId: 'client-1',
        idToken: 'eyJ.id',
      }),
    });

    assert.ok(
      store.models.some(
        m => m.providerId === 'openai' && m.credentialId === chatgptId,
      ),
    );

    // Overwrite auth.json with a decryptable but corrupted JSON secret for the ChatGPT credential.
    await store.flush();
    writeFileSync(
      path.join(tmp, 'auth.json'),
      JSON.stringify({
        version: 1,
        credentials: {[chatgptId]: enc('{not-valid-json')},
      }),
    );

    const reloaded = await SettingsStore.open(testEnv(tmp));
    reloaded.setCatalog(catalog);

    const pubCred = reloaded
      .toPublic(catalog)
      .credentials.find(c => c.id === chatgptId);

    assert.equal(pubCred?.hasKey, false);
    assert.equal(pubCred?.modelCount, 0);
    assert.equal(
      reloaded.models.some(m => m.credentialId === chatgptId),
      false,
    );

    assert.equal(reloaded.credentialProbe(chatgptId, catalog), undefined);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('SettingsStore disambiguates duplicate default subscription credential names', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-names-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));

    const claude1 = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'first@example.com',
      secretJson: JSON.stringify({type: 'claude_cli', accountId: 'acc-1'}),
    });

    const claude2 = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'second@example.com',
      secretJson: JSON.stringify({type: 'claude_cli', accountId: 'acc-2'}),
    });

    const claude3 = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'second@example.com',
      secretJson: JSON.stringify({type: 'claude_cli', accountId: 'acc-3'}),
    });

    const claude4 = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      secretJson: JSON.stringify({type: 'claude_cli', accountId: 'acc-4'}),
    });

    const chatgpt1 = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'a1',
        refresh: 'r1',
        expires: Date.now() + 3_600_000,
        accountId: 'g1',
        clientId: 'c1',
        idToken: 'eyJ.id1',
      }),
    });

    const chatgpt2 = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'work@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'a2',
        refresh: 'r2',
        expires: Date.now() + 3_600_000,
        accountId: 'g2',
        clientId: 'c2',
        idToken: 'eyJ.id2',
      }),
    });

    const names = new Map(
      store.toPublic(catalog).credentials.map(c => [c.id, c.name]),
    );

    assert.equal(names.get(claude1), 'Claude subscription');
    assert.equal(
      names.get(claude2),
      'Claude subscription (second@example.com)',
    );

    assert.equal(names.get(claude3), 'Claude subscription 2');
    assert.equal(names.get(claude4), 'Claude subscription 3');
    assert.equal(names.get(chatgpt1), 'ChatGPT subscription');
    assert.equal(
      names.get(chatgpt2),
      'ChatGPT subscription (work@example.com)',
    );
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('SettingsStore keeps working API-key models until switched manually to a subscription', async () => {
  const {SettingsStore, catalog, providers} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-routing-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    store.setCatalog(catalog);

    const apiKeyId = store.addCredential(
      {
        providerId: 'anthropic',
        name: 'Anthropic API',
        apiKey: 'sk-ant-api-123',
      },
      providers,
    );

    const anthropicModels = catalog.anthropic!.models;
    assert.ok(anthropicModels.length >= 2);
    const firstModelId = `anthropic/${anthropicModels[0]!.id}`;
    const secondModelId = `anthropic/${anthropicModels[1]!.id}`;

    // Initially catalog models route to the API key.
    assert.equal(store.model(firstModelId)?.credentialId, apiKeyId);
    assert.equal(store.model(secondModelId)?.credentialId, apiKeyId);

    // Connecting a new Claude subscription leaves working API-key models untouched.
    const subId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'sub@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-sub',
        email: 'sub@example.com',
      }),
    });

    assert.equal(store.model(firstModelId)?.credentialId, apiKeyId);
    assert.equal(store.model(secondModelId)?.credentialId, apiKeyId);
    assert.equal(store.connection(firstModelId)?.keys.model, 'sk-ant-api-123');

    // Users manually switch models they want on the subscription.
    store.updateModel(firstModelId, {credentialId: subId});
    store.updateModel(secondModelId, {credentialId: subId});
    assert.equal(store.model(firstModelId)?.credentialId, subId);
    assert.equal(
      store.connection(firstModelId)?.keys.subscription?.kind,
      'claude-cli',
    );

    // When discovery narrows the subscription to only the first model, the second falls back to the API key.
    const fingerprint = store.credentialDiscoveryTarget(subId)?.fingerprint;
    assert.ok(fingerprint);
    store.setSubscriptionModels(subId, [anthropicModels[0]!], fingerprint);

    assert.equal(store.model(firstModelId)?.credentialId, subId);
    assert.equal(store.model(secondModelId)?.credentialId, apiKeyId);
    assert.equal(store.connection(secondModelId)?.keys.model, 'sk-ant-api-123');

    // Reconnecting preserves the user's manual credential choices.
    store.updateModel(firstModelId, {credentialId: apiKeyId});
    assert.equal(store.model(firstModelId)?.credentialId, apiKeyId);

    store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'sub@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-sub-2',
        email: 'sub@example.com',
      }),
      credentialId: subId,
    });

    assert.equal(store.model(firstModelId)?.credentialId, apiKeyId);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('subscription discovered models absent from catalog remain available, addable, and persisted', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-uncataloged-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    store.setCatalog(catalog);

    const subId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'future@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-future',
        email: 'future@example.com',
      }),
    });

    const fp = store.credentialDiscoveryTarget(subId)?.fingerprint;
    assert.ok(fp);

    store.setSubscriptionModels(
      subId,
      [
        {
          id: 'claude-opus-6-0',
          cliModelId: 'claude-opus-6-0[1m]',
          name: 'Claude Opus 6.0',
          providerId: 'anthropic',
          contextWindow: 1_000_000,
          maxOutput: 64_000,
          reasoning: {via: 'effort', levels: ['low', 'medium', 'high', 'max']},
          releaseDate: '',
          input: ['text', 'image', 'pdf'],
          lab: 'anthropic',
        },
      ],
      fp,
    );

    const discoveredModel = store.models.find(
      m => m.modelId === 'claude-opus-6-0' && m.credentialId === subId,
    );

    assert.ok(discoveredModel);
    assert.equal(discoveredModel.name, 'Claude Opus 6.0');
    assert.equal(discoveredModel.contextWindow, 1_000_000);
    assert.equal(discoveredModel.modelId, 'claude-opus-6-0');
    assert.equal(discoveredModel.cliModelId, 'claude-opus-6-0[1m]');

    // Explicit API key credential must NOT fall back to the subscription's discovered model.
    const apiKeyId = store.addCredential(
      {
        providerId: 'anthropic',
        name: 'Anthropic API key',
        apiKey: 'sk-ant-test-key',
      },
      Object.values(catalog),
    );

    assert.throws(() => {
      store.addModels(
        [
          {
            kind: 'catalog',
            providerId: 'anthropic',
            modelId: 'claude-opus-6-0',
            credentialId: apiKeyId,
          },
        ],
        catalog,
      );
    });

    // Adding the uncataloged model explicitly with the subscription credential should succeed.
    store.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-opus-6-0',
          credentialId: subId,
        },
      ],
      catalog,
    );

    await store.flush();

    // Reloading the store preserves the discovered metadata even when still absent from catalog.
    const reloaded = await SettingsStore.open(testEnv(tmp));
    reloaded.setCatalog(catalog);

    assert.equal(
      reloaded.subscriptionDiscoveredModels(subId)?.[0]?.id,
      'claude-opus-6-0',
    );

    assert.ok(
      reloaded.models.some(
        m => m.modelId === 'claude-opus-6-0' && m.credentialId === subId,
      ),
    );
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('subscription rollback handles originally unbound models, deleted prior credentials, and keepModels=true', async () => {
  const {SettingsStore, catalog} = await load();
  const tmpUnbound = mkdtempSync(
    path.join(tmpdir(), 'loop-sub-rollback-unbound-'),
  );

  const tmpKeys = mkdtempSync(path.join(tmpdir(), 'loop-sub-rollback-keys-'));

  try {
    // Part A: Connecting a subscription never hijacks an unbound API-key catalog model;
    // subscription models live in their own `<authKind>/<modelId>` namespace.
    const unboundStore = await SettingsStore.open(testEnv(tmpUnbound));
    unboundStore.setCatalog(catalog);

    const [unboundModelId] = unboundStore.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-sonnet-4-6',
        },
      ],
      catalog,
    );

    assert.ok(unboundModelId);
    assert.equal(unboundStore.model(unboundModelId)?.credentialId, undefined);

    const unboundSubId = unboundStore.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'unbound@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-unbound',
        email: 'unbound@example.com',
      }),
    });

    assert.equal(unboundStore.model(unboundModelId)?.credentialId, undefined);
    assert.equal(
      unboundStore.model('claude-subscription/claude-sonnet-4-6')?.credentialId,
      unboundSubId,
    );

    // Removing the subscription leaves the API-key catalog model untouched.
    unboundStore.removeCredential(unboundSubId);
    assert.ok(unboundStore.model(unboundModelId));
    assert.equal(unboundStore.model(unboundModelId)?.credentialId, undefined);
    assert.equal(
      unboundStore.model('claude-subscription/claude-sonnet-4-6'),
      undefined,
    );

    // Part B: Deleted prior subscription credential + keepModels = true on disconnect.
    const initialStore = await SettingsStore.open(testEnv(tmpKeys));
    initialStore.setCatalog(catalog);

    const survivingKeyId = initialStore.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'surviving@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-surviving',
        email: 'surviving@example.com',
      }),
    });

    const deletedKeyId = initialStore.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'deleted@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-deleted',
        email: 'deleted@example.com',
      }),
    });

    const [survivingModelId, deletedKeyModelId] = initialStore.addModels(
      [
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-opus-4-6',
          credentialId: survivingKeyId,
        },
        {
          kind: 'catalog',
          providerId: 'anthropic',
          modelId: 'claude-haiku-4-5',
          credentialId: deletedKeyId,
        },
      ],
      catalog,
    );

    assert.ok(survivingModelId);
    assert.ok(deletedKeyModelId);

    // Make both prior credentials keyless (e.g. synced from another machine) so the subscription adopts them.
    await initialStore.flush();
    writeFileSync(
      path.join(tmpKeys, 'auth.json'),
      JSON.stringify({version: 1, credentials: {}}),
    );

    const store = await SettingsStore.open(testEnv(tmpKeys));
    store.setCatalog(catalog);

    const subId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'rollback@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-rollback',
        email: 'rollback@example.com',
      }),
    });

    assert.equal(store.model(survivingModelId)?.credentialId, subId);
    assert.equal(store.model(deletedKeyModelId)?.credentialId, subId);

    const [subCustomId] = store.addModels(
      [
        {
          kind: 'custom',
          name: 'Custom Sub Model',
          modelId: 'claude-sonnet-4-6',
          credentialId: subId,
          contextWindow: 200_000,
          reasoning: [],
        },
      ],
      catalog,
    );

    assert.ok(subCustomId);

    // Delete one prior credential while the subscription owns its adopted model.
    store.removeCredential(deletedKeyId);

    // Remove the subscription with keepModels = false (default).
    store.removeCredential(subId);

    assert.equal(store.model(survivingModelId)?.credentialId, survivingKeyId);
    assert.equal(store.model(deletedKeyModelId), undefined);
    assert.equal(store.model(subCustomId), undefined);

    // Reconnect and remove with keepModels = true: subscription-created model is kept (unbound)
    // and adopted models still restore their surviving or unbound bindings.
    const sub2Id = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'rollback2@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-rollback-2',
        email: 'rollback2@example.com',
      }),
    });

    const [sub2CustomId] = store.addModels(
      [
        {
          kind: 'custom',
          name: 'Kept Sub Model',
          modelId: 'claude-sonnet-4-6',
          credentialId: sub2Id,
          contextWindow: 200_000,
          reasoning: [],
        },
      ],
      catalog,
    );

    assert.ok(sub2CustomId);
    assert.equal(store.model(survivingModelId)?.credentialId, sub2Id);
    assert.equal(store.model(deletedKeyModelId)?.credentialId, sub2Id);

    store.removeCredential(sub2Id, true);

    assert.equal(store.model(survivingModelId)?.credentialId, survivingKeyId);
    assert.equal(store.model(deletedKeyModelId), undefined);
    assert.ok(store.model(sub2CustomId));
    assert.equal(store.model(sub2CustomId)?.credentialId, undefined);
  } finally {
    rmSync(tmpUnbound, {recursive: true, force: true});
    rmSync(tmpKeys, {recursive: true, force: true});
  }
});

test('credentialProbe picks the latest everyday OpenAI model instead of gpt-5.5 for ChatGPT subscriptions', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-chatgpt-probe-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chatgpt@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'access_v1',
        refresh: 'refresh_v1',
        expires: Date.now() + 3_600_000,
        accountId: 'acc_gpt',
        clientId: 'client_gpt',
        idToken: 'id_v1',
        email: 'chatgpt@example.com',
      }),
    });

    const probe = store.credentialProbe(chatgptId, catalog);
    assert.ok(probe);
    assert.equal(probe.config.modelId, 'gpt-6-luna');
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('subscription and API-key models stay separate for both Anthropic and OpenAI', async () => {
  const {SettingsStore, catalog, providers} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-separate-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    store.setCatalog(catalog);

    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chatgpt@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'access_v1',
        refresh: 'refresh_v1',
        expires: Date.now() + 3_600_000,
        accountId: 'acc_gpt',
        clientId: 'client_gpt',
        idToken: 'id_v1',
        email: 'chatgpt@example.com',
      }),
    });

    const openaiKeyId = store.addCredential(
      {name: 'OpenAI', providerId: 'openai', apiKey: 'sk-openai-key'},
      providers,
    );

    const claudeId = store.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'claude@example.com',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc_claude',
        email: 'claude@example.com',
      }),
    });

    const anthropicKeyId = store.addCredential(
      {name: 'Anthropic', providerId: 'anthropic', apiKey: 'sk-ant-key'},
      providers,
    );

    assert.equal(
      store.model('chatgpt-subscription/gpt-6.3-astra')?.credentialId,
      chatgptId,
    );

    assert.equal(
      store.model('openai/gpt-6.3-astra')?.credentialId,
      openaiKeyId,
    );

    assert.equal(
      store.model('claude-subscription/claude-sonnet-4-6')?.credentialId,
      claudeId,
    );

    assert.equal(
      store.model('anthropic/claude-sonnet-4-6')?.credentialId,
      anthropicKeyId,
    );

    // Updating one doesn't affect the other.
    store.updateModel('openai/gpt-6.3-astra', {effort: 'high'});
    assert.equal(store.model('openai/gpt-6.3-astra')?.effort, 'high');
    assert.notEqual(
      store.model('chatgpt-subscription/gpt-6.3-astra')?.effort,
      'high',
    );
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('chatgpt-subscription filters unsupported OpenAI catalog models while API key keeps all', async () => {
  const {SettingsStore, isChatGptSubscriptionModel} =
    await import('../src/stores/settings-store.ts');

  const {snapshotCatalog, listProviders} = await import('@n8n-werk/core');

  // Direct predicate checks for supported vs unsupported Codex models.
  assert.equal(isChatGptSubscriptionModel('gpt-6.3-astra'), true);
  assert.equal(isChatGptSubscriptionModel('gpt-6-sol'), true);
  assert.equal(isChatGptSubscriptionModel('gpt-5.6-luna'), true);
  assert.equal(isChatGptSubscriptionModel('gpt-5.3-codex'), true);
  assert.equal(isChatGptSubscriptionModel('gpt-6.3-astra-healthcare'), false);
  assert.equal(isChatGptSubscriptionModel('gpt-5.6'), false);
  assert.equal(isChatGptSubscriptionModel('gpt-5.5'), false);
  assert.equal(isChatGptSubscriptionModel('gpt-5.5-pro'), false);
  assert.equal(isChatGptSubscriptionModel('gpt-5.4-mini'), false);
  assert.equal(isChatGptSubscriptionModel('gpt-5.2'), false);

  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-chatgpt-filter-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    const catalog = snapshotCatalog();
    const providers = listProviders(catalog);
    store.setCatalog(catalog);

    const chatgptId = store.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'user@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'tok',
        refresh: 'ref',
        expires: Date.now() + 3_600_000,
        accountId: 'acc_chatgpt',
        clientId: 'oai_client',
        idToken: 'eyJ.id',
      }),
    });

    const openaiKeyId = store.addCredential(
      {name: 'OpenAI', providerId: 'openai', apiKey: 'sk-openai-key'},
      providers,
    );

    const chatgptModels = store.models
      .filter(m => m.credentialId === chatgptId)
      .map(m => m.modelId);

    const apiKeyModels = store.models
      .filter(m => m.credentialId === openaiKeyId)
      .map(m => m.modelId);

    assert.ok(chatgptModels.includes('gpt-6.3-astra'));
    assert.ok(chatgptModels.includes('gpt-5.6-luna'));
    assert.equal(chatgptModels.includes('gpt-6.3-astra-healthcare'), false);
    assert.equal(chatgptModels.includes('gpt-5.6'), false);
    assert.equal(chatgptModels.includes('gpt-5.5'), false);
    assert.equal(chatgptModels.includes('gpt-5.4-mini'), false);
    assert.equal(chatgptModels.includes('gpt-5.2'), false);

    // OpenAI API key still exposes all catalog models including healthcare and GPT-5.x.
    assert.ok(apiKeyModels.includes('gpt-6.3-astra-healthcare'));
    assert.ok(apiKeyModels.includes('gpt-5.5'));
    assert.ok(apiKeyModels.includes('gpt-5.4-mini'));
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('voiceSpokenReplies defaults to false and persists when enabled', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-voice-spoken-'));

  try {
    const store = await SettingsStore.open(testEnv(tmp));
    assert.equal(store.toPublic(catalog).voiceSpokenReplies, false);

    store.update({voiceSpokenReplies: true});
    assert.equal(store.toPublic(catalog).voiceSpokenReplies, true);
    await store.flush();

    const reopened = await SettingsStore.open(testEnv(tmp));
    assert.equal(reopened.toPublic(catalog).voiceSpokenReplies, true);

    reopened.update({voiceSpokenReplies: false});
    assert.equal(reopened.toPublic(catalog).voiceSpokenReplies, false);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('new installs start on "auto", and a saved policy is kept', async () => {
  const {SettingsStore, catalog} = await load();
  const fresh = mkdtempSync(path.join(tmpdir(), 'loop-settings-policy-'));
  const store = await SettingsStore.open(testEnv(fresh));
  assert.equal(store.toPublic(catalog).policy, 'auto');

  writeFileSync(
    path.join(fresh, 'settings.json'),
    JSON.stringify({version: 5, policy: 'yolo', credentials: [], models: []}),
  );

  const saved = await SettingsStore.open(testEnv(fresh));
  assert.equal(saved.toPublic(catalog).policy, 'yolo');
});

test('archived threads are kept unless the user sets a time, and older versions can read that', async () => {
  const {SettingsStore} = await load();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'loop-settings-'));
  const saved = () =>
    JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));

  const store = await SettingsStore.open(testEnv(dataDir));
  assert.equal(store.archiveRetentionDays, 0);
  assert.equal(store.autoWorktrees, true);
  assert.equal(store.autoThreads, true);
  store.update({maxSteps: 50});
  await store.flush();
  // Versions before this one delete after 3 days when it isn't there.
  assert.equal(saved().archiveRetentionDays, 0);

  store.update({archiveRetentionDays: 7});
  await store.flush();
  const reopened = await SettingsStore.open(testEnv(dataDir));
  assert.equal(reopened.archiveRetentionDays, 7);
});

test('chatgpt-subscription getAccessToken re-reads storage before concurrent refresh to avoid reusing rotated refresh tokens', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-chatgpt-reread-'));
  const originalFetch = globalThis.fetch;

  try {
    const storeA = await SettingsStore.open(testEnv(tmp));
    const credId = storeA.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'stale-access',
        refresh: 'stale-refresh',
        expires: Date.now() - 5_000,
        accountId: 'sub-1',
        clientId: 'client-1',
        idToken: 'eyJ.id.stale',
      }),
    });

    const modelId = storeA.addModels(
      [
        {
          kind: 'custom',
          name: 'ChatGPT Refresh Test',
          modelId: 'gpt-5',
          credentialId: credId,
          contextWindow: 128_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    await storeA.flush();

    // Another process opens the same data dir and saves a freshly rotated token to disk.
    const storeB = await SettingsStore.open(testEnv(tmp));
    storeB.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'fresh-from-disk-access',
        refresh: 'fresh-from-disk-refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'sub-1',
        clientId: 'client-1',
        idToken: 'eyJ.id.fresh',
      }),
      credentialId: credId,
    });

    await storeB.flush();

    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls++;

      return new Response(JSON.stringify({error: 'invalid_grant'}), {
        status: 401,
        headers: {'content-type': 'application/json'},
      });
    }) as typeof fetch;

    const sub = storeA.connection(modelId)?.keys.subscription;
    assert.equal(sub?.kind, 'chatgpt-oauth');
    const token = await sub.getAccessToken(false);
    assert.equal(token, 'fresh-from-disk-access');
    assert.equal(networkCalls, 0);

    // Also covers forceRefresh=true (401 path) when another process rotated the token on disk.
    storeB.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'fresh-after-401-access',
        refresh: 'fresh-after-401-refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'sub-1',
        clientId: 'client-1',
        idToken: 'eyJ.id.fresh2',
      }),
      credentialId: credId,
    });

    await storeB.flush();

    const forced = await sub.getAccessToken(true);
    assert.equal(forced, 'fresh-after-401-access');
    assert.equal(networkCalls, 0);

    // Refreshing auth must NOT consume a pending settings.json policy change before syncFromDisk().
    storeB.update({policy: 'ask'});
    await storeB.flush();
    await storeA.refreshAuthOnly();
    assert.equal(storeA.toPublic(catalog).policy, 'auto');
    assert.equal(await storeA.refresh(), true);
    assert.equal(storeA.toPublic(catalog).policy, 'ask');

    // A token saved under the same credential id for a DIFFERENT account must not be reused.
    storeB.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'other@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'other-account-access',
        refresh: 'other-account-refresh',
        expires: Date.now() + 3_600_000,
        accountId: 'sub-DIFFERENT',
        clientId: 'client-1',
        idToken: 'eyJ.id.other',
      }),
      credentialId: credId,
    });

    await storeB.flush();

    await assert.rejects(() => sub.getAccessToken(true), /reconnect/i);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('overlapping concurrent ChatGPT refreshes recover the winner token after disk flush, and Claude refreshAuthOnly preserves pending settings changes', async () => {
  const {SettingsStore, catalog} = await load();
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-sub-overlap-'));
  const originalFetch = globalThis.fetch;

  try {
    const storeA = await SettingsStore.open(testEnv(tmp));
    const chatId = storeA.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'chat@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'expired-access',
        refresh: 'shared-refresh',
        expires: Date.now() - 5_000,
        accountId: 'sub-1',
        clientId: 'client-1',
        idToken: 'eyJ.id.0',
      }),
    });

    const chatModel = storeA.addModels(
      [
        {
          kind: 'custom',
          name: 'ChatGPT Overlap',
          modelId: 'gpt-5',
          credentialId: chatId,
          contextWindow: 128_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;

    const claudeId = storeA.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'claude@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-1',
        email: 'claude@example.com',
        plan: 'pro',
        configDir: '/tmp/claude-a',
      }),
    });

    await storeA.flush();
    const storeB = await SettingsStore.open(testEnv(tmp));

    // Deterministic two-way barrier: storeA (stale) enters fetch first and waits until
    // storeB enters fetch and receives 401; only then does storeA return 200 and save auth.json,
    // guaranteeing storeB actually executes its bounded reread recovery path.
    storeB.update({policy: 'ask'});
    await storeB.flush();

    let storeAInFlight!: () => void;
    const waitStoreAInFlight = new Promise<void>(resolve => {
      storeAInFlight = resolve;
    });

    let storeBLost!: () => void;
    const waitStoreBLost = new Promise<void>(resolve => {
      storeBLost = resolve;
    });

    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum++;

      if (callNum === 1) {
        storeAInFlight();
        await waitStoreBLost;

        return new Response(
          JSON.stringify({
            access_token: 'winner-access',
            refresh_token: 'winner-refresh',
            expires_in: 3600,
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      storeBLost();

      return new Response(JSON.stringify({error: 'invalid_grant'}), {
        status: 401,
        headers: {'content-type': 'application/json'},
      });
    }) as typeof fetch;

    const subA = storeA.connection(chatModel)?.keys.subscription;
    const subB = storeB.connection(chatModel)?.keys.subscription;
    assert.equal(subA?.kind, 'chatgpt-oauth');
    assert.equal(subB?.kind, 'chatgpt-oauth');

    const promiseA = subA.getAccessToken(false);
    await waitStoreAInFlight;
    const promiseB = subB.getAccessToken(false);
    const [tokA, tokB] = await Promise.all([promiseA, promiseB]);

    assert.equal(callNum, 2);
    assert.equal(tokA, 'winner-access');
    assert.equal(tokB, 'winner-access');
    await storeA.flush();
    // Stale storeA persisted only auth.json, so storeB's newer 'ask' policy in settings.json survived.
    assert.equal(await storeA.refresh(), true);
    assert.equal(storeA.toPublic(catalog).policy, 'ask');

    // Two-store Claude storage handoff: storeB updates Claude secret and policy on disk;
    // storeA.refreshAuthOnly() reads the new Claude secret without consuming the policy change.
    storeB.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'claude@example.com',
      accountPlan: 'max',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: 'acc-1',
        email: 'claude@example.com',
        plan: 'max',
        configDir: '/tmp/claude-b',
      }),
      credentialId: claudeId,
    });

    storeB.update({policy: 'read-only'});
    await storeB.flush();

    assert.equal(await storeA.refreshAuthOnly(), true);
    const updatedClaude = storeA.subscriptionSecret(claudeId) as {
      configDir?: string;
    };

    assert.equal(updatedClaude?.configDir, '/tmp/claude-b');
    assert.equal(storeA.toPublic(catalog).policy, 'ask');
    assert.equal(await storeA.refresh(), true);
    assert.equal(storeA.toPublic(catalog).policy, 'read-only');
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('startCredentialCheck preserves concurrent policy during metadata writes, leaves mid-check replacements untouched, and cleans up on reread error', async t => {
  const {createHash} = await import('node:crypto');
  const {chmodSync} = await import('node:fs');
  const {SettingsStore, catalog} = await load();
  const {startCredentialCheck} = await import('../src/settings-apply.ts');
  const tmp = mkdtempSync(path.join(tmpdir(), 'loop-claude-check-host-'));

  const accountIdA = createHash('sha256')
    .update('a@example.com')
    .digest('hex')
    .slice(0, 32);

  const cliScript = path.join(tmp, 'fake-claude.mjs');
  writeFileSync(
    cliScript,
    [
      `#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("2.1.300 (Claude Code)"); process.exit(0); }',
      'if (args[0] === "auth" && args[1] === "status") {',
      '  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "a@example.com", subscriptionType: "max"}));',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'),
  );

  chmodSync(cliScript, 0o755);
  const previousCli = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cliScript;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previousCli;
  });

  try {
    const storeA = await SettingsStore.open(testEnv(tmp));
    const claudeId = storeA.saveSubscriptionCredential({
      providerId: 'anthropic',
      authKind: 'claude-subscription',
      accountEmail: 'a@example.com',
      accountPlan: 'pro',
      secretJson: JSON.stringify({
        type: 'claude_cli',
        accountId: accountIdA,
        email: 'a@example.com',
        plan: 'pro',
        configDir: tmp,
      }),
    });

    await storeA.flush();
    const storeB = await SettingsStore.open(testEnv(tmp));

    // Same-credential metadata update ('pro' -> 'max') while storeB concurrently writes policy 'ask'.
    let sameCredSettled!: () => void;
    const waitSameCredSettled = new Promise<void>(resolve => {
      sameCredSettled = resolve;
    });

    const originalRefresh = storeA.refresh.bind(storeA);
    let sameCredRefreshCalls = 0;

    storeA.refresh = async () => {
      sameCredRefreshCalls++;
      const changed = await originalRefresh();

      if (sameCredRefreshCalls === 1) {
        storeB.update({policy: 'ask'});
        await storeB.flush();
      }

      return changed;
    };

    startCredentialCheck(
      {
        settings: storeA,
        catalog,
        threads: {invalidateAll() {}},
        broadcastSettings() {
          sameCredSettled();
        },
      },
      claudeId,
    );

    await waitSameCredSettled;
    await storeA.flush();

    const reopenedSame = await SettingsStore.open(testEnv(tmp));
    const samePub = reopenedSame.toPublic(catalog);
    assert.equal(samePub.policy, 'ask');
    assert.equal(
      samePub.credentials.find(c => c.id === claudeId)?.accountPlan,
      'max',
    );

    // Mid-check credential replacement after fingerprint capture must preserve replacement's connected status.
    let invalidated = 0;
    let settled!: () => void;
    const waitSettled = new Promise<void>(resolve => {
      settled = resolve;
    });

    let replaceRefreshCalls = 0;

    storeA.refresh = async () => {
      replaceRefreshCalls++;

      if (replaceRefreshCalls === 2) {
        storeB.update({policy: 'read-only'});
        storeB.saveSubscriptionCredential({
          providerId: 'anthropic',
          authKind: 'claude-subscription',
          accountEmail: 'b@example.com',
          accountPlan: 'max',
          secretJson: JSON.stringify({
            type: 'claude_cli',
            accountId: 'acc-b',
            email: 'b@example.com',
            plan: 'max',
            configDir: tmp,
          }),
          credentialId: claudeId,
        });

        const fpB = storeB.credentialDiscoveryTarget(claudeId)?.fingerprint;
        assert.ok(fpB);
        storeB.setCredentialCheck(claudeId, {ok: true, fingerprint: fpB});
        await storeB.flush();
      }

      return originalRefresh();
    };

    startCredentialCheck(
      {
        settings: storeA,
        catalog,
        threads: {
          invalidateAll() {
            invalidated++;
          },
        },
        broadcastSettings() {
          settled();
        },
      },
      claudeId,
    );

    await waitSettled;
    await storeA.flush();

    const pub = storeA.toPublic(catalog);
    assert.equal(pub.policy, 'read-only');
    assert.ok(invalidated >= 1);
    const cred = pub.credentials.find(c => c.id === claudeId);
    assert.equal(cred?.accountEmail, 'b@example.com');
    assert.equal(cred?.status, 'connected');

    const reopened = await SettingsStore.open(testEnv(tmp));
    assert.equal(reopened.toPublic(catalog).policy, 'read-only');

    let errSettled!: () => void;
    const waitErrSettled = new Promise<void>(resolve => {
      errSettled = resolve;
    });

    storeA.refresh = async () => {
      throw new Error('disk reread failed');
    };

    startCredentialCheck(
      {
        settings: storeA,
        catalog,
        broadcastSettings() {
          errSettled();
        },
      },
      claudeId,
    );

    await waitErrSettled;
    const afterErr = storeA
      .toPublic(catalog)
      .credentials.find(c => c.id === claudeId);

    assert.notEqual(afterErr?.status, 'checking');
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});
