import type {
  McpCatalogEntry,
  McpRequest,
  McpServerStatus,
  McpView,
} from '@n8n-werk/protocol';
import {ChevronRightIcon, CircleAlertIcon, SearchIcon} from 'lucide-react';
import {useMemo, useState} from 'react';

import {PlusIcon, SpinnerIcon, XIcon} from '@/components/icons';
import {
  SettingsCard,
  SettingsCount,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {CatalogAuth} from './catalog-auth';
import {CommunitySectionHeader} from './community-section';
import {
  clearPendingMcpInstall,
  resolveMcpServerDialog,
  usePendingMcpInstall,
} from './mcp-install-store';
import {
  CloudClientUnavailableNotice,
  N8nOnlyBadge,
  N8nOnlyNotice,
} from './n8n-only';
import {OAuthClientsSection} from './oauth-clients-section';
import {saveSecrets} from './secrets';
import {ServerDialog, type ServerEntry} from './server-dialog';
import {ServerRow, ServerTile} from './server-row';
import {serverRowActions} from './server-status';
import {isN8nOnlyClient, signInFileOf} from './sign-in-clients';
import {SignInFileField} from './sign-in-file';
import {useMcpCatalog} from './use-mcp-catalog';
import {useMcpView} from './use-mcp-view';
import {useN8nDiscovery} from './use-n8n-discovery';

/** How many catalog apps to show before "Show all", matching Settings → Models. */
const PREVIEW_COUNT = 6;

/** The MCP servers every project uses, and the secrets their configs refer to. */
export function McpPanel() {
  const {view, error, send, run} = useMcpView();
  const [dialog, setDialog] = useState<{
    server?: McpServerStatus;
    custom?: boolean;
  } | null>(null);

  const pendingInstall = usePendingMcpInstall();

  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  const discovery = useN8nDiscovery();
  const [expandedId, expand] = useState<string | null>(null);

  const trimmed = query.trim();
  const curated = useMcpCatalog({});
  const catalog = useMcpCatalog({query: trimmed || undefined});
  const allowCommand = Boolean(local());

  const catalogByServer = useMemo(() => {
    const byName = new Map<string, McpCatalogEntry>();
    const byUrl = new Map<string, McpCatalogEntry>();

    for (const entry of curated?.entries ?? []) {
      byName.set(entry.server, entry);
      if (entry.config.url) byUrl.set(entry.config.url, entry);
    }

    return {byName, byUrl};
  }, [curated]);

  const servers = useMemo(() => view?.servers ?? [], [view?.servers]);

  const addedNames = useMemo(
    () => new Set(servers.map(s => s.name)),
    [servers],
  );

  const addedUrls = useMemo(
    () =>
      new Set(
        servers.map(s => s.config.url).filter((u): u is string => Boolean(u)),
      ),
    [servers],
  );

  const savedSecrets = useMemo(
    () => new Set(view?.secrets ?? []),
    [view?.secrets],
  );

  const missingSecretsFor = (entry: McpCatalogEntry) =>
    entry.secrets.filter(s => !savedSecrets.has(s.name));

  const filteredServers = useMemo(() => {
    if (!trimmed) return servers;
    const needle = trimmed.toLowerCase();

    return servers.filter(s => {
      const entry =
        catalogByServer.byName.get(s.name) ??
        (s.config.url ? catalogByServer.byUrl.get(s.config.url) : undefined);

      return (
        s.name.toLowerCase().includes(needle) ||
        entry?.name.toLowerCase().includes(needle) ||
        entry?.description.toLowerCase().includes(needle) ||
        s.config.url?.toLowerCase().includes(needle) ||
        s.config.command?.toLowerCase().includes(needle)
      );
    });
  }, [servers, trimmed, catalogByServer]);

  const available = useMemo(
    () =>
      (catalog?.entries ?? []).filter(entry => {
        if (!allowCommand && 'command' in entry.config) return false;
        if (addedNames.has(entry.server)) return false;
        if (entry.config.url && addedUrls.has(entry.config.url)) return false;

        return true;
      }),
    [catalog, allowCommand, addedNames, addedUrls],
  );

  if (!view) return null;

  const save = async (entries: ServerEntry[], previous?: string) => {
    for (const {name, config} of entries)
      await send({type: 'mcp.save', name, config});

    if (previous && !entries.some(e => e.name === previous)) {
      await send({type: 'mcp.remove', name: previous});
    }
  };

  const rowActions = (s: McpServerStatus) =>
    serverRowActions(s, run, server => setDialog({server}));

  const signInFile = signInFileOf(view, send);
  const curatedAvailable = available.filter(
    entry => entry.source === 'curated',
  );

  const communityAvailable = available.filter(
    entry => entry.source === 'registry',
  );

  const shownCurated =
    trimmed || showAll
      ? curatedAvailable
      : curatedAvailable.slice(0, PREVIEW_COUNT);

  const connect = async (
    entry: McpCatalogEntry,
    opts?: {skipClientCheck?: boolean; acknowledgedNotice?: boolean},
  ) => {
    setConnectError(null);
    const missingClient =
      !opts?.skipClientCheck &&
      Boolean(entry.client && !signInFile.imported.includes(entry.client));

    if (missingClient) {
      expand(entry.id);

      return;
    }

    if (
      !opts?.acknowledgedNotice &&
      isN8nOnlyClient(entry.client, signInFile.localClients) &&
      expandedId !== entry.id
    ) {
      expand(entry.id);

      return;
    }

    const missingSecrets = missingSecretsFor(entry);

    if (entry.tokenAuth && expandedId !== entry.id && view.canSaveSecrets) {
      expand(entry.id);
      setSecretValues({});

      return;
    }

    if (missingSecrets.length > 0 && view.canSaveSecrets) {
      const filled = missingSecrets.every(s => secretValues[s.name]?.trim());

      if (!filled) {
        expand(entry.id);

        return;
      }
    }

    setPendingId(entry.id);

    try {
      if (missingSecrets.length > 0 && view.canSaveSecrets) {
        const values = await discovery.setupValues(entry, secretValues);
        if (!values) return;
        await saveSecrets(missingSecrets, values);
        setSecretValues({});
      }

      await send({type: 'mcp.save', name: entry.server, config: entry.config});
      expand(null);

      if (entry.auth === 'oauth' || entry.client) {
        await send({type: 'mcp.signIn', name: entry.server}).catch(() => {});
      }
    } catch (err) {
      setConnectError(ipcErrorMessage(err));
    } finally {
      setPendingId(null);
    }
  };

  const hasPrimaryRows = filteredServers.length > 0 || shownCurated.length > 0;
  const hasCommunityRows = communityAvailable.length > 0;
  const isSearchingRegistry =
    Boolean(trimmed) && catalog?.registry === 'searching';

  const hasRows = hasPrimaryRows || hasCommunityRows || isSearchingRegistry;

  const renderCatalogEntry = (entry: McpCatalogEntry) => {
    const isExpanded = expandedId === entry.id;
    const isPending = pendingId === entry.id;
    const missingClient = Boolean(
      entry.client && !signInFile.imported.includes(entry.client),
    );

    const missingSecrets = missingSecretsFor(entry);

    let buttonLabel = 'Connect';
    if (isPending) buttonLabel = 'Connecting…';
    else if (isExpanded) buttonLabel = 'Cancel';
    else if (missingClient && !view.canConfigureLocalClients)
      buttonLabel = 'Desktop only';

    return (
      <div
        key={entry.id}
        className="flex flex-col gap-3 border-t border-hairline-soft py-3 first:border-t-0"
      >
        <div className="flex items-center gap-3">
          <ServerTile server={entry} className="size-8" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate type-small font-medium text-ink">
                {entry.name}
              </span>
              {isN8nOnlyClient(entry.client, signInFile.localClients) && (
                <N8nOnlyBadge client={entry.client} />
              )}
            </div>
            <span className="truncate type-caption text-muted-ink [--text-caption-size:11px]">
              {entry.description}
            </span>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={Boolean(pendingId)}
            onClick={() => (isExpanded ? expand(null) : void connect(entry))}
          >
            {buttonLabel}
          </Button>
        </div>

        {isExpanded && missingClient && entry.client && (
          <div className="ml-11">
            {view.canConfigureLocalClients ? (
              <SignInFileField
                client={entry.client}
                file={{
                  ...signInFile,
                  import: async raw => {
                    await signInFile.import(raw);
                    void connect(entry, {skipClientCheck: true});
                  },
                }}
                disabled={Boolean(pendingId)}
              />
            ) : (
              <CloudClientUnavailableNotice />
            )}
          </div>
        )}

        {isExpanded &&
          !missingClient &&
          isN8nOnlyClient(entry.client, signInFile.localClients) && (
            <div className="ml-11">
              <N8nOnlyNotice
                client={entry.client}
                inlineConfig={view.canConfigureLocalClients}
                canConfigureLocalClients={view.canConfigureLocalClients}
                actionLabel="Continue to sign in"
                disabled={Boolean(pendingId)}
                onAction={() => void connect(entry, {acknowledgedNotice: true})}
              />
            </div>
          )}

        {isExpanded &&
          !missingClient &&
          (missingSecrets.length > 0 || entry.tokenAuth) &&
          view.canSaveSecrets && (
            <div className="ml-11 flex flex-col gap-3 rounded-lg border border-hairline-soft bg-surface-card/60 p-3.5">
              <CatalogAuth
                entry={entry}
                fieldsFor={missingSecretsFor}
                values={secretValues}
                onChange={setSecretValues}
                disabled={isPending}
                onConnect={selected => void connect(selected)}
              />
              {entry.id === 'n8n' && discovery.prompt}
            </div>
          )}
      </div>
    );
  };

  return (
    <>
      <SettingsSection
        title={
          <>
            Connections <SettingsCount>{servers.length}</SettingsCount>
          </>
        }
        hint="Every workspace can use these."
        hintTitle={view.globalFile}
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
                aria-label="Search connections"
                className="h-8 pl-8"
                spellCheck={false}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDialog({custom: true})}
            >
              <PlusIcon size={13} />
              Custom connection
            </Button>
          </>
        }
      >
        {connectError && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{connectError}</AlertDescription>
          </Alert>
        )}

        {!hasRows ? (
          <p className="type-small text-muted-ink">
            {trimmed
              ? `No connections match “${trimmed}”.`
              : 'No connections yet.'}
          </p>
        ) : (
          <>
            {hasPrimaryRows && (
              <SettingsCard>
                {filteredServers.map(s => {
                  const entry =
                    catalogByServer.byName.get(s.name) ??
                    (s.config.url
                      ? catalogByServer.byUrl.get(s.config.url)
                      : undefined);

                  return (
                    <ServerRow
                      key={s.name}
                      server={s}
                      title={entry?.name}
                      description={entry?.description}
                      actions={rowActions(s)}
                      canSaveSecrets={view.canSaveSecrets}
                      signInFile={signInFile}
                      className="!py-3"
                    />
                  );
                })}

                {shownCurated.map(renderCatalogEntry)}

                {shownCurated.length < curatedAvailable.length && (
                  <button
                    type="button"
                    onClick={() => setShowAll(true)}
                    className="flex h-11 items-center gap-1 border-t border-hairline-soft type-small text-muted-ink transition-colors hover:text-ink"
                  >
                    Show all {curatedAvailable.length} more
                    <ChevronRightIcon size={13} />
                  </button>
                )}
              </SettingsCard>
            )}

            {(hasCommunityRows || isSearchingRegistry) && (
              <div
                data-section="community-connections"
                className={
                  hasPrimaryRows
                    ? 'mt-2 flex flex-col gap-2'
                    : 'flex flex-col gap-2'
                }
              >
                <CommunitySectionHeader
                  count={
                    hasCommunityRows ? communityAvailable.length : undefined
                  }
                />
                {hasCommunityRows ? (
                  <SettingsCard className="border-hairline-soft bg-surface-card/45 shadow-none">
                    {communityAvailable.map(renderCatalogEntry)}
                  </SettingsCard>
                ) : (
                  <p className="flex items-center gap-1.5 px-1 py-1 type-caption text-muted-ink">
                    <SpinnerIcon size={12} />
                    Searching the public MCP registry…
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </SettingsSection>

      <OAuthClientsSection view={view} send={send} />

      <Secrets view={view} run={run} />

      {[
        ...view.problems.map(p => `${p.file}: ${p.error}`),
        ...(error ? [error] : []),
      ].map(message => (
        <Alert key={message} variant="destructive" className="my-4">
          <CircleAlertIcon />
          <AlertDescription className="whitespace-pre-wrap">
            {message}
          </AlertDescription>
        </Alert>
      ))}

      {(() => {
        const activeDialog = resolveMcpServerDialog(pendingInstall, dialog);
        if (!activeDialog) return null;

        return (
          <ServerDialog
            key={activeDialog.key}
            server={activeDialog.server}
            prefill={activeDialog.prefill}
            initialStep={activeDialog.initialStep}
            where="in every workspace"
            onClose={() => {
              if (activeDialog.closePendingInstallId !== undefined) {
                clearPendingMcpInstall(activeDialog.closePendingInstallId);
              } else {
                setDialog(null);
              }
            }}
            onSave={entries => save(entries, activeDialog.previousName)}
            secrets={{saved: view.secrets, canSave: view.canSaveSecrets}}
            signInFile={signInFile}
            taken={servers.map(s => s.name)}
          />
        );
      })()}
    </>
  );
}

function Secrets({
  view,
  run,
}: {
  view: McpView;
  run: (req: McpRequest) => Promise<boolean>;
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  if (!view.canSaveSecrets) return null;

  return (
    <SettingsSection
      title={
        <>
          Secrets <SettingsCount>{view.secrets.length}</SettingsCount>
        </>
      }
      hint={
        <>
          Tokens for server configs: write {'${NAME}'} in a command, environment
          value or header. Encrypted with your OS keychain; environment
          variables of the same name work too.
        </>
      }
    >
      <SettingsCard>
        {view.secrets.map(secret => (
          <SettingsRow
            key={secret}
            title={<span className="font-mono">{secret}</span>}
            description="Saved"
          >
            <Button
              size="icon-sm"
              variant="ghost"
              title={`Delete ${secret}`}
              onClick={() =>
                confirm(`Delete the secret ${secret}?`) &&
                void run({type: 'mcp.setSecret', name: secret, value: null})
              }
            >
              <XIcon size={13} />
            </Button>
          </SettingsRow>
        ))}
        <SettingsRow title="Add a secret" description="A name and its value.">
          <form
            className="flex max-w-full flex-wrap items-center gap-2"
            onSubmit={e => {
              e.preventDefault();
              void run({
                type: 'mcp.setSecret',
                name: name.trim(),
                value,
              }).then(saved => {
                if (!saved) return;
                setName('');
                setValue('');
              });
            }}
          >
            <Input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="GITHUB_TOKEN"
              aria-label="Secret name"
              className="w-48 min-w-[120px] flex-1 font-mono"
              spellCheck={false}
            />
            <Input
              type="password"
              value={value}
              onChange={e => setValue(e.target.value)}
              placeholder="Value"
              aria-label="Secret value"
              className="w-48 min-w-[120px] flex-1"
              autoComplete="off"
            />
            <Button type="submit" size="sm" disabled={!name.trim() || !value}>
              Save
            </Button>
          </form>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
