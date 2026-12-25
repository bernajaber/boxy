import type {AdapterId, SubscriptionProvider} from '@n8n-werk/protocol';
import type {CredentialInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  CredentialSummary,
  ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  Loader2Icon,
  ShieldCheckIcon,
  TerminalIcon,
} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {SearchSelect, type SearchSelectGroup} from '@/components/search-select';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {followCatalog} from '@/lib/catalog';
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {capitalize} from '@/lib/model-format';
import {cn} from '@/lib/utils';

import {ProviderAvatar} from './provider-avatar';

const CUSTOM = 'custom';
const BIFROST = 'bifrost';
const PINNED = [
  'anthropic',
  'openai',
  'google',
  'google-vertex',
  'openrouter',
  'bifrost',
];

const ADAPTERS: {value: AdapterId; label: string}[] = [
  {value: 'openai-compatible', label: 'OpenAI-compatible'},
  {value: 'openai', label: 'OpenAI'},
  {value: 'anthropic', label: 'Anthropic'},
  {value: 'google', label: 'Google (Gemini API)'},
  {value: 'google-vertex', label: 'Google Vertex AI'},
];

/**
 * Saves a key and endpoint that models can then point to. With `providerId` it connects that provider (or, for
 * "custom", any endpoint) and doesn't offer the provider picker.
 */
export function AddCredentialDialog({
  providerId: fixedProvider,
  initialAuthMode = 'subscription',
  credentials,
  onClose,
  onAdd,
  onSignIn,
  onCancelSignIn,
  onConfigure,
}: {
  providerId?: string;
  initialAuthMode?: 'subscription' | 'api-key';
  credentials?: CredentialSummary[];
  onClose: () => void;
  onAdd: (input: CredentialInput) => Promise<void>;
  onSignIn: (provider: SubscriptionProvider) => Promise<void>;
  onCancelSignIn: (provider: SubscriptionProvider) => Promise<void>;
  onConfigure?: (credentialId: string) => void;
}) {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [providerId, setProviderId] = useState(fixedProvider ?? 'anthropic');
  const [adapter, setAdapter] = useState<AdapterId>('openai-compatible');
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseURL, setBaseURL] = useState('');
  const [vertexAuth, setVertexAuth] = useState<'adc' | 'api-key'>('adc');
  const [subscriptionAuth, setSubscriptionAuth] = useState<
    'subscription' | 'api-key'
  >(initialAuthMode);

  const [signingInProvider, setSigningInProvider] =
    useState<SubscriptionProvider | null>(null);

  const signingIn = signingInProvider !== null;
  const [project, setProject] = useState('');
  const [location, setLocation] = useState('global');
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [detectedClaudeSession, setDetectedClaudeSession] = useState<{
    email?: string;
    plan?: string;
  } | null>(null);

  const [connectedClaude, setConnectedClaude] = useState(false);

  useEffect(() => {
    let active = true;

    const unfollow = followCatalog(() => {
      void host.getProviders().then(list => {
        if (active) setProviders(list);
      });
    });

    const desktopApi = local();

    if (desktopApi) {
      void desktopApi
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
      unfollow();
    };
  }, []);

  const provider = providers.find(p => p.id === providerId);
  const custom = providerId === CUSTOM;
  const isBifrost = providerId === BIFROST;
  const isSubscriptionProvider =
    local() && (providerId === 'anthropic' || providerId === 'openai');

  const useSubscription =
    isSubscriptionProvider && subscriptionAuth === 'subscription';

  const hasDetectedClaude =
    useSubscription &&
    providerId === 'anthropic' &&
    Boolean(detectedClaudeSession);

  const connectedClaudeCredential = useMemo(
    () =>
      connectedClaude
        ? credentials?.find(
            c =>
              c.providerId === 'anthropic' &&
              c.authKind === 'claude-subscription',
          )
        : undefined,
    [connectedClaude, credentials],
  );

  const bifrostKeysURL = useMemo(
    () => (isBifrost ? bifrostVirtualKeysURL(baseURL) : null),
    [isBifrost, baseURL],
  );

  const effectiveAdapter = custom ? adapter : (provider?.adapter ?? 'openai');
  const isVertex = effectiveAdapter === 'google-vertex';
  const useAdc = isVertex && vertexAuth === 'adc';
  const needsURL = effectiveAdapter === 'openai-compatible';
  // A known provider only needs its key; name and endpoint are tucked away.
  const showMore = !useSubscription && (custom || more);

  // Presets first, then a generic endpoint, then everything else alphabetically.
  const groups = useMemo<SearchSelectGroup[]>(() => {
    const option = (p: ProviderSummary) => ({value: p.id, label: p.name});

    return [
      {
        options: [
          ...PINNED.flatMap(id => providers.filter(p => p.id === id)).map(
            option,
          ),
          {value: CUSTOM, label: 'Custom endpoint', alwaysShown: true},
        ],
      },
      {
        label: 'More providers',
        options: providers.filter(p => !PINNED.includes(p.id)).map(option),
      },
    ];
  }, [providers]);

  const choose = (id: string | null) => {
    if (!id || signingIn) return;
    setProviderId(id);
    setBaseURL('');
    setError(null);
  };

  const valid = useSubscription
    ? !signingIn
    : (useAdc
        ? Boolean(project.trim() && location.trim())
        : Boolean(apiKey.trim())) &&
      ((!custom && !isBifrost) ||
        (!needsURL && !isBifrost) ||
        Boolean(baseURL.trim())) &&
      Boolean(custom || provider);

  const closedRef = useRef(false);
  const signingInProviderRef = useRef<SubscriptionProvider | null>(null);
  const onCancelSignInRef = useRef(onCancelSignIn);

  useEffect(() => {
    onCancelSignInRef.current = onCancelSignIn;
  }, [onCancelSignIn]);

  useEffect(() => {
    closedRef.current = false;

    return () => {
      closedRef.current = true;
      const active = signingInProviderRef.current;

      if (active) {
        signingInProviderRef.current = null;
        void onCancelSignInRef.current(active);
      }
    };
  }, []);

  const handleClose = () => {
    closedRef.current = true;
    const active = signingInProviderRef.current;

    if (active) {
      signingInProviderRef.current = null;
      void onCancelSignIn(active);
    }

    onClose();
  };

  const submit = async () => {
    if (!valid) return;

    if (
      useSubscription &&
      (providerId === 'anthropic' || providerId === 'openai')
    ) {
      const targetProvider: SubscriptionProvider = providerId;
      setError(null);
      signingInProviderRef.current = targetProvider;
      setSigningInProvider(targetProvider);

      try {
        await onSignIn(targetProvider);

        if (!closedRef.current) {
          if (targetProvider === 'anthropic') {
            setConnectedClaude(true);
          } else {
            onClose();
          }
        }
      } catch (err) {
        if (!closedRef.current) setError(ipcErrorMessage(err));
      } finally {
        if (signingInProviderRef.current === targetProvider) {
          signingInProviderRef.current = null;
        }

        if (!closedRef.current) setSigningInProvider(null);
      }

      return;
    }

    try {
      await onAdd({
        name,
        providerId,
        adapter: custom ? adapter : undefined,
        baseURL: baseURL || undefined,
        ...(useAdc
          ? {project: project.trim(), location: location.trim()}
          : {apiKey}),
      });

      onClose();
    } catch (err) {
      setError(ipcErrorMessage(err));
    }
  };

  return (
    <Dialog
      open
      disablePointerDismissal={signingIn}
      onOpenChange={(open, eventDetails) => {
        if (open) return;

        if (
          signingIn &&
          (eventDetails.reason === 'outside-press' ||
            eventDetails.reason === 'escape-key')
        ) {
          eventDetails.cancel();

          return;
        }

        handleClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {connectedClaude ? (
          <div className="flex flex-col gap-4 animate-in fade-in duration-200">
            <DialogHeader className="flex-row items-center gap-3 pr-8">
              <div className="relative shrink-0">
                <ProviderAvatar
                  providerId="anthropic"
                  name={provider?.name ?? 'Anthropic'}
                  size={32}
                />
                <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-success-soft text-success-ink ring-2 ring-surface">
                  <CheckIcon className="size-2.5 stroke-[2.5]" />
                </span>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <DialogTitle className="type-body-strong">
                  Claude subscription connected
                </DialogTitle>
                <DialogDescription className="type-caption text-muted-ink">
                  {detectedClaudeSession
                    ? 'Reused your existing Claude Code CLI sign-in on this device.'
                    : 'Connected via your local Claude Code CLI.'}
                </DialogDescription>
              </div>
            </DialogHeader>

            <div className="divide-y divide-hairline-soft rounded-lg border border-hairline-soft bg-canvas/70 text-[12.5px]">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <span className="text-muted-soft">Account</span>
                <span className="flex min-w-0 items-center gap-2 font-medium text-ink">
                  <span className="truncate">
                    {connectedClaudeCredential?.accountEmail ??
                      detectedClaudeSession?.email ??
                      'Claude account'}
                  </span>
                  {(connectedClaudeCredential?.accountPlan ||
                    detectedClaudeSession?.plan) && (
                    <span className="shrink-0 rounded-full border border-hairline bg-surface px-2 py-0.5 text-[11px] font-medium text-muted-ink">
                      {connectedClaudeCredential?.accountPlan
                        ? capitalize(connectedClaudeCredential.accountPlan)
                        : detectedClaudeSession?.plan}{' '}
                      plan
                    </span>
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <span className="text-muted-soft">Source</span>
                <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                  <TerminalIcon className="size-3.5 text-muted-ink" />
                  Claude Code CLI
                </span>
              </div>
              {provider && (
                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <span className="text-muted-soft">Models</span>
                  <span className="inline-flex items-center gap-1.5 font-medium text-success-ink">
                    <CheckCircle2Icon className="size-3.5" />
                    {provider.modelCount}{' '}
                    {provider.modelCount === 1 ? 'model' : 'models'} ready
                  </span>
                </div>
              )}
            </div>

            <DialogFooter>
              {onConfigure && connectedClaudeCredential && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onConfigure(connectedClaudeCredential.id)}
                >
                  Configure models
                </Button>
              )}
              <Button type="button" size="sm" onClick={handleClose}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="contents"
            onSubmit={e => {
              e.preventDefault();
              void submit();
            }}
          >
            <DialogHeader className="flex-row items-center gap-3 pr-8">
              {!custom && provider && (
                <ProviderAvatar
                  providerId={provider.id}
                  name={provider.name}
                  size={28}
                />
              )}
              <div className="flex min-w-0 flex-col gap-0.5">
                <DialogTitle className="type-body-strong">
                  {custom
                    ? 'Add a custom provider'
                    : fixedProvider
                      ? `Connect ${provider?.name ?? 'provider'}`
                      : 'Add a connection'}
                </DialogTitle>
                <DialogDescription className="type-small text-muted-ink">
                  {custom
                    ? 'Any endpoint that speaks one of the supported APIs.'
                    : isBifrost
                      ? 'Discovers allowed models from your gateway and routes Claude & OpenAI natively.'
                      : provider && (
                          <>
                            {provider.modelCount}{' '}
                            {provider.modelCount === 1 ? 'model' : 'models'}
                            {provider.docUrl && (
                              <>
                                {' · '}
                                <a
                                  href={provider.docUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="transition-colors hover:text-ink"
                                >
                                  Docs ↗
                                </a>
                              </>
                            )}
                          </>
                        )}
                </DialogDescription>
              </div>
            </DialogHeader>
            {!fixedProvider && (
              <Field>
                <FieldLabel htmlFor="credential-provider">Provider</FieldLabel>
                <SearchSelect
                  id="credential-provider"
                  className="w-full"
                  value={providerId}
                  onValueChange={choose}
                  groups={groups}
                  disabled={signingIn}
                  searchPlaceholder="Search providers"
                />
              </Field>
            )}
            {custom && (
              <Field>
                <FieldLabel htmlFor="credential-adapter">API type</FieldLabel>
                <Select
                  value={adapter}
                  onValueChange={value =>
                    value && setAdapter(value as AdapterId)
                  }
                  items={ADAPTERS}
                >
                  <SelectTrigger id="credential-adapter" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ADAPTERS.map(a => (
                      <SelectItem key={a.value} value={a.value}>
                        {a.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            {isSubscriptionProvider && (
              <Field>
                <FieldLabel htmlFor="credential-subscription-auth">
                  Authentication
                </FieldLabel>
                <Select
                  value={subscriptionAuth}
                  disabled={signingIn}
                  onValueChange={value => {
                    if (!value || signingIn) return;
                    setSubscriptionAuth(value as 'subscription' | 'api-key');
                    setError(null);
                  }}
                  items={[
                    {
                      value: 'subscription',
                      label:
                        providerId === 'anthropic'
                          ? 'Claude subscription (Pro / Max)'
                          : 'ChatGPT subscription (Plus / Pro)',
                    },
                    {value: 'api-key', label: 'API key'},
                  ]}
                >
                  <SelectTrigger
                    id="credential-subscription-auth"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="subscription">
                      {providerId === 'anthropic'
                        ? 'Claude subscription (Pro / Max)'
                        : 'ChatGPT subscription (Plus / Pro)'}
                    </SelectItem>
                    <SelectItem value="api-key">API key</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            )}
            {isVertex && (
              <Field>
                <FieldLabel htmlFor="credential-vertex-auth">
                  Authentication
                </FieldLabel>
                <Select
                  value={vertexAuth}
                  onValueChange={value =>
                    value && setVertexAuth(value as 'adc' | 'api-key')
                  }
                  items={[
                    {
                      value: 'adc',
                      label: 'Application Default Credentials (gcloud)',
                    },
                    {value: 'api-key', label: 'Express Mode API key'},
                  ]}
                >
                  <SelectTrigger id="credential-vertex-auth" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="adc">
                      Application Default Credentials (gcloud)
                    </SelectItem>
                    <SelectItem value="api-key">
                      Express Mode API key
                    </SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            )}
            {useSubscription ? (
              <div className="flex flex-col gap-3">
                {hasDetectedClaude && detectedClaudeSession && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-hairline-soft bg-canvas/70 px-3 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-surface text-muted-ink ring-1 ring-hairline-soft">
                        <TerminalIcon className="size-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                          <span className="truncate">
                            {detectedClaudeSession.email ?? 'Claude account'}
                          </span>
                          {detectedClaudeSession.plan && (
                            <span className="shrink-0 rounded-full border border-hairline bg-surface px-1.5 py-0.25 text-[10.5px] font-medium text-muted-ink">
                              {detectedClaudeSession.plan}
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] text-muted-soft">
                          Signed in via Claude Code CLI
                        </div>
                      </div>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-success-ink">
                      <span className="size-1.5 rounded-full bg-success-ink" />
                      Ready
                    </span>
                  </div>
                )}
                <p className="type-small leading-relaxed text-muted-ink">
                  {providerId === 'anthropic'
                    ? hasDetectedClaude
                      ? 'Reuses your local Claude Code sign-in — no browser sign-in needed. If you already have an Anthropic API key, existing models stay on that key until you switch them.'
                      : 'Connects through your local Claude Code CLI using your Claude Pro or Max plan. If you already have an Anthropic API key, existing models stay on that key until you switch them in Settings.'
                    : 'Opens OpenAI in your browser to sign in with your ChatGPT Plus or Pro account. If you already have an OpenAI API key, existing models stay on that key until you switch them in Settings.'}
                </p>
              </div>
            ) : useAdc ? (
              <>
                <Field>
                  <FieldLabel htmlFor="credential-project">
                    Google Cloud project ID
                  </FieldLabel>
                  <Input
                    id="credential-project"
                    className="h-8 font-mono type-small"
                    placeholder="my-gcp-project"
                    value={project}
                    onChange={e => setProject(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="credential-location">
                    Location
                  </FieldLabel>
                  <Input
                    id="credential-location"
                    className="h-8 font-mono type-small"
                    placeholder="global or us-central1"
                    value={location}
                    onChange={e => setLocation(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <p className="type-caption text-muted-ink">
                    Uses your local{' '}
                    <code className="font-mono">
                      gcloud auth application-default login
                    </code>{' '}
                    session or{' '}
                    <code className="font-mono">
                      GOOGLE_APPLICATION_CREDENTIALS
                    </code>
                    .
                  </p>
                </Field>
              </>
            ) : (
              <>
                {isBifrost && (
                  <Field>
                    <FieldLabel
                      htmlFor="credential-url"
                      className="type-small font-medium text-ink"
                    >
                      Gateway URL
                    </FieldLabel>
                    <Input
                      id="credential-url"
                      value={baseURL}
                      onChange={e => setBaseURL(e.target.value)}
                      placeholder="https://bifrost.example.com"
                      className="h-8 font-mono type-small"
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus
                    />
                  </Field>
                )}
                <Field>
                  <div className="flex items-center gap-1.5">
                    <FieldLabel
                      htmlFor="credential-key"
                      className="type-small font-medium text-ink"
                    >
                      {isVertex
                        ? 'Express Mode API key'
                        : isBifrost
                          ? 'Virtual key'
                          : 'API key'}
                    </FieldLabel>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            className="text-muted-ink transition-colors hover:text-ink"
                            aria-label="How your key is stored"
                          />
                        }
                      >
                        <ShieldCheckIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipContent
                        side="right"
                        className="max-w-64 leading-relaxed"
                      >
                        <span>
                          {local()
                            ? 'Encrypted with your OS keychain; never leaves this computer.'
                            : 'Saved encrypted in your account.'}
                        </span>
                      </TooltipContent>
                    </Tooltip>
                    {bifrostKeysURL && (
                      <a
                        href={bifrostKeysURL}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-auto type-caption text-muted-ink transition-colors hover:text-ink"
                      >
                        Get virtual key ↗
                      </a>
                    )}
                  </div>
                  <Input
                    id="credential-key"
                    type="password"
                    className="h-8 font-mono type-small"
                    placeholder={isBifrost ? 'sk-bf-...' : 'Paste your key'}
                    value={apiKey}
                    onChange={e => setApiKey(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus={!isBifrost}
                  />
                </Field>
              </>
            )}
            {!custom && !useSubscription && (
              <button
                type="button"
                className="-mt-1 flex items-center gap-1 self-start type-caption text-muted-ink transition-colors hover:text-ink"
                onClick={() => setMore(m => !m)}
                aria-expanded={more}
              >
                <ChevronRightIcon
                  className={cn(
                    'size-3.5 transition-transform',
                    more && 'rotate-90',
                  )}
                />
                {isBifrost ? 'Custom name' : 'Name and endpoint'}
              </button>
            )}
            {showMore && (
              <Field>
                <FieldLabel
                  htmlFor="credential-name"
                  className="type-small font-medium text-ink"
                >
                  Name
                </FieldLabel>
                <Input
                  id="credential-name"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={custom ? 'My endpoint' : (provider?.name ?? '')}
                  className="h-8 type-small"
                />
              </Field>
            )}
            {showMore &&
              !isBifrost &&
              (custom || needsURL || provider?.baseURL) && (
                <Field>
                  <FieldLabel
                    htmlFor="credential-url"
                    className="type-small font-medium text-ink"
                  >
                    Base URL
                  </FieldLabel>
                  <Input
                    id="credential-url"
                    value={baseURL}
                    onChange={e => setBaseURL(e.target.value)}
                    placeholder={
                      provider?.baseURL ?? 'https://api.example.com/v1'
                    }
                    className="h-8 font-mono type-small"
                    spellCheck={false}
                  />
                </Field>
              )}
            {error && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleClose}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!valid}>
                {signingIn && <Loader2Icon className="size-3.5 animate-spin" />}
                {useSubscription
                  ? signingIn
                    ? hasDetectedClaude
                      ? 'Connecting Claude Code…'
                      : 'Waiting for sign-in…'
                    : providerId === 'anthropic'
                      ? hasDetectedClaude
                        ? 'Use Claude Code subscription'
                        : 'Sign in with Claude'
                      : 'Sign in with ChatGPT'
                  : fixedProvider
                    ? 'Connect'
                    : 'Add connection'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function bifrostVirtualKeysURL(raw: string): string | null {
  const trimmed = raw.trim();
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
