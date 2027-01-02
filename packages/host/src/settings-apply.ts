import {
  BIFROST_PROVIDER_ID,
  claudeCliAuthSchema,
  claudeCliRefresh,
  configFromCatalog,
  configFromCatalogModel,
  configFromOpenAICompatibleModel,
  discoverBifrostModels,
  discoverChatGptSubscriptionModels,
  discoverClaudeSubscriptionModels,
  discoverOpenAICompatibleModels,
  isKeylessOpenAICompatible,
  isLocalBaseURL,
  isLocalProvider,
  localProviderDef,
  listProviders,
  type ModelConfig,
  ModelUnavailableError,
  minimalReasoning,
  resolveModel,
  testModelConnection,
} from '@n8n-werk/core';
import type {SettingsRequest} from '@n8n-werk/protocol';

import type {AppContext} from './app-context';
import {propagateBotPolicy} from './composition/bots';
import {chatgptSubscriptionProbeModels} from './stores/settings-store';
import {modelOwnSettings} from './threads/thread-defaults';

/** What changing settings touches: the stores, the live threads that pick changes up, and the views pushed out. */
export type SettingsDeps = Pick<
  AppContext,
  | 'settings'
  | 'store'
  | 'threads'
  | 'catalog'
  | 'broadcastSession'
  | 'broadcastSettings'
> &
  Partial<Pick<AppContext, 'bots' | 'telemetry' | 'env'>>;

/**
 * Applies a settings change from any client: the settings page, a proposal card, or the agent's tool.
 * Sessions it affects pick it up from their next message.
 */
export function applySettings(
  ctx: SettingsDeps,
  req: SettingsRequest,
  source: 'user' | 'agent' = 'user',
): void {
  const {settings, store, threads} = ctx;
  // A new or replaced key is checked straight away, so its card can say whether it works.
  let checkSoon: string | undefined;

  switch (req.type) {
    case 'settings.setPolicy':
      // What new threads start with, Read-only included: a thread keeps its own, changed in its composer. Only older
      // threads that never had one of their own follow it, from their next action.
      settings.update({policy: req.policy});
      threads.applyPolicy();
      break;

    case 'settings.setThreadAccess':
      setThreadAccess(ctx, req);
      break;

    case 'settings.addRule':
      settings.addRules([req.rule]);
      break;
    case 'settings.removeRule':
      settings.removeRule(req.rule);
      break;
    case 'settings.selectModel':
      selectModel(ctx, req);
      break;

    case 'settings.setThreadContext': {
      const thread = store.thread(req.threadId);
      if (!thread) throw new Error('Thread not found.');
      const model = settings.modelFor(thread.modelId);
      // Kept even at the full window, since it then overrides a lower cap set on the model.
      const limit =
        req.contextLimit === null || !model
          ? undefined
          : Math.min(req.contextLimit, model.contextWindow);

      store.updateThread(req.threadId, {contextLimit: limit});
      break;
    }

    case 'settings.setThreadSubagentModel':
      if (!store.thread(req.threadId)) throw new Error('Thread not found.');
      if (req.modelId !== null && !settings.model(req.modelId))
        throw new Error('Model not found.');
      store.updateThread(req.threadId, {
        subagentModelId: req.modelId ?? undefined,
      });

      break;

    case 'settings.setThreadSubagentEffort':
      if (!store.thread(req.threadId)) throw new Error('Thread not found.');
      // Kept even when the subagent model has no such level: it applies again once they run on one that does.
      store.updateThread(req.threadId, {
        subagentEffort: req.effort ?? undefined,
      });

      break;

    case 'settings.addModels':
      settings.addModels(req.models, ctx.catalog);
      break;
    case 'settings.updateModel':
      settings.updateModel(req.modelId, req.update);
      break;
    case 'settings.removeModel':
      settings.removeModel(req.modelId);
      break;
    case 'settings.addCredential':
      checkSoon = settings.addCredential(
        req.credential,
        listProviders(ctx.catalog),
      );

      ctx.telemetry?.track('provider_connected', {
        provider: req.credential.providerId,
        billing: 'api',
        source,
      });

      break;
    case 'settings.updateCredential':
      settings.updateCredential(req.credentialId, req.update);
      if (
        req.update.apiKey !== undefined ||
        req.update.baseURL !== undefined ||
        req.update.project !== undefined ||
        req.update.location !== undefined ||
        req.update.headers !== undefined
      )
        checkSoon = req.credentialId;
      break;
    case 'settings.removeCredential':
      settings.removeCredential(req.credentialId, req.keepModels);
      break;
    case 'settings.setTheme':
      // Only the windows care: no session needs rebuilding.
      settings.setTheme(req.theme);
      ctx.broadcastSettings();

      return;
    case 'settings.setIconTheme':
      settings.setIconTheme(req.iconTheme);
      ctx.broadcastSettings();

      return;
  }

  // In a thread, a model and its effort/fast are that thread's; outside one, a new effort/fast is the model's, for new threads.
  if (
    req.type === 'settings.selectModel' &&
    (req.threadId || (!req.effort && req.fast === undefined))
  ) {
    if (req.threadId) threads.invalidate(req.threadId);
  } else if (
    req.type === 'settings.setThreadContext' ||
    req.type === 'settings.setThreadSubagentModel' ||
    req.type === 'settings.setThreadSubagentEffort' ||
    req.type === 'settings.setThreadAccess'
  ) {
    // A new network needs a new sandbox; the policy has already reached the live session.
    threads.invalidate(req.threadId);
  } else {
    threads.invalidateAll();
  }

  if (checkSoon && !ctx.env?.ephemeral) startCredentialCheck(ctx, checkSoon);

  // Settings don't change what the thread did, so its events stay out of the push.
  ctx.broadcastSession(false);
  ctx.broadcastSettings();
}

/**
 * Runs a thread on the model, or sets the model new threads start on. A thread that switches model takes the new one's
 * effort and context window as they are now, since its own were for the old model; `effort`, when given, is the
 * thread's, or else the model's.
 */
function selectModel(
  {settings, store}: Pick<SettingsDeps, 'settings' | 'store'>,
  req: Extract<SettingsRequest, {type: 'settings.selectModel'}>,
): void {
  const model = settings.model(req.modelId);
  if (!model) throw new Error('Model not found.');
  const thread = req.threadId ? store.thread(req.threadId) : undefined;
  if (req.threadId && !thread) throw new Error('Thread not found.');
  settings.update({defaultModelId: req.modelId});

  if (!thread) {
    if (req.effort !== undefined || req.fast !== undefined)
      settings.updateModel(req.modelId, {
        ...(req.effort !== undefined && {effort: req.effort}),
        ...(req.fast !== undefined && {fast: req.fast}),
      });

    return;
  }

  const switched = settings.modelFor(thread.modelId)?.id !== model.id;
  store.updateThread(thread.id, {
    modelId: req.modelId,
    ...(switched && modelOwnSettings(model)),
    ...(req.effort !== undefined && {effort: req.effort}),
    ...(req.fast !== undefined && {fast: req.fast}),
  });
}

/** Each thread keeps its own policy, network and effort; a bot thread's policy also stays in sync with its bot and active children. */
function setThreadAccess(
  {store, threads, bots}: Pick<SettingsDeps, 'store' | 'threads' | 'bots'>,
  req: Extract<SettingsRequest, {type: 'settings.setThreadAccess'}>,
): void {
  const thread = store.thread(req.threadId);
  if (!thread) throw new Error('Thread not found.');
  const policyChanged = Boolean(req.policy && thread.policy !== req.policy);

  store.updateThread(req.threadId, {
    ...(req.policy && {policy: req.policy}),
    ...(req.network && {network: req.network}),
    ...(req.effort && {effort: req.effort}),
    ...(req.fast !== undefined && {fast: req.fast}),
  });

  // The policy reaches the live session at once, so a waiting turn's next action follows it.
  if (req.policy) {
    threads.applyPolicy(req.threadId);
    const bot = bots?.ofThread(req.threadId);

    if (bots && bot) {
      const botPolicyChanged = bots.setPolicy(bot.id, req.policy);

      if (policyChanged || botPolicyChanged) {
        propagateBotPolicy({store, threads}, bot, req.policy);
      }
    }
  }
}

/**
 * Sends a tiny test call through a credential and records the outcome as its status, broadcasting
 * as it starts and ends. Returns at once; a credential with no model to test with stays untested.
 */
function startOpenAICompatibleCredentialCheck(
  ctx: Pick<SettingsDeps, 'settings' | 'catalog' | 'broadcastSettings'>,
  id: string,
  target: NonNullable<
    ReturnType<SettingsDeps['settings']['credentialDiscoveryTarget']>
  >,
  oaiBaseURL: string,
  probe?: ReturnType<SettingsDeps['settings']['credentialProbe']>,
): void {
  const {settings} = ctx;
  const fingerprint = probe?.fingerprint ?? target.fingerprint;
  const keys = probe?.keys ?? {
    ...(target.apiKey
      ? {model: target.apiKey}
      : isKeylessOpenAICompatible(target.providerId, target.adapter)
        ? {keyless: true}
        : {}),
    ...(target.headers ? {headers: target.headers} : {}),
  };

  const usesLocalTimeout =
    isLocalProvider(target.providerId) || isLocalBaseURL(oaiBaseURL);

  settings.setCredentialCheck(id, 'checking');

  void (async () => {
    try {
      const discovered = await discoverOpenAICompatibleModels(
        oaiBaseURL,
        target.apiKey,
        target.providerId,
        ctx.catalog,
        {providerName: target.name, headers: target.headers},
      );

      // Before any model is selected for a custom endpoint, /models discovery validates
      // reachability and auth without speculatively probing an unchosen model (which may
      // be unloaded or return 500 on a multi-model local server).
      if (!probe) {
        if (discovered && discovered.length > 0) {
          settings.setCredentialCheck(id, {
            ok: true,
            fingerprint,
            models: discovered,
          });
        } else {
          settings.clearCredentialCheck(id);
        }

        ctx.broadcastSettings();

        return;
      }

      const candidates: ModelConfig[] = [];

      if (discovered && discovered.length > 0) {
        settings.setDiscoveredModels(id, discovered, fingerprint);
        const seen = new Set<string>();

        if (discovered.some(m => m.id === probe.config.modelId)) {
          candidates.push(probe.config);
          seen.add(probe.config.modelId);
        }

        for (const m of discovered) {
          if (candidates.length >= 3) break;
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          const cfg =
            configFromCatalog(ctx.catalog, target.providerId, m.id) ??
            configFromOpenAICompatibleModel(
              target.providerId,
              target.name,
              m.id,
              ctx.catalog,
              m,
              oaiBaseURL,
            );

          candidates.push({...cfg, baseURL: oaiBaseURL});
        }
      } else {
        candidates.push(probe.config);
      }

      let lastError: unknown;

      for (const candidate of candidates) {
        try {
          await testModelConnection({
            ...resolveModel(minimalReasoning(candidate), keys, {}),
            ...(usesLocalTimeout ? {timeoutMs: 60_000} : {}),
          });

          settings.setCredentialCheck(id, {
            ok: true,
            fingerprint,
            ...(discovered ? {models: discovered} : {}),
          });

          ctx.broadcastSettings();

          return;
        } catch (err: unknown) {
          lastError = err;

          if (!(err instanceof ModelUnavailableError)) {
            throw err;
          }
        }
      }

      throw lastError;
    } catch (err: unknown) {
      settings.setCredentialCheck(id, {
        ok: false,
        message: err instanceof Error ? err.message : 'The check failed.',
        fingerprint,
      });
    }

    ctx.broadcastSettings();
  })();
}

export function startCredentialCheck(
  ctx: Pick<SettingsDeps, 'settings' | 'catalog' | 'broadcastSettings'> & {
    threads?: {invalidateAll(): void};
  },
  id: string,
): void {
  const {settings} = ctx;
  const probe = settings.credentialProbe(id, ctx.catalog);
  const target = settings.credentialDiscoveryTarget(id);

  if (!probe) {
    if (
      target?.providerId === BIFROST_PROVIDER_ID &&
      target.baseURL &&
      target.apiKey
    ) {
      settings.setCredentialCheck(id, 'checking');
      void discoverBifrostModels(target.baseURL, target.apiKey, ctx.catalog, {
        headers: target.headers,
      })
        .then(
          models => ({ok: true, models}),
          (err: unknown) => ({
            ok: false,
            message: err instanceof Error ? err.message : 'The check failed.',
          }),
        )
        .then(result => {
          settings.setCredentialCheck(id, {
            ...result,
            fingerprint: target.fingerprint,
          });

          ctx.broadcastSettings();
        });

      return;
    }

    if (
      target &&
      target.adapter === 'openai-compatible' &&
      !target.authKind &&
      target.providerId !== BIFROST_PROVIDER_ID &&
      (target.apiKey ||
        isKeylessOpenAICompatible(target.providerId, target.adapter))
    ) {
      const oaiBaseURL =
        target.baseURL ??
        ctx.catalog[target.providerId]?.baseURL ??
        localProviderDef(target.providerId)?.defaultBaseURL;

      if (oaiBaseURL) {
        startOpenAICompatibleCredentialCheck(ctx, id, target, oaiBaseURL);
      }
    }

    return;
  }

  settings.setCredentialCheck(id, 'checking');

  if (probe.keys.subscription?.kind === 'claude-cli') {
    void (async () => {
      let fingerprint = probe.fingerprint;
      let discoveredModels:
        | Awaited<ReturnType<typeof discoverClaudeSubscriptionModels>>
        | undefined;

      try {
        if (await settings.refresh()) ctx.threads?.invalidateAll();
        const target = settings.credentialDiscoveryTarget(id);

        if (!target || target.authKind !== 'claude-subscription') {
          settings.setCredentialCheck(id, {ok: false, fingerprint});
          ctx.broadcastSettings();

          return;
        }

        fingerprint = target.fingerprint;

        if (!target.usable) {
          settings.setCredentialCheck(id, {
            ok: false,
            message:
              'Claude subscription credentials are not available on this device.',
            fingerprint,
          });

          ctx.broadcastSettings();

          return;
        }

        const stored = claudeCliAuthSchema.safeParse(
          settings.subscriptionSecret(id),
        ).data;

        if (stored) {
          const refreshed = await claudeCliRefresh(stored);
          if (await settings.refresh()) ctx.threads?.invalidateAll();
          const nextFingerprint = settings.refreshSubscriptionMetadata(
            id,
            {
              accountEmail: refreshed.email,
              accountPlan: refreshed.plan,
              secretJson: JSON.stringify(refreshed),
            },
            fingerprint,
          );

          if (!nextFingerprint) {
            settings.setCredentialCheck(id, {ok: false, fingerprint});
            startCredentialCheck(ctx, id);
            ctx.broadcastSettings();

            return;
          }

          fingerprint = nextFingerprint;

          discoveredModels = await discoverClaudeSubscriptionModels(
            refreshed.configDir,
            ctx.catalog,
          );
        }

        if (await settings.refresh()) ctx.threads?.invalidateAll();
        const refreshedProbe = settings.credentialProbe(id, ctx.catalog);

        if (
          !refreshedProbe ||
          refreshedProbe.keys.subscription?.kind !== 'claude-cli'
        ) {
          settings.setCredentialCheck(id, {
            ok: false,
            message:
              'Claude subscription credentials are not available on this device.',
            fingerprint,
          });

          ctx.broadcastSettings();

          return;
        }

        if (refreshedProbe.fingerprint !== fingerprint) {
          settings.setCredentialCheck(id, {ok: false, fingerprint});
          ctx.broadcastSettings();

          return;
        }

        const probeConfig =
          discoveredModels &&
          discoveredModels.length > 0 &&
          !discoveredModels.some(m => m.id === refreshedProbe.config.modelId)
            ? (configFromCatalog(
                ctx.catalog,
                refreshedProbe.config.providerId,
                discoveredModels[0]!.id,
              ) ??
              configFromCatalogModel(
                ctx.catalog[refreshedProbe.config.providerId] ?? {
                  id: refreshedProbe.config.providerId,
                  name: refreshedProbe.config.providerName,
                  adapter: refreshedProbe.config.adapter,
                  baseURL: refreshedProbe.config.baseURL,
                },
                discoveredModels[0]!,
              ))
            : refreshedProbe.config;

        await testModelConnection(
          resolveModel(
            minimalReasoning({
              ...probeConfig,
              baseURL: refreshedProbe.config.baseURL,
            }),
            refreshedProbe.keys,
            {},
          ),
        );

        if (await settings.refresh()) ctx.threads?.invalidateAll();
        settings.setCredentialCheck(id, {
          ok: true,
          fingerprint,
          ...(discoveredModels ? {models: discoveredModels} : {}),
        });
      } catch (err: unknown) {
        try {
          if (await settings.refresh()) ctx.threads?.invalidateAll();
        } catch {}

        settings.setCredentialCheck(id, {
          ok: false,
          message: err instanceof Error ? err.message : 'The check failed.',
          fingerprint,
        });
      }

      ctx.broadcastSettings();
    })();

    return;
  }

  if (probe.keys.subscription?.kind === 'chatgpt-oauth') {
    const subscription = probe.keys.subscription;

    void (async () => {
      try {
        const discoveredModels = await discoverChatGptSubscriptionModels(
          subscription.getAccessToken,
          ctx.catalog,
        );

        const candidates = [
          ...(discoveredModels?.length
            ? discoveredModels
                .map(model =>
                  configFromCatalog(
                    ctx.catalog,
                    probe.config.providerId,
                    model.id,
                  ),
                )
                .filter((m): m is ModelConfig => Boolean(m))
                .slice(0, 4)
            : []),
          probe.config,
          ...chatgptSubscriptionProbeModels(ctx.catalog)
            .filter(modelId => modelId !== probe.config.modelId)
            .map(modelId =>
              configFromCatalog(ctx.catalog, probe.config.providerId, modelId),
            )
            .filter((m): m is ModelConfig => Boolean(m)),
        ];

        const seen = new Set<string>();
        const uniqueCandidates = candidates.filter(c => {
          if (seen.has(c.modelId)) return false;
          seen.add(c.modelId);

          return true;
        });

        let lastError: unknown;

        for (const candidate of uniqueCandidates) {
          try {
            await testModelConnection(
              resolveModel(
                minimalReasoning({
                  ...candidate,
                  baseURL: probe.config.baseURL,
                }),
                probe.keys,
                {},
              ),
            );

            settings.setCredentialCheck(id, {
              ok: true,
              fingerprint: probe.fingerprint,
              ...(discoveredModels ? {models: discoveredModels} : {}),
            });

            ctx.broadcastSettings();

            return;
          } catch (err: unknown) {
            lastError = err;
            const message = err instanceof Error ? err.message : '';

            if (
              !/not supported|isn't available on your subscription plan/i.test(
                message,
              )
            ) {
              throw err;
            }
          }
        }

        throw lastError;
      } catch (err: unknown) {
        settings.setCredentialCheck(id, {
          ok: false,
          message: err instanceof Error ? err.message : 'The check failed.',
          fingerprint: probe.fingerprint,
        });
      }

      ctx.broadcastSettings();
    })();

    return;
  }

  if (
    target &&
    target.adapter === 'openai-compatible' &&
    !target.authKind &&
    target.providerId !== BIFROST_PROVIDER_ID &&
    (probe.keys.model ||
      isKeylessOpenAICompatible(target.providerId, target.adapter))
  ) {
    const oaiBaseURL =
      probe.config.baseURL ??
      target.baseURL ??
      ctx.catalog[target.providerId]?.baseURL ??
      localProviderDef(target.providerId)?.defaultBaseURL;

    if (oaiBaseURL) {
      startOpenAICompatibleCredentialCheck(ctx, id, target, oaiBaseURL, probe);

      return;
    }
  }

  void testModelConnection(
    resolveModel(minimalReasoning(probe.config), probe.keys, {}),
  )
    .then(
      () => ({ok: true}),
      (err: unknown) => ({
        ok: false,
        message: err instanceof Error ? err.message : 'The check failed.',
      }),
    )
    .then(result => {
      settings.setCredentialCheck(id, {
        ...result,
        fingerprint: probe.fingerprint,
      });

      ctx.broadcastSettings();
    });
}
