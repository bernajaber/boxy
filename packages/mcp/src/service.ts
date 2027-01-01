import os from 'node:os';

import {
  auth,
  discoverOAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/client';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/client/validators/ajv';
import type {
  RemoteSkillSource,
  ToolNamespace,
  ToolProvider,
} from '@n8n-werk/core';
import type {
  McpCatalog,
  McpCatalogEntry,
  McpCatalogQuery,
  McpRequest,
  McpScope,
  McpServerStatus,
  McpSignInClient,
  McpTrustRequest,
  McpView,
} from '@n8n-werk/protocol';
import {
  APP_TOOLS,
  mcpSecretRefs,
  McpServerConfig,
  mcpToolName,
  n8nInstanceUrl,
} from '@n8n-werk/protocol';
import type {
  BotAppEvent,
  McpTriggerWhen,
} from '@n8n-werk/protocol/host-api/triggers';

import {
  CURATED,
  N8N_MCP_URL,
  curatedIcon,
  curatedName,
  type McpCatalogOptions,
  McpCatalogSource,
} from './catalog.ts';
import {
  availableClients,
  clientAuthKey,
  hasLocalClient,
  importSignInFile,
  listLocalClients,
  localClientAuthKey,
  migrateLegacyLocalClients,
  oauthBrokerUrl,
  oauthClientMetadataUrlWithSource,
  parseSignInFile,
  presetClient,
  savedClientMetadataUrl,
  setLocalClient,
  setSavedClientMetadataUrl,
  signInClientFor,
} from './clients.ts';
import {FileMcpConfig, type McpConfigStore} from './config-store.ts';
import {
  expandConfig,
  mergeServers,
  globalMcpFile,
  hash,
  type McpFile,
  workspaceMcpFiles,
  readMcpFile,
  type ResolvedServer,
} from './config.ts';
import {IconFinder, isPublicHttpsUrl} from './icons.ts';
import {
  type BeforeCall,
  callToolRaw,
  type Connection,
  connectionTools,
  isReadableTool,
  type Launch,
  McpManager,
  type RawToolResult,
  runWithConnectionClient,
} from './manager.ts';
import {
  abortableFetch,
  type AuthStore,
  authKey,
  clearRefreshCache,
  FileAuthStore,
  grantId,
  isLegacyAmbiguousRecord,
  isSignedIn,
  markNeedsSignIn,
  needsSignIn,
  type OAuthCallback,
  type OAuthCallbackReservation,
  OAuthCallbackServer,
  OAuthProvider,
  revokeGithubSignIn,
  revokeGoogleSignIn,
  savedTokens,
  savedRedirect,
  singleFlightRefreshFetch,
  tokenProxyFetch,
} from './oauth.ts';
import {noSecrets, type SecretStore} from './secrets.ts';
import {McpSkillSource} from './skills.ts';
import {FileTrustStore, type TrustStore} from './trust.ts';

export type {
  McpServerStatus,
  McpTrustRequest,
  McpUntrustedFile,
  McpView,
} from '@n8n-werk/protocol';

/** A project: its id, optional worktree, and the folders that may hold `.mcp.json`. */
export interface McpWorkspace {
  id: string;
  dirs: readonly string[];
  worktreeId?: string;
  /** Unsaved workspace folders: config may be reviewed and trusted, but servers never launch. */
  preview?: boolean;
}

export interface McpServiceOptions {
  globalFile?: string;
  /** Where the servers' configs are kept; the global file when absent. */
  config?: McpConfigStore;
  trust?: TrustStore;
  secrets?: SecretStore;
  /** Start servers as soon as they're configured, so clients can show their status. Otherwise they start with a session. */
  autoStart?: boolean;
  /** Desktop hosts with durable thread follows only. */
  events?: boolean;
  /** A server's state changed; clients should fetch their view again. */
  onChange?: () => void;
  /** Where OAuth registrations and tokens are kept (may sync to cloud accounts on desktop). */
  auth?: AuthStore;
  /** Local-only store for own-client OAuth credentials, custom clientMetadataUrl, and own-client grants; never synced to cloud. */
  localAuth?: AuthStore;
  /** Where OAuth sign-in callbacks return; a local loopback server on 127.0.0.1 when absent. */
  oauthCallback?: OAuthCallback;
  /** Server-side OAuth token-exchange broker URL; defaults to Boxy's cloud broker, or `null` to disable. */
  oauthBrokerUrl?: string | null;
  /** Optional HTTPS OAuth Client ID Metadata Document URL; defaults to null (dynamic client registration, independent of n8n-loop-*.run.app). */
  oauthClientMetadataUrl?: string | null;
  /**
   * Whether to allow local stdio (`command`) MCP servers and fall back to `process.env` for `${NAME}` secrets.
   * Defaults to true; cloud-only hosts set this to false so accounts cannot spawn server commands or read server env.
   */
  allowLocal?: boolean;
  /** Look up the logo of each URL server's site, for clients that show them. */
  findIcons?: boolean;
  /** Opens a sign-in page in the user's browser. Without it, clients open `authorizationUrl` themselves. */
  openUrl?: (url: string) => void;
  /** Searched for servers the curated catalog doesn't know; without it the catalog is only the curated list. */
  registry?: McpCatalogOptions['registry'];
  /**
   * How long a session waits for servers to connect before it goes on without them. Servers still connecting stay in
   * the catalog and are waited for when the model first uses one.
   */
  connectBudgetMs?: number;
}

const CONNECT_BUDGET_MS = 1_500;

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const SUMMARY_CHARS = 120;

/**
 * What a server is, in a line for the tool catalog: its own description, else the first sentence of its instructions,
 * so the model can tell what a namespace is for without looking it up.
 */
function mcpSummary(conn: Connection): string {
  const instructions = conn.instructions
    ?.replace(/^#+.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  const text =
    conn.description?.replace(/\s+/g, ' ').trim() ||
    (/^(.+?[.!?])(\s|$)/.exec(instructions ?? '')?.[1] ?? instructions);

  if (!text) return 'MCP server';
  const short =
    text.length > SUMMARY_CHARS
      ? `${text.slice(0, SUMMARY_CHARS).trimEnd()}…`
      : text.replace(/\.$/, '');

  return `MCP server: ${short}`;
}

interface SignIn {
  url?: string;
  pending: boolean;
  error?: string;
  abort?: AbortController;
  client?: McpSignInClient;
}

const EMPTY_AUTH_STORE: AuthStore = {
  get: () => undefined,
  set: () => {},
};

/** A server and how it would launch; without a launch, `blocked` says why it can't start. */
type Plan = {server: ResolvedServer; key: string} & (
  | {launch: Launch; launchHash: string; blocked?: undefined}
  | {
      launch?: undefined;
      blocked:
        | 'disabled'
        | 'untrusted'
        | {error: string; missingSecrets?: string[]};
    }
);

/**
 * MCP for a host that runs agents: edits global config and reads trusted repository config,
 * decides which servers may start, keeps their connections, and hands their tools to sessions. Every
 * client (desktop, mobile) goes through `handle` and `view`, whatever the transport.
 */
export class McpService {
  readonly globalFile: string;
  private readonly config: McpConfigStore;
  private readonly trust: TrustStore;
  private readonly secrets: SecretStore;
  private readonly manager: McpManager;
  private readonly autoStart: boolean;
  private readonly auth: AuthStore;
  private readonly localAuth: AuthStore;
  private readonly openUrl?: (url: string) => void;
  private readonly onChange: () => void;
  private readonly callback: OAuthCallback;
  private readonly ownsCallback: boolean;
  private readonly brokerUrl: string | null;
  private readonly configuredClientMetadataUrl: string | null | undefined;
  private readonly allowLocal: boolean;
  private readonly icons?: IconFinder;
  private readonly catalogSource: McpCatalogSource;
  /** Sign-ins in progress or that failed, by connection key. */
  private readonly signIns = new Map<string, SignIn>();
  /** Monotonic generation per preset OAuth provider so stale OAuth attempts/refreshes cannot write back old grants. */
  private readonly providerEpoch = new Map<McpSignInClient, number>();
  /** Connection keys configured with an explicit Authorization header (never closed on preset OAuth client changes). */
  private readonly explicitAuthKeys = new Set<string>();
  /** Non-preview workspace checkouts that have been opened, so global removal preserves their secrets. */
  private readonly openWorkspaces = new Map<string, McpWorkspace>();
  private readonly connectBudgetMs: number;
  private readonly startupProblems: {file: string; error: string}[] = [];

  constructor(opts: McpServiceOptions = {}) {
    this.connectBudgetMs = opts.connectBudgetMs ?? CONNECT_BUDGET_MS;
    this.config =
      opts.config ?? new FileMcpConfig(opts.globalFile ?? globalMcpFile());

    this.globalFile = this.config.location;
    this.trust = opts.trust ?? new FileTrustStore();
    this.secrets = opts.secrets ?? noSecrets;
    this.autoStart = opts.autoStart ?? false;
    this.auth = opts.auth ?? new FileAuthStore();
    this.localAuth = opts.localAuth ?? this.auth;
    this.openUrl = opts.openUrl;
    this.onChange = opts.onChange ?? (() => {});
    this.ownsCallback = !opts.oauthCallback;
    this.callback = opts.oauthCallback ?? new OAuthCallbackServer();
    this.brokerUrl =
      opts.oauthBrokerUrl === undefined
        ? (oauthBrokerUrl() ?? null)
        : opts.oauthBrokerUrl;

    this.configuredClientMetadataUrl = opts.oauthClientMetadataUrl;

    this.allowLocal = opts.allowLocal ?? true;

    if (this.allowLocal && this.localAuth !== this.auth) {
      try {
        migrateLegacyLocalClients(this.auth, this.localAuth);
      } catch (err) {
        this.startupProblems.push({
          file: 'local-mcp-auth.json',
          error: `Could not migrate legacy OAuth clients: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    this.manager = new McpManager(this.onChange, opts.events);
    this.icons = opts.findIcons ? new IconFinder(this.onChange) : undefined;
    this.catalogSource = new McpCatalogSource({
      registry: opts.registry,
      icons: this.icons,
      onChange: this.onChange,
    });
  }

  /** Read only local metadata. Never follow redirects or contact the suggested host. */
  async discoverN8n(input: string): Promise<string | undefined> {
    if (!this.allowLocal) return;
    const local = cleanHttpUrl(n8nInstanceUrl(input));
    if (!local || !['localhost', '127.0.0.1', '[::1]'].includes(local.hostname))
      return;
    const suffix = '/mcp-server/http';
    const signal = AbortSignal.timeout(3000);

    try {
      const metadata = await discoverOAuthProtectedResourceMetadata(
        n8nInstanceUrl(input) + suffix,
        {},
        (url, init) =>
          fetch(url, {...init, redirect: 'error', credentials: 'omit', signal}),
      );

      const resource = cleanHttpUrl(metadata.resource);
      if (
        !resource ||
        resource.protocol !== 'https:' ||
        !resource.pathname.endsWith(suffix) ||
        resource.origin === local.origin
      )
        return;

      return resource.href.slice(0, -suffix.length);
    } catch {
      // Discovery is optional. Let normal OAuth handle an unavailable metadata endpoint.
      return;
    }
  }

  /** Known servers to add: matches for a query or one entry by id, without waiting for the registry. */
  catalog(query: McpCatalogQuery = {}): McpCatalog {
    return this.filterCatalog(this.catalogSource.list(query));
  }

  /** Catalog matches for `query`, waiting up to `timeoutMs` for the registry's. */
  async searchCatalog(query: string, timeoutMs = 8_000): Promise<McpCatalog> {
    return this.filterCatalog(
      await this.catalogSource.search(query, timeoutMs),
    );
  }

  /** A curated entry, or a registry entry an earlier search found. */
  catalogEntry(id: string): McpCatalogEntry | undefined {
    const entry = this.catalogSource.entry(id);
    if (entry && !this.allowLocal && !entry.config.url) return undefined;

    return entry;
  }

  private filterCatalog(catalog: McpCatalog): McpCatalog {
    if (this.allowLocal) return catalog;

    return {
      ...catalog,
      entries: catalog.entries.filter(e => Boolean(e.config.url)),
    };
  }

  private resolveSecret(name: string): string | undefined {
    return (
      this.secrets.get(name) ??
      (this.allowLocal ? process.env[name] : undefined)
    );
  }

  view(workspace: McpWorkspace | null = null): McpView {
    this.rememberWorkspace(workspace);
    const files = this.files(workspace);
    const merged = mergeServers(files.global, files.workspace);
    const activeOwner = new Map(merged.map(s => [s.name, s]));
    const servers = this.plan(workspace, files).map(p => this.status(p));

    return {
      workspaceId: workspace?.id ?? null,
      workspaceFile: workspace
        ? (workspaceMcpFiles(workspace.dirs)[0] ?? null)
        : null,
      untrustedFiles: this.untrusted(files).map(f => ({
        file: f.file,
        hash: f.hash,
        servers: Object.entries(f.servers).map(([name, config]) => {
          const owner = activeOwner.get(name);
          const shadowed =
            owner?.scope !== 'workspace' || owner.file !== f.file;

          return {name, config, ...(shadowed ? {shadowed: true} : {})};
        }),
      })),
      servers,
      secrets: this.secrets.names(),
      problems: [
        ...this.startupProblems,
        ...[files.global, ...files.workspace].flatMap(f =>
          f.error ? [{file: f.file, error: f.error}] : [],
        ),
      ],
      globalFile: this.globalFile,
      canSaveSecrets: Boolean(this.secrets.set),
      clients: availableClients(
        this.allowLocal ? this.localAuth : EMPTY_AUTH_STORE,
        this.brokerUrl,
      ),
      canConfigureLocalClients: this.allowLocal,
      localClients: this.allowLocal ? listLocalClients(this.localAuth) : [],
      ...this.effectiveClientMetadata(),
    };
  }

  private presetFor(client: McpSignInClient) {
    return presetClient(
      this.allowLocal ? this.localAuth : EMPTY_AUTH_STORE,
      client,
      this.brokerUrl,
    );
  }

  private authTargetFor(url: string): {
    store: AuthStore;
    key: string;
    client?: McpSignInClient;
    expectedClientId?: string | null;
    requireTaggedClient: boolean;
  } {
    const client = signInClientFor(url);
    const preset = client ? this.presetFor(client) : undefined;
    // `null` distinguishes a preset provider with no active client (e.g. broker off, no local client)
    // from a generic non-preset server (`undefined`).
    const expectedClientId = client
      ? (preset?.client.client_id ?? null)
      : undefined;

    if (client && this.allowLocal && hasLocalClient(this.localAuth, client)) {
      return {
        store: this.localAuth,
        key: localClientAuthKey(client),
        client,
        expectedClientId,
        requireTaggedClient: false,
      };
    }

    // Reject untagged grants when an un-migrated `client:<provider>` still sits in synced auth
    // (migrated desktop profiles have already neutralized ambiguous grants to `{legacyAmbiguous: true}`).
    const key = signInKey(url);
    const requireTaggedClient = Boolean(
      client && hasLocalClient(this.auth, client),
    );

    return {
      store: this.auth,
      key,
      client,
      expectedClientId,
      requireTaggedClient,
    };
  }

  private epochFor(client: McpSignInClient): number {
    return this.providerEpoch.get(client) ?? 0;
  }

  private staleCheckFor(
    client: McpSignInClient | undefined,
  ): (() => boolean) | undefined {
    if (!client) return undefined;
    const expected = this.epochFor(client);

    return () => this.epochFor(client) !== expected;
  }

  private async invalidateProviderAuth(
    clients: readonly McpSignInClient[],
  ): Promise<void> {
    const changed = new Set(clients);

    for (const client of changed) {
      this.providerEpoch.set(client, this.epochFor(client) + 1);
      clearRefreshCache(this.localAuth, localClientAuthKey(client));
      clearRefreshCache(this.localAuth, clientAuthKey(client));
      clearRefreshCache(this.auth, localClientAuthKey(client));
      clearRefreshCache(this.auth, clientAuthKey(client));
    }

    for (const [key, state] of this.signIns.entries()) {
      if (state.client && changed.has(state.client)) {
        this.signIns.delete(key);
        state.abort?.abort(new Error('OAuth client configuration changed.'));
      }
    }

    await Promise.all(
      this.manager.keys().flatMap(connectionKey => {
        if (this.explicitAuthKeys.has(connectionKey)) return [];
        const otherUrl = this.manager.get(connectionKey)?.url;
        const client = otherUrl ? signInClientFor(otherUrl) : undefined;

        return client && changed.has(client)
          ? [this.manager.close(connectionKey)]
          : [];
      }),
    );
  }

  private effectiveClientMetadata(): {
    clientMetadataUrl: string | null;
    clientMetadataSource: 'saved' | 'env' | 'broker' | 'none';
  } {
    const saved = this.allowLocal
      ? savedClientMetadataUrl(this.localAuth)
      : null;

    if (saved) return {clientMetadataUrl: saved, clientMetadataSource: 'saved'};

    if (this.configuredClientMetadataUrl !== undefined) {
      return {
        clientMetadataUrl: this.configuredClientMetadataUrl,
        clientMetadataSource: this.configuredClientMetadataUrl ? 'env' : 'none',
      };
    }

    const derived = oauthClientMetadataUrlWithSource(
      process.env,
      this.brokerUrl,
    );

    return {
      clientMetadataUrl: derived.url,
      clientMetadataSource: derived.source,
    };
  }

  private effectiveClientMetadataUrl(): string | null {
    return this.effectiveClientMetadata().clientMetadataUrl;
  }

  /** Names of all enabled MCP servers. */
  listServerNames(workspace: McpWorkspace | null = null): string[] {
    return this.view(workspace)
      .servers.filter(s => s.config.disabled !== true && s.state !== 'disabled')
      .map(s => s.name);
  }

  /** One server as `view` shows it, or undefined when there's none of that name. */
  server(
    name: string,
    workspace: McpWorkspace | null = null,
  ): McpServerStatus | undefined {
    return this.view(workspace).servers.find(s => s.name === name);
  }

  /** Tools on a connected server along with whether each is classified as read-only. */
  toolDetails(
    name: string,
    workspace: McpWorkspace | null = null,
  ): Array<{name: string; description?: string; readOnly: boolean}> {
    const plan = this.plan(workspace, this.files(workspace)).find(
      p => p.server.name === name,
    );

    if (!plan?.launch) return [];
    const conn = this.manager.get(plan.key);

    if (!conn || conn.hash !== plan.launchHash || conn.state !== 'connected') {
      return [];
    }

    return conn.tools.map(t => ({
      name: t.name,
      ...(t.description ? {description: t.description} : {}),
      readOnly: isReadableTool(conn, t),
    }));
  }

  /** Starts the server if it may run and waits up to `timeoutMs` for it to connect or fail, then returns its status. */
  async settle(
    name: string,
    timeoutMs: number,
    workspace: McpWorkspace | null = null,
  ): Promise<McpServerStatus | undefined> {
    await this.sync(workspace, true, false, [name]);
    const plan = this.plan(workspace, this.files(workspace)).find(
      p => p.server.name === name,
    );

    const conn = plan && this.manager.get(plan.key);
    if (conn)
      await Promise.race([
        conn.ready,
        new Promise(resolve => setTimeout(resolve, timeoutMs).unref()),
      ]);

    return this.server(name, workspace);
  }

  /** The `${NAME}` values of a config that no saved secret or environment variable provides. */
  missingSecrets(config: McpServerConfig): string[] {
    return expandConfig(config, n => this.resolveSecret(n)).missing;
  }

  /** Applies a client's request. Repository configs are read-only; edits always target the global store. */
  async handle(
    req: McpRequest | McpTrustRequest,
    workspace: McpWorkspace | null = null,
  ): Promise<void> {
    switch (req.type) {
      case 'mcp.list':
        return;

      case 'mcp.save': {
        if (!this.allowLocal && !req.config.url)
          throw new Error(
            'Local command MCP servers only run on the desktop app. Use a remote URL server instead.',
          );
        await this.config.update(servers => {
          servers[req.name] = req.config;
        });

        await this.manager.close(this.key('global', req.name));
        break;
      }

      case 'mcp.remove': {
        const forget = new Set<string>();
        let grant: string | undefined;

        const oauthKey = (config: McpServerConfig) => {
          if (!config.url || hasAuthHeader(config)) return;
          const {config: expanded} = expandConfig(config, n =>
            this.resolveSecret(n),
          );

          if (expanded.url && URL.canParse(expanded.url))
            return signInKey(expanded.url);
        };

        await this.config.update((servers, usedByHiddenServer) => {
          const removed = McpServerConfig.safeParse(servers[req.name]);
          delete servers[req.name];
          if (!removed.success) return;
          if (removed.data.url === N8N_MCP_URL) grant = oauthKey(removed.data);

          const saved = new Set(this.secrets.names());

          for (const name of mcpSecretRefs(removed.data)) {
            if (saved.has(name) && !usedByHiddenServer?.(name))
              forget.add(name);
          }

          // Count disabled servers too. If a config is unreadable, keep the values.
          for (const other of Object.values(servers)) {
            if (!forget.size && !grant) break;
            const parsed = McpServerConfig.safeParse(other);

            if (!parsed.success) {
              forget.clear();
              grant = undefined;
              break;
            }

            if (grant && oauthKey(parsed.data) === grant) grant = undefined;
            for (const name of mcpSecretRefs(parsed.data)) forget.delete(name);
          }
        });

        // Keep secrets and n8n OAuth grants that any open trusted repository file still references.
        if (forget.size > 0 || grant) {
          const checkouts = new Map(this.openWorkspaces);
          if (workspace && !workspace.preview)
            checkouts.set(this.checkoutKey(workspace), workspace);

          for (const checkout of checkouts.values()) {
            for (const file of workspaceMcpFiles(checkout.dirs).map(f =>
              readMcpFile(f),
            )) {
              if (!this.trust.isTrusted(file.file, file.hash)) continue;

              for (const server of Object.values(file.servers)) {
                if (grant && oauthKey(server) === grant) grant = undefined;
                for (const name of mcpSecretRefs(server)) forget.delete(name);
              }
            }
          }
        }

        const key = this.key('global', req.name);
        const pending = this.signIns.get(key);
        this.signIns.delete(key);
        pending?.abort?.abort(new Error('Sign-in cancelled.'));
        if (grant && !isLegacyAmbiguousRecord(this.auth, grant))
          this.auth.set(grant, null);
        for (const name of forget) this.secrets.set?.(name, null);

        break;
      }

      case 'mcp.setDisabled': {
        await this.config.update(servers => {
          const entry = servers[req.name];
          if (!entry || typeof entry !== 'object')
            throw new Error(`No server named "${req.name}".`);
          if (req.disabled) (entry as {disabled?: boolean}).disabled = true;
          else delete (entry as {disabled?: boolean}).disabled;
        });

        break;
      }

      case 'mcp.restart':
        await this.manager.close(this.planFor(req.name, workspace).key);
        break;
      case 'mcp.signIn':
        // Finishing takes the user minutes in the browser; progress shows up in the view.
        this.signIn(req.name, workspace).catch(() => {});

        return;

      case 'mcp.cancelSignIn':
        this.cancelSignIn(req.name, workspace);

        return;

      case 'mcp.signOut': {
        const plan = this.planFor(req.name, workspace);
        const url = plan.launch?.config.url;
        const target = url ? this.authTargetFor(url) : undefined;
        const tokens = target
          ? savedTokens(
              target.store,
              target.key,
              target.expectedClientId,
              target.requireTaggedClient,
            )
          : undefined;

        // Capture the revocation route with the grant before any await so concurrent local-client removal
        // can never route a local GitHub token to the shared broker.
        const githubProxy =
          url && tokens && signInClientFor(url) === 'github'
            ? this.presetFor('github')?.tokenProxy
            : undefined;

        if (url && target) {
          // Preserve a local-only `{legacyAmbiguous: true}` migration placeholder so a stale sign-out
          // before a verified broker sign-in never publishes a shared deletion tombstone.
          if (!isLegacyAmbiguousRecord(target.store, target.key)) {
            target.store.set(target.key, null);
          }

          await this.closeSharing(url);
        }

        await this.manager.close(plan.key);

        if (
          url &&
          tokens &&
          signInClientFor(url) === 'google' &&
          !(await revokeGoogleSignIn(tokens))
        ) {
          await this.sync(workspace, this.autoStart);
          throw new Error(
            "Signed out here, but Google access couldn't be revoked. Remove Boxy at https://myaccount.google.com/connections.",
          );
        }

        if (
          githubProxy &&
          tokens &&
          !(await revokeGithubSignIn(githubProxy, tokens))
        ) {
          await this.sync(workspace, this.autoStart);
          throw new Error(
            "Signed out here, but GitHub access couldn't be revoked. Remove Boxy at https://github.com/settings/apps/authorizations.",
          );
        }

        break;
      }

      case 'mcp.importClients': {
        if (!this.allowLocal)
          throw new Error(
            'Local OAuth client configuration is only available on desktop hosts.',
          );
        // Validate JSON before touching any store or retiring active connections.
        const parsed = parseSignInFile(req.file);
        const affected = Object.keys(parsed) as McpSignInClient[];

        try {
          importSignInFile(this.localAuth, req.file, this.auth, this.brokerUrl);
        } finally {
          await this.invalidateProviderAuth(affected);
        }

        break;
      }

      case 'mcp.setClient': {
        if (!this.allowLocal)
          throw new Error(
            'Local OAuth client configuration is only available on desktop hosts.',
          );

        try {
          setLocalClient(
            this.localAuth,
            req.client,
            req.clientId,
            req.clientSecret,
            this.auth,
            this.brokerUrl,
          );
        } finally {
          await this.invalidateProviderAuth([req.client]);
        }

        break;
      }

      case 'mcp.setClientMetadataUrl': {
        if (!this.allowLocal)
          throw new Error(
            'Local OAuth client configuration is only available on desktop hosts.',
          );
        setSavedClientMetadataUrl(this.localAuth, req.url);
        break;
      }

      case 'mcp.trust': {
        this.trustFiles(req, workspace);
        break;
      }

      case 'mcp.setSecret': {
        if (!this.secrets.set)
          throw new Error(
            'This host reads secrets from environment variables.',
          );
        this.secrets.set(req.name, req.value);
        break;
      }
    }

    await this.sync(workspace, this.autoStart);
  }

  /**
   * Starts the servers that may run, so they're connected by the time the first message needs them. Failed ones
   * aren't retried; a session retries them.
   */
  async start(): Promise<void> {
    await this.sync(null, true);
  }

  /**
   * Starts the enabled servers and returns the ones that connected, once each has connected or failed.
   * With `only`, just those servers (by name); the others aren't started.
   */
  async connections(
    only?: readonly string[],
    workspace: McpWorkspace | null = null,
  ): Promise<Connection[]> {
    const conns = await this.started(only, workspace);
    await Promise.all(conns.map(c => c.ready));

    return conns.filter(c => c.state === 'connected');
  }

  /** Pin a follow to this endpoint, expanded headers and OAuth grant, never to a server alias alone. */
  eventAccount(name: string): string | undefined {
    return this.accountFor(
      this.plan(null, this.files(null)).find(p => p.server.name === name),
    );
  }

  private accountFor(plan?: Plan): string | undefined {
    const url = plan?.launch?.config.url;
    if (!plan?.launch || !url) return;
    const target = this.authTargetFor(url);
    const grant = hasAuthHeader(plan.launch.config)
      ? undefined
      : grantId(
          target.store,
          target.key,
          target.expectedClientId,
          target.requireTaggedClient,
        );

    if (!grant && wantsSignIn(target.store, plan, target.key)) return;

    return hash([plan.launchHash, grant]);
  }

  /** Same account boundary for cached reads, including a local server's expanded launch configuration. */
  cacheAccount(name: string): string | undefined {
    const plan = this.plan(null, this.files(null)).find(
      p => p.server.name === name,
    );

    if (!plan?.launch) return;

    return plan.launch.config.url ? this.eventAccount(name) : plan.launchHash;
  }

  eventConnection(name: string): Connection | undefined {
    return this.manager.get(this.key('global', name));
  }

  /** List push only, pinned to the same connected account throughout discovery. */
  async pushEvents(name: string): Promise<BotAppEvent[]> {
    const account = this.eventAccount(name);
    const conn = this.eventConnection(name);
    const events = conn?.events;
    if (!account || conn?.state !== 'connected' || !events?.supported)
      return [];
    const result: BotAppEvent[] = [];
    const pages = new Set<string>();
    let cursor: string | undefined;

    do {
      const page = await events.list({cursor});
      if (
        this.eventConnection(name)?.events !== events ||
        this.eventAccount(name) !== account
      )
        return [];

      for (const e of page.events) {
        if (e.delivery.includes('push'))
          result.push({
            name,
            account,
            event: e.name,
            inputSchema: e.inputSchema,
            description: e.description,
          });
      }

      cursor = page.nextCursor;
      if (cursor && (pages.has(cursor) || pages.size >= 50))
        throw new Error('Invalid event list pagination.');
      if (cursor) pages.add(cursor);
    } while (cursor);

    return result;
  }

  async checkEvent(when: McpTriggerWhen): Promise<void> {
    const descriptor = (await this.pushEvents(when.name)).find(
      e => e.account === when.account && e.event === when.event,
    );

    if (!descriptor)
      throw new Error(
        'This account no longer offers that push event. Refresh app events.',
      );
    const validate = new AjvJsonSchemaValidator().getValidator(
      descriptor.inputSchema,
    );

    if (!validate(when.arguments).valid)
      throw new Error('Event arguments do not match the app’s input schema.');
  }

  /** Host-side raw tool call for background services (e.g. Tasks sync) and mods. */
  async callToolRaw(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    opts?: {readOnlyOnly?: boolean},
  ): Promise<RawToolResult> {
    const started = await this.started([serverName]);
    const conn = started[0];

    if (!conn) {
      return {
        ok: false,
        text: '',
        error: `The ${serverName} MCP server isn't configured or enabled.`,
      };
    }

    await conn.ready;

    return callToolRaw(conn, toolName, args, signal, opts);
  }

  /** Lists MCP resources exposed by a connected server. */
  async listResourcesRaw(
    serverName: string,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    resources: Array<{
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
    }>;
    error?: string;
  }> {
    const started = await this.started([serverName]);
    const conn = started[0];

    if (!conn) {
      return {
        ok: false,
        resources: [],
        error: `The ${serverName} MCP server isn't configured or enabled.`,
      };
    }

    await conn.ready;

    if (!conn.client) {
      return {
        ok: false,
        resources: [],
        error: conn.error ?? `The ${serverName} MCP server is not connected.`,
      };
    }

    try {
      const resources: Array<{
        uri: string;
        name: string;
        description?: string;
        mimeType?: string;
      }> = [];

      let cursor: string | undefined;

      for (let page = 0; page < 20; page++) {
        const res = await conn.client.listResources(
          cursor ? {cursor} : undefined,
          {signal},
        );

        for (const r of res.resources ?? []) {
          resources.push({
            uri: r.uri,
            name: r.name,
            ...(r.description ? {description: r.description} : {}),
            ...(r.mimeType ? {mimeType: r.mimeType} : {}),
          });
        }

        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }

      return {ok: true, resources};
    } catch (err) {
      return {
        ok: false,
        resources: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Reads a single MCP resource by URI from a connected server. */
  async readResourceRaw(
    serverName: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    error?: string;
  }> {
    const started = await this.started([serverName]);
    const conn = started[0];

    if (!conn) {
      return {
        ok: false,
        uri,
        error: `The ${serverName} MCP server isn't configured or enabled.`,
      };
    }

    await conn.ready;

    if (!conn.client) {
      return {
        ok: false,
        uri,
        error: conn.error ?? `The ${serverName} MCP server is not connected.`,
      };
    }

    try {
      const res = await conn.client.readResource({uri}, {signal});
      const first = res.contents?.[0];

      if (!first) {
        return {ok: true, uri, text: ''};
      }

      return {
        ok: true,
        uri: first.uri ?? uri,
        ...(first.mimeType ? {mimeType: first.mimeType} : {}),
        ...('text' in first && typeof first.text === 'string'
          ? {text: first.text}
          : {}),
        ...('blob' in first && typeof first.blob === 'string'
          ? {blob: first.blob}
          : {}),
      };
    } catch (err) {
      return {
        ok: false,
        uri,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Starts the enabled servers (with `only`, just those), retrying failed ones, and returns their connections. */
  private async started(
    only?: readonly string[],
    workspace: McpWorkspace | null = null,
  ): Promise<Connection[]> {
    const plans = await this.sync(workspace, true, true, only);

    return plans.flatMap(p => {
      if (!p.launch || (only && !only.includes(p.server.name))) return [];
      const conn = this.manager.get(p.key);

      return conn ? [conn] : [];
    });
  }

  /**
   * Each connected server as a namespace of the tool catalog, loaded only when the model looks its tools up, plus a
   * context section naming every server and its state, so the agent can say why one isn't working instead of
   * searching the workspace for config files. With `only`, just those servers (by name), as a bot picks them.
   *
   * Waits only briefly for servers to connect: one that's slow or hung mustn't hold up the message. Servers still
   * connecting are in the catalog anyway; looking up or calling their tools waits for them, and the session is told to
   * reload its tools once they connect, so the next message lists their tools.
   */
  async forSession(
    only?: readonly string[],
    waitMs = this.connectBudgetMs,
    beforeCall?: BeforeCall,
    workspace: McpWorkspace | null = null,
  ): Promise<ToolProvider> {
    const picked = (name: string) => !only || only.includes(name);
    const all = await this.started(only, workspace);

    const withinBudget = async (pending: (Promise<void> | undefined)[]) => {
      if (waitMs <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(pending),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);

      clearTimeout(timer);
    };

    await withinBudget(all.map(c => c.ready));

    const conns = all.filter(
      c => c.state === 'connected' || c.state === 'starting',
    );

    const pending = conns.filter(c => c.state === 'starting');
    const namespaceCache = new WeakMap<Connection, ToolNamespace>();

    const namespaceFor = (conn: Connection): ToolNamespace => {
      let ns = namespaceCache.get(conn);

      if (!ns) {
        let listed = conn.state === 'connected' ? conn.tools : undefined;
        let tools = connectionTools(conn, beforeCall);
        ns = {
          name: conn.server,
          get summary() {
            return conn.state === 'starting'
              ? 'MCP server, still connecting; its tools are listed once it connects'
              : mcpSummary(conn);
          },
          get instructions() {
            return conn.instructions;
          },
          get tools() {
            if (conn.state === 'connected' && listed !== conn.tools) {
              listed = conn.tools;
              tools = connectionTools(conn, beforeCall);
            }

            return tools;
          },
          ...(conn.state === 'starting' && {ready: () => conn.ready}),
          refresh: async targeted => conn.refreshTools?.(targeted),
          displayName: tool => mcpToolName(conn.server, tool),
        };

        namespaceCache.set(conn, ns);
      }

      return ns;
    };

    const deferred: ToolNamespace[] = conns.map(namespaceFor);

    const liveDeferred = (): ToolNamespace[] => {
      const out: ToolNamespace[] = [];

      for (const key of this.manager.keys()) {
        const conn = this.manager.get(key);

        if (
          conn &&
          this.visible(key, workspace) &&
          picked(conn.server) &&
          (conn.state === 'connected' || conn.state === 'starting')
        ) {
          out.push(namespaceFor(conn));
        }
      }

      return out;
    };

    // A server that connects later: the next message rebuilds the catalog with its tools. One that fails says so
    // when its tools are used, and is retried with the next session.
    const onChange: ToolProvider['onChange'] = pending.length
      ? changed => {
          let live = true;

          for (const conn of pending) {
            void conn.ready.then(() => {
              if (live && conn.state === 'connected') changed();
            });
          }

          return () => {
            live = false;
          };
        }
      : undefined;

    const lines = this.view(workspace).servers.flatMap(s => {
      if (!picked(s.name)) return [];

      switch (s.state) {
        case 'connected':
          return [`- ${s.name}: connected; its tools are in the tool catalog`];
        case 'disabled':
          return [];
        case 'untrusted':
          return [
            `- ${s.name}: not started; this repository's .mcp.json needs approval. Call ${APP_TOOLS.mcp} (in the werk namespace) with action "trust" to show the user an approval card.`,
          ];
        case 'error':
          return [
            `- ${s.name}: couldn't start (${s.error?.split('\n')[0]}). When the task needs ${s.name}, call ${APP_TOOLS.mcp} (in the werk namespace) with action "status" and name "${s.name}" to show a card to fix it.`,
          ];
        case 'authorizing':
          return [
            `- ${s.name}: the user is signing in in their browser; when the task needs ${s.name}, call ${APP_TOOLS.mcp} (in the werk namespace) with action "sign_in" and name "${s.name}" to wait for it to connect`,
          ];
        case 'needs-auth':
          return [
            s.signedIn
              ? `- ${s.name}: its sign-in expired; when the task needs ${s.name}, call ${APP_TOOLS.mcp} (in the werk namespace) with action "sign_in" and name "${s.name}" to give the user a Sign in card here instead of stopping or falling back to the browser`
              : `- ${s.name}: needs sign-in; when the task needs ${s.name}, call ${APP_TOOLS.mcp} (in the werk namespace) with action "sign_in" and name "${s.name}" to give the user a Sign in card here instead of stopping or falling back to the browser`,
          ];
        case 'idle':
          return [
            `- ${s.name}: ${s.signedIn ? 'signed in; ' : ''}connects with the next message, nothing to do`,
          ];
        default:
          return [`- ${s.name}: connecting`];
      }
    });

    if (lines.length === 0)
      return {tools: {}, deferred, liveDeferred, ...(onChange && {onChange})};

    return {
      tools: {},
      deferred,
      liveDeferred,
      ...(onChange && {onChange}),
      sections: [
        {
          slot: 'mcp',
          title: 'MCP servers',
          context: lines.join('\n'),
          async refreshContext() {
            // Inline signatures can skip find_tools. Refresh stale connections before rendering them.
            if (waitMs > 0)
              await withinBudget(liveDeferred().map(ns => ns.refresh?.(false)));

            return lines.join('\n');
          },
        },
      ],
    };
  }

  /**
   * Live remote skill source for a session, scoped to `only` (a bot's allowed servers) when given.
   * Reads live connections on each call so servers that finish connecting or sign in mid-turn appear right away.
   */
  skillsForSession(
    only?: readonly string[],
    workspace: McpWorkspace | null = null,
  ): RemoteSkillSource {
    const picked = (name: string) => !only || only.includes(name);

    return new McpSkillSource(() => {
      const out: Connection[] = [];

      for (const key of this.manager.keys()) {
        const conn = this.manager.get(key);
        if (conn && this.visible(key, workspace) && picked(conn.server))
          out.push(conn);
      }

      return out;
    }, runWithConnectionClient);
  }

  /**
   * Signs in to a server with OAuth: registers Boxy with it if needed, opens the sign-in page, waits
   * for the browser to come back to a local callback, saves the tokens and reconnects.
   */
  async signIn(
    name: string,
    workspace: McpWorkspace | null = null,
  ): Promise<void> {
    const plan = this.planFor(name, workspace);
    const url = plan.launch?.config.url;
    if (!url) throw new Error(`"${name}" isn't a server you sign in to.`);
    const abort = new AbortController();
    const {signal} = abort;
    const client = signInClientFor(url);
    const state: SignIn = {pending: true, abort, ...(client ? {client} : {})};
    const previous = this.signIns.get(plan.key);
    this.signIns.set(plan.key, state);
    previous?.abort?.abort(new Error('Sign-in cancelled.'));
    this.onChange();
    let reservation: OAuthCallbackReservation | undefined;

    try {
      const preset = client ? this.presetFor(client) : undefined;

      if (client && !preset)
        throw new Error(
          `Import the n8n sign-in file first (or enable the OAuth broker): ${name} signs in with n8n's own ${CLIENT_LABELS[client]} app.`,
        );
      const target = this.authTargetFor(url);
      reservation = await this.callback.reserve();
      signal.throwIfAborted();
      const provider = new OAuthProvider(
        target.store,
        target.key,
        reservation.redirectUrl,
        authorizationUrl => {
          // The SDK swallows a failed token refresh and still redirects, so a cancel during the refresh is caught here.
          signal.throwIfAborted();
          state.url = authorizationUrl.toString();
          this.openUrl?.(state.url);
          this.onChange();
        },
        preset,
        signal,
        this.effectiveClientMetadataUrl(),
        this.staleCheckFor(client),
        target.requireTaggedClient,
      );

      const fetchFn = abortableFetch(
        signal,
        singleFlightRefreshFetch(provider, tokenProxyFetch(preset?.tokenProxy)),
      );

      const authResult = await auth(provider, {serverUrl: url, fetchFn});

      signal.throwIfAborted();

      if (authResult === 'REDIRECT') {
        const serviceIcon =
          curatedIcon(plan.server.config) ??
          (plan.launch ? curatedIcon(plan.launch.config) : undefined) ??
          this.icons?.get(url);

        const {code, iss} = await this.callback.wait(
          provider.stateValue,
          SIGN_IN_TIMEOUT_MS,
          signal,
          curatedName(plan.server.config) ??
            (plan.launch ? curatedName(plan.launch.config) : undefined) ??
            name,
          serviceIcon,
        );

        await auth(provider, {
          serverUrl: url,
          authorizationCode: code,
          iss,
          fetchFn,
        });
      }

      if (this.signIns.get(plan.key) === state) this.signIns.delete(plan.key);
    } catch (err) {
      // A newer attempt (the user starting over) owns the status now.
      if (this.signIns.get(plan.key) === state) {
        this.signIns.set(plan.key, {
          pending: false,
          error: err instanceof Error ? err.message : String(err),
        });

        this.onChange();
      }

      throw err;
    } finally {
      reservation?.release();
    }

    await this.manager.close(plan.key);
    // The other servers sharing this sign-in connect with it too.
    await this.closeSharing(url);
    await this.sync(workspace, true);
    await this.manager.get(plan.key)?.ready;
  }

  /** Stops a sign-in waiting for the browser or the server, so the server shows as needing one again. */
  cancelSignIn(name: string, workspace: McpWorkspace | null = null): void {
    const plan = this.planFor(name, workspace);
    const state = this.signIns.get(plan.key);
    if (!state?.pending) return;

    // Removed before aborting so the sign-in's catch finds a different entry and records no error.
    this.signIns.delete(plan.key);
    state.abort?.abort(new Error('Sign-in cancelled.'));
    const url = plan.launch?.config.url;

    if (url) {
      const target = this.authTargetFor(url);
      if (
        !isSignedIn(
          target.store,
          target.key,
          target.expectedClientId,
          target.requireTaggedClient,
        )
      )
        markNeedsSignIn(target.store, target.key);
    }

    this.onChange();
  }

  /** Closes the connections of every server signing in under the same key as `url`, so they pick up the change. */
  private async closeSharing(url: string): Promise<void> {
    const key = signInKey(url);

    // OAuth tokens are shared by URL, including across projects and worktrees. Close every old connection.
    await Promise.all(
      this.manager.keys().flatMap(connectionKey => {
        const other = this.manager.get(connectionKey)?.url;

        return other && signInKey(other) === key
          ? [this.manager.close(connectionKey)]
          : [];
      }),
    );
  }

  /** Stops one worktree of a project; its main checkout and other worktrees keep running. */
  async closeWorktree(workspaceId: string, worktreeId: string): Promise<void> {
    this.openWorkspaces.delete(
      this.checkoutKey({id: workspaceId, dirs: [], worktreeId}),
    );

    const prefix = `workspace:${encodeURIComponent(workspaceId)}:${encodeURIComponent(worktreeId)}:`;
    this.cancelSignInsWithPrefix(prefix);
    await Promise.all(
      this.manager
        .keys()
        .flatMap(k => (k.startsWith(prefix) ? [this.manager.close(k)] : [])),
    );
  }

  /** Stops every checkout of a project; global servers keep serving other projects. */
  async closeWorkspace(workspaceId: string): Promise<void> {
    for (const [key, open] of this.openWorkspaces) {
      if (open.id === workspaceId) this.openWorkspaces.delete(key);
    }

    const prefix = `workspace:${encodeURIComponent(workspaceId)}:`;
    this.cancelSignInsWithPrefix(prefix);
    await Promise.all(
      this.manager
        .keys()
        .flatMap(k => (k.startsWith(prefix) ? [this.manager.close(k)] : [])),
    );
  }

  private checkoutKey(workspace: McpWorkspace): string {
    return `${encodeURIComponent(workspace.id)}:${encodeURIComponent(workspace.worktreeId ?? '')}`;
  }

  private rememberWorkspace(workspace: McpWorkspace | null): void {
    if (workspace && !workspace.preview)
      this.openWorkspaces.set(this.checkoutKey(workspace), workspace);
  }

  private cancelSignInsWithPrefix(prefix: string): void {
    for (const [key, pending] of this.signIns) {
      if (!key.startsWith(prefix)) continue;
      this.signIns.delete(key);
      pending.abort?.abort(new Error('Sign-in cancelled.'));
    }
  }

  close(): Promise<void> {
    if (this.ownsCallback) this.callback.close();

    return this.manager.closeAll();
  }

  /** Whose sign-in the server uses, told by its live connection URL (or planned URL when idle). */
  signInClientOf(name: string, workspace: McpWorkspace | null = null) {
    const liveUrl =
      this.manager.get(this.key('global', name))?.url ??
      (workspace
        ? this.manager.get(this.key('workspace', name, workspace))?.url
        : undefined);

    const url =
      liveUrl ??
      this.plan(workspace, this.files(workspace)).find(
        p => p.server.name === name,
      )?.launch?.config.url;

    return url ? signInClientFor(url) : undefined;
  }

  private planFor(name: string, workspace: McpWorkspace | null = null): Plan {
    const plan = this.plan(workspace, this.files(workspace)).find(
      p => p.server.name === name,
    );

    if (!plan) throw new Error(`No server named "${name}".`);

    return plan;
  }

  /** Tokens for servers the user signed in to; others get none, so a 401 means they need a sign-in. */
  private authProviderFor(launch: Launch): OAuthProvider | undefined {
    const url = launch.config.url;
    if (!url || hasAuthHeader(launch.config)) return undefined;
    const target = this.authTargetFor(url);
    const redirect = savedRedirect(target.store, target.key);
    const client = target.client;
    const preset = client ? this.presetFor(client) : undefined;

    if (client && !preset) return undefined;

    return redirect &&
      isSignedIn(
        target.store,
        target.key,
        target.expectedClientId,
        target.requireTaggedClient,
      )
      ? new OAuthProvider(
          target.store,
          target.key,
          redirect,
          undefined,
          preset,
          undefined,
          this.effectiveClientMetadataUrl(),
          this.staleCheckFor(client),
          target.requireTaggedClient,
        )
      : undefined;
  }

  /**
   * Stops connections whose server was removed, disabled or changed. With `start`, connects the
   * servers that should run (with `only`, just those by name); failed ones are only retried with `retry`.
   */
  private async sync(
    workspace: McpWorkspace | null,
    start: boolean,
    retry = false,
    only?: readonly string[],
  ): Promise<Plan[]> {
    this.rememberWorkspace(workspace);
    const plans = this.plan(workspace, this.files(workspace));
    const wanted = new Map(
      plans.flatMap(p =>
        p.launch && !this.waitsForSignIn(p)
          ? [[p.key, p.launchHash] as const]
          : [],
      ),
    );

    await Promise.all(
      this.manager
        .keys()
        .filter(
          k =>
            this.visible(k, workspace) &&
            this.manager.get(k)?.hash !== wanted.get(k),
        )
        .map(k => this.manager.close(k)),
    );

    // Approving a draft workspace trusts its files for later; it never starts a server before the workspace exists.
    if (start && !workspace?.preview) {
      for (const p of plans) {
        if (!p.launch) continue;
        if (only && !only.includes(p.server.name)) continue;
        if (this.waitsForSignIn(p)) continue;
        if (retry && this.manager.get(p.key)?.state === 'error')
          await this.manager.close(p.key);
        if (hasAuthHeader(p.launch.config)) this.explicitAuthKeys.add(p.key);
        else this.explicitAuthKeys.delete(p.key);
        this.manager.connect(
          p.key,
          p.server.name,
          p.launch,
          p.launchHash,
          this.authProviderFor(p.launch),
        );
      }
    }

    return plans;
  }

  /**
   * Wait for OAuth on the n8n template and servers using a built-in OAuth client. Google's servers list
   * their tools to anyone and only refuse the calls, so connecting first would look like it worked.
   */
  private waitsForSignIn(plan: Plan): boolean {
    const url = plan.launch?.config.url;
    if (!url) return false;
    const target = this.authTargetFor(url);

    return Boolean(
      (signInClientFor(url) || plan.server.config.url === N8N_MCP_URL) &&
      !isSignedIn(
        target.store,
        target.key,
        target.expectedClientId,
        target.requireTaggedClient,
      ) &&
      wantsSignIn(target.store, plan, target.key),
    );
  }

  private files(workspace: McpWorkspace | null): {
    global: McpFile;
    workspace: McpFile[];
  } {
    return {
      global: this.config.read(),
      workspace: workspace
        ? workspaceMcpFiles(workspace.dirs).map(f => readMcpFile(f))
        : [],
    };
  }

  private untrusted(files: {global: McpFile; workspace: McpFile[]}): McpFile[] {
    const effective = new Set(
      mergeServers(files.global, files.workspace)
        .filter(s => s.scope === 'workspace')
        .map(s => s.file),
    );

    return files.workspace.filter(
      f =>
        f.defines &&
        effective.has(f.file) &&
        !this.trust.isTrusted(f.file, f.hash),
    );
  }

  /** Trusts only the exact current files the client displayed, never a stale or foreign path. */
  private trustFiles(
    req: McpTrustRequest,
    workspace: McpWorkspace | null,
  ): void {
    if (!workspace || req.workspaceId !== workspace.id)
      throw new Error('Workspace not found.');
    if (req.worktreeId !== undefined && req.worktreeId !== workspace.worktreeId)
      throw new Error(
        'Worktree does not match the current workspace checkout.',
      );

    const current = this.files(workspace).workspace;
    const approved = req.files.map(requested => {
      const file = current.find(
        f =>
          f.file === requested.file && f.defines && f.hash === requested.hash,
      );

      if (!file)
        throw new Error(
          `MCP config "${requested.file}" is missing, changed, or outside this workspace.`,
        );

      return file;
    });

    // Validate every pair before changing the store, so a rejected batch trusts nothing.
    for (const file of approved) this.trust.trust(file.file, file.hash);
  }

  /** Each server, and how it would launch or why it can't. */
  private plan(
    workspace: McpWorkspace | null,
    files: {global: McpFile; workspace: McpFile[]},
  ): Plan[] {
    const untrusted = new Set(this.untrusted(files).map(f => f.file));

    return mergeServers(files.global, files.workspace).map(
      (server: ResolvedServer): Plan => {
        const key = this.key(server.scope, server.name, workspace);
        if (server.scope === 'workspace' && untrusted.has(server.file))
          return {server, key, blocked: 'untrusted'};
        if (server.disabled) return {server, key, blocked: 'disabled'};

        if (!this.allowLocal && !server.config.url) {
          return {
            server,
            key,
            blocked: {
              error:
                'Local command MCP servers only run on the desktop app. Use a remote URL server instead.',
            },
          };
        }

        const {config, missing} = expandConfig(server.config, n =>
          this.resolveSecret(n),
        );

        // Saved but unreadable: the keychain wouldn't decrypt it, e.g. it was saved by another build of the app.
        const unreadable = missing.filter(m =>
          this.secrets.names().includes(m),
        );

        if (unreadable.length > 0) {
          return {
            server,
            key,
            blocked: {
              error: `The saved ${unreadable.map(m => `\${${m}}`).join(', ')} couldn't be decrypted on this computer, perhaps because another build of Boxy saved it. Save it again.`,
              missingSecrets: unreadable,
            },
          };
        }

        if (missing.length > 0) {
          const what = this.secrets.set
            ? 'Save a secret or set an environment variable'
            : 'Set an environment variable';

          return {
            server,
            key,
            blocked: {
              error: `${what} for ${missing.map(m => `\${${m}}`).join(', ')}.`,
              missingSecrets: missing,
            },
          };
        }

        if (
          server.config.url === N8N_MCP_URL &&
          !cleanHttpUrl(config.url ?? '')
        ) {
          return {
            server,
            key,
            blocked: {
              error:
                'Enter an n8n instance URL such as https://your-instance.app.n8n.cloud or localhost:5678.',
              missingSecrets: ['N8N_INSTANCE_URL'],
            },
          };
        }

        // Checked once filled in: everything after this parses the address, and one that can't be would fail the whole list.
        if (config.url !== undefined && !isWebUrl(config.url)) {
          return {
            server,
            key,
            blocked: {
              error:
                "This server's URL isn't valid. Enter the full address, starting with https:// or http://.",
            },
          };
        }

        const launch: Launch = {
          config,
          cwd: server.scope === 'workspace' ? server.dir : os.homedir(),
          ...(server.scope === 'workspace' && workspace
            ? {
                workspaceId: workspace.id,
                ...(workspace.worktreeId
                  ? {worktreeId: workspace.worktreeId}
                  : {}),
              }
            : {}),
        };

        return {server, key, launch, launchHash: hash(launch)};
      },
    );
  }

  private status(p: Plan): McpServerStatus {
    const {server} = p;
    const client =
      server.config.url && !hasAuthHeader(server.config)
        ? signInClientFor(server.config.url)
        : undefined;

    const instance =
      server.config.url === N8N_MCP_URL
        ? this.secrets.get('N8N_INSTANCE_URL')
        : undefined;

    const base = {
      ...(instance && cleanHttpUrl(n8nInstanceUrl(instance))
        ? {n8nInstanceUrl: instance}
        : {}),
      ...(client ? {client} : {}),
      name: server.name,
      scope: server.scope,
      file: server.file,
      config: server.config,
      // Looking up an icon contacts the site, so an untrusted repository config must not do it.
      icon: this.resolveIcon(p),
      signedIn: false,
      eventAccount: this.accountFor(p),
      tools: [] as McpServerStatus['tools'],
    };

    if (!p.launch) {
      return typeof p.blocked === 'string'
        ? {...base, state: p.blocked}
        : {
            ...base,
            state: 'error',
            error: p.blocked.error,
            ...(p.blocked.missingSecrets?.length
              ? {missingSecrets: p.blocked.missingSecrets}
              : {}),
          };
    }

    const url = p.launch.config.url;
    const target = url ? this.authTargetFor(url) : undefined;
    base.signedIn =
      url && target && !hasAuthHeader(p.launch.config)
        ? isSignedIn(
            target.store,
            target.key,
            target.expectedClientId,
            target.requireTaggedClient,
          )
        : false;

    const signIn = this.signIns.get(p.key);
    if (signIn?.pending)
      return {...base, state: 'authorizing', authorizationUrl: signIn.url};
    const conn = this.manager.get(p.key);
    if (url && target && conn?.state === 'needs-auth')
      markNeedsSignIn(target.store, target.key);
    if (!conn || conn.hash !== p.launchHash)
      return {
        ...base,
        // A server known to want a sign-in says so up front, not after it fails.
        state:
          url &&
          target &&
          !base.signedIn &&
          (wantsSignIn(target.store, p, target.key) || Boolean(signIn?.error))
            ? 'needs-auth'
            : 'idle',
        error: signIn?.error,
      };

    // A server signing in with n8n's client is only usable signed in, whatever its connection says.
    const state =
      client && !base.signedIn && conn.state === 'connected'
        ? 'needs-auth'
        : conn.state;

    return {
      ...base,
      state,
      error: state === 'needs-auth' ? signIn?.error : conn.error,
      tools: conn.tools.map(t => ({name: t.name, description: t.description})),
    };
  }

  private resolveIcon(p: Plan): string | undefined {
    const curated =
      curatedIcon(p.server.config) ??
      (p.launch ? curatedIcon(p.launch.config) : undefined);

    if (curated) return curated;
    if (!p.launch) return undefined;

    const conn = this.manager.get(p.key);
    const activeConn = conn && conn.hash === p.launchHash ? conn : undefined;

    if (activeConn?.iconUrls?.length) {
      const declared = this.icons?.getImages(activeConn.iconUrls);
      if (declared) return declared;
    }

    if (activeConn?.websiteUrl && isPublicHttpsUrl(activeConn.websiteUrl)) {
      const fromWebsite = this.icons?.get(activeConn.websiteUrl);
      if (fromWebsite) return fromWebsite;
    }

    const url = p.launch.config.url ?? p.server.config.url;

    return url ? this.icons?.get(url) : undefined;
  }

  private key(
    scope: McpScope,
    name: string,
    workspace: McpWorkspace | null = null,
  ): string {
    if (scope === 'global') return `global:${name}`;
    if (!workspace) throw new Error('Workspace servers need a workspace.');

    return `${this.checkoutPrefix(workspace)}${name}`;
  }

  /** The exact workspace id, worktree and ordered directory list, not just the repository name. */
  private checkoutPrefix(workspace: McpWorkspace): string {
    const checkout = hash(workspace.dirs);

    return `workspace:${encodeURIComponent(workspace.id)}:${encodeURIComponent(workspace.worktreeId ?? '')}:${checkout}:`;
  }

  private visible(key: string, workspace: McpWorkspace | null): boolean {
    return (
      key.startsWith('global:') ||
      Boolean(workspace && key.startsWith(this.checkoutPrefix(workspace)))
    );
  }
}

/**
 * Where a server's sign-in is kept: by its URL, or shared by every server signing in with the same built-in OAuth
 * client, so signing in to Gmail signs in to Drive and Calendar too.
 */
function signInKey(url: string): string {
  const client = signInClientFor(url);

  return client ? clientAuthKey(client) : authKey(url);
}

function isWebUrl(value: string): boolean {
  const protocol = URL.parse(value)?.protocol;

  return protocol === 'http:' || protocol === 'https:';
}

function cleanHttpUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  )
    return;

  return url;
}

/** Curated servers that sign in with OAuth, by the URL their sign-in is saved under. */
const OAUTH_SERVERS = new Set(
  CURATED.flatMap(e =>
    e.auth === 'oauth' && e.config.url && URL.canParse(e.config.url)
      ? [signInKey(e.config.url)]
      : [],
  ),
);

/**
 * Whether a remote server will want a sign-in before it's tried: the catalog says it uses OAuth, or it
 * asked for one before. A token header means it doesn't sign in.
 */
const CLIENT_LABELS = {
  google: 'Google',
  slack: 'Slack',
  github: 'GitHub',
  hubspot: 'HubSpot',
  asana: 'Asana',
} as const;

function hasAuthHeader(config: {headers?: Record<string, string>}): boolean {
  return Object.keys(config.headers ?? {}).some(
    h => h.toLowerCase() === 'authorization',
  );
}

function wantsSignIn(
  auth: AuthStore,
  plan: Plan,
  storageKey?: string,
): boolean {
  const config = plan.launch?.config;
  if (!config?.url) return false;
  const hasToken = hasAuthHeader(config);

  if (hasToken) return false;
  const canonicalKey = signInKey(config.url);
  const key = storageKey ?? canonicalKey;

  return (
    plan.server.config.url === N8N_MCP_URL ||
    OAUTH_SERVERS.has(canonicalKey) ||
    needsSignIn(auth, key)
  );
}
