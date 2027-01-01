import type {
  McpLocalClientInfo,
  McpServerConfig,
  McpServerStatus,
} from '@n8n-werk/protocol';
import {
  EllipsisIcon,
  GlobeIcon,
  LogOutIcon,
  PowerIcon,
  RotateCwIcon,
} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {PencilIcon, TerminalIcon, XIcon} from '@/components/icons';
import {
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {StatusDot} from '@/components/status-dot';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

import {
  CloudClientUnavailableNotice,
  N8nOnlyBadge,
  N8nOnlyNotice,
} from './n8n-only';
import {SecretFields} from './secret-fields';
import {saveSecrets} from './secrets';
import {
  DOT_TONE,
  describe,
  type ServerRowActions,
  type Tone,
} from './server-status';
import {
  GITHUB_INSTALL_URL,
  hasLocalClient,
  isN8nOnlyClient,
  type SignInFile,
} from './sign-in-clients';
import {SignInFileField} from './sign-in-file';
import {ToolList} from './tool-list';

/** Whether the "More" menu would show anything; an empty one opens as a blank sliver. */
function hasMenuItems(s: McpServerStatus, actions: ServerRowActions) {
  return (
    s.state === 'connected' ||
    (s.signedIn && s.state !== 'authorizing') ||
    Boolean(actions.toggle) ||
    Boolean(actions.edit) ||
    Boolean(actions.remove)
  );
}

const LINK =
  'cursor-pointer underline decoration-dotted underline-offset-2 hover:text-ink';

/** The server's logo when the host found one, else what kind of server it is. */
function ServerIcon({
  server: s,
  onBroken,
}: {
  server: {icon?: string; config: McpServerConfig};
  onBroken?: () => void;
}) {
  const [broken, setBroken] = useState(false);

  if (s.icon && !broken) {
    return (
      <img
        src={s.icon}
        alt=""
        // Covers the tile. Logos are often a rounded mark on a transparent canvas, and a fill behind them shows through.
        className="absolute inset-0 size-full object-cover"
        onError={() => {
          setBroken(true);
          onBroken?.();
        }}
      />
    );
  }

  return s.config.url ? <GlobeIcon size={16} /> : <TerminalIcon size={16} />;
}

/** The tile holding a server's icon, dimmed when it's off. */
export function ServerTile({
  server: s,
  off,
  className,
}: {
  server: {icon?: string; config: McpServerConfig};
  off?: boolean;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const photo = Boolean(s.icon) && !broken;

  return (
    <ItemIcon
      className={cn(
        photo
          ? 'relative overflow-hidden bg-transparent'
          : // Like the provider avatars, so a server without a logo still looks finished.
            'border border-hairline-soft bg-surface text-ink',
        off && 'opacity-60 grayscale',
        className,
      )}
    >
      <ServerIcon server={s} onBroken={() => setBroken(true)} />
    </ItemIcon>
  );
}

export function ServerRow({
  server: s,
  title,
  description,
  actions,
  canSaveSecrets = false,
  signInFile,
  localClients,
  readOnly = false,
  trailing,
  idleHint,
  className,
}: {
  server: McpServerStatus;
  /** Human-readable name (e.g. from the catalog), falling back to `server.name`. */
  title?: string;
  /** Short description shown under the title; falls back to the server URL or command. */
  description?: string;
  actions: ServerRowActions;
  /** Ask for missing `${NAME}` values right in the row. */
  canSaveSecrets?: boolean;
  /** The n8n sign-in file, so servers needing it can prompt inline instead of failing. */
  signInFile?: SignInFile;
  /** Local OAuth clients for rows that don't expose inline import controls (e.g. bots, proposals). */
  localClients?: readonly McpLocalClientInfo[];
  /** Show the state only, with no buttons: another card is the place to act. */
  readOnly?: boolean;
  /** Replaces the on/off switch and the More menu, for a page that uses the server rather than manages it. */
  trailing?: ReactNode;
  /** When the server will connect, if not with the next message. */
  idleHint?: string;
  className?: string;
}) {
  const [open, setOpen] = useState<
    'tools' | 'details' | 'sign-in-file' | 'n8n-only' | null
  >(null);

  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [savingSecrets, setSavingSecrets] = useState(false);
  const asks =
    canSaveSecrets && !readOnly && s.state === 'error'
      ? (s.missingSecrets ?? []).map(name => ({name}))
      : [];

  const needsSecrets = asks.length > 0;
  const resolvedLocalClients = localClients ?? signInFile?.localClients;
  const canImportLocal = signInFile?.canConfigureLocalClients !== false;
  const missingClient = Boolean(
    s.client && signInFile && !signInFile.imported.includes(s.client),
  );

  const submitSecrets = async () => {
    setSavingSecrets(true);

    try {
      await saveSecrets(asks, secretValues);
      setSecretValues({});
      actions.restart();
    } finally {
      setSavingSecrets(false);
    }
  };

  const toggleOpen = (
    what: 'tools' | 'details' | 'sign-in-file' | 'n8n-only',
  ) => setOpen(o => (o === what ? null : what));

  const described = describe(s);
  // A missing token is something for the user to do, not a failure.
  const tone: Tone = needsSecrets ? 'attention' : described.tone;
  const label = needsSecrets
    ? asks.length === 1
      ? 'Needs a token'
      : 'Needs tokens'
    : described.label;

  const hint = needsSecrets
    ? 'Paste the value below.'
    : s.state === 'idle' && idleHint
      ? idleHint
      : described.hint;

  const off = s.state === 'disabled';
  const where =
    s.config.url ?? [s.config.command, ...(s.config.args ?? [])].join(' ');

  const toolCount = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`;

  const primary =
    s.state === 'needs-auth'
      ? missingClient
        ? {
            label:
              open === 'sign-in-file'
                ? 'Cancel'
                : canImportLocal
                  ? 'Sign in'
                  : 'Desktop only',
            run: () => toggleOpen('sign-in-file'),
          }
        : isN8nOnlyClient(s.client, resolvedLocalClients)
          ? {
              label: open === 'n8n-only' ? 'Cancel' : 'Sign in',
              run: () => toggleOpen('n8n-only'),
            }
          : {label: 'Sign in', run: actions.signIn}
      : s.state === 'error' && !needsSecrets
        ? {label: 'Try again', run: actions.restart}
        : null;

  const subtitle = description ?? where;

  return (
    <ItemRow className={className}>
      <ItemMain>
        <ServerTile server={s} off={off} className="size-8" />
        <ItemText>
          <div className="flex min-w-0 items-center gap-1.5">
            <ItemName className={cn('font-medium', off && 'text-muted-ink')}>
              {title ?? s.name}
            </ItemName>
            {isN8nOnlyClient(s.client, resolvedLocalClients) && (
              <N8nOnlyBadge client={s.client} />
            )}
          </div>
          <span className="flex min-w-0 items-center gap-1.5 type-caption text-muted-ink [--text-caption-size:11px]">
            {subtitle && <span className="truncate">{subtitle}</span>}
            {s.state === 'error' && s.error && !needsSecrets && (
              <>
                {subtitle && <span aria-hidden>·</span>}
                <button
                  type="button"
                  className={cn('shrink-0', LINK)}
                  aria-expanded={open === 'details'}
                  onClick={() => toggleOpen('details')}
                >
                  {open === 'details' ? 'Hide details' : 'Details'}
                </button>
              </>
            )}
            {s.state === 'connected' && s.tools.length > 0 && (
              <>
                {subtitle && <span aria-hidden>·</span>}
                <button
                  type="button"
                  className={cn('shrink-0', LINK)}
                  aria-expanded={open === 'tools'}
                  onClick={() => toggleOpen('tools')}
                >
                  {open === 'tools' ? 'Hide tools' : toolCount}
                </button>
              </>
            )}
            {s.client === 'github' &&
              s.signedIn &&
              s.state === 'connected' &&
              !readOnly && (
                <>
                  <span aria-hidden>·</span>
                  {hasLocalClient('github', resolvedLocalClients) ? (
                    <span className="shrink-0">
                      Manage repositories in your GitHub App settings
                    </span>
                  ) : (
                    <a
                      href={GITHUB_INSTALL_URL}
                      target="_blank"
                      rel="noreferrer"
                      className={cn('shrink-0', LINK)}
                    >
                      Choose repositories
                    </a>
                  )}
                </>
              )}
            {s.state === 'authorizing' && !readOnly && (
              <>
                {subtitle && <span aria-hidden>·</span>}
                {s.authorizationUrl ? (
                  <a
                    href={s.authorizationUrl}
                    target="_blank"
                    rel="noreferrer"
                    className={cn('shrink-0', LINK)}
                  >
                    Open sign-in page
                  </a>
                ) : (
                  <button
                    type="button"
                    className={cn('shrink-0', LINK)}
                    onClick={actions.signIn}
                  >
                    Open it again
                  </button>
                )}
                <span aria-hidden>·</span>
                <button
                  type="button"
                  className={cn('shrink-0', LINK)}
                  onClick={actions.cancelSignIn}
                >
                  Cancel
                </button>
              </>
            )}
          </span>
        </ItemText>
        <Tooltip>
          <TooltipTrigger
            delay={150}
            render={
              <span
                role="img"
                aria-label={label}
                className="-m-1 inline-flex shrink-0 items-center p-1"
              />
            }
          >
            <StatusDot
              tone={DOT_TONE[tone]}
              pulse={s.state === 'starting' || s.state === 'authorizing'}
            />
          </TooltipTrigger>
          <TooltipContent className="max-w-64">
            {hint ? `${label}: ${hint}` : label}
          </TooltipContent>
        </Tooltip>
        {primary && !readOnly && (
          <Button size="xs" variant="outline" onClick={primary.run}>
            {primary.label}
          </Button>
        )}
        {trailing}
        {!trailing && !readOnly && hasMenuItems(s, actions) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title="More"
                  aria-label={`More for ${s.name}`}
                />
              }
            >
              <EllipsisIcon size={15} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              {actions.toggle && (
                <DropdownMenuItem onClick={actions.toggle}>
                  <PowerIcon />
                  {off ? 'Enable' : 'Disable'}
                </DropdownMenuItem>
              )}
              {s.state === 'connected' && (
                <DropdownMenuItem onClick={actions.restart}>
                  <RotateCwIcon />
                  Reconnect
                </DropdownMenuItem>
              )}
              {s.signedIn && s.state !== 'authorizing' && (
                <DropdownMenuItem onClick={actions.signOut}>
                  <LogOutIcon />
                  Sign out
                </DropdownMenuItem>
              )}
              {actions.edit && (
                <DropdownMenuItem onClick={actions.edit}>
                  <PencilIcon size={13} />
                  Edit
                </DropdownMenuItem>
              )}
              {actions.remove && (
                <DropdownMenuItem
                  variant="destructive"
                  onClick={actions.remove}
                >
                  <XIcon size={13} />
                  Remove
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </ItemMain>

      {needsSecrets && (
        <form
          className="ml-11 flex flex-col gap-2.5"
          onSubmit={e => {
            e.preventDefault();
            void submitSecrets();
          }}
        >
          <SecretFields
            asks={asks}
            values={secretValues}
            onChange={setSecretValues}
            disabled={savingSecrets}
          />
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              disabled={
                savingSecrets || !asks.every(a => secretValues[a.name]?.trim())
              }
            >
              Save and connect
            </Button>
          </div>
        </form>
      )}

      {open === 'sign-in-file' &&
        missingClient &&
        s.client &&
        signInFile &&
        !readOnly && (
          <div className="ml-11">
            {canImportLocal ? (
              <SignInFileField
                client={s.client}
                file={{
                  ...signInFile,
                  import: async content => {
                    await signInFile.import(content);
                    setOpen(null);
                    actions.signIn();
                  },
                }}
              />
            ) : (
              <CloudClientUnavailableNotice />
            )}
          </div>
        )}

      {open === 'n8n-only' &&
        !missingClient &&
        isN8nOnlyClient(s.client, resolvedLocalClients) &&
        !readOnly && (
          <div className="ml-11">
            <N8nOnlyNotice
              client={s.client}
              canConfigureLocalClients={canImportLocal}
              actionLabel="Continue to sign in"
              onAction={() => {
                setOpen(null);
                actions.signIn();
              }}
            />
          </div>
        )}

      {open === 'details' && s.error && (
        <pre className="ml-11 max-h-40 overflow-auto rounded-(--radius-control) bg-surface-card px-3 py-2 whitespace-pre-wrap font-mono text-[11px] text-error-ink">
          {where ? `${where}\n\n` : ''}
          {s.error}
        </pre>
      )}

      {open === 'tools' && <ToolList tools={s.tools} className="ml-11" />}
    </ItemRow>
  );
}
