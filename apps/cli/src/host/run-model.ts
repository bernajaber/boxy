import type {HostClient} from '@n8n-werk/host';
import type {SettingsView} from '@n8n-werk/protocol';

import type {CliOptions} from '../args.ts';

/**
 * The model a run starts on: `--model` (else `WERK_MODEL` or legacy `LOOP_MODEL`), by name or id as the host knows it. A
 * `<provider>/<model>` it doesn't know yet is added as the app's Settings page adds one, so a fresh `--data-dir` runs
 * with nothing but flags and the environment (Terminal-Bench): from the catalog, keyed by the provider's environment
 * variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`…), as the app reads it. With `--base-url`, through a connection to
 * that endpoint, keyed by the same variable or by nothing, for a proxy that holds the key; a model the catalog doesn't
 * have is then added as a custom one.
 */
export async function modelForRun(
  client: HostClient,
  {
    model,
    baseUrl,
    enableModels,
    env,
  }: Pick<CliOptions, 'model' | 'baseUrl' | 'enableModels'> & {
    env: NodeJS.ProcessEnv;
  },
): Promise<string | undefined> {
  const wanted = model ?? env.WERK_MODEL ?? env.LOOP_MODEL;

  if (!wanted) {
    if (baseUrl)
      throw new Error('--base-url needs --model <provider>/<model>.');

    return undefined;
  }

  let settings = await client.invoke('getSettings');
  const lower = wanted.toLowerCase();
  const known = settings.models.some(
    m => m.id === wanted || m.name.toLowerCase() === lower,
  );

  const cut = wanted.indexOf('/');
  if ((known && !baseUrl && !enableModels) || cut < 1) return wanted;

  const providerId = wanted.slice(0, cut);
  // A fresh data folder knows only the bundled providers until models.dev answers. An older host has no such call: its
  // `getProviders` waits by itself.
  await client.invoke('waitForCatalog').catch(() => {});
  const provider = (await client.invoke('getProviders')).find(
    p => p.id === providerId,
  );

  const key = (provider?.envKey && env[provider.envKey]) || undefined;
  let credentialId: string | undefined;

  if (baseUrl) {
    const name = `boxy --base-url ${baseUrl}`;
    const legacyName = `loop --base-url ${baseUrl}`;
    credentialId =
      settings.credentials.find(c => c.name === name)?.id ??
      settings.credentials.find(c => c.name === legacyName)?.id;

    if (!credentialId) {
      settings = await client.invoke('addCredential', {
        name,
        ...(provider
          ? {providerId}
          : {providerId: 'custom', adapter: 'openai-compatible'}),
        baseURL: baseUrl,
        apiKey: key ?? 'none',
      });

      credentialId = settings.credentials.find(c => c.name === name)?.id;
    }

    if (!credentialId && enableModels)
      throw new Error(`Couldn't create the connection for ${wanted}.`);
  } else if (!provider && !enableModels) {
    return wanted;
  }

  // Only the parent establishes a proxy connection. Extra models reuse it, never another key.
  const register = async (id: string) => {
    const added = await registerModel(client, settings, id, credentialId);
    if (enableModels && added.keySource === 'missing')
      throw new Error(`Missing credentials for ${id}.`);

    return added.id;
  };

  const parent = await register(wanted);
  const extras = new Set(enableModels);
  extras.delete(wanted);

  for (const extra of extras) {
    try {
      await register(extra);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`--enable-model ${extra}: ${message}`);
    }
  }

  return parent;
}

async function registerModel(
  client: HostClient,
  settings: SettingsView,
  wanted: string,
  credentialId?: string,
) {
  const cut = wanted.indexOf('/');
  const providerId = wanted.slice(0, cut);
  const modelId = wanted.slice(cut + 1);
  const isSubscriptionModel = (id: string) =>
    id.startsWith('claude-subscription/') ||
    id.startsWith('chatgpt-subscription/');

  const found = () => {
    if (credentialId) {
      // Never reuse or overwrite an existing subscription model when --base-url targets a custom endpoint.
      return settings.models.find(
        m =>
          m.credentialId === credentialId &&
          (m.id === wanted || m.modelId === modelId),
      );
    }

    return (
      settings.models.find(m => m.id === wanted) ??
      settings.models.find(
        m =>
          !isSubscriptionModel(m.id) &&
          m.modelId === modelId &&
          (m.providerId === providerId || m.source === 'custom'),
      ) ??
      settings.models.find(
        m => m.modelId === modelId && m.providerId === providerId,
      )
    );
  };

  if (!found()) {
    try {
      settings = await client.invoke('addModels', [
        {
          kind: 'catalog',
          providerId,
          modelId,
          ...(credentialId && {credentialId}),
        },
      ]);
    } catch (err) {
      if (!credentialId) throw err;
      settings = await client.invoke('addModels', [
        {
          kind: 'custom',
          name: wanted,
          modelId,
          credentialId,
          contextWindow: 200_000,
          reasoning: [],
        },
      ]);
    }
  }

  const added = found();
  if (!added) throw new Error(`Couldn't add the model ${wanted}.`);

  // A model the data folder had, now on this endpoint (never mutate a subscription model).
  if (
    credentialId &&
    added.credentialId !== credentialId &&
    !isSubscriptionModel(added.id)
  )
    await client.invoke('updateModel', added.id, {credentialId});

  return added;
}
