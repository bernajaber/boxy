import type {
  McpCatalogEntry,
  McpServerStatus,
  McpView,
} from '@n8n-werk/protocol';
import {
  EllipsisIcon,
  Loader2Icon,
  LogOutIcon,
  RotateCwIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {useMemo, useState} from 'react';

import {StatusDot} from '@/components/status-dot';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {CatalogAuth} from '@/features/mcp/catalog-auth';
import {CommunitySectionHeader} from '@/features/mcp/community-section';
import {
  CloudClientUnavailableNotice,
  N8nOnlyBadge,
  N8nOnlyNotice,
} from '@/features/mcp/n8n-only';
import {saveSecrets} from '@/features/mcp/secrets';
import {ServerTile} from '@/features/mcp/server-row';
import {
  GITHUB_INSTALL_URL,
  hasLocalClient,
  isN8nOnlyClient,
  type SignInFile,
} from '@/features/mcp/sign-in-clients';
import {SignInFileField} from '@/features/mcp/sign-in-file';
import {useMcpCatalog} from '@/features/mcp/use-mcp-catalog';
import {useN8nDiscovery} from '@/features/mcp/use-n8n-discovery';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

/** Popular apps surfaced first when the user hasn't typed a search query. */
const FEATURED_ORDER = [
  'n8n',
  'linear',
  'notion',
  'slack',
  'gmail',
  'google-calendar',
  'todoist',
  'github',
  'google-drive',
  'google-docs',
  'google-sheets',
  'atlassian',
  'figma',
  'sentry',
  'posthog',
  'stripe',
  'supabase',
  'neon',
  'cloudflare',
  'langsmith',
  'miro',
  'context7',
  'deepwiki',
  'playwright',
  'chrome-devtools',
];

function ActionButton({
  label,
  isExpanded,
  disabled,
  onClick,
}: {
  label: string;
  isExpanded: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'shrink-0 rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-50',
        isExpanded
          ? 'border-transparent text-muted-soft hover:text-ink'
          : 'border-hairline bg-surface text-ink hover:bg-floor-hover',
      )}
    >
      {isExpanded ? 'Cancel' : label}
    </button>
  );
}

function ServerOverflowMenu({
  entryName,
  disabled,
  onReconnect,
  onSignOut,
  onDisconnect,
}: {
  entryName: string;
  disabled: boolean;
  onReconnect?: () => void;
  onSignOut?: () => void;
  onDisconnect?: () => void;
}) {
  if (!onReconnect && !onSignOut && !onDisconnect) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            title="More"
            aria-label={`More for ${entryName}`}
            disabled={disabled}
          />
        }
      >
        <EllipsisIcon size={15} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {onReconnect && (
          <DropdownMenuItem onClick={onReconnect}>
            <RotateCwIcon />
            Reconnect
          </DropdownMenuItem>
        )}
        {onSignOut && (
          <DropdownMenuItem onClick={onSignOut}>
            <LogOutIcon />
            Sign out
          </DropdownMenuItem>
        )}
        {onDisconnect && (
          <DropdownMenuItem variant="destructive" onClick={onDisconnect}>
            <XIcon size={13} />
            Disconnect
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EntryTrailing({
  entry,
  status,
  isPending,
  isExpanded,
  busy,
  hasPending,
  canRestart,
  desktopOnly,
  onConnect,
  onSignIn,
  onCancel,
  onCancelSignIn,
  onRestartServer,
  onSignOutServer,
  onRemoveServer,
}: {
  entry: McpCatalogEntry;
  status: McpServerStatus | undefined;
  isPending: boolean;
  isExpanded: boolean;
  busy: boolean;
  hasPending: boolean;
  canRestart: boolean;
  desktopOnly?: boolean;
  onConnect: () => void;
  onSignIn: () => void;
  onCancel: () => void;
  onCancelSignIn?: (name: string) => Promise<void>;
  onRestartServer?: (name: string) => Promise<void>;
  onSignOutServer?: (name: string) => Promise<void>;
  onRemoveServer?: (name: string) => Promise<void>;
}) {
  if (status?.state === 'connected') {
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-ink">
          <StatusDot tone="good" />
          Connected
        </span>
        <ServerOverflowMenu
          entryName={entry.name}
          disabled={busy}
          onReconnect={
            onRestartServer
              ? () => void onRestartServer(entry.server)
              : undefined
          }
          onSignOut={
            status.signedIn && onSignOutServer
              ? () => void onSignOutServer(entry.server)
              : undefined
          }
          onDisconnect={
            onRemoveServer ? () => void onRemoveServer(entry.server) : undefined
          }
        />
      </div>
    );
  }

  if (isPending) {
    const authorizing = status?.state === 'authorizing';

    return (
      <div className="flex shrink-0 items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-ink">
          <StatusDot tone={authorizing ? 'warn' : 'idle'} pulse />
          {authorizing ? 'Signing in…' : 'Connecting…'}
        </span>
        {authorizing && onCancelSignIn && (
          <ActionButton
            label="Cancel"
            isExpanded={false}
            disabled={false}
            onClick={() => void onCancelSignIn(entry.server)}
          />
        )}
      </div>
    );
  }

  if (status?.state === 'needs-auth') {
    let label = 'Needs sign-in';
    if (status.error) label = "Sign-in didn't finish";
    else if (status.signedIn) label = 'Sign-in expired';

    return (
      <div className="flex shrink-0 items-center gap-2">
        <span
          className={cn(
            'inline-flex items-center gap-1.5 text-[12px]',
            status.error ? 'text-error-ink' : 'text-muted-ink',
          )}
        >
          <StatusDot tone={status.error ? 'bad' : 'warn'} />
          {label}
        </span>
        <ActionButton
          label={desktopOnly ? 'Desktop only' : 'Sign in'}
          isExpanded={isExpanded}
          disabled={busy || hasPending}
          onClick={isExpanded ? onCancel : onSignIn}
        />
      </div>
    );
  }

  if (status?.state === 'error') {
    return (
      <div className="flex shrink-0 items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-error-ink">
          <StatusDot tone="bad" />
          Couldn&apos;t connect
        </span>
        <ActionButton
          label="Try again"
          isExpanded={isExpanded}
          disabled={busy || hasPending}
          onClick={() => {
            if (isExpanded) onCancel();
            else if (canRestart && onRestartServer)
              void onRestartServer(entry.server);
            else onConnect();
          }}
        />
      </div>
    );
  }

  if (status?.state === 'idle') {
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-ink">
          <StatusDot tone="idle" />
          Ready
        </span>
        <ServerOverflowMenu
          entryName={entry.name}
          disabled={busy}
          onDisconnect={
            onRemoveServer ? () => void onRemoveServer(entry.server) : undefined
          }
        />
      </div>
    );
  }

  return (
    <ActionButton
      label={desktopOnly ? 'Desktop only' : 'Connect'}
      isExpanded={isExpanded}
      disabled={busy || hasPending}
      onClick={isExpanded ? onCancel : onConnect}
    />
  );
}

export function ToolsStep({
  entries,
  view,
  onSaveServer,
  onSignInServer,
  onCancelSignIn,
  onRestartServer,
  onSignOutServer,
  onRemoveServer,
  onImportSignInFile,
  isLastStep,
  busy,
  onContinue,
}: {
  entries: readonly McpCatalogEntry[];
  view: McpView | null;
  onSaveServer: (entry: McpCatalogEntry) => Promise<void>;
  onSignInServer: (name: string) => Promise<void>;
  onCancelSignIn?: (name: string) => Promise<void>;
  onRestartServer?: (name: string) => Promise<void>;
  onSignOutServer?: (name: string) => Promise<void>;
  onRemoveServer?: (name: string) => Promise<void>;
  onImportSignInFile: (file: string) => Promise<void>;
  isLastStep: boolean;
  busy: boolean;
  onContinue: () => void;
}) {
  const [query, setQuery] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const discovery = useN8nDiscovery();
  const [expandedId, expand] = useState<string | null>(null);

  const importedClients = useMemo(
    () => new Set(view?.clients ?? []),
    [view?.clients],
  );

  const savedSecrets = useMemo(
    () => new Set(view?.secrets ?? []),
    [view?.secrets],
  );

  const serverByName = useMemo(() => {
    const map = new Map<string, McpServerStatus>();
    for (const s of view?.servers ?? []) map.set(s.name, s);

    return map;
  }, [view?.servers]);

  const trimmedQuery = query.trim();
  const allowCommand = Boolean(local());
  const searchCatalog = useMcpCatalog(
    {query: trimmedQuery},
    Boolean(trimmedQuery),
  );

  // All curated servers (including Slack, Google Workspace, and local desktop MCPs like Playwright).
  const available = useMemo(() => {
    const rank = (id: string) => {
      const idx = FEATURED_ORDER.indexOf(id);

      return idx === -1 ? FEATURED_ORDER.length : idx;
    };

    return entries
      .filter(
        e => e.source === 'curated' && (allowCommand || !e.config.command),
      )
      .sort((a, b) => rank(a.id) - rank(b.id));
  }, [entries, allowCommand]);

  const curatedShown = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return available;

    return available.filter(
      e =>
        e.name.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q),
    );
  }, [available, trimmedQuery]);

  const registryShown = useMemo(() => {
    if (!trimmedQuery) return [];
    const curatedIds = new Set(curatedShown.map(e => e.id));

    return (searchCatalog?.entries ?? []).filter(
      e =>
        e.source === 'registry' &&
        !curatedIds.has(e.id) &&
        (allowCommand || !e.config.command),
    );
  }, [trimmedQuery, searchCatalog?.entries, curatedShown, allowCommand]);

  const totalShown = curatedShown.length + registryShown.length;
  const searchingRegistry =
    Boolean(trimmedQuery) && searchCatalog?.registry === 'searching';

  const connectedCount = useMemo(
    () => (view?.servers ?? []).filter(s => s.state === 'connected').length,
    [view?.servers],
  );

  const needsAuthCount = useMemo(
    () => (view?.servers ?? []).filter(s => s.state === 'needs-auth').length,
    [view?.servers],
  );

  const hasConnectedOrStarting = useMemo(
    () =>
      (view?.servers ?? []).some(
        s => s.state === 'connected' || s.state === 'starting',
      ),
    [view?.servers],
  );

  const missingSecretsFor = (entry: McpCatalogEntry) => {
    // A saved value can still be invalid, e.g. an unusable n8n instance URL.
    const missing = serverByName.get(entry.server)?.missingSecrets;

    return entry.secrets.filter(
      s => !savedSecrets.has(s.name) || missing?.includes(s.name),
    );
  };

  const connectEntry = async (
    entry: McpCatalogEntry,
    {
      skipClientCheck = false,
      acknowledgedNotice = false,
    }: {skipClientCheck?: boolean; acknowledgedNotice?: boolean} = {},
  ) => {
    setError(null);
    const missingClient =
      !skipClientCheck &&
      Boolean(entry.client && !importedClients.has(entry.client));

    const missingSecrets = missingSecretsFor(entry);
    const needsNotice =
      !acknowledgedNotice && isN8nOnlyClient(entry.client, view?.localClients);

    if (
      missingClient ||
      ((needsNotice || missingSecrets.length > 0 || entry.tokenAuth) &&
        expandedId !== entry.id)
    ) {
      expand(entry.id);
      setSecretValues({});

      return;
    }

    setPendingId(entry.id);

    try {
      if (missingSecrets.length > 0) {
        const values = await discovery.setupValues(entry, secretValues);
        if (!values) return;
        await saveSecrets(missingSecrets, values);
      }

      await onSaveServer(entry);
      expand(null);
      setSecretValues({});

      if (entry.auth === 'oauth') {
        await onSignInServer(entry.server).catch(() => {});
      }
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setPendingId(null);
    }
  };

  const signInEntry = async (
    entry: McpCatalogEntry,
    {
      skipClientCheck = false,
      acknowledgedNotice = false,
    }: {skipClientCheck?: boolean; acknowledgedNotice?: boolean} = {},
  ) => {
    setError(null);
    const missingClient =
      !skipClientCheck &&
      Boolean(entry.client && !importedClients.has(entry.client));

    if (
      missingClient ||
      (!acknowledgedNotice &&
        isN8nOnlyClient(entry.client, view?.localClients) &&
        expandedId !== entry.id)
    ) {
      expand(entry.id);

      return;
    }

    setPendingId(entry.id);

    try {
      expand(null);
      await onSignInServer(entry.server);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setPendingId(null);
    }
  };

  const makeSignInFile = (entry: McpCatalogEntry): SignInFile => ({
    imported: view?.clients ?? [],
    localClients: view?.localClients ?? [],
    canConfigureLocalClients: view?.canConfigureLocalClients,
    import: async (raw: string) => {
      await onImportSignInFile(raw);

      if (serverByName.get(entry.server)?.state === 'needs-auth') {
        void signInEntry(entry, {skipClientCheck: true});

        return;
      }

      // Once imported, if no extra secrets are needed, proceed directly to sign-in.
      const missingSecrets = missingSecretsFor(entry);

      if (missingSecrets.length === 0) {
        void connectEntry(entry, {skipClientCheck: true});
      }
    },
  });

  const renderEntry = (entry: McpCatalogEntry) => {
    const status = serverByName.get(entry.server);
    const isPending =
      pendingId === entry.id ||
      status?.state === 'starting' ||
      status?.state === 'authorizing';

    const isConnected = status?.state === 'connected';
    const isExpanded = expandedId === entry.id;
    const missingClient = Boolean(
      entry.client && !importedClients.has(entry.client),
    );

    const missingSecrets = missingSecretsFor(entry);
    const needsForm = missingSecrets.length > 0 || Boolean(entry.tokenAuth);

    return (
      <div
        key={entry.id}
        className="rounded-lg px-2.5 py-2 transition-colors hover:bg-floor-hover/60"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <ServerTile server={entry} className="size-7 shrink-0" />
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[13px] font-medium text-ink">
                  {entry.name}
                </span>
                {isN8nOnlyClient(entry.client, view?.localClients) && (
                  <N8nOnlyBadge client={entry.client} />
                )}
              </div>
              <div className="truncate text-[12px] text-muted-soft">
                {entry.client === 'github' &&
                status?.state === 'connected' &&
                status.signedIn ? (
                  hasLocalClient('github', view?.localClients) ? (
                    <span>Manage repositories in your GitHub App settings</span>
                  ) : (
                    <a
                      href={GITHUB_INSTALL_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-ink"
                    >
                      Choose repositories
                    </a>
                  )
                ) : (
                  entry.description
                )}
              </div>
            </div>
          </div>

          <EntryTrailing
            entry={entry}
            status={status}
            isPending={isPending}
            isExpanded={isExpanded}
            busy={busy}
            hasPending={Boolean(pendingId)}
            canRestart={
              missingSecrets.length === 0 &&
              !entry.tokenAuth?.secrets.some(s =>
                status?.missingSecrets?.includes(s.name),
              ) &&
              !missingClient
            }
            desktopOnly={
              missingClient && view?.canConfigureLocalClients === false
            }
            onConnect={() => void connectEntry(entry)}
            onSignIn={() => void signInEntry(entry)}
            onCancel={() => expand(null)}
            onCancelSignIn={onCancelSignIn}
            onRestartServer={onRestartServer}
            onSignOutServer={onSignOutServer}
            onRemoveServer={onRemoveServer}
          />
        </div>

        {!isConnected && !isPending && !isExpanded && status?.error && (
          <p className="mt-1.5 text-[11px] text-error-ink sm:ml-10">
            {status.error}
          </p>
        )}

        {isExpanded && missingClient && entry.client && (
          <div className="mt-2.5 rounded-lg border border-hairline-soft bg-surface-card/60 p-3 sm:ml-10">
            {view?.canConfigureLocalClients !== false ? (
              <SignInFileField
                client={entry.client}
                file={makeSignInFile(entry)}
                disabled={Boolean(pendingId)}
              />
            ) : (
              <CloudClientUnavailableNotice />
            )}
          </div>
        )}

        {isExpanded &&
          !missingClient &&
          isN8nOnlyClient(entry.client, view?.localClients) && (
            <div className="mt-2.5 sm:ml-10">
              <N8nOnlyNotice
                client={entry.client}
                canConfigureLocalClients={
                  view?.canConfigureLocalClients !== false
                }
                actionLabel="Continue to sign in"
                disabled={isPending || Boolean(pendingId)}
                onAction={() => {
                  if (status?.state === 'needs-auth') {
                    void signInEntry(entry, {acknowledgedNotice: true});
                  } else {
                    void connectEntry(entry, {acknowledgedNotice: true});
                  }
                }}
              />
            </div>
          )}

        {isExpanded && !missingClient && needsForm && (
          <div className="mt-2.5 space-y-2.5 rounded-lg border border-hairline-soft bg-surface-card/60 p-3 sm:ml-10">
            <CatalogAuth
              entry={entry}
              fieldsFor={missingSecretsFor}
              values={secretValues}
              onChange={setSecretValues}
              disabled={isPending || Boolean(pendingId)}
              onConnect={selected => void connectEntry(selected)}
              autoFocus
            />
            {entry.id === 'n8n' && discovery.prompt}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      key="tools"
      className="flex w-full max-w-[480px] flex-col animate-in fade-in slide-in-from-bottom-2 duration-200"
    >
      <div className="text-center">
        <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-ink">
          Connect your apps
        </h1>
        <p className="mt-1.5 text-[14px] text-muted-soft">
          Let Boxy search, read and act across your tools. Add more anytime.
        </p>
      </div>

      <div className="mt-6 overflow-hidden rounded-xl border border-hairline bg-surface shadow-[0_8px_28px_rgba(0,0,0,0.12),0_1px_2px_rgba(0,0,0,0.06)]">
        <div className="flex items-center gap-2.5 border-b border-hairline-soft px-3.5 py-2.5">
          <SearchIcon className="size-3.5 shrink-0 text-muted-soft" />
          <input
            dir="auto"
            type="text"
            value={query}
            spellCheck={false}
            aria-label="Search apps"
            placeholder="Search Slack, Gmail, Linear, or the MCP registry…"
            onChange={e => setQuery(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-muted-soft focus:outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
              className="flex size-5 items-center justify-center rounded text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
            >
              <XIcon className="size-3" />
            </button>
          )}
        </div>

        <div className="max-h-[380px] overflow-y-auto p-1.5">
          {curatedShown.map(renderEntry)}
          {registryShown.length > 0 && (
            <div
              data-section="community-connections"
              className={cn(
                'flex flex-col gap-1.5 px-1',
                curatedShown.length > 0 ? 'mt-3' : 'mt-1',
              )}
            >
              <CommunitySectionHeader count={registryShown.length} compact />
              <div className="rounded-lg border border-hairline-soft bg-surface-card/45 p-1">
                {registryShown.map(renderEntry)}
              </div>
            </div>
          )}
          {searchingRegistry && (
            <div className="flex items-center justify-center gap-1.5 py-3 text-[12px] text-muted-soft">
              <Loader2Icon className="size-3 animate-spin" />
              Searching the MCP registry…
            </div>
          )}
          {totalShown === 0 && !searchingRegistry && (
            <p className="py-8 text-center text-[13px] text-muted-soft">
              No apps match “{trimmedQuery}”.
            </p>
          )}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-hairline-soft bg-surface-card/60 px-3.5 py-2 text-[11px] text-muted-soft">
          <div className="flex min-w-0 items-center gap-3">
            {connectedCount > 0 || needsAuthCount > 0 ? (
              <>
                {connectedCount > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <StatusDot tone="good" />
                    {connectedCount} connected
                  </span>
                )}
                {needsAuthCount > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <StatusDot tone="warn" />
                    {needsAuthCount} needs sign-in
                  </span>
                )}
              </>
            ) : (
              <span className="min-w-0 truncate">
                Scroll to browse or search the MCP registry
              </span>
            )}
          </div>
          <span className="shrink-0 tabular-nums">
            {totalShown} {totalShown === 1 ? 'app' : 'apps'}
          </span>
        </div>
      </div>

      {error && (
        <p className="mt-3 text-center text-[12px] text-error-ink">{error}</p>
      )}

      <div className="mt-8 flex flex-col items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={onContinue}
          className="inline-flex h-10 w-[240px] items-center justify-center gap-2 rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy && <Loader2Icon className="size-4 animate-spin" />}
          {isLastStep
            ? hasConnectedOrStarting
              ? 'Open Boxy'
              : 'Continue to Boxy'
            : 'Continue'}
        </button>
      </div>
    </div>
  );
}
