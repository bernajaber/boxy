import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {
  baseURLProblem,
  BIFROST_PROVIDER_ID,
  bifrostAdapterForModel,
  bifrostEndpointForAdapter,
  type Catalog,
  type CatalogModel,
  type ChatGptOAuth,
  chatGptOAuthSchema,
  chatgptRefresh,
  claudeCliAuthSchema,
  configFromBifrostModel,
  configFromOpenAICompatibleModel,
  isBifrostChatModel,
  configFromCatalog,
  configFromCatalogModel,
  configFromCustom,
  DEFAULT_MODELS,
  DEFAULT_SMALL_MODELS,
  endpointPrice,
  findApiKey,
  HARNESS_DEFAULTS,
  isBifrostAdapterSupported,
  isKeylessOpenAICompatible,
  isLocalBaseURL,
  isLocalProvider,
  listProviders,
  localProviderDef,
  type ModelConfig,
  normalizeLocalBaseURL,
  type ModelKeys,
  type ModelSubscription,
  modelFastMode,
  modelFromSpec,
  normalizeBifrostGatewayURL,
  parseChatGptOAuth,
  snapshotCatalog,
  validateCustomHeaders,
  validEffort,
  writeFileAtomic,
} from '@n8n-werk/core';
import type {AuthStore, SecretStore} from '@n8n-werk/mcp';
import {
  type AdapterId,
  type VoiceInputMode,
  type ApprovalPolicy,
  type CredentialAuthKind,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  FeatureFlagId,
  type FeatureFlags,
  type MessageWhileRunning,
  type NetworkAccess,
  PermissionRule,
  sameRule,
  type SubagentAccess,
} from '@n8n-werk/protocol';
import type {
  AddModelInput,
  CredentialInput,
  CredentialUpdate,
  ModelUpdate,
  SettingsUpdate,
} from '@n8n-werk/protocol/host-api/inputs';
import {
  type AppSettings,
  type CredentialSummary,
  DEFAULT_WORKTREE_COPY,
  type FavoriteModel,
  type ModelSummary,
  type ProviderSummary,
} from '@n8n-werk/protocol/host-api/types';
import {isTelemetryDisabledByEnv} from '@n8n-werk/telemetry';

import {FileDocuments} from '../data/file-documents';
import type {DocumentStore} from '../data/storage';
import {type HostEnv, onOwnMachine} from '../env';
import {hostId} from '../host-id';

/** Providers that always show up in Settings so their key can be added before any model is. */
export const PRESET_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'google-vertex',
] as const;

const CHATGPT_SUBSCRIPTION_EXCLUDED_VARIANT =
  /mini|nano|pro|audio|realtime|image|tts|search|preview|latest|chat|oss|healthcare|-\d{8}$/i;

const CHATGPT_SUBSCRIPTION_SUPPORTED_FAMILY =
  /^gpt-(?:(?:[6-9]|\d{2,})(?:\.\d+)?(?:-[a-z]+)?|5\.6-[a-z]+|5\.\d+-codex)$/i;

/** Whether a settings model id is one of a subscription plan's (Claude / ChatGPT), e.g. `claude-subscription/claude-haiku-5-5`. */
export function isPlanModelId(id: string | null | undefined): boolean {
  return (
    !!id &&
    (id.startsWith('claude-subscription/') ||
      id.startsWith('chatgpt-subscription/'))
  );
}

/**
 * Whether an OpenAI catalog model ID is supported when authenticating via a ChatGPT subscription.
 * Excludes healthcare/pro/mini/media side variants and legacy bare GPT-5.x models that the
 * ChatGPT Codex backend rejects with HTTP 400.
 */
export function isChatGptSubscriptionModel(modelId: string): boolean {
  return (
    CHATGPT_SUBSCRIPTION_SUPPORTED_FAMILY.test(modelId) &&
    !CHATGPT_SUBSCRIPTION_EXCLUDED_VARIANT.test(modelId)
  );
}

/**
 * Latest supported OpenAI models from the catalog for ChatGPT/Codex subscription connection checks.
 * Picks dynamically from the catalog so probes stay current and avoid unsupported defaults like `gpt-5.5`.
 */
export function chatgptSubscriptionProbeModels(catalog: Catalog): string[] {
  const models = catalog.openai?.models ?? [];
  const sorted = [...models].sort((a, b) =>
    b.releaseDate.localeCompare(a.releaseDate),
  );

  const supported = sorted.filter(m => isChatGptSubscriptionModel(m.id));
  const pool = (supported.length > 0 ? supported : sorted).map(m => m.id);
  const smallDefault = DEFAULT_SMALL_MODELS.openai;

  if (smallDefault && pool.includes(smallDefault)) {
    return [smallDefault, ...pool.filter(id => id !== smallDefault)].slice(
      0,
      4,
    );
  }

  return pool.slice(0, 4);
}

/** A saved endpoint. Its key is in `auth.json`, under the credential's id. */
interface StoredCredential {
  id: string;
  name: string;
  providerId: string;
  adapter: AdapterId;
  baseURL?: string;
  /** Vertex AI with Application Default Credentials: the GCP project and region. */
  project?: string;
  location?: string;
  /** How this credential authenticates: API key, Vertex ADC, or a Claude/ChatGPT subscription. */
  authKind?: CredentialAuthKind;
  /** Connected account email for subscription credentials, when available. */
  accountEmail?: string;
  /** Connected plan name for subscription credentials (e.g. "pro", "max"), when available. */
  accountPlan?: string;
  /** Host installation id where a local-only subscription credential was connected. */
  hostId?: string;
  /** Versions 1 to 3 kept the key here; moved to `auth.json` by the version 4 migration. */
  apiKey?: string;
  /** Bifrost routes from the last successful check of this key. Other metadata comes from the current catalog. */
  gatewayModelIds?: string[];
  /** Live models discovered via GET /models for an OpenAI-compatible credential. */
  discoveredModelIds?: string[];
  /** Full discovered model metadata persisted so local/custom capabilities survive restarts. */
  discoveredModels?: CatalogModel[];
  /** Models offered by a Claude subscription from the last successful CLI discovery. */
  subscriptionModelIds?: string[];
  /** Previous credentialId (or null if unbound) for pre-existing catalog models adopted when this subscription was connected. */
  adoptedModelBindings?: Record<string, string | null>;
  /** The last connection check of this key and endpoint; dropped when either changes. */
  check?: {ok: boolean; message?: string};
}

interface StoredSettings {
  /** 1 (absent): one key per provider and a free-text model. 2: model list with provider keys. 3: credentials. */
  version: number;
  /** The single folder older versions opened; migrated into a project on first launch. */
  workspace?: string | null;
  policy: ApprovalPolicy;
  /** Saved "always allow" and "always deny" answers to approvals, for every project. */
  rules?: PermissionRule[];
  /** Run local shell commands inside the OS sandbox (macOS Seatbelt or Linux Bubblewrap); on when absent. */
  sandbox?: boolean;
  network?: NetworkAccess;
  credentials: StoredCredential[];
  models: ModelConfig[];
  defaultModelId: string | null;
  /** Models pinned at the top of the composer picker, with their saved effort and context window defaults. */
  favoriteModels?: FavoriteModel[];
  /** Absent or null: chosen automatically. */
  smallModelId?: string | null;
  subagentModelId?: string | null;
  /** What subagents may do; `read-only` when absent. */
  subagentAccess?: SubagentAccess;
  /** Model calls one subagent run may make; 200 when absent. */
  subagentMaxSteps?: number;
  /** Minutes one subagent run may take; 10 when absent. */
  subagentTimeoutMinutes?: number;
  /** Subagents one thread runs at once; 4 when absent. */
  subagentMaxConcurrent?: number;
  observerModelId?: string | null;
  decisionModelId?: string | null;
  voiceModelId?: string | null;
  voiceName?: string | null;
  voiceSpokenReplies?: boolean;
  voiceInputMode?: VoiceInputMode;
  /** Push thread snapshots to origin; off when absent. */
  pushSnapshots?: boolean;
  /** What a message sent while the agent runs does; `steer` when absent. */
  messageWhileRunning?: MessageWhileRunning;
  /** Memory changes wait for the user's approval; saved at once when absent. */
  memoryAskFirst?: boolean;
  /** The agent moves its thread into worktrees without a card; on when absent. */
  autoWorktrees?: boolean;
  /** The agent starts new threads without a card; on when absent. */
  autoThreads?: boolean;
  /** Where new threads in a git project start; the main checkout when absent. */
  startThreadsIn?: 'checkout' | 'worktree';
  /** Automatically fast-forward the main checkout's default branch when clean and idle; off when absent. */
  autoPullDefaultBranch?: boolean;
  /** The empty composer offers the agent's guess at the next message after a finished turn; on when absent. */
  promptSuggestions?: boolean;
  /** End git commit messages with Co-Authored-By and Assisted-By trailers for the model and subagents that wrote them; off when absent. */
  commitAttribution?: boolean;
  /** Patterns of ignored files new worktrees copy, in every project; `DEFAULT_WORKTREE_COPY` when absent. */
  worktreeCopy?: string[];
  /** Memory watch: `on` when absent, `shadow` to decide and log without writing, `off` to stop every background source. */
  memoryWatch?: 'on' | 'shadow' | 'off';
  /** Days archived threads are kept before permanent deletion; `DEFAULT_ARCHIVE_RETENTION_DAYS` when absent, 0 = never. */
  archiveRetentionDays?: number;
  /** MB of per-turn changes kept per thread; 50 when absent. */
  turnHistoryMB?: number;
  /** Model calls the agent may make per turn; 200 when absent. */
  maxSteps?: number;
  /** Images and PDFs one request to the model may carry; `HARNESS_DEFAULTS.maxImages` when absent. */
  maxImages?: number;
  botTeamMaxDepth?: number;
  /** The feature flags the user turned on or off; a flag absent here takes the environment's default. */
  featureFlags?: Partial<Record<string, boolean>>;
  /** The picked theme: a user theme's folder name; n8n's own when absent. */
  theme?: string;
  /** The picked file icon theme: a pack's folder name; Werk's default icons when absent. */
  iconTheme?: string;
  /** Share anonymous usage & crash reports; on when absent. */
  telemetryEnabled?: boolean;
  /** Daytona's API URL and cloud defaults. Versions up to 3 also kept its API key and git token here. */
  daytona?: {
    apiKey?: string;
    apiUrl?: string;
    gitToken?: string;
    defaultPlacement?: 'local' | 'cloud';
    machineSize?: 'small' | 'medium' | 'large';
  };
  /** Older fields, dropped once migrated: secrets moved to `auth.json` in version 4. */
  mcpSecrets?: Record<string, string>;
  mcpAuth?: Record<string, string>;
  model?: string;
  keys?: {anthropic?: string; openai?: string};
  providerKeys?: Record<string, string>;
}

/**
 * Every secret, in `auth.json` next to the settings, readable only by the user (0600). Values go through the host's
 * cipher: stored as they are on desktop, encrypted with a given key on a headless host.
 */
interface StoredAuth {
  /** API keys, by credential id. */
  credentials?: Record<string, string>;
  /** Custom HTTP headers (encrypted JSON), by credential id. */
  credentialHeaders?: Record<string, string>;
  /** Daytona's API key and the git token its sandboxes use. */
  daytona?: {apiKey?: string; gitToken?: string};
  /** Values for `${NAME}` in MCP server configs. */
  mcpSecrets?: Record<string, string>;
  /** OAuth registrations and tokens for MCP servers, by server URL. */
  mcpAuth?: Record<string, string>;
}

/** 4: secrets live in `auth.json`. */
const VERSION = 5;
const DEFAULTS: StoredSettings = {
  version: VERSION,
  // Saved even when the user never chose: older versions delete archived threads after 3 days when it's absent.
  archiveRetentionDays: DEFAULT_ARCHIVE_RETENTION_DAYS,
  policy: 'auto',
  credentials: [],
  models: [],
  defaultModelId: null,
};

/** The documents settings are kept in. */
const SETTINGS = 'settings.json';
const AUTH = 'auth.json';

export class SettingsStore {
  private readonly docs: DocumentStore;
  private readonly cipher: HostEnv['cipher'];
  private readonly flagDefaults: HostEnv['featureFlags'];
  private readonly cloudEnv: Pick<HostEnv, 'cloudProvider' | 'cloudOnly'>;
  private readonly cloudOnly: boolean;
  private readonly ownMachine: boolean;

  private get cloudManaged(): boolean {
    return Boolean(this.cloudEnv.cloudProvider || this.cloudEnv.cloudOnly);
  }
  private readonly dataDir: string;
  private readonly installHostId: string;

  get hostId(): string {
    return this.installHostId;
  }
  private data: StoredSettings;
  private auth: StoredAuth = {};
  /** The versions of the files this copy last read or wrote. */
  private version = 0;
  private authVersion = 0;

  private pendingWrite: Promise<void> = Promise.resolve();

  /** `docs` keeps settings.json and auth.json; files in the data folder when absent. */
  private constructor(
    env: Pick<
      HostEnv,
      | 'dataDir'
      | 'cipher'
      | 'featureFlags'
      | 'cloudProvider'
      | 'cloudOnly'
      | 'ownMachine'
    >,
    docs?: DocumentStore,
  ) {
    this.docs = docs ?? new FileDocuments(env.dataDir);
    this.cipher = env.cipher;
    this.flagDefaults = env.featureFlags;
    this.cloudEnv = env;
    this.cloudOnly = Boolean(env.cloudOnly);
    this.ownMachine = onOwnMachine(env);
    this.dataDir = env.dataDir;
    this.installHostId = hostId(env.dataDir);
    this.data = {...DEFAULTS, credentials: [], models: []};
  }

  static async open(
    env: Pick<
      HostEnv,
      | 'dataDir'
      | 'cipher'
      | 'featureFlags'
      | 'cloudProvider'
      | 'cloudOnly'
      | 'ownMachine'
    >,
    docs?: DocumentStore,
  ): Promise<SettingsStore> {
    const store = new SettingsStore(env, docs);
    // Read version before content for each file (so a concurrent write never pairs an old body with a new version),
    // while loading auth and settings in parallel.
    const [authData, settingsData] = await Promise.all([
      (async () => {
        const version = await store.docs.version(AUTH);
        const text = await store.docs.read(AUTH);

        return {version, text};
      })(),
      (async () => {
        const version = await store.docs.version(SETTINGS);
        if (version === 0) return {version, text: undefined};
        const text = await store.docs.read(SETTINGS);

        return {version, text};
      })(),
    ]);

    await store.applyAuth(authData.version, authData.text);

    if (settingsData.version !== 0) {
      await store.applySettings(settingsData.version, settingsData.text);
    }

    store.adoptTelemetryOptOutMarker();

    await store.flush();

    return store;
  }

  /** Monotonic counter incremented on every local save so an in-flight `refresh()` never clobbers newer local edits. */
  private mutationEpoch = 0;

  /** Picks up what another running copy of the app saved. Returns whether anything changed. */
  async refresh(): Promise<boolean> {
    await this.pendingWrite;
    const epoch = this.mutationEpoch;
    let changed = false;

    const authVersion = await this.docs.version(AUTH);
    if (this.mutationEpoch !== epoch) return false;

    if (authVersion !== this.authVersion) {
      await this.loadAuth(epoch);
      if (this.mutationEpoch !== epoch) return false;
      changed = true;
    }

    const settingsVersion = await this.docs.version(SETTINGS);
    if (this.mutationEpoch !== epoch) return false;

    if (settingsVersion !== this.version) {
      changed = (await this.load(epoch)) || changed;
    }

    return changed;
  }

  /**
   * Re-reads only `auth.json` from disk without advancing `settings.json`'s version so
   * `AppContext.syncFromDisk()` still observes saved policy/network changes and invalidates sessions.
   */
  async refreshAuthOnly(): Promise<boolean> {
    await this.pendingWrite;
    const epoch = this.mutationEpoch;
    const authVersion = await this.docs.version(AUTH);
    if (this.mutationEpoch !== epoch) return false;
    if (authVersion === this.authVersion) return false;
    await this.loadAuth(epoch);

    return this.mutationEpoch === epoch;
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  private async loadAuth(expectedEpoch?: number): Promise<void> {
    const version = await this.docs.version(AUTH);
    const text = await this.docs.read(AUTH);

    if (expectedEpoch !== undefined && this.mutationEpoch !== expectedEpoch) {
      return;
    }

    await this.applyAuth(version, text);
  }

  private async applyAuth(
    version: number,
    text: string | undefined,
  ): Promise<void> {
    this.available = undefined;
    this.authVersion = version;

    if (text === undefined) {
      this.auth = {};

      return;
    }

    try {
      this.auth = JSON.parse(text) ?? {};
    } catch (err) {
      await this.docs.setAside(AUTH, (err as Error).message);
      this.authVersion = 0;
      this.auth = {};
    }
  }

  private async load(expectedEpoch?: number): Promise<boolean> {
    const version = await this.docs.version(SETTINGS);
    const text = await this.docs.read(SETTINGS);

    if (expectedEpoch !== undefined && this.mutationEpoch !== expectedEpoch) {
      return false;
    }

    return this.applySettings(version, text);
  }

  private async applySettings(
    version: number,
    text: string | undefined,
  ): Promise<boolean> {
    this.available = undefined;
    this.version = version;
    if (text === undefined) return false;

    try {
      this.data = {
        ...DEFAULTS,
        credentials: [],
        models: [],
        version: 1,
        ...JSON.parse(text),
      };
    } catch (err) {
      // What's already loaded stays; the unreadable file is kept for rescue rather than overwritten by the next save.
      await this.docs.setAside(SETTINGS, (err as Error).message);
      this.version = 0;

      return false;
    }

    // Builds that kept flags as a list of the ids turned on: each listed id was on.
    const flags: unknown = this.data.featureFlags;
    if (Array.isArray(flags))
      this.data.featureFlags = Object.fromEntries(
        flags.filter(id => typeof id === 'string').map(id => [id, true]),
      );

    if (this.data.version < VERSION) this.migrate();
    this.migrateLegacySubscriptionModels();
    this.hydrateDiscoveredModels();
    this.adoptTelemetryOptOutMarker();
    this.syncTelemetryOptOutMarker();

    return true;
  }

  /**
   * Mirrors `telemetryEnabled === false` to a lightweight marker file in `dataDir`
   * so Electron main can honor opt-out synchronously before Postgres/host startup.
   */
  /**
   * Moves legacy subscription-bound catalog models (`anthropic/<id>` or `openai/<id>`)
   * into their own `<authKind>/<id>` namespace so subscription and API-key models never collide.
   */
  private migrateLegacySubscriptionModels(): void {
    const renamed = new Map<string, string>();
    const existingIds = new Set(this.data.models.map(m => m.id));
    let changed = false;

    for (const m of this.data.models) {
      if (m.source !== 'catalog' || !m.credentialId) continue;
      const c = this.data.credentials.find(cred => cred.id === m.credentialId);
      if (!this.isSubscriptionCredential(c)) continue;
      const targetId = `${c.authKind}/${m.modelId}`;
      if (m.id === targetId || existingIds.has(targetId)) continue;

      const oldId = m.id;
      m.id = targetId;
      existingIds.delete(oldId);
      existingIds.add(targetId);
      renamed.set(oldId, targetId);
      changed = true;
    }

    if (!changed) return;

    const remap = (id: string | null | undefined) =>
      id && renamed.has(id) ? renamed.get(id)! : id;

    if (this.data.defaultModelId) {
      this.data.defaultModelId = remap(this.data.defaultModelId) ?? null;
    }

    if (this.data.smallModelId) {
      this.data.smallModelId = remap(this.data.smallModelId) ?? null;
    }

    if (this.data.subagentModelId) {
      this.data.subagentModelId = remap(this.data.subagentModelId) ?? null;
    }

    if (this.data.observerModelId) {
      this.data.observerModelId = remap(this.data.observerModelId) ?? null;
    }

    if (this.data.decisionModelId) {
      this.data.decisionModelId = remap(this.data.decisionModelId) ?? null;
    }

    if (this.data.favoriteModels?.length) {
      this.data.favoriteModels = this.data.favoriteModels.map(fav => {
        const nextId = remap(fav.modelId);

        return nextId && nextId !== fav.modelId
          ? {...fav, modelId: nextId}
          : fav;
      });
    }

    this.save();
  }

  private adoptTelemetryOptOutMarker(): void {
    if (this.cloudOnly || this.data.telemetryEnabled !== undefined) return;

    try {
      if (existsSync(join(this.dataDir, 'telemetry-disabled'))) {
        this.data.telemetryEnabled = false;
      }
    } catch {
      // Best-effort; never fail settings load.
    }
  }

  private syncTelemetryOptOutMarker(): void {
    if (this.cloudOnly) return;

    try {
      const marker = join(this.dataDir, 'telemetry-disabled');

      if (this.telemetryEnabled) {
        if (!isTelemetryDisabledByEnv()) rmSync(marker, {force: true});
      } else {
        writeFileSync(marker, '1\n', 'utf8');
      }
    } catch {
      // Best-effort; never fail settings load/save.
    }
  }

  get policy(): ApprovalPolicy {
    return this.data.policy;
  }

  /** The saved rules that still parse; a hand-edited file can't smuggle in a malformed one. */
  get rules(): PermissionRule[] {
    return (this.data.rules ?? []).flatMap(r => {
      const raw = r as unknown as {
        match?: Record<string, unknown>;
        decision?: unknown;
      };

      let normalized: unknown = r;

      if (raw?.match && typeof raw.match === 'object') {
        const m = raw.match;

        if (m.kind === 'external' && 'project' in m && !('workspace' in m)) {
          const {project, ...rest} = m;
          normalized = {...raw, match: {...rest, workspace: project}};
        } else if (
          m.kind === 'app' &&
          (m.scope === 'project' || m.domain === 'project')
        ) {
          normalized = {
            ...raw,
            match: {
              ...m,
              ...(m.scope === 'project' && {scope: 'workspace'}),
              ...(m.domain === 'project' && {domain: 'workspace'}),
            },
          };
        }
      }

      const parsed = PermissionRule.safeParse(normalized);

      return parsed.success ? [parsed.data] : [];
    });
  }

  /** Saves rules, skipping ones already saved. A new rule replaces one with the same match and the other decision. */
  addRules(rules: readonly PermissionRule[]): void {
    let saved = this.rules;

    for (const rule of rules) {
      const valid = PermissionRule.parse(rule);

      saved = saved.filter(
        r => JSON.stringify(r.match) !== JSON.stringify(valid.match),
      );

      saved.push(valid);
    }

    this.data.rules = saved;
    this.save();
  }

  removeRule(rule: PermissionRule): void {
    this.data.rules = this.rules.filter(r => !sameRule(r, rule));
    this.save();
  }

  get sandbox(): boolean {
    return this.data.sandbox ?? true;
  }

  get network(): NetworkAccess {
    return this.data.network ?? 'full';
  }

  get defaultModelId(): string | null {
    return this.data.defaultModelId;
  }

  /** Models pinned at the top of the composer picker, filtered to models that still exist. */
  get favoriteModels(): FavoriteModel[] {
    return (this.data.favoriteModels ?? []).filter(f =>
      Boolean(this.model(f.modelId)),
    );
  }

  /** Saved favorite defaults for a model, when that model is pinned. */
  favoriteModel(modelId: string | null | undefined): FavoriteModel | undefined {
    if (!modelId) return undefined;

    return this.favoriteModels.find(f => f.modelId === modelId);
  }

  /** The model the user picked for quick background jobs, if it's still enabled and usable on this host. */
  get smallModel(): ModelConfig | undefined {
    return this.usableModel(this.data.smallModelId);
  }

  /** The model the user picked for subagents, if it's still enabled and usable on this host. */
  get subagentModel(): ModelConfig | undefined {
    return this.usableModel(this.data.subagentModelId);
  }

  /** The model a thread's subagents run on: its own pick if still enabled and usable, else the app's; undefined for the thread's. */
  subagentModelFor(
    threadPick: string | null | undefined,
  ): ModelConfig | undefined {
    return this.usableModel(threadPick) ?? this.subagentModel;
  }

  get messageWhileRunning(): MessageWhileRunning {
    return this.data.messageWhileRunning ?? 'steer';
  }

  get pushSnapshots(): boolean {
    return this.data.pushSnapshots ?? false;
  }

  get subagentAccess(): SubagentAccess {
    return this.data.subagentAccess ?? 'thread';
  }

  get subagentMaxSteps(): number {
    return this.data.subagentMaxSteps ?? HARNESS_DEFAULTS.subagentMaxSteps;
  }

  get subagentTimeoutMinutes(): number {
    return (
      this.data.subagentTimeoutMinutes ??
      HARNESS_DEFAULTS.subagentTimeoutMinutes
    );
  }

  get subagentMaxConcurrent(): number {
    return (
      this.data.subagentMaxConcurrent ?? HARNESS_DEFAULTS.subagentMaxConcurrent
    );
  }

  get memoryAskFirst(): boolean {
    return this.data.memoryAskFirst ?? false;
  }

  get autoWorktrees(): boolean {
    return this.data.autoWorktrees ?? true;
  }

  get autoThreads(): boolean {
    return this.data.autoThreads ?? true;
  }

  get startThreadsIn(): 'checkout' | 'worktree' {
    return this.data.startThreadsIn ?? 'checkout';
  }

  get autoPullDefaultBranch(): boolean {
    return this.data.autoPullDefaultBranch ?? false;
  }

  get promptSuggestions(): boolean {
    return this.data.promptSuggestions ?? true;
  }

  get commitAttribution(): boolean {
    return this.data.commitAttribution ?? false;
  }

  get worktreeCopy(): readonly string[] {
    return this.data.worktreeCopy ?? DEFAULT_WORKTREE_COPY;
  }

  get theme(): string {
    return this.data.theme ?? 'n8n';
  }

  setTheme(theme: string): void {
    this.data.theme = theme;
    this.save();
  }

  get iconTheme(): string {
    return this.data.iconTheme ?? 'default';
  }

  setIconTheme(iconTheme: string): void {
    this.data.iconTheme = iconTheme;
    this.save();
  }

  get memoryWatch(): 'on' | 'shadow' | 'off' {
    return this.data.memoryWatch ?? 'on';
  }

  get maxSteps(): number {
    return this.data.maxSteps ?? HARNESS_DEFAULTS.maxSteps;
  }

  get maxImages(): number {
    return this.data.maxImages ?? HARNESS_DEFAULTS.maxImages;
  }

  get botTeamMaxDepth(): number {
    return this.data.botTeamMaxDepth ?? DEFAULT_BOT_TEAM_MAX_DEPTH;
  }

  /** Whether a feature still being built is on: the user's choice, else the environment's default, else off. */
  featureFlag(id: FeatureFlagId): boolean {
    return this.data.featureFlags?.[id] ?? this.flagDefaults?.[id] ?? false;
  }

  get featureFlags(): FeatureFlags {
    return Object.fromEntries(
      FeatureFlagId.options.map(id => [id, this.featureFlag(id)]),
    ) as FeatureFlags;
  }

  get archiveRetentionDays(): number {
    return this.data.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
  }

  get turnHistoryBytes(): number {
    return (this.data.turnHistoryMB ?? 50) * 1024 * 1024;
  }

  get telemetryEnabled(): boolean {
    return this.data.telemetryEnabled ?? true;
  }

  /** Every secret value saved here, decrypted, so other stores can refuse to save a copy of one in plain text. */
  *secretValues(): Generator<string> {
    const a = this.auth;
    const encrypted = [
      ...Object.values(a.credentials ?? {}),
      a.daytona?.apiKey,
      a.daytona?.gitToken,
      ...Object.values(a.mcpSecrets ?? {}),
    ];

    for (const value of encrypted) {
      const plain = this.decrypt(value);
      if (!plain) continue;
      yield plain;

      if (plain.startsWith('{')) {
        try {
          const parsed = chatGptOAuthSchema.safeParse(JSON.parse(plain));

          if (parsed.success) {
            yield parsed.data.access;
            yield parsed.data.refresh;
            yield parsed.data.idToken;
          }
        } catch {
          // Not JSON; ignore.
        }
      }
    }

    for (const encHeaders of Object.values(a.credentialHeaders ?? {})) {
      const plain = this.decrypt(encHeaders);
      if (!plain) continue;

      try {
        const parsed = JSON.parse(plain) as unknown;

        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const v of Object.values(parsed as Record<string, unknown>)) {
            if (typeof v === 'string' && v.length >= 8) {
              yield v;
            }
          }
        }
      } catch {
        // Ignore malformed entries.
      }
    }
  }

  /** Daytona's connection, decrypted, or undefined when no API key is saved. */
  get daytona():
    | {apiKey: string; apiUrl?: string; gitToken?: string}
    | undefined {
    const d = this.data.daytona;
    const apiKey = this.decrypt(this.auth.daytona?.apiKey);
    if (!apiKey) return undefined;
    const gitToken = this.decrypt(this.auth.daytona?.gitToken);

    return {
      apiKey,
      ...(d?.apiUrl && {apiUrl: d.apiUrl}),
      ...(gitToken && {gitToken}),
    };
  }

  /** The GitHub token cloud machines clone and push with, decrypted; saved apart from the Daytona key. */
  get gitToken(): string | undefined {
    return this.decrypt(this.auth.daytona?.gitToken) || undefined;
  }

  /** Account-wide default for where new threads run (`cloud` on cloud-only hosts, `local` by default on desktop). */
  get defaultPlacement(): 'local' | 'cloud' {
    if (this.cloudOnly) return 'cloud';

    return this.data.daytona?.defaultPlacement ?? 'local';
  }

  /** Account-wide default cloud sandbox machine size (`medium` when unset). */
  get machineSize(): 'small' | 'medium' | 'large' {
    return this.data.daytona?.machineSize ?? 'medium';
  }

  /** The model the user picked for observational memory, if it's still enabled and usable on this host. */
  get observerModel(): ModelConfig | undefined {
    return this.usableModel(this.data.observerModelId);
  }

  /** The model the user picked for Auto approval decisions, if it's still enabled and usable on this host. */
  get decisionModel(): ModelConfig | undefined {
    return this.usableModel(this.data.decisionModelId);
  }

  private catalog: Catalog = {};
  private available?: Map<string, ModelConfig>;
  private discoveredByCredential = new Map<string, Map<string, CatalogModel>>();

  private hydrateDiscoveredModels(): void {
    this.discoveredByCredential.clear();

    for (const c of this.data.credentials) {
      if (c.discoveredModels && c.discoveredModels.length > 0) {
        this.discoveredByCredential.set(
          c.id,
          new Map(c.discoveredModels.map(m => [m.id, m])),
        );
      }
    }
  }

  setCatalog(catalog: Catalog): void {
    this.catalog = catalog;
    this.available = undefined;
  }

  private catalogIds(c: StoredCredential): string[] {
    if (!this.credentialHasAuth(c.id)) return [];
    // Filtered here too: a list saved by an earlier version still holds the batch routes.
    if (c.providerId === BIFROST_PROVIDER_ID)
      return (c.gatewayModelIds ?? []).filter(isBifrostChatModel);

    if (
      this.isSubscriptionCredential(c) &&
      c.subscriptionModelIds &&
      c.subscriptionModelIds.length > 0
    ) {
      return c.subscriptionModelIds;
    }

    if (
      c.adapter === 'openai-compatible' &&
      !this.isSubscriptionCredential(c) &&
      c.discoveredModelIds &&
      c.discoveredModelIds.length > 0
    ) {
      return c.discoveredModelIds;
    }

    const provider = this.catalog[c.providerId];
    if (provider?.adapter !== c.adapter) return [];

    if (c.authKind === 'chatgpt-subscription') {
      const supported = provider.models.filter(m =>
        isChatGptSubscriptionModel(m.id),
      );

      if (supported.length > 0) return supported.map(m => m.id);
    }

    return provider.models.map(m => m.id);
  }

  private isSubscriptionCredential(
    c: Pick<StoredCredential, 'authKind'> | undefined,
  ): c is {authKind: 'claude-subscription' | 'chatgpt-subscription'} {
    return (
      c?.authKind === 'claude-subscription' ||
      c?.authKind === 'chatgpt-subscription'
    );
  }

  private catalogModelIdForCredential(
    c: Pick<StoredCredential, 'id' | 'providerId' | 'authKind'>,
    modelId: string,
  ): string {
    if (this.isSubscriptionCredential(c)) return `${c.authKind}/${modelId}`;
    if (c.providerId === 'custom')
      return `custom/${c.id}/${c.providerId}/${modelId}`;
    if (isLocalProvider(c.providerId))
      return `${c.providerId}/${c.id}/${modelId}`;

    return `${c.providerId}/${modelId}`;
  }

  private providerModelIds(c: StoredCredential): Set<string> {
    return new Set(
      this.catalogIds(c).map(id => this.catalogModelIdForCredential(c, id)),
    );
  }

  /**
   * A model with the rates it should be priced at: for one an OpenAI-compatible endpoint lists (a LiteLLM proxy's own
   * prices), only what its connection's discovery lists now, so a price saved from an earlier endpoint or an older
   * listing never outlives it; any other model keeps its own.
   */
  private withDiscoveredPrice(m: ModelConfig): ModelConfig {
    if (m.source !== 'catalog' || m.adapter !== 'openai-compatible') return m;
    if (!m.credentialId) return m;
    const cost = this.discoveredByCredential
      .get(m.credentialId)
      ?.get(m.modelId)?.cost;

    const {price: _saved, ...rest} = m;

    return cost ? {...rest, price: endpointPrice(cost)} : rest;
  }

  private isExcludedCatalogModel(
    m: ModelConfig,
    c: StoredCredential | undefined,
  ): boolean {
    if (m.source !== 'catalog' || !c) return false;

    if (
      m.providerId === BIFROST_PROVIDER_ID &&
      c.gatewayModelIds &&
      !c.gatewayModelIds.includes(m.modelId)
    ) {
      return true;
    }

    if (this.isSubscriptionCredential(c)) {
      if (c.subscriptionModelIds && c.subscriptionModelIds.length > 0) {
        return !c.subscriptionModelIds.includes(m.modelId);
      }

      if (
        c.authKind === 'chatgpt-subscription' &&
        !isChatGptSubscriptionModel(m.modelId) &&
        (this.catalog[c.providerId]?.models.some(pm =>
          isChatGptSubscriptionModel(pm.id),
        ) ??
          false)
      ) {
        return true;
      }
    }

    return false;
  }

  // Keep saved preferences and custom endpoints. The connection supplies the other models.
  private modelIndex(): Map<string, ModelConfig> {
    if (this.available) return this.available;
    const models = new Map<string, ModelConfig>();

    for (const m of this.data.models) {
      const c = this.data.credentials.find(c => c.id === m.credentialId);
      if (this.isExcludedCatalogModel(m, c)) continue;
      const fastMode = modelFastMode(this.catalog, m);
      const priced = this.withDiscoveredPrice(m);
      models.set(m.id, fastMode ? {...priced, fastMode} : priced);
    }

    for (const c of this.data.credentials) {
      for (const id of this.catalogIds(c)) {
        const fullId = this.catalogModelIdForCredential(c, id);
        if (models.has(fullId)) continue;
        const config =
          c.providerId === BIFROST_PROVIDER_ID
            ? configFromBifrostModel(id, this.catalog)
            : (configFromCatalog(this.catalog, c.providerId, id) ??
              (this.isSubscriptionCredential(c)
                ? this.configFromDiscoveredSubscriptionModel(
                    c,
                    this.discoveredByCredential.get(c.id)?.get(id),
                  )
                : c.adapter === 'openai-compatible'
                  ? configFromOpenAICompatibleModel(
                      c.providerId,
                      c.name,
                      id,
                      this.catalog,
                      this.discoveredByCredential.get(c.id)?.get(id),
                      c.baseURL,
                    )
                  : undefined));

        if (config)
          models.set(fullId, {...config, id: fullId, credentialId: c.id});
      }
    }

    this.available = models;

    return models;
  }

  get models(): readonly ModelConfig[] {
    return [...this.modelIndex().values()];
  }

  get credentials(): readonly StoredCredential[] {
    return this.data.credentials;
  }

  model(id: string | null | undefined): ModelConfig | undefined {
    return id ? this.modelIndex().get(id) : undefined;
  }

  /** True when `model` can actually be called from this host (filters out Claude subscriptions from another host, or on a host whose machine isn't its user's own). */
  isModelUsable(model: ModelConfig | undefined): boolean {
    if (!model) return false;
    const credential = this.data.credentials.find(
      c => c.id === model.credentialId,
    );

    if (credential && this.isSubscriptionCredential(credential)) {
      return Boolean(this.subscriptionFor(credential));
    }

    return true;
  }

  private usableModel(id: string | null | undefined): ModelConfig | undefined {
    const model = this.model(id);

    return this.isModelUsable(model) ? model : undefined;
  }

  /** Enabled models callable on this host. Keeps `models` intact for Settings UI while letting runtime pickers skip unusable subscriptions. */
  get usableModels(): readonly ModelConfig[] {
    return this.models.filter(m => this.isModelUsable(m));
  }

  /** The model for a thread: its own if usable, else the default if usable, else the first usable, falling back to any enabled model. */
  modelFor(id: string | null | undefined): ModelConfig | undefined {
    return (
      this.usableModel(id) ??
      this.usableModel(this.data.defaultModelId) ??
      this.usableModels[0] ??
      this.model(id) ??
      this.model(this.data.defaultModelId) ??
      this.models[0]
    );
  }

  /**
   * Everything needed to call a model. A credential's key only ever goes to that credential's endpoint:
   * the model's own base URL and the environment are ignored once a credential is chosen,
   * so neither a model nor a stray environment variable can redirect or substitute a saved key.
   */
  connection(
    id: string,
  ):
    | {config: ModelConfig; keys: ModelKeys; env: NodeJS.ProcessEnv}
    | undefined {
    const model = this.model(id);
    if (!model) return undefined;
    const credential = this.data.credentials.find(
      c => c.id === model.credentialId,
    );

    if (!credential) return {config: model, keys: {}, env: process.env};

    if (
      credential.authKind === 'claude-subscription' ||
      credential.authKind === 'chatgpt-subscription'
    ) {
      const subscription = this.subscriptionFor(credential);
      if (!subscription) return undefined;

      return {
        config: {...model, baseURL: credential.baseURL},
        keys: {subscription},
        env: {},
      };
    }

    const apiKey = this.decrypt(this.auth.credentials?.[credential.id]);
    const headers = this.credentialHeaders(credential.id);
    const isBifrost = credential.providerId === BIFROST_PROVIDER_ID;
    const adapter = isBifrost
      ? bifrostAdapterForModel(model.modelId)
      : model.adapter;

    const baseURL =
      isBifrost && credential.baseURL
        ? bifrostEndpointForAdapter(credential.baseURL, adapter)
        : credential.baseURL;

    return {
      config: {...model, adapter, baseURL},
      keys: {
        model: apiKey,
        ...(headers ? {headers} : {}),
        ...(credential.adapter === 'google-vertex' && !apiKey
          ? {project: credential.project, location: credential.location}
          : {}),
        ...(!apiKey &&
        isKeylessOpenAICompatible(credential.providerId, credential.adapter) &&
        Boolean(credential.baseURL)
          ? {keyless: true}
          : {}),
      },
      env: {},
    };
  }

  /** Returns the legacy workspace folder, if any, and forgets it. */
  takeLegacyWorkspace(): string | null {
    const dir = this.data.workspace ?? null;

    if (this.data.workspace !== undefined) {
      delete this.data.workspace;
      this.save();
    }

    return dir && existsSync(dir) ? dir : null;
  }

  update(u: SettingsUpdate): void {
    if (u.policy !== undefined) this.data.policy = u.policy;
    if (u.sandbox !== undefined) this.data.sandbox = u.sandbox;
    if (u.network !== undefined) this.data.network = u.network;
    if (u.messageWhileRunning !== undefined)
      this.data.messageWhileRunning = u.messageWhileRunning;
    if (u.pushSnapshots !== undefined)
      this.data.pushSnapshots = u.pushSnapshots;
    if (u.subagentAccess !== undefined)
      this.data.subagentAccess = u.subagentAccess;
    if (u.subagentMaxSteps !== undefined)
      this.data.subagentMaxSteps = u.subagentMaxSteps;
    if (u.subagentTimeoutMinutes !== undefined)
      this.data.subagentTimeoutMinutes = u.subagentTimeoutMinutes;
    if (u.subagentMaxConcurrent !== undefined)
      this.data.subagentMaxConcurrent = u.subagentMaxConcurrent;
    if (u.memoryAskFirst !== undefined)
      this.data.memoryAskFirst = u.memoryAskFirst;
    if (u.autoWorktrees !== undefined)
      this.data.autoWorktrees = u.autoWorktrees;
    if (u.autoThreads !== undefined) this.data.autoThreads = u.autoThreads;
    if (u.startThreadsIn !== undefined)
      this.data.startThreadsIn = u.startThreadsIn;
    if (u.autoPullDefaultBranch !== undefined)
      this.data.autoPullDefaultBranch = u.autoPullDefaultBranch;
    if (u.promptSuggestions !== undefined)
      this.data.promptSuggestions = u.promptSuggestions;
    if (u.commitAttribution !== undefined)
      this.data.commitAttribution = u.commitAttribution;
    if (u.worktreeCopy !== undefined)
      this.data.worktreeCopy = u.worktreeCopy
        .map(p => p.trim())
        .filter(Boolean);
    if (u.archiveRetentionDays !== undefined)
      this.data.archiveRetentionDays = u.archiveRetentionDays;
    if (u.turnHistoryMB !== undefined)
      this.data.turnHistoryMB = u.turnHistoryMB;
    if (u.maxSteps !== undefined) this.data.maxSteps = u.maxSteps;
    if (u.maxImages !== undefined) this.data.maxImages = u.maxImages;
    if (u.botTeamMaxDepth !== undefined)
      this.data.botTeamMaxDepth = u.botTeamMaxDepth;
    if (u.featureFlags)
      this.data.featureFlags = {...this.data.featureFlags, ...u.featureFlags};

    if (u.telemetryEnabled !== undefined) {
      this.data.telemetryEnabled = u.telemetryEnabled;
      this.syncTelemetryOptOutMarker();
    }

    if (
      u.daytonaApiKey !== undefined ||
      u.daytonaApiUrl !== undefined ||
      u.gitToken !== undefined ||
      u.defaultPlacement !== undefined ||
      u.machineSize !== undefined
    ) {
      const d = {...this.data.daytona};
      const secrets = {...this.auth.daytona};

      const set = (field: 'apiKey' | 'gitToken', v: string | null) => {
        if (v?.trim()) secrets[field] = this.encrypt(v.trim());
        else delete secrets[field];
      };

      if (u.daytonaApiKey !== undefined) set('apiKey', u.daytonaApiKey);
      if (u.gitToken !== undefined) set('gitToken', u.gitToken);

      if (u.daytonaApiUrl !== undefined) {
        if (u.daytonaApiUrl?.trim()) d.apiUrl = u.daytonaApiUrl.trim();
        else delete d.apiUrl;
      }

      if (u.defaultPlacement !== undefined)
        d.defaultPlacement = u.defaultPlacement;
      if (u.machineSize !== undefined) d.machineSize = u.machineSize;

      this.data.daytona = d;
      this.auth.daytona = secrets;
    }

    if (u.defaultModelId !== undefined && this.model(u.defaultModelId))
      this.data.defaultModelId = u.defaultModelId;

    if (u.favoriteModels !== undefined) {
      const seen = new Set<string>();
      const next: FavoriteModel[] = [];

      for (const fav of u.favoriteModels) {
        if (seen.has(fav.modelId)) continue;
        const model = this.model(fav.modelId);
        if (!model) continue;
        seen.add(fav.modelId);
        const effort =
          fav.effort != null ? validEffort(model.reasoning, fav.effort) : null;

        // The full window is kept as a number: dropped, the favorite would fall back to the model's lower default cap.
        const contextLimit =
          fav.contextLimit != null
            ? Math.max(1000, Math.min(fav.contextLimit, model.contextWindow))
            : null;

        const fast = model.fastMode && fav.fast != null ? fav.fast : null;

        next.push({
          modelId: fav.modelId,
          ...(effort !== null ? {effort} : {}),
          ...(contextLimit !== null ? {contextLimit} : {}),
          ...(fast !== null ? {fast} : {}),
        });
      }

      this.data.favoriteModels = next;
    }

    for (const key of [
      'smallModelId',
      'subagentModelId',
      'observerModelId',
      'decisionModelId',
    ] as const) {
      const id = u[key];
      if (id === undefined) continue;
      if (id !== null && !this.model(id)) throw new Error('Model not found.');
      this.data[key] = id;
    }

    if (u.voiceModelId !== undefined) this.data.voiceModelId = u.voiceModelId;
    if (u.voiceName !== undefined) this.data.voiceName = u.voiceName;
    if (u.voiceSpokenReplies !== undefined)
      this.data.voiceSpokenReplies = u.voiceSpokenReplies;
    if (u.voiceInputMode !== undefined)
      this.data.voiceInputMode = u.voiceInputMode;

    this.save();
  }

  /** Saves a credential and connects the models of its provider that have none yet. */
  addCredential(
    input: CredentialInput,
    providers: Pick<ProviderSummary, 'id' | 'name' | 'adapter' | 'baseURL'>[],
  ): string {
    const provider = providers.find(p => p.id === input.providerId);
    if (!provider && input.providerId !== 'custom')
      throw new Error('Unknown provider.');
    const adapter = provider?.adapter ?? input.adapter ?? 'openai-compatible';
    const apiKey = input.apiKey?.trim();
    const project =
      adapter === 'google-vertex'
        ? input.project?.trim() || undefined
        : undefined;

    const location =
      adapter === 'google-vertex'
        ? input.location?.trim() || undefined
        : undefined;

    if (adapter === 'google-vertex') {
      if (!apiKey && !(project && location)) {
        throw new Error(
          'Enter an Express Mode API key, or both a Google Cloud project and location for ADC.',
        );
      }
    } else if (
      !apiKey &&
      !isKeylessOpenAICompatible(input.providerId, adapter)
    ) {
      throw new Error('Enter an API key.');
    }

    if (input.providerId === 'anthropic' && apiKey?.startsWith('sk-ant-oat')) {
      throw new Error(
        'Boxy does not use Claude setup tokens. Connect your Claude subscription instead, or paste an Anthropic API key.',
      );
    }

    const rawBaseURL = input.baseURL?.trim() || provider?.baseURL;
    const baseURL =
      rawBaseURL && input.providerId === BIFROST_PROVIDER_ID
        ? normalizeBifrostGatewayURL(rawBaseURL)
        : rawBaseURL && isLocalProvider(input.providerId)
          ? normalizeLocalBaseURL(input.providerId, rawBaseURL)
          : rawBaseURL;

    if (adapter === 'openai-compatible' && !baseURL)
      throw new Error(
        input.providerId === BIFROST_PROVIDER_ID
          ? 'Enter your Bifrost gateway URL.'
          : 'This provider needs a base URL.',
      );
    const problem = baseURL ? baseURLProblem(baseURL) : null;
    if (problem) throw new Error(problem);

    const normalizedHeaders = input.headers
      ? validateCustomHeaders(input.headers)
      : undefined;

    const credential: StoredCredential = {
      id: randomUUID(),
      name: input.name.trim() || provider?.name || 'Custom endpoint',
      providerId: input.providerId,
      adapter,
      baseURL,
      ...(project ? {project} : {}),
      ...(location ? {location} : {}),
    };

    this.data.credentials.push(credential);
    if (apiKey) this.setCredentialKey(credential.id, this.encrypt(apiKey));

    if (normalizedHeaders && Object.keys(normalizedHeaders).length > 0) {
      this.setCredentialHeaders(credential.id, normalizedHeaders);
    }

    for (const m of this.data.models) {
      const adapterMatch =
        credential.providerId === BIFROST_PROVIDER_ID
          ? isBifrostAdapterSupported(m.adapter)
          : m.adapter === credential.adapter;

      if (
        m.source === 'catalog' &&
        m.providerId === credential.providerId &&
        !m.id.startsWith('claude-subscription/') &&
        !m.id.startsWith('chatgpt-subscription/') &&
        adapterMatch &&
        // Also models whose credential's key can't be read, e.g. one the OS keychain encrypted before keys moved to
        // auth.json: otherwise adding the key again leaves them on the old, keyless credential.
        (!m.credentialId || !this.credentialHasAuth(m.credentialId))
      ) {
        m.credentialId = credential.id;
      }
    }

    this.save();

    return credential.id;
  }

  private readonly chatgptRefreshes = new Map<string, Promise<string>>();

  /** Returns the decrypted JSON object for a subscription credential, if stored and readable. */
  subscriptionSecret(id: string): unknown {
    const raw = this.decrypt(this.auth.credentials?.[id]);
    if (!raw) return undefined;

    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }

  /** Validates that `credentialId` exists and matches the subscription provider and auth kind before reconnecting. */
  assertSubscriptionReconnectTarget(
    credentialId: string,
    providerId: 'anthropic' | 'openai',
    authKind: 'claude-subscription' | 'chatgpt-subscription',
  ): void {
    const existing = this.data.credentials.find(c => c.id === credentialId);
    if (!existing) throw new Error('Credential not found.');

    if (
      existing.authKind !== 'claude-subscription' &&
      existing.authKind !== 'chatgpt-subscription'
    ) {
      throw new Error(
        'Cannot reconnect a non-subscription credential as a subscription.',
      );
    }

    if (existing.providerId !== providerId || existing.authKind !== authKind) {
      throw new Error('Credential does not match this subscription provider.');
    }
  }

  /** Saves a new subscription credential or updates an existing one on reconnect. */
  saveSubscriptionCredential(input: {
    providerId: 'anthropic' | 'openai';
    authKind: 'claude-subscription' | 'chatgpt-subscription';
    accountEmail?: string;
    accountPlan?: string;
    secretJson: string;
    credentialId?: string;
  }): string {
    if (input.credentialId) {
      this.assertSubscriptionReconnectTarget(
        input.credentialId,
        input.providerId,
        input.authKind,
      );

      const existing = this.data.credentials.find(
        c => c.id === input.credentialId,
      )!;

      this.chatgptRefreshes.delete(existing.id);
      existing.authKind = input.authKind;
      existing.accountEmail = input.accountEmail;
      existing.accountPlan = input.accountPlan;
      existing.hostId = this.installHostId;
      delete existing.subscriptionModelIds;
      delete existing.discoveredModels;
      this.discoveredByCredential.delete(existing.id);
      delete existing.check;
      this.setCredentialKey(existing.id, this.encrypt(input.secretJson));
      this.save();

      return existing.id;
    }

    const defaultName =
      input.providerId === 'anthropic'
        ? 'Claude subscription'
        : 'ChatGPT subscription';

    const credential: StoredCredential = {
      id: randomUUID(),
      name: this.uniqueSubscriptionName(defaultName, input.accountEmail),
      providerId: input.providerId,
      adapter: input.providerId,
      authKind: input.authKind,
      hostId: this.installHostId,
      ...(input.accountEmail ? {accountEmail: input.accountEmail} : {}),
      ...(input.accountPlan ? {accountPlan: input.accountPlan} : {}),
    };

    this.data.credentials.push(credential);
    this.setCredentialKey(credential.id, this.encrypt(input.secretJson));

    // Subscription models live in their own `<authKind>/<modelId>` namespace, so only
    // adopt unbound models from that same subscription namespace - never API-key catalog models.
    const adopted: Record<string, string | null> = {};
    const prefix = `${credential.authKind}/`;

    for (const m of this.data.models) {
      if (
        m.source === 'catalog' &&
        m.id.startsWith(prefix) &&
        m.providerId === credential.providerId &&
        m.adapter === credential.adapter &&
        (!m.credentialId || !this.credentialHasAuth(m.credentialId))
      ) {
        adopted[m.id] = m.credentialId ?? null;
        m.credentialId = credential.id;
      }
    }

    if (Object.keys(adopted).length > 0) {
      credential.adoptedModelBindings = adopted;
    }

    this.save();

    return credential.id;
  }

  private uniqueSubscriptionName(
    baseName: string,
    accountEmail?: string,
  ): string {
    const used = new Set(
      this.data.credentials.map(c => c.name.trim().toLowerCase()),
    );

    if (!used.has(baseName.toLowerCase())) return baseName;

    const email = accountEmail?.trim();

    if (email) {
      const withEmail = `${baseName} (${email})`;
      if (!used.has(withEmail.toLowerCase())) return withEmail;
    }

    let n = 2;
    while (used.has(`${baseName} ${n}`.toLowerCase())) n += 1;

    return `${baseName} ${n}`;
  }

  /**
   * Updates refreshed subscription metadata and auth payload without clearing check state; returns the current fingerprint.
   * Writes only when account identity, configDir, email, or plan changed so `checkedAt` churn does not invalidate in-flight checks.
   */
  refreshSubscriptionMetadata(
    id: string,
    input: {
      accountEmail?: string;
      accountPlan?: string;
      secretJson: string;
    },
    expectedFingerprint?: string,
  ): string | undefined {
    const existing = this.data.credentials.find(c => c.id === id);

    if (!existing || existing.authKind !== 'claude-subscription') {
      return undefined;
    }

    if (
      expectedFingerprint !== undefined &&
      this.credentialFingerprint(existing) !== expectedFingerprint
    ) {
      return undefined;
    }

    const currentAuth = claudeCliAuthSchema.safeParse(
      this.subscriptionSecret(id),
    ).data;

    let nextAuth: ReturnType<typeof claudeCliAuthSchema.safeParse>['data'];

    try {
      nextAuth = claudeCliAuthSchema.safeParse(
        JSON.parse(input.secretJson),
      ).data;
    } catch {
      nextAuth = undefined;
    }

    const changed =
      existing.accountEmail !== input.accountEmail ||
      existing.accountPlan !== input.accountPlan ||
      !currentAuth ||
      !nextAuth ||
      currentAuth.accountId !== nextAuth.accountId ||
      currentAuth.configDir !== nextAuth.configDir ||
      currentAuth.email !== nextAuth.email ||
      currentAuth.plan !== nextAuth.plan;

    if (changed) {
      existing.accountEmail = input.accountEmail;
      existing.accountPlan = input.accountPlan;
      this.setCredentialKey(existing.id, this.encrypt(input.secretJson));
      this.save();
    }

    return this.credentialFingerprint(existing);
  }

  private configFromDiscoveredSubscriptionModel(
    c: StoredCredential,
    model: CatalogModel | undefined,
  ): ModelConfig | undefined {
    if (!model) return undefined;
    const provider = this.catalog[c.providerId] ?? {
      id: c.providerId,
      name: c.name,
      adapter: c.adapter,
      baseURL: c.baseURL,
    };

    return configFromCatalogModel(provider, model);
  }

  /** Returns previously discovered model IDs for a subscription credential, if any. */
  subscriptionModelIds(id: string): string[] | undefined {
    const credential = this.data.credentials.find(c => c.id === id);

    if (!this.isSubscriptionCredential(credential)) {
      return undefined;
    }

    return credential.subscriptionModelIds;
  }

  /** Returns previously discovered full model metadata for a subscription credential, if any. */
  subscriptionDiscoveredModels(id: string): CatalogModel[] | undefined {
    const credential = this.data.credentials.find(c => c.id === id);

    if (!this.isSubscriptionCredential(credential)) {
      return undefined;
    }

    return credential.discoveredModels?.length
      ? credential.discoveredModels
      : undefined;
  }

  /** Saves discovered subscription models without modifying check status or in-flight check state. */
  setSubscriptionModels(
    id: string,
    models: CatalogModel[],
    fingerprint: string,
  ): void {
    if (models.length === 0) return;
    const credential = this.data.credentials.find(c => c.id === id);

    if (
      !this.isSubscriptionCredential(credential) ||
      this.credentialFingerprint(credential) !== fingerprint
    ) {
      return;
    }

    this.discoveredByCredential.set(id, new Map(models.map(m => [m.id, m])));
    credential.subscriptionModelIds = models.map(m => m.id);
    credential.discoveredModels = models;
    this.available = undefined;
    this.save();
  }

  private isLocalSubscriptionUsable(credential: StoredCredential): boolean {
    if (credential.authKind !== 'claude-subscription') return true;
    if (!this.ownMachine) return false;

    if (credential.hostId && credential.hostId !== this.installHostId) {
      return false;
    }

    return true;
  }

  private subscriptionFor(
    credential: StoredCredential,
  ): ModelSubscription | undefined {
    if (credential.authKind === 'claude-subscription') {
      if (!this.isLocalSubscriptionUsable(credential)) return undefined;

      const parsed = claudeCliAuthSchema.safeParse(
        this.subscriptionSecret(credential.id),
      );

      if (!parsed.success) return undefined;

      return {
        kind: 'claude-cli',
        configDir: parsed.data.configDir,
        accountId: parsed.data.accountId,
      };
    }

    if (credential.authKind === 'chatgpt-subscription') {
      if (
        !chatGptOAuthSchema.safeParse(this.subscriptionSecret(credential.id))
          .success
      ) {
        return undefined;
      }

      const credentialId = credential.id;

      return {
        kind: 'chatgpt-oauth',
        getAccessToken: async (forceRefresh = false) => {
          const current = parseChatGptOAuth(
            this.subscriptionSecret(credentialId),
          );

          if (!forceRefresh && Date.now() < current.expires - 60_000) {
            return current.access;
          }

          const inflight = this.chatgptRefreshes.get(credentialId);
          if (inflight) return inflight;

          const sameChatGptAccount = (a: ChatGptOAuth, b: ChatGptOAuth) =>
            a.accountId === b.accountId && a.clientId === b.clientId;

          const pending = (async () => {
            // Re-read only auth storage before refreshing so a token already rotated
            // by another running copy of the app is reused without consuming settings.json
            // changes before AppContext.syncFromDisk() can invalidate live sessions.
            await this.refreshAuthOnly();

            const stillPresentBefore = this.data.credentials.find(
              c =>
                c.id === credentialId && c.authKind === 'chatgpt-subscription',
            );

            if (!stillPresentBefore) {
              throw new Error(
                'Reconnect your ChatGPT subscription in Settings → Models.',
              );
            }

            const latestBefore = chatGptOAuthSchema.safeParse(
              this.subscriptionSecret(credentialId),
            ).data;

            if (!latestBefore || !sameChatGptAccount(latestBefore, current)) {
              throw new Error(
                'Reconnect your ChatGPT subscription in Settings → Models.',
              );
            }

            const freshEnough = Date.now() < latestBefore.expires - 60_000;

            if (
              (!forceRefresh && freshEnough) ||
              (forceRefresh &&
                freshEnough &&
                latestBefore.access !== current.access)
            ) {
              return latestBefore.access;
            }

            let refreshed: ChatGptOAuth;

            try {
              refreshed = await chatgptRefresh(latestBefore);
            } catch (err) {
              // Another process may have won a concurrent refresh and still be flushing
              // the rotated token to disk; poll auth.json briefly before failing.
              for (const waitMs of [0, 50, 150, 300]) {
                if (waitMs > 0) await delay(waitMs);
                await this.refreshAuthOnly();
                const latestAfterError = chatGptOAuthSchema.safeParse(
                  this.subscriptionSecret(credentialId),
                ).data;

                if (
                  latestAfterError &&
                  sameChatGptAccount(latestAfterError, latestBefore) &&
                  latestAfterError.access !== latestBefore.access &&
                  Date.now() < latestAfterError.expires - 60_000
                ) {
                  return latestAfterError.access;
                }
              }

              throw err;
            }

            await this.refreshAuthOnly();

            const stillPresent = this.data.credentials.find(
              c =>
                c.id === credentialId && c.authKind === 'chatgpt-subscription',
            );

            if (!stillPresent) {
              throw new Error(
                'Reconnect your ChatGPT subscription in Settings → Models.',
              );
            }

            const latest = chatGptOAuthSchema.safeParse(
              this.subscriptionSecret(credentialId),
            ).data;

            if (!latest || !sameChatGptAccount(latest, latestBefore)) {
              throw new Error(
                'Reconnect your ChatGPT subscription in Settings → Models.',
              );
            }

            if (latest.refresh !== latestBefore.refresh) {
              return latest.access;
            }

            this.setCredentialKey(
              credentialId,
              this.encrypt(JSON.stringify(refreshed)),
            );

            this.saveAuthOnly();

            return refreshed.access;
          })().finally(() => {
            if (this.chatgptRefreshes.get(credentialId) === pending) {
              this.chatgptRefreshes.delete(credentialId);
            }
          });

          this.chatgptRefreshes.set(credentialId, pending);

          return pending;
        },
      };
    }

    return undefined;
  }

  private credentialHasAuth(id: string): boolean {
    const c = this.data.credentials.find(x => x.id === id);

    if (
      c?.authKind === 'claude-subscription' ||
      c?.authKind === 'chatgpt-subscription'
    ) {
      return Boolean(this.subscriptionFor(c));
    }

    if (this.decrypt(this.auth.credentials?.[id])) return true;

    return Boolean(
      (c?.adapter === 'google-vertex' && c.project && c.location) ||
      (c && isKeylessOpenAICompatible(c.providerId, c.adapter) && c.baseURL),
    );
  }

  private credentialFingerprint(c: StoredCredential): string {
    if (c.authKind === 'chatgpt-subscription') {
      const parsed = chatGptOAuthSchema.safeParse(
        this.subscriptionSecret(c.id),
      ).data;

      if (parsed) {
        return `${c.authKind}\n${parsed.accountId}\n${parsed.clientId}\n${parsed.idToken}`;
      }
    }

    return `${c.authKind ?? ''}\n${this.auth.credentials?.[c.id]}\n${this.auth.credentialHeaders?.[c.id] ?? ''}\n${c.baseURL ?? ''}\n${c.project ?? ''}\n${c.location ?? ''}`;
  }

  updateCredential(id: string, u: CredentialUpdate): void {
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential) throw new Error('Credential not found.');

    if (
      (credential.authKind === 'claude-subscription' ||
        credential.authKind === 'chatgpt-subscription') &&
      (u.apiKey !== undefined ||
        u.baseURL !== undefined ||
        u.headers !== undefined)
    ) {
      throw new Error(
        'Subscription credentials cannot be edited with an API key, custom endpoint, or custom headers. Reconnect your subscription in Settings → Models.',
      );
    }

    const nextHeaders =
      u.headers !== undefined ? validateCustomHeaders(u.headers) : undefined;

    // Validate all inputs before mutating the credential so a rejected update never leaves partial state behind.
    let nextBaseURL: string | undefined = credential.baseURL;
    let baseURLChanged = false;

    if (u.baseURL !== undefined) {
      const normalized =
        credential.providerId === BIFROST_PROVIDER_ID && u.baseURL.trim()
          ? normalizeBifrostGatewayURL(u.baseURL)
          : isLocalProvider(credential.providerId) && u.baseURL.trim()
            ? normalizeLocalBaseURL(credential.providerId, u.baseURL)
            : u.baseURL.trim();

      if ((normalized || undefined) !== credential.baseURL) {
        if (!normalized && credential.adapter === 'openai-compatible')
          throw new Error(
            credential.providerId === BIFROST_PROVIDER_ID
              ? 'Enter your Bifrost gateway URL.'
              : 'This provider needs a base URL.',
          );
        const problem = normalized ? baseURLProblem(normalized) : null;
        if (problem) throw new Error(problem);
        // Otherwise the stored key could be pointed at a server it was never meant for.
        if (this.decrypt(this.auth.credentials?.[id]) && !u.apiKey?.trim())
          throw new Error(
            "Enter the key again when changing a credential's endpoint.",
          );
        // Otherwise saved custom headers (which may hold auth tokens) could be sent to a different server.
        const existingHeaders = this.credentialHeaders(id);
        if (
          existingHeaders &&
          Object.keys(existingHeaders).length > 0 &&
          u.headers === undefined
        )
          throw new Error(
            "Re-enter or clear custom headers when changing a credential's endpoint.",
          );
        nextBaseURL = normalized || undefined;
        baseURLChanged = true;
      }
    }

    const trimmedApiKey = u.apiKey?.trim();

    if (
      trimmedApiKey &&
      credential.providerId === 'anthropic' &&
      trimmedApiKey.startsWith('sk-ant-oat')
    ) {
      throw new Error(
        'Boxy does not use Claude setup tokens. Connect your Claude subscription instead, or paste an Anthropic API key.',
      );
    }

    if (u.name?.trim()) credential.name = u.name.trim();

    if (baseURLChanged) {
      credential.baseURL = nextBaseURL;
      delete credential.check;
      delete credential.discoveredModelIds;
      delete credential.discoveredModels;
      this.discoveredByCredential.delete(id);
      this.available = undefined;
    }

    if (credential.adapter === 'google-vertex') {
      if (u.project !== undefined) {
        const next = u.project.trim() || undefined;

        if (next !== credential.project) {
          credential.project = next;
          delete credential.check;
        }
      }

      if (u.location !== undefined) {
        const next = u.location.trim() || undefined;

        if (next !== credential.location) {
          credential.location = next;
          delete credential.check;
        }
      }
    }

    if (u.apiKey !== undefined) {
      if (trimmedApiKey) {
        this.setCredentialKey(id, this.encrypt(trimmedApiKey));
        delete credential.check;
        delete credential.discoveredModelIds;
        delete credential.discoveredModels;
        this.discoveredByCredential.delete(id);
        this.available = undefined;
      } else if (
        (credential.adapter === 'google-vertex' &&
          credential.project &&
          credential.location) ||
        (isKeylessOpenAICompatible(credential.providerId, credential.adapter) &&
          Boolean(credential.baseURL))
      ) {
        this.setCredentialKey(id, undefined);
        delete credential.check;
        delete credential.discoveredModelIds;
        delete credential.discoveredModels;
        this.discoveredByCredential.delete(id);
        this.available = undefined;
      }
    }

    if (nextHeaders !== undefined) {
      const prevHeaders = this.credentialHeaders(id) ?? {};
      const changed =
        JSON.stringify(prevHeaders) !== JSON.stringify(nextHeaders);

      if (changed) {
        this.setCredentialHeaders(
          id,
          Object.keys(nextHeaders).length > 0 ? nextHeaders : undefined,
        );

        if (credential.providerId === BIFROST_PROVIDER_ID) {
          credential.gatewayModelIds = [];
        }

        delete credential.check;
        delete credential.discoveredModelIds;
        delete credential.discoveredModels;
        this.discoveredByCredential.delete(id);
        this.available = undefined;
      }
    }

    this.save();
  }

  /** Remove this connection and its saved models. Keep selections that another key still supplies. */
  removeCredential(id: string, keepModels = false): void {
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential) return;
    const removed = this.providerModelIds(credential);
    this.checking.delete(id);
    this.chatgptRefreshes.delete(id);
    this.discoveredByCredential.delete(id);
    this.data.credentials = this.data.credentials.filter(c => c.id !== id);
    this.setCredentialKey(id, undefined);
    this.setCredentialHeaders(id, undefined);

    const adopted = credential.adoptedModelBindings;
    const remainingCredIds = new Set(this.data.credentials.map(c => c.id));

    for (const other of this.data.credentials) {
      if (!other.adoptedModelBindings) continue;

      for (const [modelId, prev] of Object.entries(
        other.adoptedModelBindings,
      )) {
        if (prev !== id) continue;

        if (adopted && Object.hasOwn(adopted, modelId)) {
          other.adoptedModelBindings[modelId] = adopted[modelId] ?? null;
        } else if (credential.authKind) {
          delete other.adoptedModelBindings[modelId];
        }
      }

      if (Object.keys(other.adoptedModelBindings).length === 0) {
        delete other.adoptedModelBindings;
      }
    }

    if (keepModels) {
      for (const m of this.data.models) {
        if (m.credentialId !== id) continue;

        const prev =
          adopted && Object.hasOwn(adopted, m.id) ? adopted[m.id] : null;

        if (prev && remainingCredIds.has(prev)) m.credentialId = prev;
        else delete m.credentialId;
      }
    } else {
      this.data.models = this.data.models.filter(m => {
        if (m.credentialId !== id) return true;

        if (adopted && Object.hasOwn(adopted, m.id)) {
          const prev = adopted[m.id];
          if (prev && remainingCredIds.has(prev)) m.credentialId = prev;
          else delete m.credentialId;

          return true;
        }

        removed.add(m.id);

        return false;
      });
    }

    this.clearRemovedSelections(removed);
    this.save();
  }

  private clearRemovedSelections(removed: ReadonlySet<string>): void {
    this.available = undefined;

    for (const field of [
      'defaultModelId',
      'smallModelId',
      'subagentModelId',
      'observerModelId',
      'decisionModelId',
    ] as const) {
      const id = this.data[field];
      if (id && removed.has(id) && !this.model(id))
        this.data[field] =
          field === 'defaultModelId' ? (this.models[0]?.id ?? null) : null;
    }

    if (this.data.favoriteModels?.length) {
      this.data.favoriteModels = this.data.favoriteModels.filter(
        f => !removed.has(f.modelId) || Boolean(this.model(f.modelId)),
      );
    }
  }

  private setCredentialKey(id: string, key: string | undefined): void {
    const credential = this.data.credentials.find(c => c.id === id);
    if (
      credential?.providerId === BIFROST_PROVIDER_ID &&
      this.auth.credentials?.[id] !== undefined
    )
      credential.gatewayModelIds = [];
    const keys = {...this.auth.credentials};
    if (key) keys[id] = key;
    else delete keys[id];
    this.auth.credentials = keys;
  }

  credentialHeaders(id: string): Record<string, string> | undefined {
    const raw = this.decrypt(this.auth.credentialHeaders?.[id]);
    if (!raw) return undefined;

    try {
      const parsed = JSON.parse(raw) as unknown;

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
      }

      const entries = Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      );

      return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    } catch {
      return undefined;
    }
  }

  private setCredentialHeaders(
    id: string,
    headers: Record<string, string> | undefined,
  ): void {
    const next = {...this.auth.credentialHeaders};

    if (headers && Object.keys(headers).length > 0) {
      const encrypted = this.encrypt(JSON.stringify(headers));

      if (encrypted !== undefined) {
        next[id] = encrypted;
      } else {
        delete next[id];
      }
    } else {
      delete next[id];
    }

    this.auth.credentialHeaders =
      Object.keys(next).length > 0 ? next : undefined;
  }

  /** Enables models; ones already enabled are skipped. Returns the ids that were added. */
  addModels(inputs: AddModelInput[], catalog: Catalog): string[] {
    const added: string[] = [];

    for (const input of inputs) {
      let config: ModelConfig | undefined;

      if (input.kind === 'catalog') {
        if (input.providerId === BIFROST_PROVIDER_ID) {
          config = configFromBifrostModel(input.modelId, catalog);
          const adapter = config.adapter;
          config.credentialId =
            this.checkedCredential(input.credentialId, adapter) ??
            this.data.credentials.find(
              c => c.providerId === BIFROST_PROVIDER_ID,
            )?.id;
        } else {
          config = configFromCatalog(catalog, input.providerId, input.modelId);

          if (!config) {
            const explicit = input.credentialId
              ? this.data.credentials.find(c => c.id === input.credentialId)
              : undefined;

            const fallbackCred =
              explicit ??
              this.data.credentials.find(
                c =>
                  c.providerId === input.providerId &&
                  c.adapter === 'openai-compatible' &&
                  !this.isSubscriptionCredential(c),
              );

            const discoveredSubscription = input.credentialId
              ? explicit && this.isSubscriptionCredential(explicit)
                ? explicit
                : undefined
              : this.data.credentials.find(
                  c =>
                    c.providerId === input.providerId &&
                    this.isSubscriptionCredential(c) &&
                    this.discoveredByCredential.get(c.id)?.has(input.modelId),
                );

            if (discoveredSubscription) {
              const discoveredMeta = this.discoveredByCredential
                .get(discoveredSubscription.id)
                ?.get(input.modelId);

              config = this.configFromDiscoveredSubscriptionModel(
                discoveredSubscription,
                discoveredMeta,
              );

              if (config) {
                config.credentialId = discoveredSubscription.id;
              }
            }

            if (!config && fallbackCred?.adapter === 'openai-compatible') {
              const discoveredMeta = this.discoveredByCredential
                .get(fallbackCred.id)
                ?.get(input.modelId);

              config = configFromOpenAICompatibleModel(
                input.providerId,
                fallbackCred.name,
                input.modelId,
                catalog,
                discoveredMeta,
                fallbackCred.baseURL,
              );

              config.credentialId = fallbackCred.id;
            }

            if (!config) {
              throw new Error(
                `${input.providerId}/${input.modelId} is not in the model catalog.`,
              );
            }
          } else {
            const adapter = config.adapter;
            config.credentialId =
              this.checkedCredential(input.credentialId, adapter) ??
              this.data.credentials.find(
                c =>
                  c.providerId === config!.providerId &&
                  c.adapter === adapter &&
                  !this.isSubscriptionCredential(c),
              )?.id ??
              this.data.credentials.find(
                c =>
                  c.providerId === config!.providerId && c.adapter === adapter,
              )?.id;
          }
        }
      } else {
        const name = input.name.trim();
        const modelId = input.modelId.trim();
        if (!name || !modelId)
          throw new Error('A custom model needs a name and a model ID.');
        if (!Number.isFinite(input.contextWindow) || input.contextWindow < 1000)
          throw new Error('Context window must be at least 1000 tokens.');
        const credentialId = this.checkedCredential(input.credentialId);
        const credential = this.data.credentials.find(
          c => c.id === credentialId,
        );

        if (!credential)
          throw new Error(
            'Choose a credential for a custom model; it supplies the key and endpoint.',
          );
        config = configFromCustom(`custom/${randomUUID()}`, {
          name,
          modelId,
          adapter:
            credential.providerId === BIFROST_PROVIDER_ID
              ? bifrostAdapterForModel(modelId)
              : credential.adapter,
          contextWindow: Math.floor(input.contextWindow),
          reasoning: input.reasoning,
          price: input.price,
          capabilities: input.capabilities,
        });

        config.credentialId = credential.id;
      }

      if (input.kind === 'catalog' && config.credentialId) {
        const endpoint = this.data.credentials.find(
          c => c.id === config.credentialId,
        );

        // A custom or local endpoint can have multiple instances supplying the same model ID.
        if (
          endpoint &&
          (endpoint.providerId === 'custom' ||
            isLocalProvider(endpoint.providerId))
        ) {
          if (
            this.data.models.some(
              m =>
                m.source === 'catalog' &&
                m.credentialId === endpoint.id &&
                m.providerId === input.providerId &&
                m.modelId === input.modelId,
            )
          )
            continue;
          config.id =
            endpoint.providerId === 'custom'
              ? `custom/${endpoint.id}/${config.id}`
              : `${endpoint.providerId}/${endpoint.id}/${input.modelId}`;
        } else if (this.isSubscriptionCredential(endpoint)) {
          // Subscription models stay separate from API-key catalog models for the same provider.
          config.id = `${endpoint.authKind}/${input.modelId}`;
        }
      }

      if (this.data.models.some(m => m.id === config.id)) continue;
      this.data.models.push(config);
      added.push(config.id);
    }

    this.data.defaultModelId ??= this.data.models[0]?.id ?? null;
    this.save();

    return added;
  }

  updateModel(id: string, u: ModelUpdate): void {
    const current = this.model(id);
    if (!current) throw new Error('Model not found.');
    const model = {...current};

    if (
      u.name !== undefined ||
      u.modelId !== undefined ||
      u.contextWindow !== undefined ||
      u.reasoning !== undefined ||
      u.price !== undefined
    ) {
      if (model.source !== 'custom')
        throw new Error(
          `${model.name} comes from the catalog; only custom models can be edited.`,
        );
      const name = (u.name ?? model.name).trim();
      const modelId = (u.modelId ?? model.modelId).trim();
      if (!name || !modelId)
        throw new Error('A custom model needs a name and a model ID.');
      const next = configFromCustom(model.id, {
        name,
        modelId,
        adapter: model.adapter,
        contextWindow: Math.floor(u.contextWindow ?? model.contextWindow),
        reasoning:
          u.reasoning ??
          (model.reasoning?.via === 'toggle'
            ? 'toggle'
            : (model.reasoning?.levels ?? [])),
      });

      model.name = next.name;
      model.modelId = next.modelId;
      model.reasoning = next.reasoning;
      if (u.price === null) delete model.price;
      else if (u.price) model.price = u.price;
      if (!model.effort || !next.reasoning?.levels.includes(model.effort))
        model.effort = next.effort;

      if (next.contextWindow !== model.contextWindow) {
        // Keep the user's cap while it still lowers the window; otherwise start from the default a new model gets.
        const keep =
          model.contextLimit !== undefined &&
          model.contextLimit < next.contextWindow;

        model.contextWindow = next.contextWindow;

        if (!keep) {
          if (next.contextLimit === undefined) delete model.contextLimit;
          else model.contextLimit = next.contextLimit;
        }
      }
    }

    if (u.effort !== undefined) {
      if (!model.reasoning?.levels.includes(u.effort))
        throw new Error(`${model.name} doesn't support effort "${u.effort}".`);
      model.effort = u.effort;
    }

    if (u.fast !== undefined) {
      if (u.fast && !model.fastMode)
        throw new Error(`${model.name} doesn't support fast mode.`);
      if (u.fast) model.fast = true;
      else delete model.fast;
    }

    if (u.contextLimit !== undefined) {
      if (u.contextLimit === null || u.contextLimit >= model.contextWindow)
        delete model.contextLimit;
      else if (u.contextLimit < 1000)
        throw new Error('Context window must be at least 1000 tokens.');
      else model.contextLimit = Math.floor(u.contextLimit);
    }

    if (u.capabilities !== undefined) {
      if (u.capabilities === null) delete model.capabilities;
      else model.capabilities = {...model.capabilities, ...u.capabilities};
    }

    if (u.credentialId !== undefined) {
      const credentialId = this.checkedCredential(
        u.credentialId ?? undefined,
        model.adapter,
      );

      if (credentialId) model.credentialId = credentialId;
      else delete model.credentialId;
    }

    const saved = this.data.models.findIndex(m => m.id === model.id);
    if (saved === -1) this.data.models.push(model);
    else this.data.models[saved] = model;
    this.save();
  }

  /** Checks a credential exists and, when `adapter` is given, speaks the same API as the model. */
  private checkedCredential(
    id: string | undefined,
    adapter?: AdapterId,
  ): string | undefined {
    if (!id) return undefined;
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential) throw new Error('Credential not found.');
    const compatible =
      !adapter ||
      credential.adapter === adapter ||
      (credential.providerId === BIFROST_PROVIDER_ID &&
        isBifrostAdapterSupported(adapter));

    if (!compatible)
      throw new Error(
        `"${credential.name}" is for a different kind of API than this model.`,
      );

    return id;
  }

  removeModel(id: string): void {
    const saved = this.data.models.find(m => m.id === id);
    const connection = this.data.credentials.find(
      c => c.id === saved?.credentialId,
    );

    if (!saved || (connection && this.providerModelIds(connection).has(id))) {
      throw new Error(
        'This model is available through its provider. Disconnect the provider to remove it.',
      );
    }

    this.data.models = this.data.models.filter(m => m.id !== id);
    this.clearRemovedSelections(new Set([id]));
    this.save();
  }

  /** MCP secrets, for `${NAME}` values in server configs. Values are only decrypted to launch a server. */
  readonly mcpSecrets: SecretStore = {
    names: () => Object.keys(this.auth.mcpSecrets ?? {}).sort(),
    get: name => {
      const secrets = this.auth.mcpSecrets ?? {};

      return Object.hasOwn(secrets, name)
        ? this.decrypt(secrets[name])
        : undefined;
    },
    set: (name, value) => {
      const secrets = {...this.auth.mcpSecrets};
      if (value) secrets[name] = this.encrypt(value)!;
      else delete secrets[name];
      this.auth.mcpSecrets = secrets;
      this.save();
    },
  };

  readonly mcpAuth: AuthStore = {
    get: key => {
      const saved = this.auth.mcpAuth ?? {};

      return Object.hasOwn(saved, key) ? this.decrypt(saved[key]) : undefined;
    },
    set: (key, value) => {
      const saved = {...this.auth.mcpAuth};
      if (value) saved[key] = this.encrypt(value)!;
      else delete saved[key];
      this.auth.mcpAuth = saved;
      this.save();
    },
  };

  /**
   * Local-only MCP OAuth store (`local-mcp-auth.json` inside `dataDir`, mode 0600, protected by `privatePaths`).
   * Values pass through the host's cipher (plaintext on desktop via `plainCipher`, encrypted on headless hosts)
   * and stay outside `auth.json` so own-client credentials, custom clientMetadataUrl, and own-client grants
   * never enter cloud account sync.
   */
  readonly localMcpAuth: AuthStore = {
    get: key => {
      const saved = this.readLocalMcpAuth(false);

      return Object.hasOwn(saved, key) ? this.decrypt(saved[key]) : undefined;
    },
    set: (key, value) => {
      const saved = this.readLocalMcpAuth(true);
      if (value) saved[key] = this.encrypt(value)!;
      else delete saved[key];
      this.writeLocalMcpAuth(saved);
    },
  };

  private localMcpAuthPath(): string {
    return join(this.dataDir, 'local-mcp-auth.json');
  }

  private readLocalMcpAuth(strict: boolean): Record<string, string> {
    const file = this.localMcpAuthPath();
    if (!existsSync(file)) return {};

    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, string>;
      }

      if (strict)
        throw new Error(
          `Refusing to overwrite malformed local OAuth store at ${file}.`,
        );

      return {};
    } catch (err) {
      if (strict) {
        throw new Error(
          `Refusing to overwrite unreadable local OAuth store at ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return {};
    }
  }

  private writeLocalMcpAuth(data: Record<string, string>): void {
    const file = this.localMcpAuthPath();
    mkdirSync(this.dataDir, {recursive: true});
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
  }

  toPublic(catalog: Catalog): AppSettings {
    const available = this.models;
    const supplied = new Map(
      this.data.credentials.map(c => [c.id, this.providerModelIds(c)]),
    );

    const credentials: CredentialSummary[] = this.data.credentials.map(c => {
      const headers = this.credentialHeaders(c.id);

      return {
        id: c.id,
        name: c.name,
        providerId: c.providerId,
        providerName:
          catalog[c.providerId]?.name ??
          localProviderDef(c.providerId)?.name ??
          (c.providerId === 'custom'
            ? 'Custom endpoint'
            : c.providerId === BIFROST_PROVIDER_ID
              ? 'Bifrost'
              : c.providerId),
        adapter: c.adapter,
        baseURL: c.baseURL,
        ...(c.project ? {project: c.project} : {}),
        ...(c.location ? {location: c.location} : {}),
        ...(headers ? {headerNames: Object.keys(headers)} : {}),
        ...(c.authKind ? {authKind: c.authKind} : {}),
        ...(c.accountEmail ? {accountEmail: c.accountEmail} : {}),
        ...(c.accountPlan ? {accountPlan: c.accountPlan} : {}),
        hasKey:
          c.authKind === 'claude-subscription' ||
          c.authKind === 'chatgpt-subscription'
            ? Boolean(this.subscriptionFor(c))
            : Boolean(this.decrypt(this.auth.credentials?.[c.id])),
        status: this.checking.has(c.id)
          ? 'checking'
          : !c.check
            ? 'untested'
            : c.check.ok
              ? 'connected'
              : 'error',
        statusMessage: c.check?.ok === false ? c.check.message : undefined,
        ...(isLocalBaseURL(
          c.baseURL ??
            localProviderDef(c.providerId)?.defaultBaseURL ??
            catalog[c.providerId]?.baseURL,
        )
          ? {isLocal: true}
          : {}),
        modelCount: new Set([
          ...(supplied.get(c.id) ?? []),
          ...available.filter(m => m.credentialId === c.id).map(m => m.id),
        ]).size,
      };
    });

    const models: ModelSummary[] = available.map(config => {
      const credential = credentials.find(c => c.id === config.credentialId);
      const found = credential
        ? credential.hasKey ||
          (credential.adapter === 'google-vertex' &&
            credential.project &&
            credential.location) ||
          (isKeylessOpenAICompatible(
            credential.providerId,
            credential.adapter,
          ) &&
            Boolean(credential.baseURL))
        : findApiKey(config);

      return {
        id: config.id,
        name: config.name,
        providerId: config.providerId,
        providerName:
          config.source === 'catalog' &&
          credential &&
          (credential.providerId === 'custom' ||
            isLocalProvider(credential.providerId))
            ? credential.name
            : config.providerName,
        modelId: config.modelId,
        source: config.source,
        ...(credential &&
          config.source === 'catalog' &&
          !supplied.get(credential.id)?.has(config.id) && {removable: true}),
        adapter: config.adapter,
        baseURL: config.baseURL,
        contextWindow: config.contextWindow,
        contextLimit: config.contextLimit ?? null,
        reasoning: config.reasoning,
        effort: validEffort(config.reasoning, config.effort),
        ...(config.fastMode
          ? {supportsFast: true, fast: Boolean(config.fast)}
          : {}),
        credentialId: config.credentialId ?? null,
        price: config.source === 'custom' ? (config.price ?? null) : null,
        ...(config.capabilities ? {capabilities: config.capabilities} : {}),
        ...(credential
          ? credential.isLocal
            ? {isLocal: true}
            : {}
          : isLocalBaseURL(
                config.baseURL ??
                  localProviderDef(config.providerId)?.defaultBaseURL ??
                  catalog[config.providerId]?.baseURL,
              )
            ? {isLocal: true}
            : {}),
        keySource: !found ? 'missing' : credential ? 'credential' : 'env',
      };
    });

    return {
      policy: this.data.policy,
      rules: this.rules,
      sandbox: this.sandbox,
      network: this.network,
      credentials,
      models,
      defaultModelId: this.data.defaultModelId,
      favoriteModels: this.favoriteModels,
      smallModelId: this.smallModel?.id ?? null,
      subagentModelId: this.subagentModel?.id ?? null,
      subagentAccess: this.subagentAccess,
      subagentMaxSteps: this.subagentMaxSteps,
      subagentTimeoutMinutes: this.subagentTimeoutMinutes,
      subagentMaxConcurrent: this.subagentMaxConcurrent,
      observerModelId: this.observerModel?.id ?? null,
      decisionModelId: this.decisionModel?.id ?? null,
      voiceModelId: this.data.voiceModelId ?? null,
      voiceName: this.data.voiceName ?? null,
      voiceSpokenReplies: this.data.voiceSpokenReplies ?? false,
      voiceInputMode: this.data.voiceInputMode ?? 'live',
      voiceAvailableProviders: (
        [
          this.openaiConnection() ? 'openai' : null,
          this.googleConnection() ? 'google' : null,
          this.xaiConnection() ? 'xai' : null,
        ] as const
      ).filter((p): p is 'openai' | 'google' | 'xai' => p !== null),
      pushSnapshots: this.pushSnapshots,
      messageWhileRunning: this.messageWhileRunning,
      memoryAskFirst: this.memoryAskFirst,
      autoWorktrees: this.autoWorktrees,
      autoThreads: this.autoThreads,
      startThreadsIn: this.startThreadsIn,
      autoPullDefaultBranch: this.autoPullDefaultBranch,
      promptSuggestions: this.promptSuggestions,
      commitAttribution: this.commitAttribution,
      worktreeCopy: [...this.worktreeCopy],
      archiveRetentionDays: this.archiveRetentionDays,
      turnHistoryMB: this.data.turnHistoryMB ?? 50,
      maxSteps: this.maxSteps,
      maxImages: this.maxImages,
      botTeamMaxDepth: this.botTeamMaxDepth,
      featureFlags: this.featureFlags,
      theme: this.theme,
      iconTheme: this.iconTheme,
      telemetryEnabled: this.telemetryEnabled,
      hostId: this.installHostId,
      daytona: {
        hasApiKey: Boolean(this.decrypt(this.auth.daytona?.apiKey)),
        apiUrl: this.data.daytona?.apiUrl ?? null,
        managed: this.cloudManaged,
        hasGitToken: Boolean(this.decrypt(this.auth.daytona?.gitToken)),
        defaultPlacement: this.defaultPlacement,
        machineSize: this.machineSize,
      },
    };
  }

  /** Credentials with a connection check running; not saved, since a check doesn't outlive the app. */
  private readonly checking = new Set<string>();

  /**
   * What to send a test call through for a credential: one of its models, or else its provider's
   * default catalog model, on the credential's own endpoint and key. Undefined when there's neither.
   */
  credentialProbe(
    id: string,
    catalog: Catalog,
  ): {config: ModelConfig; keys: ModelKeys; fingerprint: string} | undefined {
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential || credential.providerId === BIFROST_PROVIDER_ID)
      return undefined;
    const stored = this.auth.credentials?.[id];
    const subscription =
      credential.authKind === 'claude-subscription' ||
      credential.authKind === 'chatgpt-subscription'
        ? this.subscriptionFor(credential)
        : undefined;

    if (
      (credential.authKind === 'claude-subscription' ||
        credential.authKind === 'chatgpt-subscription') &&
      !subscription
    ) {
      return undefined;
    }

    const apiKey = subscription ? undefined : this.decrypt(stored);
    const hasAdc =
      credential.adapter === 'google-vertex' &&
      Boolean(credential.project && credential.location);

    const isKeylessCustom =
      isKeylessOpenAICompatible(credential.providerId, credential.adapter) &&
      Boolean(credential.baseURL);

    if (!subscription && !apiKey && !hasAdc && !isKeylessCustom)
      return undefined;
    const provider = catalog[credential.providerId];

    const model =
      this.data.models.find(m => m.credentialId === id) ??
      [
        credential.subscriptionModelIds?.[0],
        ...(credential.authKind === 'chatgpt-subscription'
          ? chatgptSubscriptionProbeModels(catalog)
          : []),
        DEFAULT_MODELS[credential.providerId],
        provider?.models[0]?.id,
      ]
        .filter((m): m is string => Boolean(m))
        .map(
          m =>
            configFromCatalog(catalog, credential.providerId, m) ??
            (this.isSubscriptionCredential(credential)
              ? this.configFromDiscoveredSubscriptionModel(
                  credential,
                  this.discoveredByCredential.get(id)?.get(m),
                )
              : undefined),
        )
        .find(m => m?.adapter === credential.adapter);

    if (!model) return undefined;

    const headers = this.credentialHeaders(id);

    return {
      config: {...model, baseURL: credential.baseURL},
      keys: subscription
        ? {subscription}
        : {
            ...(apiKey
              ? {model: apiKey}
              : hasAdc
                ? {project: credential.project, location: credential.location}
                : isKeylessCustom
                  ? {keyless: true}
                  : {}),
            ...(headers ? {headers} : {}),
          },
      fingerprint: this.credentialFingerprint(credential),
    };
  }

  /**
   * Returns an OpenAI API key and optional base URL for realtime voice control: prefers a saved OpenAI credential
   * in settings, then falls back to `OPENAI_API_KEY` in the host environment.
   */
  openaiConnection(): {apiKey: string; baseURL?: string} | null {
    for (const credential of this.data.credentials) {
      if (credential.providerId !== 'openai' && credential.adapter !== 'openai')
        continue;
      if (credential.authKind === 'chatgpt-subscription') continue;
      const apiKey = this.decrypt(
        this.auth.credentials?.[credential.id],
      )?.trim();

      if (apiKey) return {apiKey, baseURL: credential.baseURL};
    }

    const envKey = process.env.OPENAI_API_KEY?.trim();
    if (envKey) return {apiKey: envKey};

    return null;
  }

  /**
   * Returns a Google Gemini API key and optional base URL for Gemini Live voice control:
   * prefers a saved Google credential, then falls back to GEMINI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / GOOGLE_API_KEY.
   */
  googleConnection(): {apiKey: string; baseURL?: string} | null {
    for (const credential of this.data.credentials) {
      if (credential.providerId !== 'google' && credential.adapter !== 'google')
        continue;
      const apiKey = this.decrypt(
        this.auth.credentials?.[credential.id],
      )?.trim();

      if (apiKey) return {apiKey, baseURL: credential.baseURL};
    }

    const envKey = (
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ??
      process.env.GEMINI_API_KEY ??
      process.env.GOOGLE_API_KEY
    )?.trim();

    if (envKey) return {apiKey: envKey};

    return null;
  }

  /**
   * Returns an xAI API key and optional base URL for Grok Voice realtime control:
   * prefers a saved xAI credential, then falls back to XAI_API_KEY.
   */
  xaiConnection(): {apiKey: string; baseURL?: string} | null {
    for (const credential of this.data.credentials) {
      if (credential.providerId !== 'xai') continue;
      const apiKey = this.decrypt(
        this.auth.credentials?.[credential.id],
      )?.trim();

      if (apiKey) return {apiKey, baseURL: credential.baseURL};
    }

    const envKey = process.env.XAI_API_KEY?.trim();
    if (envKey) return {apiKey: envKey};

    return null;
  }

  /** Returns the decrypted target for live model discovery (e.g. Bifrost, OpenAI-compatible, or subscription). */
  credentialDiscoveryTarget(id: string):
    | {
        providerId: string;
        name: string;
        adapter: AdapterId;
        authKind?: CredentialAuthKind;
        baseURL?: string;
        apiKey?: string;
        headers?: Record<string, string>;
        fingerprint: string;
        usable: boolean;
      }
    | undefined {
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential) return undefined;
    const headers = this.credentialHeaders(id);

    return {
      providerId: credential.providerId,
      name: credential.name,
      adapter: credential.adapter,
      authKind: credential.authKind,
      baseURL: credential.baseURL,
      apiKey: this.decrypt(this.auth.credentials?.[id]),
      ...(headers ? {headers} : {}),
      fingerprint: this.credentialFingerprint(credential),
      usable: this.isLocalSubscriptionUsable(credential),
    };
  }

  /** Clears an in-flight checking state without recording a failure (e.g. when a custom endpoint has no models yet). */
  clearCredentialCheck(id: string): void {
    this.checking.delete(id);
  }

  /** Saves live-discovered models for an OpenAI-compatible credential so Settings can enable them with full metadata. */
  setDiscoveredModels(
    id: string,
    models: CatalogModel[],
    fingerprint: string,
  ): void {
    const credential = this.data.credentials.find(c => c.id === id);
    if (!credential || this.credentialFingerprint(credential) !== fingerprint)
      return;

    this.discoveredByCredential.set(id, new Map(models.map(m => [m.id, m])));
    credential.discoveredModelIds = models.map(m => m.id);
    credential.discoveredModels = models;
    this.available = undefined;
    this.save();
  }

  /** Marks a check as running, or records how it ended unless the key or endpoint changed meanwhile. */
  setCredentialCheck(
    id: string,
    result:
      | 'checking'
      | {
          ok: boolean;
          message?: string;
          fingerprint: string;
          models?: CatalogModel[];
        },
  ): void {
    if (result === 'checking') {
      this.checking.add(id);

      return;
    }

    this.checking.delete(id);
    const credential = this.data.credentials.find(c => c.id === id);
    if (
      !credential ||
      this.credentialFingerprint(credential) !== result.fingerprint
    )
      return;
    if (
      result.ok &&
      result.models &&
      credential.providerId === BIFROST_PROVIDER_ID
    )
      credential.gatewayModelIds = result.models.map(m => m.id);

    if (
      result.ok &&
      result.models &&
      result.models.length > 0 &&
      credential.adapter === 'openai-compatible' &&
      credential.providerId !== BIFROST_PROVIDER_ID &&
      !this.isSubscriptionCredential(credential)
    ) {
      this.discoveredByCredential.set(
        id,
        new Map(result.models.map(m => [m.id, m])),
      );

      credential.discoveredModelIds = result.models.map(m => m.id);
      credential.discoveredModels = result.models;
      this.available = undefined;
    }

    if (
      result.ok &&
      result.models &&
      result.models.length > 0 &&
      this.isSubscriptionCredential(credential)
    ) {
      this.discoveredByCredential.set(
        id,
        new Map(result.models.map(m => [m.id, m])),
      );

      credential.subscriptionModelIds = result.models.map(m => m.id);
      credential.discoveredModels = result.models;
      this.available = undefined;
    }

    credential.check = result.ok
      ? {ok: true}
      : {ok: false, message: result.message};

    this.save();
  }

  /** Brings older settings up to the current version. */
  private migrate(): void {
    if (this.data.version < 3) this.migrateToCredentials();
    if (this.data.version < 4) this.moveSecretsToAuth();
    if (this.data.version < 5) this.attachOrphanedCatalogModels();
    this.data.version = VERSION;
    this.save();
  }

  /**
   * Version 5: attaches unlinked catalog models left behind by older builds when there is a single compatible
   * authenticated credential (e.g. a custom endpoint or Bifrost gateway with a matching adapter).
   * Models already authenticated through environment variables are left alone so their endpoint isn't redirected.
   */
  private attachOrphanedCatalogModels(): void {
    const credentialIds = new Set(this.data.credentials.map(c => c.id));

    for (const m of this.data.models) {
      if (m.source !== 'catalog') continue;
      if (m.credentialId && credentialIds.has(m.credentialId)) continue;
      if (findApiKey(m, {}, process.env)) continue;

      const matches = this.data.credentials.filter(
        c =>
          this.credentialHasAuth(c.id) &&
          ((c.providerId === m.providerId && c.adapter === m.adapter) ||
            (c.providerId === 'custom' && c.adapter === m.adapter) ||
            (c.providerId === BIFROST_PROVIDER_ID &&
              isBifrostAdapterSupported(m.adapter))),
      );

      if (matches.length === 1) m.credentialId = matches[0]!.id;
    }
  }

  /**
   * Version 4: secrets move from settings to `auth.json`. Only values this host's cipher can read move; the rest
   * (e.g. ones the desktop app once encrypted with the OS keychain, which it no longer uses) are dropped and entered
   * again.
   */
  private moveSecretsToAuth(): void {
    const readable = (v: string | undefined) =>
      v && this.decrypt(v) !== undefined ? v : undefined;

    const readableAll = (r: Record<string, string> | undefined) =>
      Object.fromEntries(
        Object.entries(r ?? {}).filter(([, v]) => readable(v)),
      );

    const auth: StoredAuth = {
      credentials: {...this.auth.credentials},
      ...(this.auth.credentialHeaders
        ? {credentialHeaders: {...this.auth.credentialHeaders}}
        : {}),
      mcpSecrets: {
        ...readableAll(this.data.mcpSecrets),
        ...this.auth.mcpSecrets,
      },
      mcpAuth: {...readableAll(this.data.mcpAuth), ...this.auth.mcpAuth},
    };

    for (const c of this.data.credentials) {
      const key = readable(c.apiKey);
      if (key) auth.credentials![c.id] ??= key;
      else if (c.apiKey) delete c.check;
      delete c.apiKey;
    }

    const d = this.data.daytona;

    if (d) {
      const apiKey = readable(d.apiKey);
      const gitToken = readable(d.gitToken);
      auth.daytona = {
        ...(apiKey && {apiKey}),
        ...(gitToken && {gitToken}),
        ...this.auth.daytona,
      };

      delete d.apiKey;
      delete d.gitToken;
    }

    delete this.data.mcpSecrets;
    delete this.data.mcpAuth;
    this.auth = auth;
  }

  /** Versions 1 and 2: provider keys and per-model keys become credentials. */
  private migrateToCredentials(): void {
    const catalog = snapshotCatalog();
    const providers = listProviders(catalog);
    const legacy = this.data as StoredSettings & {
      models: (ModelConfig & {apiKey?: string})[];
    };

    if (this.data.version < 2) {
      // Version 1: one key per preset provider and a free-text model spec.
      const keys: Record<string, string | undefined> = this.data.keys ?? {};
      this.data.providerKeys = {};

      for (const provider of PRESET_PROVIDERS) {
        const key = keys[provider];
        if (key) this.data.providerKeys[provider] = key;
      }

      const wanted: ModelConfig[] = [];

      if (this.data.model) {
        try {
          wanted.push(modelFromSpec(catalog, this.data.model));
        } catch {}
      }

      for (const provider of PRESET_PROVIDERS) {
        const hasKey =
          Boolean(keys[provider]) ||
          Boolean(
            catalog[provider]?.env[0] &&
            process.env[catalog[provider]!.env[0]!],
          );

        if (hasKey && !wanted.some(m => m.providerId === provider)) {
          const config = configFromCatalog(
            catalog,
            provider,
            DEFAULT_MODELS[provider]!,
          );

          if (config) wanted.push(config);
        }
      }

      legacy.models = wanted;
      this.data.defaultModelId = wanted[0]?.id ?? null;
    }

    // Versions 1 and 2: provider keys and per-model keys become credentials.
    const credentials: StoredCredential[] = [];

    for (const [providerId, key] of Object.entries(
      this.data.providerKeys ?? {},
    )) {
      const provider = providers.find(p => p.id === providerId);
      if (!provider) continue;
      const credential: StoredCredential = {
        id: randomUUID(),
        name: provider.name,
        providerId,
        adapter: provider.adapter,
        baseURL: provider.baseURL,
        apiKey: key,
      };

      credentials.push(credential);
      for (const m of legacy.models)
        if (m.providerId === providerId) m.credentialId = credential.id;
    }

    for (const m of legacy.models) {
      if (!m.apiKey) continue;
      const credential: StoredCredential = {
        id: randomUUID(),
        name: `${m.name} key`,
        providerId: m.providerId,
        adapter: m.adapter,
        baseURL: m.baseURL,
        apiKey: m.apiKey,
      };

      credentials.push(credential);
      m.credentialId = credential.id;
      delete m.apiKey;
    }

    this.data.credentials = credentials;
    delete this.data.model;
    delete this.data.keys;
    delete this.data.providerKeys;
  }

  private save(): void {
    this.available = undefined;
    this.mutationEpoch++;
    // Both are replaced whole, so a crash mid-save can't leave either half-written; both end up private (0600).
    const authJson = JSON.stringify(this.auth, null, 2);
    const dataJson = JSON.stringify(this.data, null, 2);
    const next = this.pendingWrite.then(async () => {
      await this.docs.write(AUTH, authJson);
      this.authVersion = await this.docs.version(AUTH);
      await this.docs.write(SETTINGS, dataJson);
      this.version = await this.docs.version(SETTINGS);
    });

    this.pendingWrite = next.catch(err => {
      console.error('SettingsStore write failed:', err);
    });
  }

  /** Persists only `auth.json` without rewriting `settings.json` so token rotation never clobbers newer policy/network edits on disk. */
  private saveAuthOnly(): void {
    this.available = undefined;
    this.mutationEpoch++;
    const authJson = JSON.stringify(this.auth, null, 2);
    const next = this.pendingWrite.then(async () => {
      await this.docs.write(AUTH, authJson);
      this.authVersion = await this.docs.version(AUTH);
    });

    this.pendingWrite = next.catch(err => {
      console.error('SettingsStore auth write failed:', err);
    });
  }

  private encrypt(value: string): string | undefined {
    if (!value) return undefined;

    return this.cipher.encrypt(value);
  }

  private decrypt(value: string | undefined): string | undefined {
    if (!value) return undefined;

    try {
      return this.cipher.decrypt(value);
    } catch {
      return undefined;
    }
  }
}
