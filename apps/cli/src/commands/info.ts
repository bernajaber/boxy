import type {HostClient} from '@n8n-werk/host';
import type {
  McpServerConfig,
  McpServerStatus,
  ModelSummary,
  SettingsView,
} from '@n8n-werk/protocol';
import type {SettingsUpdate} from '@n8n-werk/protocol/host-api/inputs';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import type {CliOptions} from '../args.ts';
import {remoteSignInHint} from '../host/oauth.ts';
import {projectFor} from '../host/workspace.ts';

type Write = (text: string) => void;

/** How many threads `boxy threads` lists. */
const RECENT = 20;

const json = (write: Write, value: unknown) =>
  write(`${JSON.stringify(value, null, 2)}\n`);

const when = (ms: number) =>
  new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** The threads a user sees in the app's lists, newest first. */
function listedThreads(
  threads: readonly ThreadSummary[],
  workspaceId?: string,
): ThreadSummary[] {
  return threads
    .filter(
      t =>
        !t.archivedAt &&
        !t.reviewOf &&
        !t.automationId &&
        !t.privateTo &&
        (!workspaceId || t.workspaceId === workspaceId),
    )
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
}

/** `boxy threads`: the recent threads of the folder's project, or of every project with `--all`. */
export async function threads(
  client: HostClient,
  options: CliOptions,
  write: Write,
): Promise<number> {
  const workspace = await client.invoke('getAppState');
  const project = options.all
    ? undefined
    : projectFor(workspace.workspaces, options.cwd);

  if (!options.all && !project) {
    write(
      `No workspace has ${options.cwd} yet; run boxy there to start one, or boxy threads --all.\n`,
    );

    return 0;
  }

  const list = listedThreads(workspace.threads, project?.id).slice(
    0,
    options.all ? undefined : RECENT,
  );

  if (options.output !== 'text') {
    json(write, list);

    return 0;
  }

  const names = new Map(workspace.workspaces.map(p => [p.id, p.name]));

  for (const t of list)
    write(
      `${t.id}  ${when(t.updatedAt)}  ${t.status === 'idle' ? '      ' : t.status.padEnd(6)}  ${options.all ? `[${names.get(t.workspaceId) ?? '?'}] ` : ''}${t.title}\n`,
    );

  if (!list.length) write('No threads yet.\n');

  return 0;
}

/** `boxy bots`. */
export async function bots(
  client: HostClient,
  options: CliOptions,
  write: Write,
): Promise<number> {
  const view = await client.invoke('listBots');

  if (options.output !== 'text') {
    json(write, view.bots);

    return 0;
  }

  for (const bot of view.bots)
    write(
      `${bot.name}  ${bot.threadId}  ${bot.routines.length} routine${bot.routines.length === 1 ? '' : 's'}${view.status?.[bot.id] ? `  ${view.status[bot.id]}` : ''}\n`,
    );

  if (!view.bots.length) write('No bots yet.\n');

  return 0;
}

/** How long `boxy mcp sign-in` waits for the user to finish in the browser. */
const SIGN_IN_WAIT_MS = 3 * 60 * 1000;

/** `boxy mcp`, `boxy mcp add <name> <url|command> [args…]`, `boxy mcp sign-in <name>`. */
export async function mcp(
  client: HostClient,
  options: CliOptions,
  write: Write,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [action, name, target, ...rest] = options.args;

  if (action === 'add') {
    if (!name || !target)
      throw new Error('Usage: boxy mcp add <name> <url|command> [args...]');
    const config: McpServerConfig = /^https?:\/\//.test(target)
      ? {url: target}
      : {command: target, ...(rest.length && {args: rest})};

    await client.invoke('mcp', {type: 'mcp.save', name, config});
    write(`Added ${name}.\n`);

    return 0;
  }

  if (action === 'sign-in') {
    if (!name) throw new Error('Usage: boxy mcp sign-in <name>');

    return signIn(client, name, write, env);
  }

  if (action) throw new Error(`Unknown mcp command: ${action}.`);
  const view = await client.invoke('mcp', {type: 'mcp.list'});

  if (options.output !== 'text') {
    json(write, view.servers);

    return 0;
  }

  for (const s of view.servers)
    write(
      `${s.name}  ${s.state}${s.state === 'connected' ? ` (${s.tools.length} tools)` : ''}${s.error ? `  ${s.error}` : ''}${s.missingSecrets?.length ? `  needs ${s.missingSecrets.join(', ')}` : ''}\n`,
    );

  if (!view.servers.length) write('No MCP servers yet.\n');

  return 0;
}

/**
 * Signs in to an MCP server: prints the page to open, and waits until it's done, as the sign-in's callback may be
 * served by this process's host.
 */
async function signIn(
  client: HostClient,
  name: string,
  write: Write,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let printed = false;

  let off = () => {};

  let timer: NodeJS.Timeout | undefined;

  try {
    return await new Promise<number>(resolve => {
      const check = (servers: readonly McpServerStatus[]) => {
        const s = servers.find(server => server.name === name);
        if (!s) return;

        if (s.state === 'authorizing' && s.authorizationUrl && !printed) {
          printed = true;
          write(
            `Open this page to sign in to ${name}:\n  ${s.authorizationUrl}\n`,
          );

          const hint = remoteSignInHint(s.authorizationUrl, env);
          if (hint) write(hint);
        } else if (s.state === 'connected') {
          write(`Signed in to ${name}.\n`);
          resolve(0);
        } else if (
          s.state === 'error' ||
          (printed && s.state === 'needs-auth')
        ) {
          write(
            `Couldn't sign in to ${name}${s.error ? `: ${s.error}` : '.'}\n`,
          );

          resolve(1);
        }
      };

      // The push says only that something changed.
      off = client.on('mcpChanged', () => {
        void client
          .invoke('mcp', {type: 'mcp.list'})
          .then(view => check(view.servers))
          .catch(() => {});
      });

      timer = setTimeout(() => {
        write('Gave up waiting for the sign-in.\n');
        resolve(1);
      }, SIGN_IN_WAIT_MS);

      client
        .invoke('mcp', {type: 'mcp.signIn', name})
        .then(view => check(view.servers))
        .catch((err: unknown) => {
          write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          resolve(1);
        });
    });
  } finally {
    off();
    clearTimeout(timer);
  }
}

const isSubModel = (id: string) =>
  id.startsWith('claude-subscription/') ||
  id.startsWith('chatgpt-subscription/');

/** A model by name or id, as `--model` takes it. Prefers exact id, then API-key route when names collide. */
export function findModel(
  settings: SettingsView,
  wanted: string,
): ModelSummary {
  const lower = wanted.toLowerCase();
  const matches = settings.models.filter(
    m =>
      m.id === wanted ||
      m.modelId === wanted ||
      `${m.providerId}/${m.modelId}` === wanted ||
      m.name.toLowerCase() === lower,
  );

  const model =
    matches.find(m => m.id === wanted) ??
    matches.find(m => m.id === settings.defaultModelId) ??
    matches.find(m => !isSubModel(m.id)) ??
    matches[0];

  if (!model)
    throw new Error(
      `No model "${wanted}". Enabled: ${settings.models.map(m => m.name).join(', ') || 'none'}.`,
    );

  return model;
}

/** A value as typed: JSON where it parses (numbers, booleans, null), else the text. */
function typed(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const camel = (key: string) =>
  key.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

/** `boxy settings` and `boxy settings set <key> <value>`, through the host's settings calls. */
export async function settings(
  client: HostClient,
  options: CliOptions,
  write: Write,
): Promise<number> {
  const [action, key, ...values] = options.args;
  let current = await client.invoke('getSettings');

  if (action === 'set') {
    const raw = values.join(' ');
    if (!key || !raw) throw new Error('Usage: boxy settings set <key> <value>');
    const model = current.models.find(m => m.id === current.defaultModelId);

    switch (key) {
      case 'model':
        current = await client.invoke(
          'selectModel',
          findModel(current, raw).id,
        );

        break;
      case 'effort':
      case 'context-limit':
      case 'contextLimit':
        if (!model) throw new Error('There is no model selected.');
        current = await client.invoke(
          'updateModel',
          model.id,
          key === 'effort'
            ? {effort: raw}
            : {contextLimit: raw === 'none' ? null : Number(raw)},
        );

        break;
      case 'telemetry':
        current = await client.invoke('updateSettings', {
          telemetryEnabled: typed(raw),
        } as SettingsUpdate);

        break;
      default:
        current = await client.invoke('updateSettings', {
          [camel(key)]: typed(raw),
        } as SettingsUpdate);
    }
  } else if (action) throw new Error(`Unknown settings command: ${action}.`);

  if (options.output !== 'text') {
    json(write, current);

    return 0;
  }

  const model = current.models.find(m => m.id === current.defaultModelId);
  const nameCounts = new Map<string, number>();

  for (const m of current.models) {
    nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
  }

  const formatModel = (m: ModelSummary) =>
    (nameCounts.get(m.name) ?? 0) > 1 ? `${m.name} (${m.id})` : m.name;

  const subs = current.credentials.filter(
    c =>
      c.authKind === 'claude-subscription' ||
      c.authKind === 'chatgpt-subscription',
  );

  const lines = [
    `model           ${model ? `${model.name} (${model.id})` : 'none'}`,
    `effort          ${model?.effort ?? '-'}`,
    `context-limit   ${model?.contextLimit ?? model?.contextWindow ?? '-'}`,
    `policy          ${current.policy}`,
    `network         ${current.network}`,
    `maxSteps        ${current.maxSteps}`,
    `memoryAskFirst  ${current.memoryAskFirst}`,
    `telemetryEnabled ${current.telemetryEnabled}`,
    `models          ${current.models.map(formatModel).join(', ') || 'none'}`,
  ];

  if (subs.length > 0) {
    const formatted = subs.map(c => {
      const label = c.authKind === 'claude-subscription' ? 'claude' : 'chatgpt';

      const detail = [c.accountEmail, c.accountPlan].filter(Boolean).join(' ');
      const state = c.hasKey ? 'connected' : 'unavailable on this host';

      return `${label}${detail ? ` (${detail})` : ''} [${state}]`;
    });

    lines.push(`subscriptions   ${formatted.join(', ')}`);
  }

  write(lines.join('\n') + '\n');

  return 0;
}
