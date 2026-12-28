import type {HostErrorInfo} from '@n8n-werk/protocol/host-api/errors';
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleAlertIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  Loader2Icon,
  LockIcon,
  MoreHorizontalIcon,
  SearchIcon,
  TerminalIcon,
  XIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import {Alert, AlertDescription} from '@/components/ui/alert';
import {ChatGptManualSignInFields} from '@/features/settings/chatgpt-manual-sign-in';
import {ProviderAvatar} from '@/features/settings/provider-avatar';
import type {ManualChatGptPending} from '@/features/settings/use-chatgpt-manual-sign-in';
import {local, subscriptionSignIn} from '@/lib/host';
import {moveTabFocus} from '@/lib/tab-keys';
import {cn} from '@/lib/utils';

import {chatGptSignInProblem} from './chatgpt-sign-in-problem';
import {ClaudeCliHelp} from './claude-cli-help';
import {claudeCliIssue} from './claude-cli-problem';

export type ProviderId = string;
export const LOCAL: ProviderId = 'local';
export const BIFROST: ProviderId = 'bifrost';

export interface ProviderRow {
  id: ProviderId;
  name: string;
  detail: string;
}

export interface ClaudeSessionInfo {
  email?: string;
  plan?: string;
}

function keyPlaceholder(provider: ProviderId): string {
  if (provider === 'anthropic') return 'sk-ant-…';
  if (provider === 'openrouter') return 'sk-or-…';
  if (provider === 'google') return 'AIza…';
  if (provider === BIFROST) return 'sk-bf-…';
  if (provider === LOCAL || provider === 'ollama' || provider === 'lmstudio')
    return 'optional';

  return 'sk-…';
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

export function ConnectStep({
  provider,
  providerName,
  keyUrl,
  shownTabs,
  allProviders,
  authMode,
  onAuthModeChange,
  apiKey,
  baseURL,
  showOthers,
  onShowOthersChange,
  onPickProvider,
  onKeyChange,
  onBaseURLChange,
  connected,
  connectedModel,
  connectedProviders,
  connectedAccount,
  detectedClaudeSession,
  busy,
  locked,
  error,
  errorInfo,
  manualChatGpt,
  manualCallbackUrl,
  onManualCallbackUrlChange,
  onConnect,
  onCancelSignIn,
  onContinue,
  footer,
}: {
  provider: ProviderId;
  providerName: string;
  keyUrl?: string;
  shownTabs: readonly ProviderRow[];
  allProviders: readonly ProviderRow[];
  authMode: 'subscription' | 'api-key';
  onAuthModeChange: (mode: 'subscription' | 'api-key') => void;
  apiKey: string;
  baseURL: string;
  showOthers: boolean;
  onShowOthersChange: (open: boolean) => void;
  onPickProvider: (id: ProviderId) => void;
  onKeyChange: (value: string) => void;
  onBaseURLChange: (value: string) => void;
  connected: boolean;
  connectedModel: string | null;
  /** Providers that already have a working credential, marked in the picker. */
  connectedProviders: ReadonlySet<ProviderId>;
  connectedAccount?: ClaudeSessionInfo | null;
  detectedClaudeSession?: ClaudeSessionInfo | null;
  busy: boolean;
  locked: boolean;
  error: string | null;
  /** The code and raw detail the host sent with `error`, which picks a setup card over the plain message. */
  errorInfo?: HostErrorInfo;
  manualChatGpt?: ManualChatGptPending | null;
  manualCallbackUrl?: string;
  onManualCallbackUrlChange?: (value: string) => void;
  onConnect: () => void;
  onCancelSignIn: () => void;
  onContinue: () => void;
  /** Optional secondary action shown under the card, e.g. a way out to Settings. */
  footer?: ReactNode;
}) {
  const [revealKey, setRevealKey] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const signInRef = useRef<HTMLButtonElement>(null);
  /** Set when the user cancels sign-in, so focus goes back to the sign-in button rather than the link that replaces Cancel. */
  const refocusSignIn = useRef(false);

  useEffect(() => {
    if (busy || !refocusSignIn.current) return;
    refocusSignIn.current = false;
    signInRef.current?.focus();
  }, [busy]);

  const filteredProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allProviders;

    return allProviders.filter(p =>
      `${p.name} ${p.id}`.toLowerCase().includes(q),
    );
  }, [allProviders, query]);

  const clampedHighlight = Math.min(
    highlight,
    Math.max(filteredProviders.length - 1, 0),
  );

  useEffect(() => {
    if (!showOthers) return;
    const item = listRef.current?.querySelector<HTMLElement>(
      `[data-index="${clampedHighlight}"]`,
    );

    item?.scrollIntoView({block: 'nearest'});
  }, [showOthers, clampedHighlight]);

  const closeOthers = () => {
    onShowOthersChange(false);
    setQuery('');
    setHighlight(0);
  };

  const selectFromList = (id: ProviderId) => {
    onPickProvider(id);
    closeOthers();
  };

  const placeholder = keyPlaceholder(provider);
  const isBifrost = provider === BIFROST;
  const signIn = subscriptionSignIn(provider);
  const isSubscriptionProvider = signIn !== null;

  const useSubscription = isSubscriptionProvider && authMode === 'subscription';
  const useManualChatGpt = useSubscription && signIn === 'callback-url';
  const hasDetectedClaude =
    useSubscription &&
    provider === 'anthropic' &&
    Boolean(detectedClaudeSession);

  const cliProblem =
    useSubscription && provider === 'anthropic' && !busy
      ? claudeCliIssue(error ? errorInfo : undefined)
      : null;

  const chatGptProblem =
    useSubscription && provider === 'openai' && !busy
      ? chatGptSignInProblem(error)
      : null;

  let subscriptionAction =
    provider === 'anthropic'
      ? hasDetectedClaude
        ? 'Use Claude Code subscription'
        : 'Sign in with Claude'
      : manualChatGpt
        ? 'Connect'
        : 'Sign in with ChatGPT';

  if (busy) {
    subscriptionAction =
      provider === 'anthropic' && hasDetectedClaude
        ? 'Connecting Claude Code…'
        : manualChatGpt
          ? 'Connecting…'
          : useManualChatGpt
            ? 'Starting sign-in…'
            : 'Waiting for sign-in…';
  } else if (chatGptProblem) {
    subscriptionAction = 'Sign in with ChatGPT again';
  } else if (error && !manualChatGpt) {
    subscriptionAction = 'Try again';
  }

  const isLocalProvider = provider === 'ollama' || provider === 'lmstudio';
  const isOptionalKey = provider === LOCAL || isLocalProvider;
  const needsBaseURL =
    !useSubscription && (provider === LOCAL || isLocalProvider || isBifrost);

  const effectiveKeyUrl = isBifrost ? bifrostVirtualKeysURL(baseURL) : keyUrl;

  let keyLabel = `${providerName} API key`;
  if (isOptionalKey) keyLabel = 'API key (optional)';
  else if (isBifrost) keyLabel = 'Virtual key';

  let cardHeading = `${providerName} API key`;
  if (isBifrost) cardHeading = 'Bifrost Gateway';
  else if (isLocalProvider) cardHeading = `${providerName} (Local)`;
  else if (provider === LOCAL) cardHeading = 'Custom endpoint';

  const canSubmit = useSubscription
    ? manualChatGpt
      ? !busy && Boolean(manualCallbackUrl?.trim())
      : !busy
    : !busy &&
      (Boolean(apiKey.trim()) || isOptionalKey) &&
      (!needsBaseURL || Boolean(baseURL.trim()));

  return (
    <div
      key={showOthers ? 'connect-all' : 'connect'}
      className={cn(
        'flex w-full flex-col animate-in fade-in slide-in-from-bottom-2 duration-200',
        showOthers ? 'max-w-[460px]' : 'max-w-[496px]',
      )}
    >
      <div className="text-center">
        <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-ink">
          {showOthers ? 'All providers' : 'Connect an AI model'}
        </h1>
        <p className="mt-1.5 text-[14px] text-muted-soft">
          {showOthers
            ? 'Pick a provider to connect. You can add others later.'
            : local() || subscriptionSignIn('anthropic') !== null
              ? 'Pick a provider to get started. You can add others anytime.'
              : 'Paste an API key from your preferred provider.'}
        </p>
      </div>

      {showOthers ? (
        <div className="mt-6 overflow-hidden rounded-xl border border-hairline bg-surface shadow-[0_8px_28px_rgba(0,0,0,0.12),0_1px_2px_rgba(0,0,0,0.06)]">
          <div className="flex items-center gap-2.5 border-b border-hairline-soft px-3.5 py-2.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-soft" />
            <input
              dir="auto"
              autoFocus
              type="text"
              value={query}
              spellCheck={false}
              aria-label="Search providers"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={filteredProviders.length > 0}
              aria-controls={filteredProviders.length > 0 ? listId : undefined}
              aria-activedescendant={
                filteredProviders[clampedHighlight]
                  ? `${listId}-${clampedHighlight}`
                  : undefined
              }
              placeholder="Search providers…"
              onChange={e => {
                setQuery(e.target.value);
                setHighlight(0);
              }}
              onKeyDown={e => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight(
                    Math.min(
                      clampedHighlight + 1,
                      Math.max(filteredProviders.length - 1, 0),
                    ),
                  );
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight(Math.max(clampedHighlight - 1, 0));
                } else if (
                  e.key === 'Enter' &&
                  !busy &&
                  filteredProviders[clampedHighlight]
                ) {
                  e.preventDefault();
                  selectFromList(filteredProviders[clampedHighlight].id);
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-muted-soft focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  setHighlight(0);
                }}
                className="flex size-5 items-center justify-center rounded text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>
          <div
            ref={listRef}
            id={listId}
            role={filteredProviders.length > 0 ? 'listbox' : 'status'}
            aria-label="Providers"
            className="max-h-[304px] overflow-y-auto p-1.5"
          >
            {filteredProviders.map((p, idx) => {
              const selected = p.id === provider;
              const active = idx === clampedHighlight;

              return (
                <button
                  key={p.id}
                  data-index={idx}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={`${listId}-${idx}`}
                  aria-selected={selected}
                  disabled={busy}
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={() => selectFromList(p.id)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-50',
                    active ? 'bg-floor-hover text-ink' : 'hover:bg-floor-hover',
                  )}
                >
                  <ProviderAvatar providerId={p.id} name={p.name} size={20} />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                    {p.name}
                  </span>
                  <span className="shrink-0 text-[12px] text-muted-soft">
                    {connectedProviders.has(p.id) ? 'Connected' : p.detail}
                  </span>
                  {selected && (
                    <CheckIcon className="size-3.5 shrink-0 text-attention-ink" />
                  )}
                </button>
              );
            })}
            {filteredProviders.length === 0 && (
              <p className="py-8 text-center text-[13px] text-muted-soft">
                No providers match “{query.trim()}”.
              </p>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-hairline-soft bg-surface-card/60 px-3.5 py-2 text-[11px] text-muted-soft">
            <span className="min-w-0 truncate">
              <span className="hidden sm:inline">↑↓ Navigate · ↵ Select</span>
              <span className="sm:hidden">Tap to select</span>
            </span>
            <span className="shrink-0 tabular-nums">
              {filteredProviders.length}{' '}
              {filteredProviders.length === 1 ? 'provider' : 'providers'}
            </span>
          </div>
        </div>
      ) : (
        <>
          {/* Provider bar with "All providers" overflow trigger */}
          <div className="mt-7 flex items-center gap-1 rounded-xl border border-hairline-soft bg-surface-card/70 p-1">
            <div
              role="tablist"
              tabIndex={-1}
              onKeyDown={moveTabFocus}
              aria-label="AI providers"
              className="flex min-w-0 flex-1 items-center gap-1"
            >
              {shownTabs.map(p => {
                const active = p.id === provider;

                return (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    disabled={busy}
                    onClick={() => onPickProvider(p.id)}
                    className={cn(
                      'flex min-w-0 flex-auto items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-[12px] font-medium transition-all disabled:opacity-50 sm:shrink-0',
                      active
                        ? 'bg-surface text-ink shadow-xs ring-1 ring-hairline'
                        : 'text-muted-soft hover:text-ink',
                    )}
                  >
                    <span className="relative flex shrink-0">
                      <ProviderAvatar
                        providerId={p.id}
                        name={p.name}
                        size={15}
                      />
                      {connectedProviders.has(p.id) && (
                        <span className="absolute -right-1 -bottom-1 flex size-2.5 items-center justify-center rounded-full bg-success-soft text-success-ink ring-1 ring-surface">
                          <CheckIcon className="size-2 stroke-[3]" />
                        </span>
                      )}
                    </span>
                    <span className="truncate">{p.name}</span>
                    {connectedProviders.has(p.id) && (
                      <span className="sr-only">(connected)</span>
                    )}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              aria-label="All providers"
              title="All providers"
              disabled={busy}
              onClick={() => onShowOthersChange(true)}
              className="flex shrink-0 items-center justify-center rounded-lg px-2 py-1.5 text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:opacity-50"
            >
              <MoreHorizontalIcon className="size-4" />
            </button>
          </div>

          {/* Single focused card */}
          <div className="mt-3 rounded-xl border border-hairline bg-surface p-5">
            {useSubscription ? (
              connected && provider === 'anthropic' ? (
                <div className="flex flex-col items-center text-center animate-in fade-in duration-200">
                  <div className="relative">
                    <ProviderAvatar
                      providerId={provider}
                      name={providerName}
                      size={36}
                    />
                    <span className="absolute -right-1 -bottom-1 flex size-4.5 items-center justify-center rounded-full bg-success-soft text-success-ink ring-2 ring-surface">
                      <CheckIcon className="size-3 stroke-[2.5]" />
                    </span>
                  </div>

                  <div
                    aria-live="polite"
                    className="mt-3 text-[15px] font-medium text-ink"
                  >
                    Claude subscription connected
                  </div>
                  <p className="mt-1 max-w-[340px] text-[13px] leading-relaxed text-muted-soft">
                    {detectedClaudeSession
                      ? 'Reused your existing Claude Code sign-in on this device.'
                      : 'Connected via your local Claude Code CLI.'}
                  </p>

                  <div className="mt-4 w-full divide-y divide-hairline-soft rounded-lg border border-hairline-soft bg-canvas/70 text-left text-[12.5px]">
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <span className="text-muted-soft">Account</span>
                      <span className="flex min-w-0 items-center gap-2 font-medium text-ink">
                        <span className="truncate">
                          {connectedAccount?.email ??
                            detectedClaudeSession?.email ??
                            'Claude account'}
                        </span>
                        {(connectedAccount?.plan ??
                          detectedClaudeSession?.plan) && (
                          <span className="shrink-0 rounded-full border border-hairline bg-surface px-2 py-0.5 text-[11px] font-medium text-muted-ink">
                            {connectedAccount?.plan ??
                              detectedClaudeSession?.plan}{' '}
                            plan
                          </span>
                        )}
                      </span>
                    </div>
                    {connectedModel && (
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-muted-soft">Default model</span>
                        <span className="inline-flex items-center gap-1.5 font-medium text-success-ink">
                          <CheckCircle2Icon className="size-3.5 shrink-0" />
                          {connectedModel}
                        </span>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={busy}
                    onClick={onContinue}
                    className="mt-4 inline-flex h-10 w-full items-center justify-center rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    Continue
                  </button>

                  <div className="mt-4 flex w-full items-center justify-center border-t border-hairline-soft pt-3.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAuthModeChange('api-key')}
                      className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
                    >
                      <KeyRoundIcon className="size-3.5" />
                      Use an {providerName} API key instead
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center text-center">
                  <ProviderAvatar
                    providerId={provider}
                    name={providerName}
                    size={36}
                  />
                  <div
                    aria-live="polite"
                    className="mt-3 text-[15px] font-medium text-ink"
                  >
                    {chatGptProblem?.title ??
                      (provider === 'anthropic'
                        ? hasDetectedClaude
                          ? 'Connect your Claude plan'
                          : 'Sign in with your Claude plan'
                        : 'Sign in with your ChatGPT plan')}
                  </div>
                  <p className="mt-1 max-w-[340px] text-[13px] leading-relaxed text-muted-soft">
                    {chatGptProblem?.description ??
                      (provider === 'anthropic' ? (
                        hasDetectedClaude ? (
                          'Your local Claude Code CLI is already signed in. No browser sign-in needed.'
                        ) : local() ? (
                          'Uses your Claude Pro or Max subscription via your local Claude Code CLI.'
                        ) : (
                          <>
                            Uses your Claude Pro or Max subscription via Claude
                            Code where Boxy runs. Run{' '}
                            <code className="font-mono text-ink">
                              claude auth login
                            </code>{' '}
                            there first.
                          </>
                        )
                      ) : useManualChatGpt ? (
                        'Opens OpenAI in a new tab, then lets you paste the callback URL back here.'
                      ) : (
                        'Opens OpenAI in your browser to sign in with ChatGPT Plus or Pro.'
                      ))}
                  </p>

                  {useManualChatGpt &&
                    manualChatGpt &&
                    onManualCallbackUrlChange && (
                      <div className="mt-4 w-full">
                        <ChatGptManualSignInFields
                          pending={manualChatGpt}
                          callbackUrl={manualCallbackUrl ?? ''}
                          onCallbackUrlChange={onManualCallbackUrlChange}
                          busy={busy}
                          inputId="onboarding-chatgpt-callback-url"
                        />
                      </div>
                    )}

                  {hasDetectedClaude && detectedClaudeSession && (
                    <div className="mt-4 flex w-full items-center justify-between gap-3 rounded-lg border border-hairline-soft bg-canvas/70 px-3.5 py-2.5 text-left">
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

                  {cliProblem && <ClaudeCliHelp issue={cliProblem} />}

                  {connected ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={onContinue}
                      className="mt-5 inline-flex h-10 w-full items-center justify-center rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      Continue
                    </button>
                  ) : (
                    <button
                      ref={signInRef}
                      type="button"
                      disabled={!canSubmit}
                      onClick={onConnect}
                      className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {busy && <Loader2Icon className="size-4 animate-spin" />}
                      {subscriptionAction}
                    </button>
                  )}

                  {connectedModel && (
                    <span className="mt-2.5 inline-flex items-center gap-1.5 text-[12px] font-medium text-success-ink">
                      <CheckIcon className="size-3.5" />
                      Using {connectedModel}
                    </span>
                  )}

                  {!cliProblem && !chatGptProblem && error && (
                    <Alert variant="destructive" className="mt-4 text-left">
                      <CircleAlertIcon />
                      <AlertDescription>{error}</AlertDescription>
                    </Alert>
                  )}

                  <div className="mt-5 flex w-full items-center justify-center gap-4 border-t border-hairline-soft pt-3.5">
                    {manualChatGpt && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          refocusSignIn.current = true;
                          onCancelSignIn();
                        }}
                        className="text-[12.5px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAuthModeChange('api-key')}
                      className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
                    >
                      <KeyRoundIcon className="size-3.5" />
                      Use an {providerName} API key instead
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ProviderAvatar
                      providerId={provider}
                      name={providerName}
                      size={20}
                    />
                    {needsBaseURL ? (
                      <span className="text-[13.5px] font-medium text-ink">
                        {cardHeading}
                      </span>
                    ) : (
                      <label
                        htmlFor="onboarding-api-key"
                        className="text-[13.5px] font-medium text-ink"
                      >
                        {cardHeading}
                      </label>
                    )}
                  </div>
                  {effectiveKeyUrl && (
                    <a
                      href={effectiveKeyUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[12px] text-muted-soft transition-colors hover:text-ink"
                    >
                      {isBifrost ? 'Get virtual key ↗' : 'Get key ↗'}
                    </a>
                  )}
                </div>

                {needsBaseURL && (
                  <div className="mt-3.5">
                    <label
                      htmlFor="onboarding-base-url"
                      className="block text-[12px] text-muted-soft"
                    >
                      {isBifrost
                        ? 'Gateway URL'
                        : isLocalProvider
                          ? 'Server URL'
                          : 'Base URL (OpenAI-compatible)'}
                    </label>
                    <input
                      id="onboarding-base-url"
                      autoFocus
                      type={isBifrost ? 'url' : 'text'}
                      value={baseURL}
                      disabled={locked}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder={
                        isBifrost
                          ? 'https://bifrost.example.com'
                          : provider === 'lmstudio'
                            ? 'http://localhost:1234/v1'
                            : 'http://localhost:11434/v1'
                      }
                      onChange={e => onBaseURLChange(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !connected && canSubmit) {
                          e.preventDefault();
                          onConnect();
                        }
                      }}
                      className="mt-1.5 h-9 w-full rounded-lg border border-hairline bg-canvas px-3 font-mono text-[13px] text-ink placeholder:text-muted-soft focus:border-ink focus:outline-none disabled:opacity-50"
                    />
                  </div>
                )}

                <div className="mt-3.5">
                  {needsBaseURL && (
                    <label
                      htmlFor="onboarding-api-key"
                      className="mb-1.5 block text-[12px] text-muted-soft"
                    >
                      {keyLabel}
                    </label>
                  )}
                  <div className="relative">
                    <input
                      id="onboarding-api-key"
                      autoFocus={!needsBaseURL}
                      type={revealKey ? 'text' : 'password'}
                      value={apiKey}
                      disabled={locked}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder={placeholder}
                      onChange={e => onKeyChange(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !connected && canSubmit) {
                          e.preventDefault();
                          onConnect();
                        }
                      }}
                      className="h-10 w-full rounded-lg border border-hairline bg-canvas px-3.5 pr-10 font-mono text-[13px] text-ink placeholder:text-muted-soft focus:border-ink focus:outline-none disabled:opacity-50"
                    />
                    {connectedModel ? (
                      <CheckIcon className="absolute top-1/2 right-3 size-4 -translate-y-1/2 text-success-ink" />
                    ) : apiKey.length > 0 ? (
                      <button
                        type="button"
                        aria-label={revealKey ? 'Hide API key' : 'Show API key'}
                        onClick={() => setRevealKey(v => !v)}
                        className="absolute top-1/2 right-2.5 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-soft transition-colors hover:text-ink"
                      >
                        {revealKey ? (
                          <EyeOffIcon className="size-3.5" />
                        ) : (
                          <EyeIcon className="size-3.5" />
                        )}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px] text-muted-soft">
                  <span className="inline-flex items-center gap-1.5">
                    <LockIcon className="size-3" />
                    Encrypted on this device, never shared
                  </span>
                  {connectedModel ? (
                    <span className="font-medium text-success-ink">
                      Using {connectedModel}
                    </span>
                  ) : busy ? (
                    <span className="inline-flex items-center gap-1.5 text-muted-ink">
                      <Loader2Icon className="size-3 animate-spin" />
                      Checking key…
                    </span>
                  ) : null}
                </div>

                {error && (
                  <Alert variant="destructive" className="mt-3.5">
                    <CircleAlertIcon />
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}

                {connected ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onContinue}
                    className="mt-4 inline-flex h-10 w-full items-center justify-center rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    Continue
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!canSubmit}
                    onClick={onConnect}
                    className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-40"
                  >
                    {busy && <Loader2Icon className="size-4 animate-spin" />}
                    {error ? 'Try again' : 'Connect'}
                  </button>
                )}

                {isSubscriptionProvider && (
                  <div className="mt-4 flex items-center justify-center border-t border-hairline-soft pt-3.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAuthModeChange('subscription')}
                      className="text-[12.5px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
                    >
                      ← Sign in with{' '}
                      {provider === 'anthropic' ? 'Claude' : 'ChatGPT'}{' '}
                      subscription instead
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {(useSubscription && busy) || footer ? (
            <div className="mt-5 flex justify-center">
              {useSubscription && busy ? (
                <button
                  key="cancel-sign-in"
                  type="button"
                  onClick={() => {
                    refocusSignIn.current = true;
                    onCancelSignIn();
                  }}
                  className="text-[13px] text-muted-soft transition-colors hover:text-ink"
                >
                  Cancel sign-in
                </button>
              ) : (
                footer
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
