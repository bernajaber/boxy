import type {SubscriptionProvider} from '@n8n-werk/protocol';
import type {
  AddModelInput,
  CredentialInput,
  CredentialUpdate,
  ModelUpdate,
} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AppSettings,
  CredentialSummary,
  FavoriteModel,
  ModelSummary,
  ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {type KeyboardEvent, useEffect, useRef, useState} from 'react';

import {PlusIcon} from '@/components/icons';
import {ModelAuthBadge} from '@/components/model-auth-badge';
import {PickerOption, PickerSection} from '@/components/model-effort-picker';
import {
  SettingsCard,
  SettingsCount,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  CommandFooter,
  CommandItem,
  CommandLabel,
  CommandMeta,
  CommandNote,
  CommandSearch,
  commandPanelClass,
} from '@/components/ui/command';
import {Input} from '@/components/ui/input';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {
  bifrostRoute,
  capitalize,
  contextLimitOptions,
  formatTokens,
  matchesModelSearch,
} from '@/lib/model-format';
import {cn} from '@/lib/utils';

import {AddCredentialDialog} from './add-credential-dialog';
import type {Save} from './agent-tab';
import {
  credentialAuthBadge,
  isSubscriptionCredential,
  modelAuthBadge,
  modelGroupLabel,
} from './credential-state';
import {CredentialStatusDot} from './credential-status';
import {ModelControls} from './model-controls';
import {ProviderAvatar} from './provider-avatar';
import {ProviderPage} from './provider-page';
import {quietOthers, RECOMMENDED_PROVIDER} from './recommended-provider';
import {TaskModels} from './task-models';
import {VoiceSettingsSection} from './voice-settings-section';

export interface CredentialActions {
  add: (input: CredentialInput) => Promise<void>;
  update: (id: string, update: CredentialUpdate) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** Re-runs the connection check; the result comes back as the credential's status. */
  test: (id: string) => Promise<void>;
  /** Connects or reconnects a Claude or ChatGPT subscription credential. */
  signInSubscription: (
    provider: SubscriptionProvider,
    credentialId?: string,
  ) => Promise<void>;
  cancelSignIn: (provider: SubscriptionProvider) => Promise<void>;
}

export interface ModelActions {
  add: (inputs: AddModelInput[]) => Promise<void>;
  update: (id: string, update: ModelUpdate) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

export type Run = (action: () => Promise<unknown>) => Promise<void>;

const CUSTOM = 'custom';

/** How many providers to connect are listed before "Show all"; models.dev has a couple of hundred. */
const PREVIEW_COUNT = 6;

const effortLabel = (model: ModelSummary, level: string) =>
  model.reasoning?.via === 'toggle' ? `Reasoning ${level}` : capitalize(level);

function FavoriteModelsSection({
  models,
  credentials,
  favoriteModels,
  onSave,
}: {
  models: readonly ModelSummary[];
  credentials: readonly CredentialSummary[];
  favoriteModels: readonly FavoriteModel[];
  onSave: Save;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const available = models.filter(m => m.keySource !== 'missing');
  const favMap = new Map(favoriteModels.map(f => [f.modelId, f]));
  const favorites = favoriteModels
    .map(fav => {
      const m = available.find(x => x.id === fav.modelId);

      return m ? {fav, model: m} : null;
    })
    .filter((x): x is {fav: FavoriteModel; model: ModelSummary} => Boolean(x));

  const filtered = available.filter(m =>
    matchesModelSearch(query, m.name, m.providerName, m.modelId),
  );

  const providers = [...new Set(filtered.map(m => m.providerName))];
  const rows = providers.flatMap(provider =>
    filtered.filter(m => m.providerName === provider),
  );

  const focusedModel =
    available.find(m => m.id === focusedId) ??
    favorites[0]?.model ??
    available[0];

  const focusedFav = focusedModel ? favMap.get(focusedModel.id) : undefined;
  const focusedIsFav = Boolean(focusedFav);
  const levels = focusedModel?.reasoning?.levels ?? [];
  const currentEffort = focusedModel
    ? (focusedFav?.effort ?? focusedModel.effort)
    : null;

  const currentContext = focusedModel
    ? (focusedFav?.contextLimit ??
      focusedModel.contextLimit ??
      focusedModel.contextWindow)
    : 0;

  const contextSizes = focusedModel
    ? contextLimitOptions(focusedModel.contextWindow, currentContext)
    : [];

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-item="${active}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [active]);

  if (available.length === 0) return null;

  const saveFavorites = (next: FavoriteModel[]) => {
    void onSave({favoriteModels: next});
  };

  const addOrUpdate = (
    m: ModelSummary,
    patch?: {
      effort?: string | null;
      contextLimit?: number | null;
      fast?: boolean | null;
    },
  ) => {
    const exists = favMap.has(m.id);

    if (!exists) {
      saveFavorites([
        ...favoriteModels,
        {
          modelId: m.id,
          effort:
            patch?.effort !== undefined ? patch.effort : (m.effort ?? null),
          contextLimit:
            patch?.contextLimit !== undefined
              ? patch.contextLimit
              : (m.contextLimit ?? null),
          ...(m.supportsFast
            ? {fast: patch?.fast !== undefined ? patch.fast : Boolean(m.fast)}
            : {}),
        },
      ]);

      return;
    }

    if (!patch) return;
    saveFavorites(
      favoriteModels.map(f => (f.modelId === m.id ? {...f, ...patch} : f)),
    );
  };

  const removeFavorite = (id: string) => {
    saveFavorites(favoriteModels.filter(f => f.modelId !== id));
  };

  const choose = (m: ModelSummary) => {
    if (favMap.has(m.id) && focusedModel?.id === m.id) {
      removeFavorite(m.id);

      return;
    }

    setFocusedId(m.id);
    addOrUpdate(m);
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const move = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;

    if (move && rows.length) {
      e.preventDefault();
      const from = active < 0 ? (move > 0 ? -1 : 0) : active;
      setActive((from + move + rows.length) % rows.length);
    } else if (e.key === 'Enter' && rows[active]) {
      e.preventDefault();
      choose(rows[active]);
    }
  };

  return (
    <SettingsSection
      title={
        <span className="flex items-center gap-2">
          <span>Favorite models</span>
          {favorites.length > 0 && (
            <SettingsCount>{favorites.length}</SettingsCount>
          )}
        </span>
      }
      hint="Pinned at the top of the composer’s model picker."
      actions={
        <div className="flex flex-1 items-center justify-end">
          <Popover
            open={open}
            onOpenChange={next => {
              setOpen(next);

              if (next) {
                setQuery('');
                const initial =
                  available.find(m => m.id === focusedId) ??
                  favorites[0]?.model ??
                  available[0];

                setFocusedId(initial?.id ?? null);
                setActive(
                  Math.max(
                    0,
                    initial ? available.findIndex(m => m.id === initial.id) : 0,
                  ),
                );
              }
            }}
          >
            <PopoverTrigger
              render={
                <Button size="sm" variant="outline">
                  <PlusIcon size={13} />
                  Add model
                </Button>
              }
            />
            <PopoverContent
              aria-label="Choose a model"
              align="end"
              sideOffset={6}
              className={cn(commandPanelClass, 'w-[34rem]')}
            >
              <div className="flex h-96 min-h-0">
                <div className="flex min-w-0 flex-1 flex-col border-r border-hairline-soft">
                  <CommandSearch
                    autoFocus
                    placeholder="Search models…"
                    value={query}
                    onChange={e => {
                      setQuery(e.target.value);
                      setActive(0);
                    }}
                    onKeyDown={onSearchKey}
                  />
                  <div
                    ref={listRef}
                    onMouseLeave={() => setActive(-1)}
                    className="min-h-0 flex-1 overflow-y-auto p-1"
                  >
                    {rows.length === 0 ? (
                      <CommandNote>No model by that name</CommandNote>
                    ) : (
                      providers.map(provider => (
                        <div key={provider}>
                          <CommandLabel>{provider}</CommandLabel>
                          {filtered
                            .filter(m => m.providerName === provider)
                            .map(m => {
                              const at = rows.indexOf(m);
                              const isFav = favMap.has(m.id);
                              const isFocused = focusedModel?.id === m.id;
                              const authBadge = modelAuthBadge(m, credentials);
                              const route = bifrostRoute(m);

                              return (
                                <CommandItem
                                  key={m.id}
                                  data-item={at}
                                  active={
                                    at === active || (active < 0 && isFocused)
                                  }
                                  onMouseMove={() => {
                                    if (at !== active) setActive(at);
                                  }}
                                  onClick={() => choose(m)}
                                >
                                  <span className="min-w-0 truncate">
                                    {m.name}
                                  </span>
                                  {route && (
                                    <span className="shrink-0 text-muted-soft">
                                      {route}
                                    </span>
                                  )}
                                  {authBadge && (
                                    <ModelAuthBadge badge={authBadge} />
                                  )}
                                  {isFav && (
                                    <CheckIcon className="text-attention-ink!" />
                                  )}
                                  <CommandMeta className="pl-2">
                                    {formatTokens(
                                      favMap.get(m.id)?.contextLimit ??
                                        m.contextLimit ??
                                        m.contextWindow,
                                    )}
                                  </CommandMeta>
                                </CommandItem>
                              );
                            })}
                        </div>
                      ))
                    )}
                  </div>
                </div>
                <div className="flex w-48 shrink-0 flex-col overflow-y-auto p-1">
                  {focusedModel ? (
                    <>
                      <CommandLabel>Reasoning</CommandLabel>
                      {levels.length === 0 ? (
                        <CommandNote>No reasoning setting</CommandNote>
                      ) : (
                        levels.map(l => (
                          <PickerOption
                            key={l}
                            label={effortLabel(focusedModel, l)}
                            meta={
                              l === focusedModel.effort ? 'Default' : undefined
                            }
                            checked={currentEffort === l}
                            onClick={() =>
                              addOrUpdate(focusedModel, {effort: l})
                            }
                          />
                        ))
                      )}
                      {focusedModel.supportsFast && (
                        <>
                          <PickerSection>Speed</PickerSection>
                          <PickerOption
                            label="Standard"
                            meta={!focusedModel.fast ? 'Default' : undefined}
                            checked={!(focusedFav?.fast ?? focusedModel.fast)}
                            onClick={() =>
                              addOrUpdate(focusedModel, {fast: false})
                            }
                          />
                          <PickerOption
                            label="Fast"
                            meta={focusedModel.fast ? 'Default' : undefined}
                            checked={Boolean(
                              focusedFav?.fast ?? focusedModel.fast,
                            )}
                            onClick={() =>
                              addOrUpdate(focusedModel, {fast: true})
                            }
                          />
                        </>
                      )}
                      {contextSizes.length >= 2 && (
                        <>
                          <PickerSection>Context window</PickerSection>
                          {contextSizes.map(n => (
                            <PickerOption
                              key={n}
                              label={formatTokens(n)}
                              checked={n === currentContext}
                              onClick={() =>
                                // The full window is kept as a number, or the favorite falls back to the model's lower default cap.
                                addOrUpdate(focusedModel, {contextLimit: n})
                              }
                            />
                          ))}
                        </>
                      )}
                    </>
                  ) : (
                    <CommandNote>Pick a model to see its settings</CommandNote>
                  )}
                </div>
              </div>
              <div className="flex items-center justify-between border-t border-hairline-soft">
                <CommandFooter
                  className="border-t-0 bg-transparent"
                  keys={[
                    ['↑↓', 'Move'],
                    ['↵', 'Toggle'],
                    ['esc', 'Close'],
                  ]}
                />
                {focusedModel && focusedIsFav && (
                  <div className="px-1 py-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 type-caption font-normal text-muted-ink hover:text-ink"
                      onClick={() => removeFavorite(focusedModel.id)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      }
    >
      <SettingsCard className="overflow-hidden px-0">
        {favorites.length === 0 ? (
          <SettingsRow
            className="px-5 max-md:px-3.5"
            title="No favorite models yet"
            description="Pin models you reach for often so they stay at the top of the composer picker."
          />
        ) : (
          favorites.map(({fav, model: m}) => {
            const eff = fav.effort ?? m.effort;
            const ctx = fav.contextLimit ?? m.contextLimit ?? m.contextWindow;
            const route = bifrostRoute(m);
            const detail = [
              modelGroupLabel(m, credentials),
              route,
              m.reasoning && eff ? effortLabel(m, eff) : null,
              m.supportsFast && (fav.fast ?? m.fast) ? 'Fast' : null,
              `${formatTokens(ctx)} context`,
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <SettingsRow
                key={m.id}
                role="button"
                tabIndex={0}
                className="min-h-13 cursor-pointer px-5 py-2.5 transition-colors hover:bg-floor-hover/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-md:px-3.5"
                onClick={() => {
                  setFocusedId(m.id);
                  setQuery('');
                  setActive(
                    Math.max(
                      0,
                      available.findIndex(x => x.id === m.id),
                    ),
                  );

                  setOpen(true);
                }}
                onKeyDown={e => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  setFocusedId(m.id);
                  setQuery('');
                  setActive(
                    Math.max(
                      0,
                      available.findIndex(x => x.id === m.id),
                    ),
                  );

                  setOpen(true);
                }}
                icon={
                  <ProviderAvatar
                    providerId={m.providerId}
                    name={m.providerName}
                  />
                }
                title={m.name}
                description={detail}
              >
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="Remove from favorites"
                  aria-label={`Remove ${m.name}${route ? ` via ${route}` : ''} from favorites`}
                  className="text-muted-ink hover:text-ink"
                  onClick={e => {
                    e.stopPropagation();
                    removeFavorite(m.id);
                  }}
                >
                  <XIcon size={13} />
                </Button>
              </SettingsRow>
            );
          })
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Models settings: connected providers, the providers you can connect, and the models background jobs use. */
export function ModelsTab({
  settings,
  blurb,
  open,
  onOpen: setOpen,
  onModels,
  onCredentials,
  onSave,
}: {
  settings: AppSettings;
  blurb: string;
  /** The provider page being shown, by credential id; kept by the app so a refresh stays on it. */
  open: string | null;
  onOpen: (id: string | null) => void;
  onModels: ModelActions;
  onCredentials: CredentialActions;
  onSave: Save;
}) {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [connectingApiKeyOnly, setConnectingApiKeyOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    host
      .getProviders()
      .then(list => {
        if (!cancelled) setProviders(list);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  const refreshCatalog = async () => {
    if (refreshing) return;
    setRefreshing(true);

    try {
      await host.refreshCatalog();
      setProviders(await host.getProviders());
      setError(null);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setRefreshing(false);
    }
  };

  const run: Run = async action => {
    try {
      await action();
      setError(null);
    } catch (err) {
      setError(ipcErrorMessage(err));
    }
  };

  const alert = error && (
    <Alert variant="destructive" className="my-4">
      <CircleAlertIcon />
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );

  const dialog = connecting && (
    <AddCredentialDialog
      providerId={connecting === 'any' ? undefined : connecting}
      initialAuthMode={connectingApiKeyOnly ? 'api-key' : 'subscription'}
      credentials={settings.credentials}
      onClose={() => {
        setConnecting(null);
        setConnectingApiKeyOnly(false);
      }}
      onAdd={async input => {
        await onCredentials.add(input);
        setQuery('');
      }}
      onSignIn={async provider => {
        await onCredentials.signInSubscription(provider);
        setQuery('');
      }}
      onCancelSignIn={onCredentials.cancelSignIn}
      onConfigure={id => {
        setConnecting(null);
        setOpen(id);
      }}
    />
  );

  const credential = settings.credentials.find(c => c.id === open);

  if (credential) {
    return (
      <>
        {/* Keyed by the connection alone: a new address or key, even one saved late, must not throw away a field being
            typed in, and the page asks for its models again by itself. Another connection gets a page of its own. */}
        <ProviderPage
          key={credential.id}
          credential={credential}
          settings={settings}
          onBack={() => setOpen(null)}
          onModels={onModels}
          onCredentials={onCredentials}
          run={run}
        />
        {alert}
      </>
    );
  }

  const connectedIds = new Set(settings.credentials.map(c => c.providerId));
  const q = query.trim().toLowerCase();
  const available = providers
    .filter(
      p =>
        !connectedIds.has(p.id) &&
        (!q || `${p.name} ${p.id}`.toLowerCase().includes(q)),
    )
    // The recommended provider leads, so it's never hidden behind "Show all".
    .sort(
      (a, b) =>
        Number(b.id === RECOMMENDED_PROVIDER) -
        Number(a.id === RECOMMENDED_PROVIDER),
    );

  const shown = q || showAll ? available : available.slice(0, PREVIEW_COUNT);

  // Only for someone who hasn't connected a provider yet; after that the list is just a list.
  const suggesting = settings.credentials.length === 0;

  const unconnected = settings.models.filter(m => !m.credentialId);

  return (
    <>
      <SettingsHeader title="Models" description={blurb}>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="outline"
                aria-label="Refresh model catalog"
                disabled={refreshing}
                onClick={() => void refreshCatalog()}
              />
            }
          >
            <RefreshCwIcon
              size={13}
              className={refreshing ? 'animate-spin' : undefined}
            />
          </TooltipTrigger>
          <TooltipContent>Refresh model catalog</TooltipContent>
        </Tooltip>
      </SettingsHeader>

      <FavoriteModelsSection
        models={settings.models}
        credentials={settings.credentials}
        favoriteModels={settings.favoriteModels}
        onSave={onSave}
      />

      <SettingsSection
        title="Connected"
        hint="Open a provider to manage its connection and model settings."
        actions={
          settings.credentials.length > 0 && (
            <div className="flex flex-1 items-center justify-end">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConnecting('any')}
              >
                <PlusIcon size={13} />
                Add connection
              </Button>
            </div>
          )
        }
      >
        {settings.credentials.length === 0 ? (
          <SettingsCard>
            <SettingsRow
              title="No providers yet"
              description="Connect a provider to see its models in chat."
            />
          </SettingsCard>
        ) : (
          <SettingsCard>
            {settings.credentials.map(c => {
              const authBadge = credentialAuthBadge(c, settings.credentials);

              return (
                <SettingsRow
                  key={c.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setOpen(c.id)}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    setOpen(c.id);
                  }}
                  className="group/row cursor-pointer rounded-(--radius-xs) focus-visible:outline-2 focus-visible:outline-ring"
                  icon={
                    <ProviderAvatar providerId={c.providerId} name={c.name} />
                  }
                  title={
                    <span className="flex items-center gap-2">
                      <span>{c.name}</span>
                      {authBadge && isSubscriptionCredential(c) ? (
                        <ModelAuthBadge badge={authBadge} />
                      ) : (
                        authBadge && (
                          <Badge
                            variant="outline"
                            className="h-[19px] rounded-full border-hairline bg-surface-soft px-2 text-[11px] font-medium text-muted-ink"
                          >
                            {authBadge}
                          </Badge>
                        )
                      )}
                    </span>
                  }
                  description={connectedDetail(c)}
                >
                  <CredentialStatusDot credential={c} />
                  <ChevronRightIcon
                    size={14}
                    className="text-muted-ink transition-colors group-hover/row:text-ink"
                  />
                </SettingsRow>
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>

      {unconnected.length > 0 && (
        <SettingsSection
          title="Models without a provider"
          hint="These use a key from your environment, or none yet. Pick a credential to connect them."
        >
          <SettingsCard>
            {unconnected.map(m => (
              <SettingsRow
                key={m.id}
                title={m.name}
                description={m.providerName}
              >
                <ModelControls
                  removable
                  model={m}
                  credentials={settings.credentials}
                  showCredential
                  actions={onModels}
                  run={run}
                />
              </SettingsRow>
            ))}
          </SettingsCard>
        </SettingsSection>
      )}

      <TaskModels
        settings={settings}
        onSave={update => run(() => onSave(update))}
      />

      <VoiceSettingsSection
        settings={settings}
        onSave={update => run(() => onSave(update))}
        onConnectProvider={providerId => {
          setConnectingApiKeyOnly(true);
          setConnecting(providerId);
        }}
      />

      {alert}

      <SettingsSection
        title="Connect a provider"
        hint={`${providers.length} providers from models.dev, or any OpenAI-compatible endpoint.`}
        actions={
          <>
            <div className="relative flex-1">
              <SearchIcon
                size={13}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-ink"
              />
              <Input
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search"
                aria-label="Search providers"
                className="h-8 pl-8"
                spellCheck={false}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConnecting(CUSTOM)}
            >
              <PlusIcon size={13} />
              Custom provider
            </Button>
          </>
        }
      >
        {available.length === 0 ? (
          <p className="type-small text-muted-ink">
            No providers match “{query.trim()}”.
          </p>
        ) : (
          <SettingsCard>
            {shown.map(p => {
              const recommended = suggesting && p.id === RECOMMENDED_PROVIDER;

              return (
                <SettingsRow
                  key={p.id}
                  className={cn(
                    'min-h-14 py-3',
                    suggesting &&
                      quietOthers(available, p.id) &&
                      'opacity-60 grayscale transition-[opacity,filter] duration-(--duration-fast) focus-within:opacity-100 focus-within:grayscale-0 hover:opacity-100 hover:grayscale-0',
                  )}
                  icon={<ProviderAvatar providerId={p.id} name={p.name} />}
                  title={
                    <span className="flex items-center gap-2">
                      <span>{p.name}</span>
                      {recommended && (
                        <Badge
                          variant="outline"
                          className="h-[19px] rounded-full border-hairline bg-ink/8 px-2 text-[11px] font-medium text-ink"
                        >
                          Recommended
                        </Badge>
                      )}
                    </span>
                  }
                  description={
                    p.id === 'bifrost'
                      ? 'AI gateway · discovers allowed models'
                      : `${p.modelCount} ${p.modelCount === 1 ? 'model' : 'models'}`
                  }
                >
                  <Button
                    size="xs"
                    variant={recommended ? 'default' : 'outline'}
                    onClick={() => setConnecting(p.id)}
                  >
                    Connect
                  </Button>
                </SettingsRow>
              );
            })}
            {shown.length < available.length && (
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="flex h-11 items-center gap-1 border-t border-hairline-soft type-small text-muted-ink transition-colors hover:text-ink"
              >
                Show all {available.length} providers
                <ChevronRightIcon size={13} />
              </button>
            )}
          </SettingsCard>
        )}
      </SettingsSection>

      {dialog}
    </>
  );
}

function connectedDetail(c: CredentialSummary) {
  const host = c.baseURL ? new URL(c.baseURL).host : null;
  const count = c.modelCount;
  const sub =
    c.authKind === 'claude-subscription'
      ? c.accountEmail
        ? `Claude plan · ${c.accountEmail}`
        : 'Claude plan'
      : c.authKind === 'chatgpt-subscription'
        ? c.accountEmail
          ? `ChatGPT plan · ${c.accountEmail}`
          : 'ChatGPT plan'
        : null;

  return [
    `${count} ${count === 1 ? 'model' : 'models'}`,
    sub,
    c.providerId === CUSTOM || c.providerId === 'bifrost' ? host : null,
  ]
    .filter(Boolean)
    .join(' · ');
}
