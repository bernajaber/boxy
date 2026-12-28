import type {SubscriptionProvider} from '@n8n-werk/protocol';
import type {HostErrorInfo} from '@n8n-werk/protocol/host-api/errors';
import type {
  AppSettings,
  CatalogModelSummary,
  DetectedLocalProvider,
  ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import type {ManualChatGptPending} from '@/features/settings/use-chatgpt-manual-sign-in';
import {host, local, subscriptionSignIn} from '@/lib/host';
import {ipcError} from '@/lib/ipc-error';
import {capitalize} from '@/lib/model-format';

import {
  BIFROST,
  type ClaudeSessionInfo,
  LOCAL,
  type ProviderId,
  type ProviderRow,
} from './connect-step';
import {
  defaultModel,
  MAJOR_PROVIDERS,
  providerToSwitchTo,
} from './default-model';

/** The providers shown in the segmented picker; the rest sit behind "All providers". */
const PINNED: readonly {
  id: ProviderId;
  name: string;
  hint: string;
  keyUrl?: string;
}[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    hint: 'Claude Opus, Sonnet, Haiku',
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    hint: 'GPT-6 family',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'google',
    name: 'Google',
    hint: 'Gemini 4 & Flash',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    hint: 'Hundreds of models, one key',
    keyUrl: 'https://openrouter.ai/keys',
  },
  {
    id: BIFROST,
    name: 'Bifrost',
    hint: 'AI gateway with virtual keys',
  },
];

const CUSTOM_ROW: ProviderRow = {
  id: LOCAL,
  name: 'Custom',
  detail: 'Ollama, LM Studio, vLLM…',
};

/** The window a custom local model gets until the user sets it in Settings. */
const LOCAL_CONTEXT = 32_768;

const isMajor = (id: ProviderId) =>
  (MAJOR_PROVIDERS as readonly string[]).includes(id);

const isLocalProvider = (id: ProviderId) =>
  id === 'ollama' || id === 'lmstudio';

const defaultLocalURL = (id: ProviderId): string =>
  id === 'lmstudio'
    ? 'http://localhost:1234/v1'
    : id === 'ollama'
      ? 'http://localhost:11434/v1'
      : '';

/** One connection per provider and sign-in method, so a subscription and an API key can sit side by side. */
const connectionKey = (id: ProviderId, mode: 'subscription' | 'api-key') =>
  subscriptionSignIn(id) !== null && mode === 'subscription'
    ? `${id}:subscription`
    : id;

/** What the connect step shows for a provider that already connected, to bring back on returning to it. */
interface Connection {
  credentialId: string;
  catalog: CatalogModelSummary[];
  modelId: string;
  connectedModel: string | null;
  /** The settings id of the enabled model, to make it the default again. */
  defaultModelId: string | null;
  connectedAccount: ClaudeSessionInfo | null;
  baseURL?: string;
}

const providerRow = (p: ProviderSummary): ProviderRow => ({
  id: p.id,
  name: p.name,
  detail: `${p.modelCount} ${p.modelCount === 1 ? 'model' : 'models'}`,
});

/** What a successful connect leads to: done (a default model is set), or a model still to pick. */
export type ConnectOutcome = 'done' | 'pick-model';

/**
 * Connecting an AI provider: the provider picker, subscription sign-in or key check, and setting a default model.
 * Shared by onboarding and the in-app "Connect an AI model" screen, so both behave the same.
 */
export function useModelConnect({
  settings,
  onSettings,
}: {
  settings: AppSettings;
  onSettings: (s: AppSettings) => void;
}) {
  const [provider, setProvider] = useState<ProviderId>('anthropic');
  const [authMode, setAuthMode] = useState<'subscription' | 'api-key'>(
    'subscription',
  );

  const [apiKey, setApiKey] = useState('');
  const [localBaseURL, setLocalBaseURL] = useState('');
  const [bifrostBaseURL, setBifrostBaseURL] = useState('');
  const baseURL = provider === BIFROST ? bifrostBaseURL : localBaseURL;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The code and raw detail the host sent with `error`, e.g. which Claude Code problem it is. */
  const [errorInfo, setErrorInfo] = useState<HostErrorInfo | undefined>();
  const [credentialId, setCredentialId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogModelSummary[]>([]);
  const [modelId, setModelId] = useState('');
  const [connectedModel, setConnectedModel] = useState<string | null>(null);
  const [connectedAccount, setConnectedAccount] =
    useState<ClaudeSessionInfo | null>(null);

  const [defaultModelId, setDefaultModelId] = useState<string | null>(null);

  const [detectedClaudeSession, setDetectedClaudeSession] =
    useState<ClaudeSessionInfo | null>(null);

  const [catalogProviders, setCatalogProviders] = useState<ProviderSummary[]>(
    [],
  );

  const [detectedLocal, setDetectedLocal] = useState<DetectedLocalProvider[]>(
    [],
  );

  const [showOthers, setShowOthers] = useState(false);
  /** The provider picked from the full list, kept alongside the pinned ones. */
  const [extra, setExtra] = useState<ProviderId | null>(null);

  // Track mount lifetime and active connection attempt so polling/timers cancel cleanly on unmount or reset.
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);
  const activeSignInRef = useRef<SubscriptionProvider | null>(null);
  const signInCanceledRef = useRef(false);
  const manualSessionIdRef = useRef<string | null>(null);
  const manualAuthPendingRef = useRef(false);
  const [manualChatGpt, setManualChatGpt] =
    useState<ManualChatGptPending | null>(null);

  const [manualCallbackUrl, setManualCallbackUrl] = useState('');
  /** Connections made on this screen that aren't the one showing. */
  const connectionsRef = useRef(new Map<string, Connection>());

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      const active = activeSignInRef.current;

      if (active) {
        signInCanceledRef.current = true;
        activeSignInRef.current = null;
        void host.cancelSubscriptionSignIn(active);
      }

      const manualId = manualSessionIdRef.current;

      if (manualId) {
        manualSessionIdRef.current = null;
        void host.cancelChatGptSignIn(manualId).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    let active = true;

    void host
      .getProviders()
      .then(list => {
        if (active) setCatalogProviders(list);
      })
      .catch(() => {});

    if (local()) {
      void host
        .detectLocalProviders()
        .then(found => {
          if (active) setDetectedLocal(found);
        })
        .catch(() => {});
    }

    if (subscriptionSignIn('anthropic') === 'host') {
      void host
        .subscriptionCliStatus('anthropic')
        .then(status => {
          if (!active) return;
          setDetectedClaudeSession(
            status
              ? {
                  email: status.email,
                  plan: status.plan ? capitalize(status.plan) : undefined,
                }
              : null,
          );
        })
        .catch(() => {});
    }

    return () => {
      active = false;
    };
  }, []);

  const needsModel = !isMajor(provider);

  const pinned = useMemo(
    () =>
      PINNED.filter(
        p => p.id !== 'openrouter' || catalogProviders.some(c => c.id === p.id),
      ),
    [catalogProviders],
  );

  const providerInfo = useMemo(() => {
    const pinnedInfo = PINNED.find(p => p.id === provider);

    return {
      name:
        provider === LOCAL
          ? 'Custom'
          : (pinnedInfo?.name ??
            catalogProviders.find(p => p.id === provider)?.name ??
            provider),
      keyUrl: pinnedInfo?.keyUrl,
    };
  }, [provider, catalogProviders]);

  const pinnedRows = useMemo<ProviderRow[]>(
    () => pinned.map(p => ({id: p.id, name: p.name, detail: p.hint})),
    [pinned],
  );

  const shownTabs = useMemo<ProviderRow[]>(() => {
    const extraSummary =
      extra && extra !== LOCAL
        ? catalogProviders.find(p => p.id === extra)
        : undefined;

    const extraRow =
      extra === LOCAL
        ? CUSTOM_ROW
        : extraSummary
          ? providerRow(extraSummary)
          : null;

    if (!extraRow) return pinnedRows;

    // Keep the segmented control to the same slot count so provider names don't truncate.
    return [
      ...pinnedRows.slice(0, Math.max(pinnedRows.length - 1, 0)),
      extraRow,
    ];
  }, [pinnedRows, extra, catalogProviders]);

  const allProviders = useMemo<ProviderRow[]>(() => {
    const detectedMap = new Map<string, DetectedLocalProvider>(
      detectedLocal.filter(s => s.running).map(s => [s.providerId, s] as const),
    );

    const others = catalogProviders
      .filter(p => !PINNED.some(x => x.id === p.id))
      .sort(
        (a, b) => Number(detectedMap.has(b.id)) - Number(detectedMap.has(a.id)),
      )
      .map((p): ProviderRow => {
        const det = detectedMap.get(p.id);

        if (det) {
          return {
            id: p.id,
            name: p.name,
            detail: `Running · ${det.modelCount} ${det.modelCount === 1 ? 'model' : 'models'}`,
          };
        }

        if (p.id === 'ollama') {
          return {id: p.id, name: p.name, detail: 'Local models · Ollama'};
        }

        if (p.id === 'lmstudio') {
          return {id: p.id, name: p.name, detail: 'Local models · LM Studio'};
        }

        return providerRow(p);
      });

    return [...pinnedRows, ...others, CUSTOM_ROW];
  }, [pinnedRows, catalogProviders, detectedLocal]);

  /** Changing the URL or key after connecting drops the saved credential so Connect starts over. */
  const resetConnection = useCallback(() => {
    attemptRef.current += 1;
    setError(null);
    setErrorInfo(undefined);
    setConnectedModel(null);
    setConnectedAccount(null);
    setDefaultModelId(null);
    if (!credentialId) return;
    const stale = credentialId;
    setCredentialId(null);
    setCatalog([]);
    setModelId('');
    void host
      .settings({
        type: 'settings.removeCredential',
        credentialId: stale,
        keepModels: true,
      })
      .then(s => {
        if (mountedRef.current) onSettings(s);
      })
      .catch(() => {});
  }, [credentialId, onSettings]);

  /**
   * Moves to another provider or sign-in method. A working connection is kept, and shown again on coming back;
   * one that never got as far as working is dropped. Without `restore` the target starts empty.
   */
  const clearManualChatGpt = useCallback(() => {
    const manualId = manualSessionIdRef.current;
    manualSessionIdRef.current = null;
    setManualChatGpt(null);
    setManualCallbackUrl('');

    if (manualId) {
      void host.cancelChatGptSignIn(manualId).catch(() => {});
    }
  }, []);

  const switchConnection = useCallback(
    (id: ProviderId, mode: 'subscription' | 'api-key', restore = true) => {
      const works =
        connectedModel !== null || (credentialId !== null && needsModel);

      if (credentialId && works) {
        connectionsRef.current.set(connectionKey(provider, authMode), {
          credentialId,
          catalog,
          modelId,
          connectedModel,
          defaultModelId,
          connectedAccount,
          ...(provider === BIFROST
            ? {baseURL: bifrostBaseURL}
            : isLocalProvider(provider) || provider === LOCAL
              ? {baseURL: localBaseURL}
              : {}),
        });
      } else {
        resetConnection();
      }

      const key = connectionKey(id, mode);
      const next = restore ? connectionsRef.current.get(key) : undefined;
      // The one showing lives in state only, so an edit can't leave a deleted credential behind here.
      if (next) connectionsRef.current.delete(key);
      attemptRef.current += 1;
      setError(null);
      setErrorInfo(undefined);
      setCredentialId(next?.credentialId ?? null);
      setCatalog(next?.catalog ?? []);
      setModelId(next?.modelId ?? '');
      setConnectedModel(next?.connectedModel ?? null);
      setDefaultModelId(next?.defaultModelId ?? null);
      setConnectedAccount(next?.connectedAccount ?? null);
      clearManualChatGpt();

      if (next?.baseURL !== undefined) {
        if (id === BIFROST) setBifrostBaseURL(next.baseURL);
        else if (isLocalProvider(id) || id === LOCAL)
          setLocalBaseURL(next.baseURL);
      }

      return Boolean(next);
    },
    [
      provider,
      authMode,
      needsModel,
      credentialId,
      catalog,
      modelId,
      connectedModel,
      defaultModelId,
      connectedAccount,
      bifrostBaseURL,
      localBaseURL,
      resetConnection,
      clearManualChatGpt,
    ],
  );

  const pickProvider = useCallback(
    (id: ProviderId, clearKey = true, mode = authMode, restore = true) => {
      if (id === provider) return;
      const restored = switchConnection(id, mode, restore);
      setProvider(id);
      if (clearKey) setApiKey('');

      if (!restored) {
        if (isLocalProvider(id)) {
          const det = detectedLocal.find(s => s.running && s.providerId === id);
          setLocalBaseURL(det?.baseURL ?? defaultLocalURL(id));
        } else if (id === LOCAL) {
          setLocalBaseURL('');
        }
      }

      if (!PINNED.some(p => p.id === id)) setExtra(id);
      else if (id === 'openrouter' || id === BIFROST) setExtra(null);
    },
    [provider, authMode, switchConnection, detectedLocal],
  );

  const handleKeyChange = useCallback(
    (v: string) => {
      setApiKey(v);
      const detected = providerToSwitchTo(v, provider);

      if (
        detected &&
        (detected !== 'openrouter' ||
          catalogProviders.some(c => c.id === 'openrouter'))
      ) {
        // A pasted key is a new connection, to be checked even if this provider already has one.
        pickProvider(detected, false, 'api-key', false);
        setAuthMode('api-key');
      } else {
        resetConnection();
      }
    },
    [resetConnection, provider, catalogProviders, pickProvider],
  );

  const handleAuthModeChange = useCallback(
    (next: 'subscription' | 'api-key') => {
      if (next === authMode) return;
      switchConnection(provider, next);
      setAuthMode(next);
    },
    [authMode, provider, switchConnection],
  );

  const cancelSignIn = useCallback(() => {
    const active = activeSignInRef.current;
    const authPending =
      active !== null ||
      manualAuthPendingRef.current ||
      manualSessionIdRef.current !== null;

    if (authPending) {
      attemptRef.current += 1;
    }

    if (active) {
      signInCanceledRef.current = true;
      activeSignInRef.current = null;
      void host.cancelSubscriptionSignIn(active);
    }

    clearManualChatGpt();
    setError(null);
    setErrorInfo(undefined);
  }, [clearManualChatGpt]);

  const handleBaseURLChange = useCallback(
    (v: string) => {
      resetConnection();
      if (provider === BIFROST) setBifrostBaseURL(v);
      else setLocalBaseURL(v);
    },
    [resetConnection, provider],
  );

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setErrorInfo(undefined);

    try {
      await work();
    } catch (err) {
      if (mountedRef.current) {
        const failed = ipcError(err);
        setError(failed.message);
        setErrorInfo(failed.info);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  /** Adds a model on the new credential and makes it the default. */
  const enableModel = useCallback(
    async (
      input: Parameters<typeof host.addModels>[0][number],
      credential: string,
    ) => {
      let s = await host.addModels([input]);
      const added = s.models.find(
        m => m.credentialId === credential && m.modelId === input.modelId,
      );

      if (added) s = await host.updateSettings({defaultModelId: added.id});

      if (mountedRef.current) {
        setDefaultModelId(added?.id ?? null);
        onSettings(s);
      }

      return added?.name ?? input.modelId;
    },
    [onSettings],
  );

  /**
   * Waits for the host's credential verification call to settle, respecting unmount and reset cancellation.
   */
  const waitForCheck = useCallback(
    async (id: string, attempt: number) => {
      const startedAt = Date.now();

      for (;;) {
        if (!mountedRef.current || attemptRef.current !== attempt) {
          return undefined;
        }

        const s = await host.getSettings();

        if (!mountedRef.current || attemptRef.current !== attempt) {
          return undefined;
        }

        const credential = s.credentials.find(c => c.id === id);
        // Local servers may cold-load a model (host allows 60s per candidate, up to 3 candidates).
        const timeoutMs =
          credential?.isLocal || isLocalProvider(provider) || provider === LOCAL
            ? 190_000
            : 40_000;

        if (
          credential?.status !== 'checking' ||
          Date.now() > startedAt + timeoutMs
        ) {
          onSettings(s);

          return credential;
        }

        await new Promise(r => setTimeout(r, 300));
      }
    },
    [onSettings, provider],
  );

  const isSubscriptionProvider = subscriptionSignIn(provider) !== null;

  const useSubscription = isSubscriptionProvider && authMode === 'subscription';

  /** Connects the picked provider; resolves to what comes next, or undefined when it failed or was superseded. */
  const connect = useCallback(async (): Promise<ConnectOutcome | undefined> => {
    let outcome: ConnectOutcome | undefined;

    await run(async () => {
      const attempt = ++attemptRef.current;
      const before = new Set(settings.credentials.map(c => c.id));

      if (
        useSubscription &&
        (provider === 'anthropic' || provider === 'openai')
      ) {
        let s: AppSettings;

        if (subscriptionSignIn(provider) === 'callback-url') {
          const activeManualId = manualSessionIdRef.current;

          if (!activeManualId) {
            manualAuthPendingRef.current = true;
            let started;

            try {
              started = await host.startChatGptSignIn();
            } finally {
              manualAuthPendingRef.current = false;
            }

            if (!mountedRef.current || attemptRef.current !== attempt) {
              void host.cancelChatGptSignIn(started.sessionId).catch(() => {});

              return;
            }

            manualSessionIdRef.current = started.sessionId;
            setManualChatGpt({
              sessionId: started.sessionId,
              authorizeUrl: started.authorizeUrl,
              retried: false,
            });

            setManualCallbackUrl('');
            window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');

            return;
          }

          const trimmed = manualCallbackUrl.trim();
          if (!trimmed) return;

          let result;

          manualAuthPendingRef.current = true;

          try {
            result = await host.completeChatGptSignIn(activeManualId, trimmed);
          } catch (err) {
            const message = ipcError(err).message;
            const recoverable =
              message.includes('Paste the full callback URL') ||
              message.includes('does not match the current sign-in session');

            if (!recoverable) {
              manualSessionIdRef.current = null;
              setManualChatGpt(null);
              setManualCallbackUrl('');
            }

            throw err;
          } finally {
            manualAuthPendingRef.current = false;
          }

          if (!mountedRef.current || attemptRef.current !== attempt) return;

          if (result.status === 'retry') {
            manualSessionIdRef.current = result.sessionId;
            setManualChatGpt({
              sessionId: result.sessionId,
              authorizeUrl: result.authorizeUrl,
              retried: true,
            });

            setManualCallbackUrl('');
            window.open(result.authorizeUrl, '_blank', 'noopener,noreferrer');

            return;
          }

          manualSessionIdRef.current = null;
          setManualChatGpt(null);
          setManualCallbackUrl('');
          s = result.settings;
        } else {
          signInCanceledRef.current = false;
          activeSignInRef.current = provider;

          try {
            s = await host.signInSubscription(provider);
          } catch (err) {
            if (signInCanceledRef.current) return;
            throw err;
          } finally {
            if (activeSignInRef.current === provider) {
              activeSignInRef.current = null;
            }
          }
        }

        if (!mountedRef.current || attemptRef.current !== attempt) return;
        onSettings(s);

        const expectedAuthKind =
          provider === 'anthropic'
            ? 'claude-subscription'
            : 'chatgpt-subscription';

        const credential =
          s.credentials.find(c => !before.has(c.id)) ??
          s.credentials.find(c => c.authKind === expectedAuthKind);

        if (!credential) {
          throw new Error(
            "The subscription connected, but Boxy couldn't find it again. Check Settings → Models.",
          );
        }

        setCredentialId(credential.id);

        let models: CatalogModelSummary[] = [];

        if (provider === 'anthropic') {
          models = await host
            .discoverCredentialModels(credential.id)
            .catch(() => []);
        }

        if (models.length === 0) {
          models =
            (await host.getCatalog()).find(p => p.id === provider)?.models ??
            [];
        }

        if (!mountedRef.current || attemptRef.current !== attempt) return;

        const pick = defaultModel(provider, models);

        if (!pick) {
          throw new Error(
            `No ${providerInfo.name} models are available yet. Add one in Settings → Models.`,
          );
        }

        const name = await enableModel(
          {
            kind: 'catalog',
            providerId: provider,
            modelId: pick.id,
            credentialId: credential.id,
          },
          credential.id,
        );

        if (!mountedRef.current || attemptRef.current !== attempt) return;

        setConnectedModel(name);

        if (provider === 'anthropic') {
          setConnectedAccount({
            email: credential.accountEmail ?? detectedClaudeSession?.email,
            plan: credential.accountPlan
              ? capitalize(credential.accountPlan)
              : detectedClaudeSession?.plan,
          });

          // Stay on the confirmation summary so the user sees what connected and clicks Continue.
          return;
        }

        await new Promise(r => setTimeout(r, 650));
        if (!mountedRef.current || attemptRef.current !== attempt) return;

        outcome = 'done';

        return;
      }

      let credentialInput: Parameters<typeof host.addCredential>[0];

      if (provider === LOCAL) {
        credentialInput = {
          name: 'Custom',
          providerId: 'custom',
          adapter: 'openai-compatible',
          baseURL: baseURL.trim(),
          apiKey: apiKey.trim() || undefined,
        };
      } else if (isLocalProvider(provider)) {
        credentialInput = {
          name: providerInfo.name,
          providerId: provider,
          baseURL: baseURL.trim() || defaultLocalURL(provider),
          apiKey: apiKey.trim() || undefined,
        };
      } else if (provider === BIFROST) {
        credentialInput = {
          name: 'Bifrost',
          providerId: BIFROST,
          baseURL: baseURL.trim(),
          apiKey: apiKey.trim(),
        };
      } else {
        credentialInput = {
          name: providerInfo.name,
          providerId: provider,
          apiKey: apiKey.trim(),
        };
      }

      const s = await host.addCredential(credentialInput);

      if (!mountedRef.current || attemptRef.current !== attempt) return;
      onSettings(s);

      const added = s.credentials.find(c => !before.has(c.id));
      const credential = added && (await waitForCheck(added.id, attempt));
      if (!mountedRef.current || attemptRef.current !== attempt) return;

      if (!credential) {
        throw new Error(
          "The key was saved, but Boxy couldn't find it again. Check Settings → Models.",
        );
      }

      // A key that doesn't work isn't kept: trying again starts clean, and skipping leaves nothing broken behind.
      if (credential.status === 'error' || credential.status === 'checking') {
        onSettings(
          await host.settings({
            type: 'settings.removeCredential',
            credentialId: credential.id,
            keepModels: true,
          }),
        );

        throw new Error(
          credential.status === 'checking'
            ? 'The connection test timed out. Try again.'
            : (credential.statusMessage ?? 'The connection test failed.'),
        );
      }

      setCredentialId(credential.id);

      if (provider === LOCAL || isLocalProvider(provider)) {
        const discovered = await host
          .discoverCredentialModels(credential.id)
          .catch(() => []);

        if (!mountedRef.current || attemptRef.current !== attempt) return;
        setCatalog(discovered);
        setModelId(discovered[0]?.id ?? '');
        outcome = 'pick-model';

        return;
      }

      const catalogProvider =
        provider === BIFROST
          ? undefined
          : (await host.getCatalog()).find(p => p.id === provider);

      if (!mountedRef.current || attemptRef.current !== attempt) return;

      const models =
        provider === BIFROST
          ? await host.discoverCredentialModels(credential.id)
          : catalogProvider?.adapter === 'openai-compatible'
            ? await host
                .discoverCredentialModels(credential.id)
                .catch(() => catalogProvider.models)
            : (catalogProvider?.models ?? []);

      if (!mountedRef.current || attemptRef.current !== attempt) return;

      if (provider === BIFROST && models.length === 0) {
        throw new Error(
          "No models were returned by this Bifrost gateway. Check the virtual key's permissions.",
        );
      }

      const pick = defaultModel(provider, models);

      if (needsModel) {
        setCatalog(models);
        setModelId(pick?.id ?? '');
        outcome = 'pick-model';

        return;
      }

      if (!pick) {
        throw new Error(
          `No ${providerInfo.name} models are available yet. Add one in Settings → Models.`,
        );
      }

      const name = await enableModel(
        {
          kind: 'catalog',
          providerId: provider,
          modelId: pick.id,
          credentialId: credential.id,
        },
        credential.id,
      );

      if (!mountedRef.current || attemptRef.current !== attempt) return;

      setConnectedModel(name);

      // Let "Using <model>" show for a beat, then move on by itself.
      await new Promise(r => setTimeout(r, 650));
      if (!mountedRef.current || attemptRef.current !== attempt) return;

      outcome = 'done';
    });

    return outcome;
  }, [
    run,
    settings.credentials,
    useSubscription,
    provider,
    baseURL,
    apiKey,
    providerInfo.name,
    onSettings,
    waitForCheck,
    needsModel,
    enableModel,
    detectedClaudeSession,
    manualCallbackUrl,
  ]);

  /** Enables the model picked on the model step and makes it the default. */
  const chooseModel = useCallback(async (): Promise<boolean> => {
    let ok = false;
    const attempt = ++attemptRef.current;

    await run(async () => {
      if (!credentialId || !modelId.trim()) return;
      const pickedId = modelId.trim();
      const inDiscoveredCatalog = catalog.some(m => m.id === pickedId);
      const isLocalLike = provider === LOCAL || isLocalProvider(provider);
      const effectiveProviderId = provider === LOCAL ? 'custom' : provider;
      const name = await enableModel(
        isLocalLike && !inDiscoveredCatalog
          ? {
              kind: 'custom',
              name: pickedId,
              modelId: pickedId,
              credentialId,
              contextWindow: LOCAL_CONTEXT,
              reasoning: [],
            }
          : {
              kind: 'catalog',
              providerId: effectiveProviderId,
              modelId: pickedId,
              credentialId,
            },
        credentialId,
      );

      if (!mountedRef.current || attemptRef.current !== attempt) return;

      if (isLocalLike) {
        const afterTest = await host.testCredential(credentialId);
        if (!mountedRef.current || attemptRef.current !== attempt) return;
        onSettings(afterTest);

        const checked = await waitForCheck(credentialId, attempt);
        if (!mountedRef.current || attemptRef.current !== attempt) return;

        if (checked?.status === 'error' || checked?.status === 'checking') {
          const addedModel = afterTest.models.find(
            m => m.credentialId === credentialId && m.modelId === pickedId,
          );

          if (addedModel) {
            onSettings(
              await host.settings({
                type: 'settings.removeModel',
                modelId: addedModel.id,
              }),
            );
          }

          throw new Error(
            checked.status === 'checking'
              ? 'The connection test timed out. Try another model.'
              : (checked.statusMessage ??
                  'This model did not respond. Try another model.'),
          );
        }
      }

      // Finished: the URL and key lock, so typing there can't drop the provider just set up.
      if (mountedRef.current) setConnectedModel(name);
      ok = true;
    });

    return ok;
  }, [
    run,
    credentialId,
    modelId,
    catalog,
    enableModel,
    provider,
    onSettings,
    waitForCheck,
  ]);

  /** Continuing on a connection brought back from earlier makes its model the default again. */
  const makeConnectionDefault = useCallback(async () => {
    if (!defaultModelId) return;
    const s = await host.updateSettings({defaultModelId});
    if (mountedRef.current) onSettings(s);
  }, [defaultModelId, onSettings]);

  const connected =
    connectedModel !== null || (credentialId !== null && needsModel);

  /** The URL and key of a finished connection can't be edited; picking another provider is still open. */
  const locked = busy || connectedModel !== null;

  const connectedProviders = useMemo(
    () =>
      new Set<ProviderId>(
        settings.credentials
          .filter(c => c.status !== 'error' && c.status !== 'checking')
          .map(c => (c.providerId === 'custom' ? LOCAL : c.providerId)),
      ),
    [settings.credentials],
  );

  return {
    provider,
    providerInfo,
    authMode,
    effectiveAuthMode: (useSubscription ? 'subscription' : 'api-key') as
      | 'subscription'
      | 'api-key',
    handleAuthModeChange,
    cancelSignIn,
    manualChatGpt,
    manualCallbackUrl,
    setManualCallbackUrl,
    apiKey,
    baseURL,
    shownTabs,
    allProviders,
    showOthers,
    setShowOthers,
    pickProvider,
    handleKeyChange,
    handleBaseURLChange,
    catalog,
    modelId,
    setModelId,
    credentialId,
    connected,
    connectedModel,
    connectedProviders,
    connectedAccount,
    detectedClaudeSession,
    needsModel,
    busy,
    locked,
    error,
    errorInfo,
    run,
    connect,
    chooseModel,
    makeConnectionDefault,
  };
}
