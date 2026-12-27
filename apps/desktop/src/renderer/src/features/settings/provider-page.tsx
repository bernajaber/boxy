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

import {PencilIcon, PlusIcon, XIcon} from '@/components/icons';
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
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {capitalize, formatTokens, matchesModelSearch} from '@/lib/model-format';

import {AddModelDialog} from './add-model-dialog';
import {
  credentialStatus,
  hasCredentialAuth,
  isSubscriptionCredential,
  subscriptionLabel,
  subscriptionProviderFor,
} from './credential-state';
import {CredentialStatusDot} from './credential-status';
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
  const canDiscoverSubscription =
    c.authKind === 'claude-subscription' && c.hasKey && Boolean(local());

  const [discovering, setDiscovering] = useState(
    (isBifrost && c.hasKey && !!c.baseURL) || canDiscoverSubscription,
  );

  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ModelSummary | null>(null);
  // Counts the times the page asks for its models. The page stays as the connection's address or key changes, so an
  // answer to an earlier ask, the effect's or a refresh's, must not replace the current one.
  const asks = useRef(0);

  useEffect(() => {
    let cancelled = false;
    asks.current += 1;
    // A refresh still on its way asked about the old address or key: stop waiting for it now.
    void Promise.resolve().then(() => {
      if (!cancelled) setRefreshing(false);
    });

    if (isBifrost || canDiscoverSubscription) {
      if (isBifrost && (!c.hasKey || !c.baseURL)) {
        // Nothing to ask without a key or an address: drop the old one's models and any discovery left running.
        void Promise.resolve().then(() => {
          if (cancelled) return;
          setCatalog([]);
          setDiscoveryError(null);
          setDiscovering(false);
        });

        return () => {
          cancelled = true;
        };
      }

      void (async () => {
        await Promise.resolve();
        if (cancelled) return;
        // The models listed were for the old address or key: show none until the new ones come.
        setCatalog([]);
        setDiscovering(true);
        setDiscoveryError(null);

        try {
          const models = await host.discoverCredentialModels(c.id);
          if (!cancelled) setCatalog(models);
        } catch (err) {
          if (!cancelled) {
            setCatalog([]);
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
    isBifrost,
    canDiscoverSubscription,
  ]);

  const refresh = () => {
    if (refreshing || discovering) return;
    setRefreshing(true);
    const ask = asks.current;
    const current = () => asks.current === ask;

    if (isBifrost || canDiscoverSubscription) {
      setDiscoveryError(null);
      void host
        .discoverCredentialModels(c.id)
        .then(
          models => {
            if (current()) setCatalog(models);
          },
          err => {
            if (current()) setDiscoveryError(ipcErrorMessage(err));
          },
        )
        .finally(() => {
          if (current()) setRefreshing(false);
        });

      return;
    }

    void host
      .refreshCatalog()
      .then(all => {
        if (current())
          setCatalog(all.find(p => p.id === c.providerId)?.models ?? []);
      })
      .finally(() => {
        if (current()) setRefreshing(false);
      });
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
            <SettingsRow
              title={subscriptionLabel(c) ?? 'Subscription'}
              description={
                !c.hasKey
                  ? local()
                    ? 'Not connected on this device. Reconnect to use this subscription here.'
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
              {local() ? (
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
              ) : null}
            </SettingsRow>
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
                onSave={project => onCredentials.update(c.id, {project})}
              />
              <EditableRow
                title="Location"
                description={c.location ?? 'e.g. global or us-central1'}
                action="Edit"
                initial={c.location ?? ''}
                onSave={location => onCredentials.update(c.id, {location})}
              />
              <EditableRow
                title="Express Mode API key"
                description="Optional. Using Application Default Credentials; add a key to switch to Express Mode."
                action="Add key"
                secret
                onSave={apiKey => onCredentials.update(c.id, {apiKey})}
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
                ) : (
                  'No key saved yet.'
                )
              }
              action={c.hasKey ? 'Replace' : 'Add key'}
              secret
              onSave={apiKey => onCredentials.update(c.id, {apiKey})}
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
                      {isSubscriptionCredential(c)
                        ? 'Sends a one-word request to the provider. It uses a few tokens.'
                        : 'Sends a one-word request to the provider. It uses a few tokens, usually well under a cent.'}
                    </TooltipContent>
                  </Tooltip>
                </span>
              }
              description={
                c.status === 'untested' &&
                c.modelCount === 0 &&
                c.providerId === 'custom'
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
            <EditableRow
              title={isBifrost ? 'Gateway URL' : 'Base URL'}
              description={c.baseURL ?? 'The provider’s default endpoint.'}
              action="Edit"
              initial={c.baseURL ?? ''}
              // The saved key was given for the old address, so the host asks for it again with a new one.
              keyLabel={
                c.hasKey ? (isBifrost ? 'Virtual key' : 'API key') : undefined
              }
              onSave={(baseURL, apiKey) =>
                onCredentials.update(c.id, {
                  baseURL,
                  ...(apiKey ? {apiKey} : {}),
                })
              }
            />
          )}
          {/* A name only matters to tell several keys for one provider apart, or to label a custom endpoint. */}
          {(siblings.length > 1 || c.providerId === 'custom') && (
            <EditableRow
              title="Name"
              description={`${c.name} · shown in each model’s key picker`}
              action="Rename"
              initial={c.name}
              onSave={name => onCredentials.update(c.id, {name})}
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
            {(catalog.length > 0 || isBifrost || canDiscoverSubscription) && (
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
              title={m.name}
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
                title={cm.name}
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
                  : 'Querying your Bifrost gateway for models allowed by this virtual key.'
              }
            />
          )}
          {!discovering && discoveryError && total === 0 && (
            <SettingsRow
              title={
                canDiscoverSubscription
                  ? 'Could not load models from Claude Code'
                  : 'Could not load models from Bifrost'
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

/** A setting with an inline field that opens when you click its button, and stays open when what it saves is refused. */
function EditableRow({
  title,
  description,
  action,
  initial = '',
  secret,
  keyLabel,
  onSave,
}: {
  title: string;
  description: ReactNode;
  action: string;
  initial?: string;
  secret?: boolean;
  /** Asks for the connection's key as well, under this name. */
  keyLabel?: string;
  onSave: (value: string, key: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);
  const [key, setKey] = useState('');
  // The key field comes and goes with the connection's key, which can change elsewhere while this one is open: what
  // was typed in it goes with it, so a hidden key is never sent, nor shown again when the field comes back.
  const [keyAskedAs, setKeyAskedAs] = useState(keyLabel);

  if (keyAskedAs !== keyLabel) {
    setKeyAskedAs(keyLabel);
    setKey('');
  }

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Counts the edits: opening, closing or unmounting starts a new one, so a save answers only the edit that sent it,
  // never a later one (a save's answer can come after Cancel, when the field has been opened again).
  const edit = useRef(0);
  const incomplete = !value.trim() || (keyLabel !== undefined && !key.trim());

  useEffect(
    () => () => {
      edit.current += 1;
    },
    [],
  );

  const close = () => {
    edit.current += 1;
    setEditing(false);
    setSaving(false);
    setKey('');
    setError(null);
    if (secret) setValue('');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (incomplete || saving) return;
    const sent = edit.current;
    setSaving(true);
    void onSave(value.trim(), keyLabel === undefined ? '' : key.trim()).then(
      () => {
        if (edit.current === sent) close();
      },
      (err: unknown) => {
        if (edit.current !== sent) return;
        setSaving(false);
        setError(ipcErrorMessage(err));
      },
    );
  };

  if (!editing) {
    return (
      <SettingsRow title={title} description={description}>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            edit.current += 1;
            setValue(initial);
            setError(null);
            setSaving(false);
            setEditing(true);
          }}
        >
          {action}
        </Button>
      </SettingsRow>
    );
  }

  return (
    <SettingsRow title={title} description={description}>
      <form
        className="flex items-center gap-2 max-md:w-full max-md:flex-wrap"
        onSubmit={submit}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          }
        }}
      >
        <div className="flex w-60 flex-col gap-2 max-md:min-w-0 max-md:flex-1">
          <Input
            autoFocus
            type={secret ? 'password' : 'text'}
            value={value}
            onChange={e => setValue(e.target.value)}
            aria-label={title}
            autoComplete="off"
            spellCheck={false}
            className="h-8"
          />
          {keyLabel && (
            <Input
              type="password"
              value={key}
              onChange={e => setKey(e.target.value)}
              aria-label={keyLabel}
              placeholder={`${keyLabel}, again`}
              autoComplete="off"
              className="h-8"
            />
          )}
          {error && (
            <p role="alert" className="type-caption text-error-ink">
              {error}
            </p>
          )}
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={close}>
          Cancel
        </Button>
        {/* Not disabled while saving: that would drop the focus out of the form, and Escape with it. */}
        <Button type="submit" size="sm" disabled={incomplete}>
          Save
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
