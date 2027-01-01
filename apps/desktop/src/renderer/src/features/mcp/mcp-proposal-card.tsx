import {
  type AppProposal,
  describeProposal,
  isMcpServerRequest,
  type McpCatalogEntry,
  type McpRequest,
  type McpServerConfig,
  type McpView,
  mcpSecretRefs,
} from '@n8n-werk/protocol';
import {CircleAlertIcon} from 'lucide-react';
import {useContext, useEffect, useRef, useState} from 'react';

import {CheckIcon, PencilIcon, SpinnerIcon, XIcon} from '@/components/icons';
import {type ProposalCardProps, ProposalNote} from '@/components/proposal-card';
import {SettingsCard} from '@/components/settings-group';
import {StatusDot} from '@/components/status-dot';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Button} from '@/components/ui/button';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

import {CatalogAuth} from './catalog-auth';
import {COMMUNITY_TRUST_NOTE, CommunityBadge} from './community-section';
import {FollowCard} from './follow-card';
import {
  CloudClientUnavailableNotice,
  N8nOnlyBadge,
  N8nOnlyNotice,
} from './n8n-only';
import {OpenMcpSettingsContext} from './open-mcp-settings';
import {SecretFields} from './secret-fields';
import {type SecretAsk, saveSecrets} from './secrets';
import {ServerDialog, type ServerEntry} from './server-dialog';
import {ServerRow, ServerTile} from './server-row';
import {serverRowActions} from './server-status';
import {isN8nOnlyClient, signInFileOf, signInNote} from './sign-in-clients';
import {SignInFileField} from './sign-in-file';
import {useMcpCatalog} from './use-mcp-catalog';
import {useMcpView} from './use-mcp-view';
import {useN8nDiscovery} from './use-n8n-discovery';

type McpProposal = Extract<AppProposal, {domain: 'mcp'}>;
type SaveRequest = Extract<McpRequest, {type: 'mcp.save'}>;

const commandLine = (c: McpServerConfig) =>
  c.url ?? [c.command, ...(c.args ?? [])].join(' ');

function McpBadge() {
  return (
    <span className="shrink-0 rounded-[5px] border border-hairline bg-surface px-1.5 py-px text-[10px] leading-[14px] font-medium tracking-[0.03em] text-muted-ink">
      MCP
    </span>
  );
}

/**
 * A change to MCP servers the agent proposed. While it waits, the user can adjust it and enter the secrets it
 * needs; once applied it shows the server live, the way settings do.
 */
export function McpProposalCard({
  proposal,
  status,
  live = true,
  result,
  onAnswer,
}: ProposalCardProps<McpProposal>) {
  const {request} = proposal;
  const threadEvent =
    request.type === 'mcp.follow' || request.type === 'mcp.unfollow';

  if (status === 'rejected') {
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        Declined: {describeProposal(proposal)}
      </ProposalNote>
    );
  }

  if (threadEvent && status === 'approved' && result?.status === 'error')
    return (
      <ProposalNote icon={<CircleAlertIcon size={12} />}>
        {result.summary ?? 'Could not change this follow.'}
      </ProposalNote>
    );

  if (threadEvent && status === 'approved' && result?.status === 'running')
    return (
      <ProposalNote icon={<SpinnerIcon size={12} />}>
        {describeProposal(proposal)}
      </ProposalNote>
    );

  // Only the newest server change has live settings. Thread events never change the server.
  if (status === 'approved' && (!live || threadEvent))
    return (
      <ProposalNote icon={<CheckIcon size={12} />}>
        {result?.summary ?? describeProposal(proposal)}
      </ProposalNote>
    );

  if (threadEvent) return <FollowCard request={request} onAnswer={onAnswer} />;

  return (
    <ServerProposalCard
      proposal={proposal}
      request={request}
      status={status}
      result={result}
      onAnswer={onAnswer}
    />
  );
}

function ServerProposalCard({
  proposal,
  request,
  status,
  result,
  onAnswer,
}: ProposalCardProps<McpProposal> & {request: McpRequest}) {
  const {view, run, send} = useMcpView({
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
  });

  if (!view) return null;

  if (status === 'approved')
    return <Applied request={request} view={view} run={run} result={result} />;

  if (request.type === 'mcp.trust')
    return <PendingTrust request={request} view={view} onAnswer={onAnswer} />;

  if (request.type === 'mcp.signIn')
    return (
      <PendingSignIn
        request={request}
        view={view}
        run={run}
        send={send}
        onAnswer={onAnswer}
      />
    );

  return request.type === 'mcp.save' ? (
    <PendingSave
      proposal={proposal}
      request={request}
      view={view}
      run={run}
      send={send}
      onAnswer={onAnswer}
    />
  ) : (
    <PendingChange proposal={proposal} view={view} onAnswer={onAnswer} />
  );
}

function Applied({
  request,
  view,
  run,
  result,
}: {
  request: McpRequest;
  view: McpView;
  run: (req: McpRequest) => Promise<boolean>;
  result?: ProposalCardProps<McpProposal>['result'];
}) {
  const [editing, setEditing] = useState(false);
  if (request.type === 'mcp.trust')
    return result?.status === 'error' ? (
      <ProposalNote icon={<XIcon size={12} />}>
        {result.summary ??
          "Couldn't approve repository MCP config. Review the current files and try again."}
      </ProposalNote>
    ) : (
      <ProposalNote icon={<CheckIcon size={12} />}>
        Approved repository MCP config
      </ProposalNote>
    );
  if (!isMcpServerRequest(request)) return null;

  if (request.type === 'mcp.remove') {
    return (
      <ProposalNote icon={<CheckIcon size={12} />}>
        Removed {request.name}
      </ProposalNote>
    );
  }

  const server = view.servers.find(s => s.name === request.name);

  if (!server) {
    return (
      <ProposalNote icon={<CheckIcon size={12} />}>
        {request.name} is no longer set up
      </ProposalNote>
    );
  }

  return (
    <SettingsCard>
      <ServerRow
        server={server}
        canSaveSecrets={view.canSaveSecrets}
        localClients={view.localClients}
        readOnly
        actions={serverRowActions(server, run, () => setEditing(true))}
      />
      {editing && (
        <ServerDialog
          server={server}
          where="in every workspace"
          onClose={() => setEditing(false)}
          onSave={async ([entry]) => {
            if (!entry) return;
            await host.mcp({
              type: 'mcp.save',
              name: entry.name,
              config: entry.config,
            });

            if (entry.name !== server.name)
              await host.mcp({type: 'mcp.remove', name: server.name});
          }}
        />
      )}
    </SettingsCard>
  );
}

function PendingSave({
  proposal,
  request,
  view,
  run,
  send,
  onAnswer,
}: {
  proposal: McpProposal;
  request: SaveRequest;
  view: McpView;
  run: (req: McpRequest) => Promise<boolean>;
  /** Sends a request and shows the view it returns; throws its error. */
  send: (req: McpRequest) => Promise<void>;
  onAnswer: ProposalCardProps<McpProposal>['onAnswer'];
}) {
  const [edited, setEdited] = useState<SaveRequest | null>(null);
  // Saved from the card and now connecting: the agent keeps waiting until the server works or the user cancels.
  const [saved, setSaved] = useState<{
    request: SaveRequest;
    existed: boolean;
    secretInfo?: SecretAsk[];
  } | null>(null);

  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const discovery = useN8nDiscovery();
  const info = proposal.catalog;
  const entry = useMcpCatalog({id: info?.id}, Boolean(info))?.entries[0];

  const current = view.servers.find(s => s.name === request.name);
  const existing = Boolean(current);
  // OAuth setup shouldn't depend on the asynchronous catalog lookup. Only
  // offer the alternate config on the original, unedited catalog proposal.
  const oauthSetup =
    !edited && !existing && info?.auth === 'oauth' && info.secrets.length > 0;

  const choice =
    oauthSetup &&
    view.canSaveSecrets &&
    entry?.tokenAuth &&
    entry.id === info.id &&
    JSON.stringify(entry.config) === JSON.stringify(request.config)
      ? entry
      : undefined;

  const draft = edited ?? request;
  const secretInfo = info?.secrets;

  // A server added by hand has neither, so the host looks up the logo of the site behind its url.
  const url = !info && !current?.icon ? draft.config.url : undefined;
  const urlIcon = useMcpCatalog({url}, Boolean(url))?.icon;
  // An update has no catalog entry, but the host already found the server's logo.
  const icon = entry?.icon ?? current?.icon ?? urlIcon;

  const proposedRefs = mcpSecretRefs(request.config);
  // The host knows which of the proposed secrets it has; ones added while editing are asked for unless saved.
  const asks = mcpSecretRefs(draft.config)
    .filter(
      n =>
        !view.secrets.includes(n) &&
        (proposal.missingSecrets?.includes(n) || !proposedRefs.includes(n)),
    )
    .map(name => secretInfo?.find(s => s.name === name) ?? {name});

  // A server that signs in with a client from the n8n sign-in file waits for the file, then adds and signs in at once.
  const client = info?.client;
  const needsFile = Boolean(client && !view.clients.includes(client));

  const ready =
    !needsFile &&
    (!view.canSaveSecrets || asks.every(s => secrets[s.name]?.trim()));

  const fieldsFor = (entry: McpCatalogEntry) =>
    entry.auth === 'secret'
      ? entry.secrets.filter(
          s =>
            !view.secrets.includes(s.name) &&
            (!proposedRefs.includes(s.name) ||
              proposal.missingSecrets?.includes(s.name)),
        )
      : asks;

  const approve = async (manual?: McpCatalogEntry) => {
    const selected = manual ? {...draft, config: manual.config} : draft;
    const fields = manual ? fieldsFor(manual) : asks;

    setBusy(true);
    setError(null);

    try {
      const values = await discovery.setupValues(
        oauthSetup && !manual ? info : undefined,
        secrets,
      );

      if (!values) return;
      if (view.canSaveSecrets) await saveSecrets(fields, values);
      setSecrets({});
      await send(selected);
      setSaved({
        request: selected,
        existed: existing,
        secretInfo: manual?.secrets ?? secretInfo,
      });

      // The card now waits on the sign-in, with its own Sign in button should this one not get far.
      if (!manual && (client || oauthSetup))
        await send({type: 'mcp.signIn', name: draft.name}).catch(() => {});
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (saved) {
    const s = saved.request;
    const changed = JSON.stringify(s) !== JSON.stringify(request);

    return (
      <PendingSignIn
        request={{type: 'mcp.signIn', name: s.name}}
        view={view}
        run={run}
        send={send}
        heading={{
          verb: saved.existed ? 'Update' : 'Add',
          name: info?.name ?? s.name,
        }}
        secretInfo={saved.secretInfo}
        onAnswer={approved =>
          approved
            ? onAnswer(true, changed ? {...proposal, request: s} : undefined)
            : onAnswer(false)
        }
      />
    );
  }

  const endpoint = commandLine(draft.config);

  return (
    <div className="w-[480px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <ServerTile
          server={{icon, config: draft.config}}
          className="size-4 rounded-[4px] border-0 bg-transparent text-muted-ink [&_svg]:size-3.5"
        />
        <span className="min-w-0 truncate type-small font-medium text-ink">
          {existing ? 'Update' : 'Add'} {info?.name ?? draft.name}
        </span>
        <McpBadge />
        {info?.source === 'registry' && <CommunityBadge />}
        {isN8nOnlyClient(client, view.localClients) && (
          <N8nOnlyBadge client={client} />
        )}
        <Button
          size="sm"
          variant="ghost"
          className="-my-1 -mr-1.5 ml-auto h-6 shrink-0 gap-1 px-1.5 type-caption text-muted-ink"
          onClick={() => setEditing(true)}
          disabled={busy}
        >
          <PencilIcon size={12} />
          Edit
        </Button>
      </div>

      <div className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
        <div className="flex flex-col gap-1">
          {info?.description && (
            <p
              className="line-clamp-2 type-small text-pretty text-ink"
              title={info.description}
            >
              {info.description}
            </p>
          )}
          {!(oauthSetup && info.id === 'n8n') && (
            <p
              className="truncate font-mono text-[11.5px] text-muted-ink"
              title={endpoint}
            >
              {endpoint}
            </p>
          )}
        </div>

        {info?.source === 'registry' && (
          <p className="type-caption text-muted-ink">{COMMUNITY_TRUST_NOTE}</p>
        )}
        {draft.config.command && (
          <p className="type-caption text-muted-ink">
            Runs on this computer as you, outside the sandbox.
          </p>
        )}
        {client &&
          (view.canConfigureLocalClients ? (
            <SignInFileField
              client={client}
              file={signInFileOf(view, send)}
              disabled={busy}
            />
          ) : (
            needsFile && <CloudClientUnavailableNotice />
          ))}
        {client &&
          !needsFile &&
          (isN8nOnlyClient(client, view.localClients) ? (
            <N8nOnlyNotice
              client={client}
              canConfigureLocalClients={view.canConfigureLocalClients}
            />
          ) : (
            <p className="type-caption text-muted-ink">
              {signInNote(
                client,
                info?.name ?? draft.name,
                view.localClients.some(c => c.client === client),
              )}
            </p>
          ))}

        {!choice &&
          asks.length > 0 &&
          (view.canSaveSecrets ? (
            <SecretFields
              asks={asks}
              values={secrets}
              onChange={setSecrets}
              disabled={busy}
            />
          ) : (
            <p className="type-caption text-muted-ink">
              Set {asks.map(s => s.name).join(', ')} as{' '}
              {asks.length === 1
                ? 'an environment variable'
                : 'environment variables'}{' '}
              for Boxy first.
            </p>
          ))}

        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {choice ? (
          <CatalogAuth
            entry={choice}
            fieldsFor={fieldsFor}
            values={secrets}
            onChange={setSecrets}
            disabled={busy || needsFile}
            onConnect={selected =>
              void approve(selected.auth === 'secret' ? selected : undefined)
            }
            onCancel={() => void onAnswer(false)}
          />
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-ink"
              onClick={() => void onAnswer(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => void approve()}
              disabled={busy || !ready}
            >
              {busy && <SpinnerIcon size={13} />}
              {oauthSetup
                ? 'Sign in with OAuth'
                : existing
                  ? 'Save changes'
                  : client
                    ? 'Add and sign in'
                    : 'Add server'}
            </Button>
          </div>
        )}
        {discovery.prompt}
      </div>

      {editing && (
        <ServerDialog
          server={{name: draft.name, config: draft.config}}
          where="in every workspace"
          onClose={() => setEditing(false)}
          onSave={async ([entry]: ServerEntry[]) => {
            if (entry)
              setEdited({...draft, name: entry.name, config: entry.config});
          }}
        />
      )}
    </div>
  );
}

type SignInRequest = Extract<McpRequest, {type: 'mcp.signIn'}>;

/**
 * Connecting a server that needs the user, while the agent waits, in the commit card's frame: a header line saying
 * where it stands, and an inset panel with what to do. Sign in opens the browser right from the card; the server's
 * name opens it in Settings, where its address, headers or a token can be changed. The card asks for any secret the
 * config needs, stays open through failed attempts and settles itself once the server connects; Skip lets the agent
 * go on without it.
 */
function PendingSignIn({
  request,
  view,
  run,
  send,
  onAnswer,
  heading,
  secretInfo,
}: {
  request: SignInRequest;
  view: McpView;
  run: (req: McpRequest) => Promise<boolean>;
  send: (req: McpRequest) => Promise<void>;
  onAnswer: (approved: boolean) => Promise<void>;
  /** Overrides the heading, e.g. "Add" for a server the user just added from the card. */
  heading?: {verb: string; name: string};
  /** What the catalog says about the server's secrets: labels and where to get them. */
  secretInfo?: SecretAsk[];
}) {
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const openSettings = useContext(OpenMcpSettingsContext);
  const server = view.servers.find(s => s.name === request.name);

  const connected = server?.state === 'connected';
  const projectServer = server?.scope === 'workspace';
  const ref = {
    name: request.name,
    ...(request.workspaceId ? {workspaceId: request.workspaceId} : {}),
    ...(request.worktreeId ? {worktreeId: request.worktreeId} : {}),
  };

  // Connected, or nothing left to wait for here (turned off): the agent hears how it ended up.
  const done = connected || server?.state === 'disabled';

  const settled = useRef(false);
  useEffect(() => {
    if (!done || settled.current) return;
    settled.current = true;
    void onAnswer(true).catch(() => {
      settled.current = false;
    });
  }, [done, onAnswer]);

  const act = async (work: () => Promise<unknown>) => {
    setStarting(true);
    setError(null);

    try {
      await work();
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  // A server whose config carries its own credentials (a token header or env) can't be fixed by signing in: when it
  // fails, the card asks for its secrets again so the user can replace one the server rejected, as often as needed.
  const hasAuthHeader = Object.keys(server?.config.headers ?? {}).some(
    h => h.toLowerCase() === 'authorization',
  );

  const missing = server?.missingSecrets ?? [];
  const refs = server ? mcpSecretRefs(server.config) : [];
  const broken =
    server?.state === 'error' ||
    (server?.state === 'needs-auth' && hasAuthHeader);

  const asks =
    broken && view.canSaveSecrets
      ? refs.map(name => secretInfo?.find(s => s.name === name) ?? {name})
      : [];

  const needsSecrets = asks.some(a => missing.includes(a.name));
  const typed = asks.filter(a => secrets[a.name]?.trim());

  // Signs in with a client from the n8n sign-in file, which has to be imported first.
  const client = server?.client;
  const needsFile = Boolean(client && !view.clients.includes(client));

  const signIn = () => {
    if (server?.state === 'authorizing' && server.authorizationUrl) {
      window.open(server.authorizationUrl, '_blank', 'noopener,noreferrer');

      return;
    }

    return act(() => run({type: 'mcp.signIn', ...ref}));
  };

  const cancelSignIn = () => act(() => run({type: 'mcp.cancelSignIn', ...ref}));

  const retry = () => act(() => run({type: 'mcp.restart', ...ref}));
  const saveAndConnect = () =>
    act(async () => {
      await saveSecrets(typed, secrets);
      setSecrets({});
      await run({type: 'mcp.restart', ...ref});
    });

  const skip = async () => {
    setBusy(true);
    await onAnswer(false).catch(() => setBusy(false));
  };

  const authorizing = server?.state === 'authorizing';
  const canSignIn = Boolean(server?.config.url && !hasAuthHeader);
  const idleNeedsSignIn =
    server?.state === 'idle' && canSignIn && !server.signedIn;

  const failed =
    ((server?.state === 'needs-auth' || idleNeedsSignIn) &&
      Boolean(server?.error)) ||
    (broken && !needsSecrets);

  const endpoint =
    server?.n8nInstanceUrl ?? (server ? commandLine(server.config) : undefined);

  const waiting = server?.state === 'starting' || connected;

  const where = projectServer
    ? "edit the repository's .mcp.json"
    : 'check the server in Settings';

  const message = !server
    ? `${request.name} is no longer set up.`
    : connected
      ? 'The agent is using its tools now.'
      : needsFile
        ? view.canConfigureLocalClients
          ? 'Choose the n8n sign-in file to sign in.'
          : 'This service needs a local OAuth client configured in the Boxy desktop app.'
        : authorizing
          ? 'Finish signing in in your browser…'
          : needsSecrets
            ? 'Paste the value below.'
            : broken && asks.length > 0
              ? `Couldn't connect. Paste a new ${asks.length === 1 ? 'value' : 'value for any that changed'} and try again, or skip to go on without it.`
              : server.state === 'error'
                ? `Couldn't connect. Try again, ${where}, or skip to go on without it.`
                : failed
                  ? `Sign-in didn't finish. Try again, or ${where}.`
                  : server.state === 'needs-auth' || idleNeedsSignIn
                    ? server.signedIn
                      ? 'Your sign-in expired. Sign in again and the agent picks up where it left off.'
                      : `The agent needs ${request.name} for this task and is waiting for you to sign in.`
                    : server.state === 'idle'
                      ? `${request.name} isn't connected yet.`
                      : 'Connecting…';

  const verb =
    heading?.verb ??
    (connected
      ? 'Connected to'
      : server && (!server.config.url || hasAuthHeader)
        ? 'Connect'
        : 'Sign in to');

  const name = heading?.name ?? request.name;

  const aside = connected
    ? `${server.tools.length} ${server.tools.length === 1 ? 'tool' : 'tools'}`
    : failed
      ? server?.state === 'error'
        ? "couldn't connect"
        : "didn't finish"
      : server?.state === 'needs-auth' && server.signedIn
        ? 'sign-in expired'
        : null;

  const primary =
    !server || needsFile
      ? null
      : broken && (needsSecrets || typed.length > 0)
        ? {
            label: needsSecrets ? 'Save and connect' : 'Save and try again',
            run: saveAndConnect,
          }
        : broken
          ? {label: 'Try again', run: retry}
          : server.state === 'needs-auth' || idleNeedsSignIn
            ? {label: failed ? 'Try again' : 'Sign in', run: signIn}
            : server.state === 'idle'
              ? {label: 'Connect', run: retry}
              : authorizing
                ? {label: 'Open it again', run: signIn}
                : null;

  const ready = asks.every(
    a => !missing.includes(a.name) || secrets[a.name]?.trim(),
  );

  return (
    <div className="w-[480px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <ServerTile
          server={server ?? {config: {}}}
          className="size-4 rounded-[4px] border-0 bg-transparent text-muted-ink [&_svg]:size-3.5"
        />
        <span className="min-w-0 truncate type-small font-medium text-ink">
          {verb}{' '}
          {openSettings && !projectServer ? (
            <button
              type="button"
              title={`Open ${name} in Settings`}
              onClick={openSettings}
              className="cursor-pointer rounded-sm font-medium text-ink underline decoration-muted-soft decoration-dotted underline-offset-4 hover:decoration-ink hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              {name}
            </button>
          ) : (
            name
          )}
        </span>
        <McpBadge />
        {isN8nOnlyClient(client, view.localClients) && (
          <N8nOnlyBadge client={client} />
        )}
        {aside && (
          <span
            className={cn(
              'shrink-0 type-caption',
              failed ? 'text-error-ink' : 'text-muted-ink',
            )}
          >
            · {aside}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 type-caption text-muted-soft">
          {connected ? (
            <StatusDot tone="good" />
          ) : authorizing || (waiting && server) || starting ? (
            <SpinnerIcon size={12} />
          ) : server ? (
            <StatusDot tone="warn" />
          ) : null}
        </span>
      </div>

      <div className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
        <div className="flex flex-col gap-1">
          <p
            className={cn(
              'type-small text-pretty',
              authorizing ? 'animate-thinking text-muted-ink' : 'text-ink',
            )}
          >
            {message}
          </p>
          {endpoint && (
            <p
              className="truncate font-mono text-[11.5px] text-muted-ink"
              title={endpoint}
            >
              {endpoint}
            </p>
          )}
        </div>

        {failed && server?.error && (
          <pre className="-mx-1 max-h-32 overflow-auto rounded-[8px] border border-hairline-soft bg-surface-card/60 px-2.5 py-1.5 whitespace-pre-wrap font-mono text-[11.5px] text-error-ink">
            {server.error}
          </pre>
        )}
        {client &&
          needsFile &&
          (view.canConfigureLocalClients ? (
            <SignInFileField
              client={client}
              file={signInFileOf(view, send)}
              disabled={busy || starting}
            />
          ) : (
            <CloudClientUnavailableNotice />
          ))}
        {isN8nOnlyClient(client, view.localClients) &&
          !needsFile &&
          !connected && (
            <N8nOnlyNotice
              client={client}
              canConfigureLocalClients={view.canConfigureLocalClients}
            />
          )}
        {asks.length > 0 && (
          <SecretFields
            asks={asks}
            values={secrets}
            onChange={setSecrets}
            disabled={busy || starting}
            instanceUrl={server?.n8nInstanceUrl}
            saved={asks.map(a => a.name).filter(n => !missing.includes(n))}
          />
        )}
        {!view.canSaveSecrets && server?.missingSecrets?.length ? (
          <p className="type-caption text-muted-ink">
            Set {server.missingSecrets.join(', ')} as environment variables for
            Boxy first.
          </p>
        ) : null}
        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {!connected && (
          <div className="flex items-center justify-end gap-2">
            {authorizing && (
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-ink"
                onClick={() => void cancelSignIn()}
                disabled={busy || starting}
              >
                Cancel
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-ink"
              onClick={() => void skip()}
              disabled={busy}
            >
              Skip
            </Button>
            {primary && (
              <Button
                size="sm"
                onClick={() => void primary.run()}
                disabled={busy || starting || !ready}
              >
                {starting && <SpinnerIcon size={13} />}
                {primary.label}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

type TrustRequest = Extract<McpRequest, {type: 'mcp.trust'}>;

/** Approves the exact repository files shown here. The host checks their hashes again before starting anything. */
function PendingTrust({
  request,
  view,
  onAnswer,
}: {
  request: TrustRequest;
  view: McpView;
  onAnswer: ProposalCardProps<McpProposal>['onAnswer'];
}) {
  const [busy, setBusy] = useState(false);
  const viewByFile = new Map(view.untrustedFiles.map(f => [f.file, f]));
  const entriesFor = (file: (typeof request.files)[number]) =>
    file.servers ??
    viewByFile.get(file.file)?.servers ??
    view.servers
      .filter(s => s.scope === 'workspace' && s.file === file.file)
      .map(s => ({name: s.name, config: s.config, shadowed: false}));

  const allEntries = request.files.flatMap(entriesFor);

  const answer = async (approved: boolean) => {
    setBusy(true);
    await onAnswer(approved).catch(() => setBusy(false));
  };

  return (
    <div className="w-[480px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <span className="min-w-0 type-small font-medium wrap-anywhere text-ink">
          Allow repository MCP servers?
        </span>
        <McpBadge />
      </div>

      <div className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
        <p className="type-small text-pretty text-ink">
          Review each config. Any later change needs approval again.
        </p>
        <div className="flex max-h-80 flex-col gap-3 overflow-auto">
          {request.files.map(file => (
            <div key={file.file} className="flex min-w-0 flex-col gap-1">
              <span
                className="truncate font-mono text-[11.5px] text-muted-ink"
                title={file.file}
              >
                {file.file}
              </span>
              {entriesFor(file).map(s => (
                <div key={s.name} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <ServerTile
                      server={{config: s.config}}
                      className="size-4 rounded-[4px] border-0 bg-transparent text-muted-ink [&_svg]:size-3.5"
                    />
                    <span className="type-small text-ink">{s.name}</span>
                    {s.shadowed && (
                      <span className="rounded-full border border-hairline px-1.5 py-0.5 type-caption text-muted-ink">
                        Shadowed
                      </span>
                    )}
                  </div>
                  <pre className="max-h-48 overflow-auto rounded-[8px] border border-hairline-soft bg-surface-card/60 px-2.5 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap text-ink">
                    {JSON.stringify(s.config, null, 2)}
                  </pre>
                </div>
              ))}
            </div>
          ))}
        </div>
        {allEntries.some(s => s.config.command) && (
          <p className="type-caption text-muted-ink">
            Command servers run on this computer as you, outside the sandbox.
          </p>
        )}
        <p className="type-caption text-muted-ink">
          Approved servers can use the environment variables or saved secrets
          named in their configs.
        </p>
        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-ink"
            onClick={() => void answer(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button size="sm" onClick={() => void answer(true)} disabled={busy}>
            {busy && <SpinnerIcon size={13} />}
            Allow servers
          </Button>
        </div>
      </div>
    </div>
  );
}

function PendingChange({
  proposal,
  view,
  onAnswer,
}: {
  proposal: McpProposal;
  view: McpView;
  onAnswer: ProposalCardProps<McpProposal>['onAnswer'];
}) {
  const [busy, setBusy] = useState(false);
  const {request} = proposal;
  const server = isMcpServerRequest(request)
    ? view.servers.find(s => s.name === request.name)
    : undefined;

  // The server got there on its own while the card waited, e.g. the user signed in from settings: nothing left to
  // ask, so it settles itself. Applying it is a no-op the agent hears about.
  const moot =
    server &&
    request.type === 'mcp.setDisabled' &&
    request.disabled === (server.state === 'disabled');

  const settled = useRef(false);
  useEffect(() => {
    if (!moot || settled.current) return;
    settled.current = true;
    void onAnswer(true).catch(() => {
      settled.current = false;
    });
  }, [moot, onAnswer]);

  if (!isMcpServerRequest(request)) return null;

  const action =
    request.type === 'mcp.remove'
      ? {label: 'Remove', destructive: true}
      : request.type === 'mcp.setDisabled'
        ? {label: request.disabled ? 'Turn off' : 'Turn on'}
        : {label: 'Approve'};

  const title =
    request.type === 'mcp.remove'
      ? `Remove ${request.name}?`
      : request.type === 'mcp.setDisabled'
        ? `${request.disabled ? 'Turn off' : 'Turn on'} ${request.name}?`
        : `${describeProposal(proposal)}?`;

  const answer = async (approved: boolean) => {
    setBusy(true);
    await onAnswer(approved).catch(() => setBusy(false));
  };

  const endpoint = server ? commandLine(server.config) : undefined;

  return (
    <div className="w-[480px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <ServerTile
          server={server ?? {config: {}}}
          className="size-4 rounded-[4px] border-0 bg-transparent text-muted-ink [&_svg]:size-3.5"
        />
        <span className="min-w-0 type-small font-medium wrap-anywhere text-ink">
          {title}
        </span>
        <McpBadge />
      </div>

      <div className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
        {endpoint && (
          <p
            className="truncate font-mono text-[11.5px] text-muted-ink"
            title={endpoint}
          >
            {endpoint}
          </p>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-ink"
            onClick={() => void answer(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            variant={'destructive' in action ? 'destructive' : 'default'}
            onClick={() => void answer(true)}
            disabled={busy}
          >
            {busy && <SpinnerIcon size={13} />}
            {action.label}
          </Button>
        </div>
      </div>
    </div>
  );
}
