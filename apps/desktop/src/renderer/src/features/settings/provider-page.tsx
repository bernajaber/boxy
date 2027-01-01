import type {
  AppSettings,
  CatalogModelSummary,
  CredentialSummary,
  ModelSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  EllipsisIcon,
  InfoIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
} from 'lucide-react';
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  refreshClaudeCliStatus,
  runClaudeCliUpdate,
  useClaudeCliUpdateState,
} from '@/app/claude-cli-update-store';
import {PencilIcon, PlusIcon, XIcon} from '@/components/icons';
import {ModelCapabilityBadges} from '@/components/model-capability-badges';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host, local, subscriptionSignIn} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {capitalize, formatTokens, matchesModelSearch} from '@/lib/model-format';
import {dismissNotice} from '@/lib/notify';

import {AddModelDialog} from './add-model-dialog';
import {ChatGptManualReconnectPanel} from './chatgpt-manual-sign-in';
import {
  credentialStatus,
  hasCredentialAuth,
  isKeylessCredential,
  isLocalProviderId,
  isSubscriptionCredential,
  subscriptionLabel,
  subscriptionProviderFor,
} from './credential-state';
import {CredentialStatusDot} from './credential-status';
import {CustomHeadersRow, HeaderRowsEditor} from './custom-headers-editor';
import {
  type HeaderRow,
  initialHeaderRows,
  parseHeaderRows,
} from './custom-headers-state';
import {EditModelDialog} from './edit-model-dialog';
import {ModelControls} from './model-controls';
import type {CredentialActions, ModelActions, Run} from './models-tab';
import {ProviderAvatar} from './provider-avatar';

/** The connection and model settings for one provider. */
export function ProviderPage({
  credential: c,
  settings,
  onBack,
  onModels,
  onCredentials,
  run,
}: {
  credential: CredentialSummary;
  settings: AppSettings;
  onBack: () => void;
  onModels: ModelActions;
  onCredentials: CredentialActions;
  run: Run;
}) {
  const [catalog, setCatalog] = useState<CatalogModelSummary[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [manualReconnecting, setManualReconnecting] = useState(false);
  const activeReconnectRef = useRef<'anthropic' | 'openai' | null>(null);
  const reconnectCanceledRef = useRef(false);
  const onCancelSignInRef = useRef(onCredentials.cancelSignIn);

  useEffect(() => {
    onCancelSignInRef.current = onCredentials.cancelSignIn;
  }, [onCredentials.cancelSignIn]);

  useEffect(() => {
    return () => {
      const active = activeReconnectRef.current;

      if (active) {
        reconnectCanceledRef.current = true;
        activeReconnectRef.current = null;
        void onCancelSignInRef.current(active);
      }
    };
  }, []);

  const isBifrost = c.providerId === 'bifrost';
  const subscriptionProvider = subscriptionProviderFor(c);
  const signIn = subscriptionProvider
    ? subscriptionSignIn(subscriptionProvider)
    : null;

  /** Reconnect signs in on the host's machine; a pasted callback URL reconnects in the panel below instead. */
  const canSignInHere = signIn === 'host';
  const canDiscoverSubscription =
    c.authKind === 'claude-subscription' && canSignInHere && c.hasKey;

  const isKeylessOpenAICompatible = isKeylessCredential(c);

  const canDiscoverOpenAICompatible =
    !isBifrost &&
    c.adapter === 'openai-compatible' &&
    (c.hasKey || isKeylessOpenAICompatible);

  const [discovering, setDiscovering] = useState(
    (isBifrost && c.hasKey && !!c.baseURL) ||
      canDiscoverSubscription ||
      canDiscoverOpenAICompatible,
  );

  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const {status: cliStatus, updating: updatingCli} = useClaudeCliUpdateState();
  const [cliUpdateError, setCliUpdateError] = useState<string | null>(null);
  const isLocalClaudeSubscription =
    c.authKind === 'claude-subscription' && canSignInHere;

  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ModelSummary | null>(null);
  const [headerRevision, setHeaderRevision] = useState(0);
  const headersKey = JSON.stringify(c.headerNames ?? null);

  useEffect(() => {
    let cancelled = false;

    if (isBifrost || canDiscoverSubscription || canDiscoverOpenAICompatible) {
      if (isBifrost && (!c.hasKey || !c.baseURL)) return;

      void (async () => {
        await Promise.resolve();
        if (cancelled) return;
        setDiscovering(true);
        setDiscoveryError(null);

        try {
          const models = await host.discoverCredentialModels(c.id);
          if (!cancelled) setCatalog(models);
        } catch (err) {
          if (!cancelled) {
            if (canDiscoverOpenAICompatible) {
              const all = await host.getCatalog().catch(() => []);

              if (!cancelled) {
                setCatalog(all.find(p => p.id === c.providerId)?.models ?? []);
              }
            } else {
              setCatalog([]);
            }

            setDiscoveryError(ipcErrorMessage(err));
          }
        } finally {
          if (!cancelled) setDiscovering(false);
        }
      })();

      return () => {
        cancelled = true;
      };
    }

    void host.getCatalog().then(all => {
      if (!cancelled)
        setCatalog(all.find(p => p.id === c.providerId)?.models ?? []);
    });

    return () => {
      cancelled = true;
    };
  }, [
    c.id,
    c.providerId,
    c.baseURL,
    c.hasKey,
    headersKey,
    headerRevision,
    isBifrost,
    canDiscoverSubscription,
    canDiscoverOpenAICompatible,
  ]);

  useEffect(() => {
    if (!isLocalClaudeSubscription) return;
    void refreshClaudeCliStatus();
  }, [c.id, isLocalClaudeSubscription]);

  const updateCli = () => {
    if (updatingCli) return;
    setCliUpdateError(null);

    void (async () => {
      try {
        const next = await runClaudeCliUpdate(c.id);

        if (!next.updateAvailable && next.installedVersion) {
          dismissNotice('claude-cli-update');
        }

        if (canDiscoverSubscription) {
          setDiscoveryError(null);
          const models = await host.discoverCredentialModels(c.id);
          setCatalog(models);
        }
      } catch (err) {
        setCliUpdateError(ipcErrorMessage(err));
      }
    })();
  };

  const refresh = () => {
    if (refreshing || discovering) return;
    setRefreshing(true);

    if (isBifrost || canDiscoverSubscription || canDiscoverOpenAICompatible) {
      setDiscoveryError(null);
      void host
        .discoverCredentialModels(c.id)
        .then(
          models => setCatalog(models),
          err => setDiscoveryError(ipcErrorMessage(err)),
        )
        .finally(() => setRefreshing(false));

      return;
    }

    void host
      .refreshCatalog()
      .then(all =>
        setCatalog(all.find(p => p.id === c.providerId)?.models ?? []),
      )
      .finally(() => setRefreshing(false));
  };

  // Several API keys for one provider share its catalog models; subscription plans have their own models.
  const siblings = settings.credentials.filter(
    o =>
      o.providerId === c.providerId &&
      isSubscriptionCredential(o) === isSubscriptionCredential(c),
  );

  const catalogModelId = (id: string) =>
    isSubscriptionCredential(c)
      ? `${c.authKind}/${id}`
      : c.providerId === 'custom'
        ? `custom/${c.id}/${c.providerId}/${id}`
        : isLocalProviderId(c.providerId)
          ? `${c.providerId}/${c.id}/${id}`
          : `${c.providerId}/${id}`;

  // Show the credential picker when more than one saved credential in the same billing family can serve this model.
  const hasCredentialChoice = (m: ModelSummary) => {
    const modelSubKind = m.id.startsWith('claude-subscription/')
      ? 'claude-subscription'
      : m.id.startsWith('chatgpt-subscription/')
        ? 'chatgpt-subscription'
        : null;

    return (
      settings.credentials.filter(o => {
        if (modelSubKind) return o.authKind === modelSubKind;
        if (isSubscriptionCredential(o)) return false;

        return (
          o.adapter === m.adapter ||
          o.id === m.credentialId ||
          (o.providerId === 'bifrost' &&
            (m.adapter === 'anthropic' ||
              m.adapter === 'openai' ||
              m.adapter === 'openai-compatible'))
        );
      }).length > 1
    );
  };

  const catalogModel = (id: string) =>
    settings.models.find(
      m => m.source === 'catalog' && m.id === catalogModelId(id),
    );

  const catalogIds = new Set(catalog.map(cm => cm.id));

  const custom = settings.models.filter(
    m => m.source === 'custom' && m.credentialId === c.id,
  );

  // Catalog models routed through this credential that aren't already in this provider's catalog list
  // (e.g. predefined Anthropic/OpenAI models attached to a custom endpoint).
  const attachedCatalog = settings.models.filter(
    m =>
      m.source === 'catalog' &&
      m.credentialId === c.id &&
      !(m.id === catalogModelId(m.modelId) && catalogIds.has(m.modelId)),
  );

  const match = (name: string, id: string) =>
    matchesModelSearch(query, name, id);

  const customRows = custom.filter(m => match(m.name, m.modelId));
  const attachedCatalogRows = attachedCatalog.filter(m =>
    match(m.name, m.modelId),
  );

  const rows = catalog.filter(m => match(m.name, m.id));
  const total = catalog.length + custom.length + attachedCatalog.length;

  const controls = (m: ModelSummary, removable = false) => (
    <ModelControls
      model={m}
      removable={removable}
      credentials={settings.credentials}
      showCredential={
        hasCredentialChoice(m) ||
        (Boolean(m.credentialId) && m.credentialId !== c.id)
      }
      actions={onModels}
      run={run}
    />
  );

  return (
    <>
      <SettingsHeader
        title={
          <span className="flex items-center gap-2.5">
            <ProviderAvatar providerId={c.providerId} name={c.name} size={24} />
            {c.name}
          </span>
        }
        onBack={onBack}
      />

      <SettingsSection
        title="Connection"
        hint={
          isSubscriptionCredential(c)
            ? `The subscription connection Boxy uses to reach ${c.name}.`
            : `The key and endpoint Boxy uses to reach ${c.name}.`
        }
      >
        <SettingsCard>
          {isSubscriptionCredential(c) && subscriptionProvider ? (
            <>
              <SettingsRow
                title={subscriptionLabel(c) ?? 'Subscription'}
                description={
                  !c.hasKey
                    ? canSignInHere
                      ? 'Not connected on this device. Reconnect to use this subscription here.'
                      : signIn === 'callback-url'
                        ? 'Not connected on this server. Reconnect to use this subscription here.'
                        : `This ${subscriptionLabel(c) ?? 'subscription'} is connected on a desktop device and isn't available on the web.`
                    : [
                        c.accountEmail
                          ? `Signed in as ${c.accountEmail}`
                          : 'Signed in',
                        c.accountPlan
                          ? `${capitalize(c.accountPlan)} plan`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                }
              >
                {canSignInHere ? (
                  reconnecting ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        reconnectCanceledRef.current = true;
                        activeReconnectRef.current = null;
                        void onCredentials.cancelSignIn(subscriptionProvider);
                      }}
                    >
                      <Loader2Icon className="size-3.5 animate-spin" />
                      Cancel
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        reconnectCanceledRef.current = false;
                        activeReconnectRef.current = subscriptionProvider;
                        setReconnecting(true);
                        void run(async () => {
                          try {
                            await onCredentials.signInSubscription(
                              subscriptionProvider,
                              c.id,
                            );
                          } catch (err) {
                            if (!reconnectCanceledRef.current) throw err;
                          }
                        }).finally(() => {
                          if (
                            activeReconnectRef.current === subscriptionProvider
                          ) {
                            activeReconnectRef.current = null;
                          }

                          setReconnecting(false);
                        });
                      }}
                    >
                      Reconnect
                    </Button>
                  )
                ) : signIn === 'callback-url' && !manualReconnecting ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setManualReconnecting(true)}
                  >
                    Reconnect
                  </Button>
                ) : null}
              </SettingsRow>
              {isLocalClaudeSubscription && cliStatus?.installedVersion && (
                <SettingsRow
                  title="Claude CLI"
                  description={
                    cliUpdateError ? (
                      <span className="text-destructive">{cliUpdateError}</span>
                    ) : cliStatus.updateAvailable && cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Update to v${cliStatus.latestVersion} for the latest models`
                    ) : cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Up to date`
                    ) : (
                      `v${cliStatus.installedVersion}`
                    )
                  }
                >
                  {cliStatus.updateAvailable && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updatingCli}
                      onClick={updateCli}
                    >
                      {updatingCli && (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      )}
                      {updatingCli ? 'Updating…' : 'Update'}
                    </Button>
                  )}
                </SettingsRow>
              )}
              {signIn === 'callback-url' && manualReconnecting && (
                <ChatGptManualReconnectPanel
                  credentialId={c.id}
                  onConnected={next => {
                    onCredentials.applySettings(next);
                    setManualReconnecting(false);
                  }}
                  onCancel={() => setManualReconnecting(false)}
                />
              )}
            </>
          ) : c.adapter === 'google-vertex' && !c.hasKey ? (
            <>
              <EditableRow
                title="Google Cloud project"
                description={
                  c.project ??
                  'Required for Application Default Credentials (gcloud).'
                }
                action="Edit"
                initial={c.project ?? ''}
                onSave={project =>
                  run(() => onCredentials.update(c.id, {project}))
                }
              />
              <EditableRow
                title="Location"
                description={c.location ?? 'e.g. global or us-central1'}
                action="Edit"
                initial={c.location ?? ''}
                onSave={location =>
                  run(() => onCredentials.update(c.id, {location}))
                }
              />
              <EditableRow
                title="Express Mode API key"
                description="Optional. Using Application Default Credentials; add a key to switch to Express Mode."
                action="Add key"
                secret
                onSave={apiKey =>
                  run(() => onCredentials.update(c.id, {apiKey}))
                }
              />
            </>
          ) : (
            <EditableRow
              title={
                c.adapter === 'google-vertex'
                  ? 'Express Mode API key'
                  : isBifrost
                    ? 'Virtual key'
                    : 'API key'
              }
              description={
                isBifrost && bifrostVirtualKeysURL(c.baseURL) ? (
                  <>
                    {c.hasKey
                      ? local()
                        ? 'Encrypted with your OS keychain. It never leaves this computer.'
                        : 'Saved encrypted in your account.'
                      : 'No key saved yet.'}{' '}
                    <a
                      href={bifrostVirtualKeysURL(c.baseURL)!}
                      target="_blank"
                      rel="noreferrer"
                      className="underline decoration-hairline underline-offset-2 transition-colors hover:text-ink"
                    >
                      Manage virtual keys ↗
                    </a>
                  </>
                ) : c.hasKey ? (
                  local() ? (
                    'Encrypted with your OS keychain. It never leaves this computer.'
                  ) : (
                    'Saved encrypted in your account.'
                  )
                ) : isKeylessOpenAICompatible ? (
                  'Optional for local servers without authentication.'
                ) : (
                  'No key saved yet.'
                )
              }
              action={c.hasKey ? 'Replace' : 'Add key'}
              secret
              onSave={apiKey => run(() => onCredentials.update(c.id, {apiKey}))}
            />
          )}
          {hasCredentialAuth(c) && (
            <SettingsRow
              title={
                <span className="flex items-center gap-2">
                  <CredentialStatusDot credential={c} />
                  Status
                  <Tooltip>
                    <TooltipTrigger
                      render={<span aria-label="About testing" />}
                      className="flex text-muted-ink"
                    >
                      <InfoIcon size={13} />
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                      {c.isLocal
                        ? 'Checks connectivity to your local server. No external request is made.'
                        : isSubscriptionCredential(c)
                          ? 'Sends a one-word request to the provider. It uses a few tokens.'
                          : 'Sends a one-word request to the provider. It uses a few tokens, usually well under a cent.'}
                    </TooltipContent>
                  </Tooltip>
                </span>
              }
              description={
                c.status === 'untested' &&
                c.modelCount === 0 &&
                c.providerId === 'custom' &&
                c.adapter !== 'openai-compatible'
                  ? 'Add a custom model to check this key.'
                  : credentialStatus(c).label
              }
            >
              <Button
                size="sm"
                variant="outline"
                disabled={c.status === 'checking'}
                onClick={() => run(() => onCredentials.test(c.id))}
              >
                Test
              </Button>
            </SettingsRow>
          )}
          {(c.adapter === 'openai-compatible' || c.baseURL) && (
            <EndpointUrlRow
              title={isBifrost ? 'Gateway URL' : 'Base URL'}
              description={c.baseURL ?? 'The provider’s default endpoint.'}
              initial={c.baseURL ?? ''}
              headerNames={c.headerNames}
              onSave={async (baseURL, headers) => {
                await onCredentials.update(c.id, {
                  baseURL,
                  ...(headers !== undefined ? {headers} : {}),
                });

                if (headers !== undefined) setHeaderRevision(r => r + 1);
              }}
            />
          )}
          {!isSubscriptionCredential(c) && (
            <CustomHeadersRow
              headerNames={c.headerNames}
              loadHeaders={() => host.getCredentialHeaders(c.id)}
              onSave={async headers => {
                await onCredentials.update(c.id, {headers});
                setHeaderRevision(r => r + 1);
              }}
            />
          )}
          {/* A name only matters to tell several keys for one provider apart, or to label a custom endpoint. */}
          {(siblings.length > 1 || c.providerId === 'custom' || c.isLocal) && (
            <EditableRow
              title="Name"
              description={`${c.name} · shown in each model’s key picker`}
              action="Rename"
              initial={c.name}
              onSave={name => run(() => onCredentials.update(c.id, {name}))}
            />
          )}
          <SettingsRow
            title="Disconnect"
            description={
              isSubscriptionCredential(c)
                ? 'Remove this subscription connection and its saved model settings.'
                : 'Remove the key and its saved model settings.'
            }
          >
            <Button
              size="sm"
              variant="outline"
              className="text-danger"
              onClick={() => {
                if (
                  confirm(
                    `Disconnect "${c.name}" and remove its custom models and model settings?`,
                  )
                ) {
                  const active = activeReconnectRef.current;

                  if (active) {
                    reconnectCanceledRef.current = true;
                    activeReconnectRef.current = null;
                    void onCredentials.cancelSignIn(active);
                  }

                  onBack();
                  void run(() => onCredentials.remove(c.id));
                }
              }}
            >
              Disconnect
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Models"
        actions={
          <>
            {(catalog.length > 0 ||
              isBifrost ||
              canDiscoverSubscription ||
              canDiscoverOpenAICompatible) && (
              <>
                {catalog.length > 0 && (
                  <div className="relative flex-1">
                    <SearchIcon
                      size={13}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-ink"
                    />
                    <Input
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                      placeholder="Search"
                      aria-label="Search models"
                      className="h-8 pl-8"
                      spellCheck={false}
                    />
                  </div>
                )}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label="Refresh model catalog"
                        disabled={refreshing || discovering}
                        onClick={refresh}
                      />
                    }
                  >
                    <RefreshCwIcon
                      size={13}
                      className={
                        refreshing || discovering ? 'animate-spin' : undefined
                      }
                    />
                  </TooltipTrigger>
                  <TooltipContent>
                    {isBifrost
                      ? 'Refresh allowed models'
                      : 'Refresh model list'}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label="Custom model"
                    onClick={() => setAdding(true)}
                  />
                }
              >
                <PlusIcon size={13} />
              </TooltipTrigger>
              <TooltipContent>Custom model</TooltipContent>
            </Tooltip>
          </>
        }
      >
        <SettingsCard>
          {customRows.map(m => (
            <SettingsRow
              key={m.id}
              title={
                <span className="flex items-center gap-2">
                  {m.name}
                  <Tooltip>
                    <TooltipTrigger
                      render={<Badge variant="secondary" tabIndex={0} />}
                    >
                      Custom
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                      You added this model by its ID. Edit or remove it from its
                      menu.
                    </TooltipContent>
                  </Tooltip>
                  <ModelCapabilityBadges capabilities={m.capabilities} />
                </span>
              }
              icon={<ProviderAvatar providerId="" name={m.name} />}
              description={[
                m.modelId,
                `${formatTokens(m.contextWindow)} context`,
                m.price &&
                  `$${m.price.input} / $${m.price.output} per 1M tokens`,
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {controls(m)}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title="More"
                      aria-label={`More for ${m.name}`}
                    />
                  }
                >
                  <EllipsisIcon size={15} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem onClick={() => setEditing(m)}>
                    <PencilIcon size={13} />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => {
                      if (confirm(`Remove "${m.name}"?`))
                        void run(() => onModels.remove(m.id));
                    }}
                  >
                    <XIcon size={13} />
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SettingsRow>
          ))}
          {attachedCatalogRows.map(m => (
            <SettingsRow
              key={m.id}
              title={
                <span className="flex flex-wrap items-center gap-1.5">
                  <span>{m.name}</span>
                  <ModelCapabilityBadges capabilities={m.capabilities} />
                </span>
              }
              icon={<ProviderAvatar providerId={m.providerId} name={m.name} />}
              description={[
                m.modelId,
                `${formatTokens(m.contextWindow)} context`,
                m.reasoning && 'reasoning',
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {controls(m, m.removable)}
            </SettingsRow>
          ))}
          {rows.map(cm => {
            const m = catalogModel(cm.id);

            return (
              <SettingsRow
                key={cm.id}
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span>{cm.name}</span>
                    <ModelCapabilityBadges
                      capabilities={m?.capabilities ?? cm.capabilities}
                    />
                  </span>
                }
                icon={
                  <ProviderAvatar providerId={cm.lab ?? ''} name={cm.name} />
                }
                description={[
                  cm.id,
                  `${formatTokens(cm.contextWindow)} context`,
                  cm.reasoning && 'reasoning',
                  isBifrost && bifrostRouteLabel(cm.id),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {m && controls(m)}
              </SettingsRow>
            );
          })}
          {discovering && total === 0 && (
            <SettingsRow
              title="Discovering models…"
              description={
                canDiscoverSubscription
                  ? 'Querying Claude Code for models available on your plan.'
                  : isBifrost
                    ? 'Querying your Bifrost gateway for models allowed by this virtual key.'
                    : 'Querying this endpoint’s /models list.'
              }
            />
          )}
          {!discovering && discoveryError && total === 0 && (
            <SettingsRow
              title={
                canDiscoverSubscription
                  ? 'Could not load models from Claude Code'
                  : isBifrost
                    ? 'Could not load models from Bifrost'
                    : `Could not load models from ${c.name}`
              }
              description={discoveryError}
            >
              <Button size="sm" variant="outline" onClick={refresh}>
                Retry
              </Button>
            </SettingsRow>
          )}
          {!discovering && !discoveryError && total === 0 && (
            <SettingsRow
              title="No models yet"
              description={
                isBifrost
                  ? 'No chat models were returned by your Bifrost gateway. You can still add one by ID.'
                  : c.providerId === 'ollama'
                    ? 'No models found in Ollama. Pull one with “ollama pull qwen3:8b” and click Refresh, or add one by ID.'
                    : c.providerId === 'lmstudio'
                      ? 'No models loaded in LM Studio. Load a model in LM Studio and click Refresh, or add one by ID.'
                      : canDiscoverOpenAICompatible
                        ? 'No chat models were returned by this endpoint. You can still add one by ID.'
                        : 'Add a custom model with the ID your endpoint expects.'
              }
            />
          )}
          {total > 0 &&
            rows.length === 0 &&
            customRows.length === 0 &&
            attachedCatalogRows.length === 0 && (
              <SettingsRow
                title={`No models match “${query.trim()}”`}
                description="If it’s too new for the catalog, add it by its ID."
              >
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAdding(true)}
                >
                  <PlusIcon size={13} />
                  Add as custom model
                </Button>
              </SettingsRow>
            )}
        </SettingsCard>
      </SettingsSection>

      {editing && (
        <EditModelDialog
          model={editing}
          credentials={settings.credentials}
          onClose={() => setEditing(null)}
          onSave={update => onModels.update(editing.id, update)}
        />
      )}

      {adding && (
        <AddModelDialog
          settings={settings}
          onClose={() => setAdding(false)}
          onAdd={onModels.add}
          defaultCredentialId={c.id}
        />
      )}
    </>
  );
}

/** A setting with an inline field that opens when you click its button. */
function EndpointUrlRow({
  title,
  description,
  initial,
  headerNames,
  onSave,
}: {
  title: string;
  description: string;
  initial: string;
  headerNames?: readonly string[];
  onSave: (baseURL: string, headers?: Record<string, string>) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);
  const [rows, setRows] = useState<HeaderRow[]>(() => initialHeaderRows());
  const [clearHeaders, setClearHeaders] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasSavedHeaders = (headerNames?.length ?? 0) > 0;

  if (!hasSavedHeaders) {
    return (
      <EditableRow
        title={title}
        description={description}
        action="Edit"
        initial={initial}
        onSave={next => onSave(next)}
      />
    );
  }

  const startEditing = () => {
    setError(null);
    setValue(initial);
    // Never prefill old header values on an endpoint edit; require re-entry or an explicit clear.
    setRows(initialHeaderRows());
    setClearHeaders(false);
    setEditing(true);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const nextUrl = value.trim();
    if (!nextUrl) return;

    let headers: Record<string, string> | undefined;

    if (clearHeaders) {
      headers = {};
    } else {
      const parsed = parseHeaderRows(rows);

      if (!parsed.ok) {
        setError(parsed.error);

        return;
      }

      if (Object.keys(parsed.headers).length > 0) headers = parsed.headers;
    }

    setError(null);
    setSaving(true);

    try {
      await onSave(nextUrl, headers);
      setEditing(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not save endpoint URL.',
      );
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <SettingsRow
        title={title}
        description={
          <>
            {description}
            {error && (
              <span role="alert" className="mt-1 block text-danger">
                {error}
              </span>
            )}
          </>
        }
      >
        <Button size="sm" variant="outline" onClick={startEditing}>
          Edit
        </Button>
      </SettingsRow>
    );
  }

  return (
    <div className="flex flex-col gap-3 py-4 [&+&]:border-t [&+&]:border-hairline-soft">
      <div className="flex flex-col gap-0.5">
        <div className="type-small font-medium text-ink">{title}</div>
        <div className="type-small text-pretty text-muted-ink">
          Changing the endpoint URL requires confirming or clearing saved custom
          headers so they are never sent to the wrong host.
        </div>
      </div>
      <form className="grid gap-3" onSubmit={submit}>
        <Input
          autoFocus
          type="text"
          value={value}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setEditing(false);
            }
          }}
          aria-label={title}
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          className="h-8 w-full max-w-md"
        />
        <label className="flex items-center gap-2 type-caption text-ink">
          <input
            type="checkbox"
            checked={clearHeaders}
            onChange={e => {
              setClearHeaders(e.target.checked);
              if (error) setError(null);
            }}
            disabled={saving}
          />
          <span>
            Clear saved custom headers ({(headerNames ?? []).join(', ')})
          </span>
        </label>
        {!clearHeaders && (
          <HeaderRowsEditor
            rows={rows}
            onChange={next => {
              setRows(next);
              if (error) setError(null);
            }}
            disabled={saving}
          />
        )}
        {error && (
          <p role="alert" className="type-caption text-danger">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setError(null);
              setEditing(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!value.trim() || saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </div>
  );
}

function EditableRow({
  title,
  description,
  action,
  initial = '',
  secret,
  onSave,
}: {
  title: string;
  description: ReactNode;
  action: string;
  initial?: string;
  secret?: boolean;
  onSave: (value: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setError(null);
    setSaving(true);

    try {
      await onSave(value.trim());
      setEditing(false);
      if (secret) setValue('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <SettingsRow title={title} description={description}>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setValue(initial);
            setError(null);
            setEditing(true);
          }}
        >
          {action}
        </Button>
      </SettingsRow>
    );
  }

  return (
    <SettingsRow
      title={title}
      description={
        <>
          {description}
          {error && (
            <span role="alert" className="mt-1 block text-danger">
              {error}
            </span>
          )}
        </>
      }
      controlClassName="max-md:w-full"
    >
      <form
        className="flex max-w-full flex-wrap items-center gap-2 max-md:w-full"
        onSubmit={e => void submit(e)}
      >
        <Input
          autoFocus
          type={secret ? 'password' : 'text'}
          value={value}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setEditing(false);
            }
          }}
          aria-label={title}
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-60 min-w-[140px] max-md:flex-1"
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!value.trim() || saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </form>
    </SettingsRow>
  );
}

function bifrostRouteLabel(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.indexOf('/');
  const prefix = slash >= 0 ? lower.slice(0, slash) : '';
  const bare = slash >= 0 ? lower.slice(slash + 1) : lower;

  if (
    prefix === 'anthropic' ||
    bare.startsWith('claude-') ||
    bare.startsWith('claude.')
  )
    return 'Anthropic API';
  if (prefix === 'openai' || /^(gpt-|o[134]($|-)|chatgpt-)/.test(bare))
    return 'OpenAI API';

  return 'OpenAI-compatible';
}

function bifrostVirtualKeysURL(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !parsed.host
    )
      return null;

    return `${parsed.origin}/workspace/governance/virtual-keys`;
  } catch {
    return null;
  }
}
