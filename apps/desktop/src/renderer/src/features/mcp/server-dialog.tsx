import {
  type McpCatalogEntry,
  McpServerConfig,
  McpServerName,
} from '@n8n-werk/protocol';
import type {McpInstallRequest} from '@n8n-werk/protocol/host-api/ipc';
import {CircleAlertIcon} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {ChevronLeftIcon, PlusIcon, TrashIcon} from '@/components/icons';
import {InfoHint} from '@/components/info-hint';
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
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {Textarea} from '@/components/ui/textarea';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {CatalogPicker} from './catalog-picker';
import {COMMUNITY_TRUST_NOTE, CommunityBadge} from './community-section';
import {CloudClientUnavailableNotice} from './n8n-only';
import {SecretFields} from './secret-fields';
import {saveSecrets} from './secrets';
import {ServerTile} from './server-row';
import {hasLocalClient, type SignInFile, signInNote} from './sign-in-clients';
import {SignInFileField} from './sign-in-file';
import {useN8nDiscovery} from './use-n8n-discovery';

export interface ServerEntry {
  n8nInstanceUrl?: string;
  name: string;
  config: McpServerConfig;
}

type Mode = 'command' | 'url' | 'json';
/** Adding starts from the catalog; picking an entry shows what it needs; `form` is the config by hand. */
type Step = 'catalog' | 'entry' | 'form';

const LINK = 'underline decoration-dotted underline-offset-2 hover:text-ink';

/** Adds servers, or edits `server` (a saved one, or one the agent proposed) when given. Saving several at once is possible by pasting an `mcpServers` object. */
export function ServerDialog({
  server,
  prefill,
  initialStep,
  where,
  onClose,
  onSave,
  secrets,
  signInFile,
  taken = [],
}: {
  server?: ServerEntry;
  /** Prefilled name and remote URL from a `werk://mcp/install` deep link; stays in Add mode. */
  prefill?: McpInstallRequest;
  /** Where to open when adding a new server; defaults to the catalog. */
  initialStep?: 'catalog' | 'form';
  /** "for every project" or "for this project", for the description. */
  where: string;
  onClose: () => void;
  onSave: (entries: ServerEntry[]) => Promise<void>;
  /** The secrets the host has, and whether it can save more, for servers added from the catalog. */
  secrets?: {saved: string[]; canSave: boolean};
  /** The n8n sign-in file, for catalog servers that sign in with a client from it. */
  signInFile?: SignInFile;
  /** Names of the servers already where new ones are added. */
  taken?: string[];
}) {
  const allowCommand = Boolean(local());
  const config = server?.config;
  const [step, setStep] = useState<Step>(
    server || prefill ? 'form' : (initialStep ?? 'catalog'),
  );

  const [entry, setEntry] = useState<McpCatalogEntry | null>(null);
  const [details, setDetails] = useState(false);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode>(
    allowCommand && config?.command ? 'command' : 'url',
  );

  const [name, setName] = useState(server?.name ?? prefill?.name ?? '');
  const [commandLine, setCommandLine] = useState(
    config?.command ? joinCommand(config.command, config.args) : '',
  );

  const [env, setEnv] = useState(() => toRows(config?.env));
  const instance = server?.n8nInstanceUrl;
  const discovery = useN8nDiscovery();
  const [url, setUrl] = useState(instance ?? config?.url ?? prefill?.url ?? '');
  const [headers, setHeaders] = useState(() => toRows(config?.headers));
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);

  const canSaveSecrets = secrets?.canSave ?? false;
  const fromEntry = step === 'entry' ? entry : null;
  const asks =
    fromEntry && canSaveSecrets
      ? fromEntry.secrets.filter(s => !secrets?.saved.includes(s.name))
      : [];

  const unsaved = fromEntry && !canSaveSecrets ? fromEntry.secrets : [];
  const needsFile =
    !!fromEntry?.client &&
    !!signInFile &&
    !signInFile.imported.includes(fromEntry.client);

  // Servers from the sign-in file keep their usual name unless it's taken, so the name waits in the configuration.
  const nameUpFront = !fromEntry?.client || taken.includes(fromEntry.server);

  const ready = !needsFile && asks.every(s => secretValues[s.name]?.trim());

  const entries = (): ServerEntry[] => {
    if (mode === 'json') {
      const list = unique(parseJson(json, name));
      if (!allowCommand && list.some(e => 'command' in e.config))
        throw new Error(
          'Command-based MCP servers can only run on this computer. Use a URL-based server here.',
        );

      return list;
    }

    const keep = config?.disabled ? {disabled: true} : {};
    let draft: unknown;

    if (mode === 'command') {
      const [command, ...args] = splitCommand(commandLine);
      draft = {
        ...keep,
        command,
        args,
        env: fromRows(env, 'environment variable'),
      };
    } else {
      if (!url.trim()) throw new Error('Enter a server URL.');
      draft = {
        ...keep,
        url: instance ? config?.url : url.trim(),
        headers: fromRows(headers, 'header'),
      };
    }

    return unique([{name: checkName(name), config: checkConfig(draft)}]);
  };

  const unique = (list: ServerEntry[]): ServerEntry[] => {
    const clash = server ? undefined : list.find(e => taken.includes(e.name));
    if (clash)
      throw new Error(
        `There's already a server named "${clash.name}" here. Pick another name.`,
      );

    return list;
  };

  const submit = async (direct?: ServerEntry[]) => {
    setBusy(true);
    setError(null);

    try {
      const list = direct ?? entries();

      if (instance && mode === 'url' && url.trim() !== instance) {
        const headers = list[0]?.config.headers ?? {};
        const manual = Object.keys(headers).some(
          h => h.toLowerCase() === 'authorization',
        );

        const value = manual ? url.trim() : await discovery.resolve(url.trim());

        if (!value) {
          setBusy(false);

          return;
        }

        await saveSecrets([{name: 'N8N_INSTANCE_URL'}], {
          N8N_INSTANCE_URL: value,
        });
      }

      if (!direct) await saveSecrets(asks, secretValues);
      await onSave(list);
      onClose();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
    }
  };

  /** Fills the form with the entry's config; servers that need nothing are added right away. */
  const pick = (e: McpCatalogEntry) => {
    if (!allowCommand && e.config.command) return;
    setEntry(e);
    setName(e.server);
    setMode(allowCommand && e.config.command ? 'command' : 'url');
    setCommandLine(
      e.config.command ? joinCommand(e.config.command, e.config.args) : '',
    );

    setEnv(toRows(e.config.env));
    setUrl(e.config.url ?? '');
    setHeaders(toRows(e.config.headers));
    setSecretValues({});
    setDetails(false);
    setError(null);
    const oneClick =
      e.source === 'curated' &&
      e.config.url &&
      e.secrets.length === 0 &&
      !e.client &&
      !taken.includes(e.server);

    if (oneClick) void submit([{name: e.server, config: e.config}]);
    else setStep('entry');
  };

  const nameField = (
    <Field>
      <HintedLabel
        htmlFor="mcp-name"
        hint={
          mode === 'json'
            ? "Only needed when the JSON is a single server's entry."
            : "Letters, digits, - and _. The agent finds the server's tools by this name."
        }
      >
        Name
      </HintedLabel>
      <Input
        id="mcp-name"
        value={name}
        onChange={e => setName(e.target.value)}
        placeholder="github"
        spellCheck={false}
        autoFocus={step === 'form'}
      />
    </Field>
  );

  const configFields = (
    <>
      <Tabs value={mode} onValueChange={value => setMode(value as Mode)}>
        <TabsList>
          <TabsTrigger value="url">URL</TabsTrigger>
          {allowCommand && <TabsTrigger value="command">Command</TabsTrigger>}
          {!server && !fromEntry && (
            <TabsTrigger value="json">Paste JSON</TabsTrigger>
          )}
        </TabsList>
      </Tabs>
      {!fromEntry && nameField}
      {mode === 'command' && (
        <>
          <Field>
            <HintedLabel
              htmlFor="mcp-command"
              hint="Runs on this computer in your home folder, or the workspace's first folder for workspace servers."
            >
              Command
            </HintedLabel>
            <Input
              id="mcp-command"
              value={commandLine}
              onChange={e => setCommandLine(e.target.value)}
              placeholder="npx -y @modelcontextprotocol/server-github"
              className="font-mono"
              spellCheck={false}
            />
          </Field>
          <Field>
            <HintedLabel
              hint={`Passed to the command. Write \${NAME} in a value to use a saved secret.`}
            >
              Environment variables
            </HintedLabel>
            <PairRows
              rows={env}
              onChange={setEnv}
              addLabel="Add environment variable"
            />
          </Field>
        </>
      )}
      {mode === 'url' && (
        <>
          <Field>
            <FieldLabel htmlFor="mcp-url">
              {instance ? 'n8n instance URL' : 'URL'}
            </FieldLabel>
            <Input
              id="mcp-url"
              value={url}
              disabled={busy}
              onChange={e => setUrl(e.target.value)}
              placeholder="https://mcp.example.com/mcp"
              spellCheck={false}
            />
          </Field>
          {discovery.prompt}
          <Field>
            <HintedLabel
              hint={`Optional. Leave empty for servers you sign in to; you'll get a Sign in button. For a token, add Authorization with Bearer \${NAME} to use a saved secret.`}
            >
              Headers
            </HintedLabel>
            <PairRows
              rows={headers}
              onChange={setHeaders}
              addLabel="Add header"
              keyPlaceholder="Name"
            />
          </Field>
        </>
      )}
      {mode === 'json' && (
        <Field>
          <HintedLabel
            htmlFor="mcp-json"
            hint="The snippet from a server's README, in the format Claude, Cursor and others use."
          >
            Configuration
          </HintedLabel>
          <Textarea
            id="mcp-json"
            dir="ltr"
            value={json}
            onChange={e => setJson(e.target.value)}
            placeholder={
              allowCommand
                ? '{ "mcpServers": { "github": { "command": "npx", "args": ["-y", "…"] } } }'
                : '{ "mcpServers": { "linear": { "url": "https://mcp.linear.app/mcp" } } }'
            }
            className="font-mono"
            rows={8}
            spellCheck={false}
          />
        </Field>
      )}
    </>
  );

  const back = (to: Step) => () => {
    setStep(to);
    setError(null);
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent
        className="sm:max-w-lg"
        onKeyDown={e => e.stopPropagation()}
      >
        <form
          className="contents"
          onSubmit={e => {
            // The dialog may sit inside another form, e.g. the project page.
            e.preventDefault();
            e.stopPropagation();
            if (step !== 'catalog' && ready && !busy) void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle
              className={fromEntry ? 'flex items-center gap-2.5' : undefined}
            >
              {fromEntry && <ServerTile server={fromEntry} />}
              <span className="min-w-0 truncate">
                {server
                  ? `Edit ${server.name}`
                  : fromEntry
                    ? `Add ${fromEntry.name}`
                    : 'Add an MCP server'}
              </span>
              {fromEntry?.source === 'registry' && <CommunityBadge />}
            </DialogTitle>
            <DialogDescription>
              {fromEntry ? (
                <>
                  {fromEntry.description}{' '}
                  {fromEntry.homepage && (
                    <a
                      href={fromEntry.homepage}
                      target="_blank"
                      rel="noreferrer"
                      className={LINK}
                    >
                      Docs
                    </a>
                  )}
                </>
              ) : step === 'catalog' ? (
                `Connect a service to give the agent its tools ${where}.`
              ) : prefill ? (
                allowCommand ? (
                  `Review the server details from this link before adding. Its tools become available to the agent ${where}. Servers started with a command run on this computer as you, outside the sandbox.`
                ) : (
                  `Review the server details from this link before adding. Its tools become available to the agent ${where}. Remote servers connect over HTTPS.`
                )
              ) : allowCommand ? (
                `Its tools become available to the agent ${where}. Servers started with a command run on this computer as you, outside the sandbox.`
              ) : (
                `Its tools become available to the agent ${where}. Remote servers connect over HTTPS.`
              )}
            </DialogDescription>
          </DialogHeader>

          {step === 'catalog' && (
            <CatalogPicker
              onPick={pick}
              onCustom={back('form')}
              disabled={busy}
              allowCommand={allowCommand}
              localClients={signInFile?.localClients}
            />
          )}

          {fromEntry && (
            <>
              {fromEntry.source === 'registry' && (
                <Alert>
                  <CircleAlertIcon />
                  <AlertDescription>{COMMUNITY_TRUST_NOTE}</AlertDescription>
                </Alert>
              )}
              {fromEntry.client &&
                signInFile &&
                needsFile &&
                !hasLocalClient(fromEntry.client, signInFile.localClients) &&
                (signInFile.canConfigureLocalClients !== false ? (
                  <SignInFileField
                    client={fromEntry.client}
                    file={signInFile}
                    disabled={busy}
                  />
                ) : (
                  <CloudClientUnavailableNotice />
                ))}
              {!needsFile &&
                (fromEntry.auth === 'oauth' || fromEntry.config.command) && (
                  <p className="type-caption text-muted-ink">
                    {fromEntry.client
                      ? signInNote(
                          fromEntry.client,
                          fromEntry.name,
                          hasLocalClient(
                            fromEntry.client,
                            signInFile?.localClients,
                          ),
                        )
                      : fromEntry.auth === 'oauth'
                        ? `Once it's added, sign in to ${fromEntry.name} in your browser with the Sign in button.`
                        : `It runs on this computer as you, outside the sandbox, ${where}.`}
                  </p>
                )}
              <SecretFields
                asks={asks}
                values={secretValues}
                onChange={setSecretValues}
                disabled={busy}
              />
              {unsaved.length > 0 && (
                <p className="type-caption text-muted-ink">
                  Set {unsaved.map(s => s.name).join(', ')} as{' '}
                  {unsaved.length === 1
                    ? 'an environment variable'
                    : 'environment variables'}{' '}
                  for Boxy first.
                </p>
              )}
              {nameUpFront && nameField}
              {details ? (
                <>
                  {!nameUpFront && nameField}
                  {configFields}
                  <button
                    type="button"
                    className={`self-start type-caption text-muted-ink ${LINK}`}
                    onClick={() => setDetails(false)}
                  >
                    Hide the configuration
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={`self-start type-caption text-muted-ink ${LINK}`}
                  onClick={() => setDetails(true)}
                >
                  Show the configuration
                </button>
              )}
            </>
          )}

          {step === 'form' && configFields}

          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {step !== 'catalog' && (
            <DialogFooter>
              {!server && initialStep !== 'form' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mr-auto"
                  onClick={back('catalog')}
                  disabled={busy}
                >
                  <ChevronLeftIcon size={14} />
                  All servers
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || !ready}>
                {server
                  ? 'Save'
                  : fromEntry
                    ? `Add ${fromEntry.name}`
                    : 'Add server'}
              </Button>
            </DialogFooter>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function checkName(name: string): string {
  const parsed = McpServerName.safeParse(name.trim());
  if (!parsed.success)
    throw new Error(
      name.trim() ? parsed.error.issues[0]!.message : 'Give the server a name.',
    );

  return parsed.data;
}

function checkConfig(value: unknown, name?: string): McpServerConfig {
  const parsed = McpServerConfig.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `${name ? `"${name}": ` : ''}${parsed.error.issues[0]!.message}`,
    );

  return parsed.data;
}

/** Accepts `{ "mcpServers": {…} }`, a map of servers, or one server's entry. */
function parseJson(text: string, name: string): ServerEntry[] {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("That isn't valid JSON.");
  }

  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a JSON object.');
  const obj = value as Record<string, unknown>;
  if ('command' in obj || 'url' in obj)
    return [{name: checkName(name), config: checkConfig(obj)}];
  const servers = (obj.mcpServers ?? obj) as Record<string, unknown>;
  const entries = Object.entries(servers).map(([n, c]) => ({
    name: checkName(n),
    config: checkConfig(c, n),
  }));

  if (entries.length === 0) throw new Error('No servers found in the JSON.');

  return entries;
}

/** Splits a command line on spaces, keeping quoted parts together. */
function splitCommand(line: string): string[] {
  const parts = [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
    m => m[1] ?? m[2] ?? m[3]!,
  );

  if (parts.length === 0)
    throw new Error('Enter the command that starts the server.');

  return parts;
}

function joinCommand(command: string, args: string[] = []): string {
  return [command, ...args]
    .map(p => (/[\s"']/.test(p) || p === '' ? JSON.stringify(p) : p))
    .join(' ');
}

interface Row {
  id: number;
  key: string;
  value: string;
}

let nextRowId = 0;
const emptyRow = (): Row => ({id: nextRowId++, key: '', value: ''});

function toRows(vars: Record<string, string> | undefined): Row[] {
  const rows = Object.entries(vars ?? {}).map(([key, value]) => ({
    ...emptyRow(),
    key,
    value,
  }));

  return rows.length > 0 ? rows : [emptyRow()];
}

function fromRows(
  rows: Row[],
  what: string,
): Record<string, string> | undefined {
  const filled = rows.filter(r => r.key.trim() || r.value.trim());
  if (filled.length === 0) return undefined;

  return Object.fromEntries(
    filled.map(r => {
      if (!r.key.trim())
        throw new Error(`Give the ${what} with the value "${r.value}" a name.`);

      return [r.key.trim(), r.value.trim()];
    }),
  );
}

function PairRows({
  rows,
  onChange,
  addLabel,
  keyPlaceholder = 'Key',
}: {
  rows: Row[];
  onChange: (rows: Row[]) => void;
  addLabel: string;
  keyPlaceholder?: string;
}) {
  const update = (id: number, patch: Partial<Row>) =>
    onChange(rows.map(r => (r.id === id ? {...r, ...patch} : r)));

  const remove = (id: number) => {
    const rest = rows.filter(r => r.id !== id);
    onChange(rest.length > 0 ? rest : [emptyRow()]);
  };

  return (
    <div className="grid gap-2">
      {rows.map(r => (
        <div key={r.id} className="flex items-center gap-2">
          <Input
            value={r.key}
            onChange={e => update(r.id, {key: e.target.value})}
            placeholder={keyPlaceholder}
            aria-label={keyPlaceholder}
            spellCheck={false}
          />
          <Input
            value={r.value}
            onChange={e => update(r.id, {value: e.target.value})}
            placeholder="Value"
            aria-label="Value"
            autoComplete="off"
            spellCheck={false}
          />
          <Button
            size="icon-sm"
            variant="ghost"
            title="Remove"
            className="shrink-0 text-muted-foreground"
            onClick={() => remove(r.id)}
          >
            <TrashIcon size={14} />
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        className="w-full text-muted-foreground"
        onClick={() => onChange([...rows, emptyRow()])}
      >
        <PlusIcon size={13} />
        {addLabel}
      </Button>
    </div>
  );
}

function HintedLabel({
  htmlFor,
  hint,
  children,
}: {
  htmlFor?: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1">
      <FieldLabel htmlFor={htmlFor}>{children}</FieldLabel>
      <InfoHint size={13}>{hint}</InfoHint>
    </div>
  );
}
