import {z} from 'zod';

/** Where a server is configured: in Werk's global settings, or in one repository's `.mcp.json`. */
export const McpScope = z.enum(['global', 'workspace']);
export type McpScope = z.infer<typeof McpScope>;

export const McpServerName = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,40}$/,
    'Server names use letters, digits, - and _ (at most 40).',
  );

const field = z.string().min(1).max(256);

/** Only web destinations are safe to open from a passive update. */
export function isFollowUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return false;

  try {
    const url = new URL(value);

    return !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Keep connection URLs and links into the instance on the same base path. */
export function n8nInstanceUrl(value: string): string {
  const base = value
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/mcp-server\/http$/, '');

  if (/^[a-z0-9-]+\.app\.n8n\.cloud(?:\/|$)/i.test(base))
    return 'https://' + base;
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;

  return local.test(base) ? 'http://' + base : base;
}

export function n8nMcpSettingsUrl(input: string): string | undefined {
  const base = n8nInstanceUrl(input);
  if (!isFollowUrl(base) || /[?#]/.test(base)) return undefined;

  return base + '/settings/mcp';
}

const webUrl = z
  .string()
  .max(2048)
  .refine(isFollowUrl, 'Expected a web URL without credentials.');

const equals = z.record(
  field,
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

export const McpSnapshot = z.strictObject({
  tool: field,
  arguments: z.record(z.string(), z.unknown()).optional(),
  onMissingDetail: z
    .boolean()
    .optional()
    .describe(
      'Also read on a push missing detail. Requires a matching event key. Set snapshot.key if the row field differs.',
    ),
  rows: field.describe('Array field of the structured result.'),
  where: equals
    .optional()
    .describe('Exact row fields to match, including the followed subject.'),
  key: field
    .optional()
    .describe('Row identity field if different from the event key.'),
  page: z
    .strictObject({next: field, before: field})
    .optional()
    .describe('Next cursor result field and corresponding request field.'),
});

/** A user-approved projection, never supplied by an occurrence. Only flat fields and literal equality. */
const noticeRule = z.strictObject({
  when: equals.optional().describe('Exact payload fields to match.'),
  label: field.describe('Plain text shown before the optional detail field.'),
  category: z
    .enum(['attention', 'outcome'])
    .optional()
    .describe(
      'How to group this notice on the follow card. Omit for general updates.',
    ),
  detail: field.optional().describe('One scalar field to show.'),
  link: z
    .strictObject({field, label: field})
    .optional()
    .describe(
      'A web URL field and short action label, e.g. Review PR. Separate from the text detail.',
    ),
  key: field
    .optional()
    .describe(
      'Stable identity field shared with snapshot rows, or $timestamp for the occurrence timestamp.',
    ),
  snapshot: McpSnapshot.optional(),
  response: z
    .strictObject({
      tool: field,
      text: field,
      effect: field
        .optional()
        .describe(
          'Known side effects of sending a reply, in one short sentence.',
        ),
    })
    .optional()
    .describe(
      'An existing tool taking the shared key and this text field. Requires a fresh snapshot lookup by key and explicit approval every time.',
    ),
});

/** Omit notices for plain push delivery. Rules select important updates and optional current-state reads. */
export const McpFollow = z.object({
  name: McpServerName,
  event: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
  subject: field
    .optional()
    .describe(
      'Short plain-language name of the exact item being followed, including its identifier.',
    ),
  subjectUrl: webUrl
    .optional()
    .describe('Known web URL of the followed item, shown on every update.'),
  notices: z.array(noticeRule).min(1).max(24).optional(),
});
export type McpFollow = z.infer<typeof McpFollow>;

/** Presentation only. No remote fields beyond the approved projection. */
export const McpUpdateCard = z.object({
  server: McpServerName,
  subject: z.string(),
  subjectUrl: webUrl.optional(),
  label: field,
  category: noticeRule.shape.category,
  detail: z.string().optional(),
  link: z.object({label: field, url: webUrl}).optional(),
});
export type McpUpdateCard = z.infer<typeof McpUpdateCard>;

/** Older follows and raw subscriptions need no presentation metadata. */
export function followSubject(f: McpFollow): string {
  if (f.subject?.trim()) return f.subject.trim();
  const name = f.event.replace(/[._-]+/g, ' ');
  const values = Object.values(f.arguments).filter(
    value => typeof value === 'string' || typeof value === 'number',
  );

  return [name.charAt(0).toUpperCase() + name.slice(1), ...values].join(' ');
}

const vars = z.record(z.string(), z.string());

/**
 * One entry of `mcpServers`, in the format other MCP clients use. A server is started with `command`
 * or reached at `url`. Values may contain `${NAME}`, filled from saved secrets or the environment.
 */
export const McpServerConfig = z
  .looseObject({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: vars.optional(),
    url: z.string().min(1).optional(),
    headers: vars.optional(),
    disabled: z.boolean().optional(),
  })
  .refine(
    c => !(c.command && c.url),
    'A server has either a command or a url, not both.',
  )
  .refine(c => c.command || c.url, 'A server needs a command or a url.');
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/** The contents of an `mcp.json` file. Unknown top-level keys are kept when n8n Werk rewrites it. */
export const McpConfigFile = z.looseObject({
  mcpServers: z.record(z.string(), z.unknown()).default({}),
});

/**
 * `idle`: starts with the next message. `untrusted`: a repository server waiting for the user to approve its exact config file.
 * `needs-auth`: the server wants the user to sign in; `authorizing`: waiting for them to finish in the browser.
 * `starting`, `connected` and `error` describe the running connection.
 */
export const McpServerState = z.enum([
  'untrusted',
  'disabled',
  'idle',
  'starting',
  'connected',
  'needs-auth',
  'authorizing',
  'error',
]);
export type McpServerState = z.infer<typeof McpServerState>;

/**
 * A service whose servers sign in with an n8n preset OAuth client (preferring a locally imported n8n sign-in file
 * when present, and falling back to n8n's OAuth broker when enabled) rather than registering Boxy dynamically.
 */
export const McpSignInClient = z.enum([
  'google',
  'slack',
  'github',
  'hubspot',
  'asana',
]);
export type McpSignInClient = z.infer<typeof McpSignInClient>;

/** Summary of a locally configured OAuth client (`client_secret` never leaves the host). */
export const McpLocalClientInfo = z.object({
  client: McpSignInClient,
  clientId: z.string().min(1),
  hasSecret: z.boolean(),
});
export type McpLocalClientInfo = z.infer<typeof McpLocalClientInfo>;

export const McpServerStatus = z.object({
  scope: McpScope,
  /** The global or repository file that defines this server. */
  file: z.string(),
  name: McpServerName,
  /** The config as written, before `${NAME}` values are filled in. */
  config: McpServerConfig,
  state: McpServerState,
  /** The saved n8n base URL for Edit, never a resolved arbitrary template or token. */
  n8nInstanceUrl: z.string().optional(),
  /** The logo of the site behind a URL server, as a data URL, once the host has found it. */
  icon: z.string().optional(),
  /** Signed in to the server with OAuth; the tokens stay on the host. */
  signedIn: z.boolean(),
  /** Opaque event binding; changes on a new grant, not on a token refresh. */
  eventAccount: z.string().optional(),
  /** While `authorizing`: the page to finish signing in, for clients that open it themselves. */
  authorizationUrl: z.string().optional(),
  error: z.string().optional(),
  /** `${NAME}` values the config needs that no saved secret or environment variable provides. */
  missingSecrets: z.array(z.string()).optional(),
  /** Signs in with this preset client; see `McpView.clients` for whether a local sign-in file or OAuth broker provides it. */
  client: McpSignInClient.optional(),
  tools: z.array(
    z.object({name: z.string(), description: z.string().optional()}),
  ),
});
export type McpServerStatus = z.infer<typeof McpServerStatus>;

/** One server entry inside an untrusted repository config file, shown on the review screen. */
export const McpUntrustedServer = z.object({
  name: McpServerName,
  config: McpServerConfig,
  /** Another global or earlier repository entry currently takes this name; it would become active if that entry is removed. */
  shadowed: z.boolean().optional(),
});
export type McpUntrustedServer = z.infer<typeof McpUntrustedServer>;

/** Everything a client shows about MCP globally, or for one project checkout. */
export const McpUntrustedFile = z.object({
  file: z.string(),
  /** SHA256 of the exact file contents the user reviewed. */
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  /** Every valid server entry in this file, including ones currently shadowed by another config. */
  servers: z.array(McpUntrustedServer).optional(),
});
export type McpUntrustedFile = z.infer<typeof McpUntrustedFile>;

export const McpView = z.object({
  /** Null for the global settings view. */
  workspaceId: z.string().nullable(),
  /** The first repository config path, or null for the global view. */
  workspaceFile: z.string().nullable(),
  /** Repository files that need approval before their servers can start. */
  untrustedFiles: z.array(McpUntrustedFile),
  servers: z.array(McpServerStatus),
  /** Names of saved secrets; their values never leave the host. */
  secrets: z.array(z.string()),
  /** Config files that couldn't be read, with the reason. */
  problems: z.array(z.object({file: z.string(), error: z.string()})),
  globalFile: z.string(),
  /** Whether secrets can be saved on this host; otherwise they come from environment variables. */
  canSaveSecrets: z.boolean(),
  /** Preset OAuth clients ready for sign-in (locally imported clients take precedence over the OAuth broker fallback). */
  clients: z.array(McpSignInClient).default([]),
  /** Whether this host supports configuring local own-client OAuth credentials (desktop only; false on cloud-only hosts). */
  canConfigureLocalClients: z.boolean().default(true),
  /** Preset OAuth clients configured locally with the user's own `client_id` / `client_secret`. */
  localClients: z.array(McpLocalClientInfo).default([]),
  /** Custom HTTPS OAuth Client ID Metadata Document URL, or null when using dynamic client registration. */
  clientMetadataUrl: z.string().nullable().default(null),
  /** Where `clientMetadataUrl` comes from: a saved local override, environment variable, custom broker, or none (dynamic registration). */
  clientMetadataSource: z
    .enum(['saved', 'env', 'broker', 'none'])
    .default('none'),
});
export type McpView = z.infer<typeof McpView>;

export const McpSecretName = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,99}$/,
    'Secret names look like environment variables.',
  );

const checkout = {
  /** The project whose view or connection this request targets; absent for global settings. */
  workspaceId: z.string().optional(),
  /** Its worktree, or absent for the main checkout. */
  worktreeId: z.string().optional(),
};

const target = {...checkout, name: McpServerName};

/** Unsaved folders selected in the workspace form. Repository servers can be reviewed, but not launched yet. */
const draft = {
  workspaceDirs: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .refine(
          p =>
            p.startsWith('/') ||
            /^[A-Za-z]:[\\/]/.test(p) ||
            p.startsWith('\\\\'),
          'A project folder needs an absolute path.',
        ),
    )
    .max(100)
    .optional(),
};

/** Requests any client (desktop, mobile) sends to the host that runs the agent. */
export const McpRequest = z.discriminatedUnion('type', [
  z.object({type: z.literal('mcp.list'), ...checkout, ...draft}),
  /** Adds the server, or replaces it if one with this name exists. */
  z.object({type: z.literal('mcp.save'), ...target, config: McpServerConfig}),
  z.object({type: z.literal('mcp.remove'), ...target}),
  /** Turns a server off (or back on). */
  z.object({
    type: z.literal('mcp.setDisabled'),
    ...target,
    disabled: z.boolean(),
  }),
  /** Reconnects a server, e.g. after fixing its config or to retry an error. */
  z.object({type: z.literal('mcp.restart'), ...target}),
  /** Starts signing in to a server that uses OAuth; the host opens (or hands out) the sign-in page. */
  z.object({type: z.literal('mcp.signIn'), ...target}),
  /** Stops a sign-in waiting for the browser, returning the server to needing one. */
  z.object({type: z.literal('mcp.cancelSignIn'), ...target}),
  z.object({type: z.literal('mcp.signOut'), ...target}),
  /** Approves the exact repository config files shown on the card. The host rejects stale hashes. */
  z.object({
    type: z.literal('mcp.trust'),
    workspaceId: z.string(),
    worktreeId: z.string().optional(),
    ...draft,
    files: z.array(McpUntrustedFile).min(1).max(50),
  }),
  /** Saves a secret for `${NAME}` values, or deletes it when `value` is null. */
  z.object({
    type: z.literal('mcp.setSecret'),
    ...checkout,
    name: McpSecretName,
    value: z.string().max(10_000).nullable(),
  }),
  /** Imports a local OAuth clients JSON file (Google, Slack, GitHub, HubSpot, Asana). */
  z.object({
    type: z.literal('mcp.importClients'),
    ...checkout,
    file: z.string().max(100_000),
  }),
  /** Saves or removes a local OAuth client (`client_id` / optional `client_secret`) for one preset service. */
  z.object({
    type: z.literal('mcp.setClient'),
    ...checkout,
    client: McpSignInClient,
    clientId: z.string().trim().min(1).max(500).nullable(),
    /** Omit to keep an existing secret when updating the same client_id; pass empty string to clear. */
    clientSecret: z.string().trim().max(500).optional(),
  }),
  /** Sets or clears a custom HTTPS OAuth Client ID Metadata Document URL (independent of n8n-loop-*.run.app). */
  z.object({
    type: z.literal('mcp.setClientMetadataUrl'),
    ...checkout,
    url: z.string().trim().max(2048).nullable(),
  }),
]);
export type McpRequest = z.infer<typeof McpRequest>;
export type McpTrustRequest = Extract<McpRequest, {type: 'mcp.trust'}>;

/** Thread follows are approved through the app tool, never sent to the global MCP settings API. */
export const McpProposalRequest = z.discriminatedUnion('type', [
  ...McpRequest.options,
  McpFollow.extend({
    type: z.literal('mcp.follow'),
    /** Account fingerprint at proposal time, not at approval time. */
    account: z.string(),
  }),
  McpFollow.extend({type: z.literal('mcp.unfollow')}),
]);
export type McpProposalRequest = z.infer<typeof McpProposalRequest>;

/** A request about one configured server. */
export type McpServerRequest = Exclude<
  McpRequest,
  {
    type:
      | 'mcp.list'
      | 'mcp.trust'
      | 'mcp.setSecret'
      | 'mcp.importClients'
      | 'mcp.setClient'
      | 'mcp.setClientMetadataUrl';
  }
>;

export function isMcpServerRequest(
  r: McpProposalRequest,
): r is McpServerRequest {
  return (
    r.type !== 'mcp.follow' &&
    r.type !== 'mcp.unfollow' &&
    r.type !== 'mcp.list' &&
    r.type !== 'mcp.trust' &&
    r.type !== 'mcp.setSecret' &&
    r.type !== 'mcp.importClients' &&
    r.type !== 'mcp.setClient' &&
    r.type !== 'mcp.setClientMetadataUrl'
  );
}

/** A `${NAME}` value a catalog entry's config needs, and where the user gets it. */
export const McpCatalogSecret = z.object({
  name: McpSecretName,
  /** What it is, in plain words, e.g. "GitHub personal access token". */
  label: z.string().min(1).max(200),
  /** Example value shown when the field is empty, e.g. "https://you.app.n8n.cloud". */
  placeholder: z.string().min(1).max(200).optional(),
  /** Input kind: defaults to a masked secret; 'url' renders a visible URL input. */
  kind: z.enum(['secret', 'url']).optional(),
  /** The page where the user creates or finds it. */
  help: z.url().optional(),
});
export type McpCatalogSecret = z.infer<typeof McpCatalogSecret>;

/**
 * `oauth`: sign in after supplying any instance URL. `secret`: needs the values in `secrets`.
 * `none`: works as it is.
 */
export const McpCatalogAuth = z.enum(['oauth', 'secret', 'none']);
export type McpCatalogAuth = z.infer<typeof McpCatalogAuth>;

/** What the catalog says about an entry, without its config; enough for a proposal card to explain it. */
export const McpCatalogInfo = z.object({
  id: z.string().min(1).max(200),
  /** The service's name for people, e.g. "GitHub". */
  name: z.string().min(1).max(100),
  /** One line. */
  description: z.string().max(300),
  /** The vendor's docs for the server. */
  homepage: z.url().optional(),
  /** `curated`: checked by n8n Werk against the vendor's docs. `registry`: as published to the MCP registry, unverified. */
  source: z.enum(['curated', 'registry']),
  auth: McpCatalogAuth,
  secrets: z.array(McpCatalogSecret),
  /** Signs in with this preset OAuth client (local sign-in file or OAuth broker) instead of registering Boxy with the server. */
  client: McpSignInClient.optional(),
});
export type McpCatalogInfo = z.infer<typeof McpCatalogInfo>;

/** A known MCP server with the config to add it, `${NAME}` placeholders for its secrets. */
export const McpCatalogEntry = McpCatalogInfo.extend({
  /** The name it's saved under unless the user picks another. */
  server: McpServerName,
  config: McpServerConfig,
  /** Optional manual alternative to the default OAuth flow. */
  tokenAuth: z
    .object({config: McpServerConfig, secrets: z.array(McpCatalogSecret)})
    .refine(
      e => mcpSecretRefs(e.config).join() === e.secrets.map(s => s.name).join(),
    )
    .optional(),
  /** The vendor's logo as a data URL, once the host has found it. */
  icon: z.string().optional(),
}).refine(
  e => mcpSecretRefs(e.config).join() === e.secrets.map(s => s.name).join(),
  'A catalog entry describes exactly the secrets its config refers to.',
);
export type McpCatalogEntry = z.infer<typeof McpCatalogEntry>;

/**
 * Looks up catalog entries: matches for `query`, the entry with `id`, or the curated list with neither.
 * `url` asks for the logo of a server added by hand, returned as `icon`.
 */
export const McpCatalogQuery = z.object({
  /** Optional OAuth setup check for a user-entered loopback instance. */
  discoverN8n: z.string().max(2000).optional(),
  query: z.string().max(200).optional(),
  id: z.string().max(200).optional(),
  url: z.string().max(2000).optional(),
});
export type McpCatalogQuery = z.infer<typeof McpCatalogQuery>;

/**
 * Catalog entries, best match first. `registry` says whether the MCP registry was searched too:
 * `searching` means more results may follow (the host signals a change, as for the view).
 */
export const McpCatalog = z.object({
  /** Suggested HTTPS base URL. The user must confirm it before use. */
  detectedN8nUrl: z.string().optional(),
  entries: z.array(McpCatalogEntry),
  registry: z.enum(['off', 'searching', 'done', 'unavailable']),
  /** The logo for the queried `url`, once the host has found it. */
  icon: z.string().optional(),
});
export type McpCatalog = z.infer<typeof McpCatalog>;

/** The parts of an entry a proposal carries. */
export function mcpCatalogInfo(e: McpCatalogInfo): McpCatalogInfo {
  const {id, name, description, homepage, source, auth, secrets, client} = e;

  return {
    id,
    name,
    description,
    ...(homepage ? {homepage} : {}),
    source,
    auth,
    secrets,
    ...(client ? {client} : {}),
  };
}

/** The `${NAME}` values a config refers to, in order of first use. */
export function mcpSecretRefs(config: McpServerConfig): string[] {
  const values = [
    config.command,
    ...(config.args ?? []),
    config.url,
    ...Object.values(config.env ?? {}),
    ...Object.values(config.headers ?? {}),
  ];

  const names = values.flatMap(v =>
    v ? [...v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1]!) : [],
  );

  return [...new Set(names)];
}

/**
 * The tools through which the agent reaches deferred tools (every MCP server's, and some of n8n Werk's own): one looks
 * tools up (descriptions and input schemas), the other calls one. Deferred tools aren't offered to the model one by
 * one, so they cost a line of the tool catalog rather than their full schemas, and the tool list never changes.
 */
export const FIND_TOOLS = 'find_tools';
export const CALL_TOOL = 'call_tool';

/**
 * The display name for an MCP tool: `mcp__<server>__<tool>`, within providers' 64-character limit. A `call_tool` on
 * an MCP server shows in transcripts under this name, so clients draw it as a call to that server's tool.
 */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64);
}

/** The server and tool behind an `mcp__<server>__<tool>` name, for display. */
export function parseMcpToolName(
  name: string,
): {server: string; tool: string} | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);

  return match ? {server: match[1]!, tool: match[2]!} : undefined;
}
