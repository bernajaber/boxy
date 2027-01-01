import {z} from 'zod';

import {PermissionRule} from './permissions.ts';

export const VoiceInputMode = z.enum(['live', 'ptt']);
export type VoiceInputMode = z.infer<typeof VoiceInputMode>;

export const ApprovalPolicy = z.enum(['read-only', 'ask', 'auto', 'yolo']);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

/** How each approval policy is presented, from least to most the agent may do on its own. */
export const APPROVAL_POLICIES: Record<
  ApprovalPolicy,
  {label: string; detail: string}
> = {
  'read-only': {
    label: 'Read only',
    detail: 'Looks at your files, never changes them.',
  },
  ask: {
    label: 'Ask first',
    detail: 'Asks before every edit and command.',
  },
  auto: {
    label: 'Auto',
    detail: 'Only asks for actions that look risky.',
  },
  yolo: {
    label: 'Full access',
    detail: 'Runs everything without asking.',
  },
};

/** What commands the agent runs may reach over the network. */
export const NetworkAccess = z.enum(['off', 'git', 'full']);
export type NetworkAccess = z.infer<typeof NetworkAccess>;

export const NETWORK_ACCESS: Record<
  NetworkAccess,
  {label: string; detail: string}
> = {
  off: {label: 'Blocked', detail: 'No internet.'},
  git: {
    label: 'Git and web only',
    detail: 'Git and web ports on macOS. Blocked in the Linux sandbox.',
  },
  full: {label: 'Allowed', detail: 'Anything on the internet.'},
};

/** The AI SDK adapters Boxy can drive a model with. */
export const AdapterId = z.enum([
  'anthropic',
  'openai',
  'google',
  'google-vertex',
  'openai-compatible',
]);
export type AdapterId = z.infer<typeof AdapterId>;

const Id = z.string().min(1).max(200);
const text = (max: number) => z.string().max(max);

export const MAX_CUSTOM_HEADERS = 32;

/** Custom HTTP headers sent with requests to a provider or gateway. */
export const CustomHeaders = z
  .record(z.string().min(1).max(200), z.string().max(4096))
  .refine(
    headers => Object.keys(headers).length <= MAX_CUSTOM_HEADERS,
    `At most ${MAX_CUSTOM_HEADERS} custom headers are allowed.`,
  );
export type CustomHeaders = z.infer<typeof CustomHeaders>;

/** How a model exposes reasoning, reduced to ordered levels (lowest first). */
export const ModelReasoning = z.object({
  via: z.enum(['effort', 'budget', 'toggle']),
  levels: z.array(z.string()),
});
export type ModelReasoning = z.infer<typeof ModelReasoning>;

/** Detected or configured capabilities of a model. */
export const ModelCapabilities = z.object({
  /** Whether the model supports tool / function calling (required for agent workflows). */
  tools: z.boolean().optional(),
  /** Whether the model accepts image / vision input. */
  vision: z.boolean().optional(),
  /** Whether the model accepts PDF input. */
  pdf: z.boolean().optional(),
  /** Whether the model supports reasoning / thinking output. */
  reasoning: z.boolean().optional(),
  /** Whether the model supports structured output / JSON schema mode. */
  structuredOutput: z.boolean().optional(),
  /** Whether the model supports streaming responses. */
  streaming: z.boolean().optional(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilities>;

/** One price in USD per million tokens, as a user types it for a custom model. */
const Rate = z.number().nonnegative().max(10_000);

/**
 * What a custom model costs, in USD per million tokens, as the user entered it. Cache rates are optional: tokens without
 * one are charged at the input rate, as for catalog models that don't list them.
 */
export const CustomModelPrice = z.strictObject({
  input: Rate,
  output: Rate,
  cacheRead: Rate.optional(),
  cacheWrite: Rate.optional(),
});
export type CustomModelPrice = z.infer<typeof CustomModelPrice>;

/** `credential`: the model's credential holds a key. `env`: from an environment variable. */
export const ModelKeySource = z.enum(['credential', 'env', 'missing']);
export type ModelKeySource = z.infer<typeof ModelKeySource>;

/** A model available to clients. Never contains a key. */
export const ModelSummary = z.object({
  id: z.string(),
  name: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  modelId: z.string(),
  source: z.enum(['catalog', 'custom']),
  /** True for a catalog model attached separately to a connection. */
  removable: z.boolean().optional(),
  adapter: AdapterId,
  baseURL: z.string().optional(),
  /** The most the model accepts, from the catalog or as entered for a custom model. */
  contextWindow: z.number(),
  /** The user's cap below `contextWindow` for threads on this model, or null to use all of it. */
  contextLimit: z.number().nullable(),
  reasoning: ModelReasoning.nullable(),
  /** The chosen level, or null when the model has no reasoning control. */
  effort: z.string().nullable(),
  /** True when models.dev lists a fast / priority mode for this model. */
  supportsFast: z.boolean().optional(),
  /** Whether fast mode is enabled for this model by default. */
  fast: z.boolean().optional(),
  /** The credential this model connects with, or null when none is chosen. */
  credentialId: z.string().nullable(),
  /** Custom models: the price the user entered, or null when none was. Catalog models are priced from models.dev. */
  price: CustomModelPrice.nullable(),
  /** Detected or configured model capabilities (tool calling, vision, structured output, etc.). */
  capabilities: ModelCapabilities.optional(),
  /** True when this model runs on a local inference server (no external cloud connection). */
  isLocal: z.boolean().optional(),
  /** Where this model's key comes from right now. */
  keySource: ModelKeySource,
});
export type ModelSummary = z.infer<typeof ModelSummary>;

export const CredentialStatus = z.enum([
  'untested',
  'checking',
  'connected',
  'error',
]);
export type CredentialStatus = z.infer<typeof CredentialStatus>;

export const CredentialAuthKind = z.enum([
  'api-key',
  'vertex-adc',
  'claude-subscription',
  'chatgpt-subscription',
]);
export type CredentialAuthKind = z.infer<typeof CredentialAuthKind>;

export const SubscriptionProvider = z.enum(['anthropic', 'openai']);
export type SubscriptionProvider = z.infer<typeof SubscriptionProvider>;

/** A saved key and endpoint that any number of models can point to. Never contains the key itself. */
export const CredentialSummary = z.object({
  id: z.string(),
  name: z.string(),
  /** The catalog provider it was created for, or "custom". */
  providerId: z.string(),
  providerName: z.string(),
  adapter: AdapterId,
  baseURL: z.string().optional(),
  /** Vertex AI with Application Default Credentials: the GCP project and location. */
  project: z.string().optional(),
  location: z.string().optional(),
  /** Names of custom HTTP headers sent with requests for this credential. Values stay encrypted on disk and are fetched only when editing. */
  headerNames: z.array(z.string()).optional(),
  /** How this credential authenticates: API key, Vertex ADC, or a Claude/ChatGPT subscription. */
  authKind: CredentialAuthKind.optional(),
  /** Connected account email for subscription credentials, when available. */
  accountEmail: z.string().optional(),
  /** Connected plan name for subscription credentials (e.g. "pro", "max"), when available. */
  accountPlan: z.string().optional(),
  hasKey: z.boolean(),
  /** The last connection check: "untested" until one has run against the current key and endpoint. */
  status: CredentialStatus,
  /** Why the last check failed, safe to show. */
  statusMessage: z.string().optional(),
  /** True when this credential connects to a local inference server (Ollama, LM Studio, localhost/LAN). */
  isLocal: z.boolean().optional(),
  /** How many models use it. */
  modelCount: z.number(),
});
export type CredentialSummary = z.infer<typeof CredentialSummary>;

/** What a message sent while the agent is working does: join the running turn, wait for it, or stop it. */
export const MessageWhileRunning = z.enum(['steer', 'queue', 'interrupt']);
export type MessageWhileRunning = z.infer<typeof MessageWhileRunning>;

/**
 * What subagents may do: only read (`read-only`), or, with `thread`, also run as full agents that change things under the
 * approval policy of the thread that started them.
 */
export const SubagentAccess = z.enum(['read-only', 'thread']);
export type SubagentAccess = z.infer<typeof SubagentAccess>;

/**
 * Features still being built, kept by the host so it can refuse what's turned off rather than only hiding it. Each is
 * off until the user turns it on in Settings → Feature flags, unless the host's environment starts it on; the user's
 * choice always wins. Adding an id here is all it takes to ship something unfinished without showing it.
 */
export const FeatureFlagId = z.enum([
  'cloud',
  'board',
  'todos',
  'voiceControl',
  'mods',
  'projects',
]);
export type FeatureFlagId = z.infer<typeof FeatureFlagId>;

export const FEATURE_FLAGS: Record<
  FeatureFlagId,
  {label: string; description: string}
> = {
  cloud: {
    label: 'Cloud mode',
    description:
      'Sign in to a cloud account to sync threads and settings across devices and run threads in cloud sandboxes. Turning it off signs out and returns to local mode.',
  },
  board: {
    label: 'Board',
    description:
      'Track threads moving through stages (Plan, Build, Review, Ship) in their own worktrees, with optional approval gates and bot triggers.',
  },
  todos: {
    label: 'Tasks',
    description:
      'Track personal tasks and synced items from Todoist, Linear, Apple Reminders, GitHub, Notion, and Gmail, and hand them off to Boxy threads.',
  },
  voiceControl: {
    label: 'Voice control',
    description:
      'Control Boxy hands-free with realtime voice commands (requires an OpenAI, Google, or xAI API key and microphone access).',
  },
  mods: {
    label: 'Mods',
    description:
      'Build and run local add-ons with custom panels, sidebar pages, commands, status indicators, and automations.',
  },
  projects: {
    label: 'Projects',
    description:
      'Group worktrees and tasks into named projects with a project overview, Catch-up summaries, and Linear ticket launches.',
  },
};

/** How big a cloud sandbox machine is. */
export const CloudMachineSize = z.enum(['small', 'medium', 'large']);
export type CloudMachineSize = z.infer<typeof CloudMachineSize>;

/** Where new threads run by default: on this computer, or in a cloud sandbox. */
export const ThreadPlacementDefault = z.enum(['local', 'cloud']);
export type ThreadPlacementDefault = z.infer<typeof ThreadPlacementDefault>;

/** Where a new thread in a git project starts unless picked otherwise: the main checkout, or a new worktree of its own. */
export const StartThreadsIn = z.enum(['checkout', 'worktree']);
export type StartThreadsIn = z.infer<typeof StartThreadsIn>;

/** Which feature flags are on, as the host resolves them; every flag is listed. */
export const FeatureFlags = z.record(FeatureFlagId, z.boolean());
export type FeatureFlags = z.infer<typeof FeatureFlags>;

/** A model pinned at the top of the composer's model picker, with its own default effort and context window. */
export const FavoriteModel = z.strictObject({
  modelId: z.string().min(1).max(200),
  effort: z.string().min(1).max(64).nullable().optional(),
  contextLimit: z.number().int().min(1000).nullable().optional(),
  fast: z.boolean().nullable().optional(),
});
export type FavoriteModel = z.infer<typeof FavoriteModel>;

/** Default maximum number of levels in a bot team hierarchy (4 levels: depth 0 to 3). */
export const DEFAULT_BOT_TEAM_MAX_DEPTH = 4;
export const MIN_BOT_TEAM_MAX_DEPTH = 1;
export const MAX_BOT_TEAM_MAX_DEPTH = 10;

/** Boxy's settings as every client shows them. Keys never leave the host. */
export const SettingsView = z.object({
  policy: ApprovalPolicy,
  /** Saved allow and deny rules, for every project. */
  rules: z.array(PermissionRule),
  /** Run local shell commands inside the OS sandbox (macOS Seatbelt or Linux Bubblewrap). Off gives commands the user's full permissions. */
  sandbox: z.boolean(),
  network: NetworkAccess,
  credentials: z.array(CredentialSummary),
  models: z.array(ModelSummary),
  /** The model new threads start with: whichever was picked last. */
  defaultModelId: z.string().nullable(),
  /** Models pinned at the top of the composer picker, with their saved effort and context window defaults. */
  favoriteModels: z.array(FavoriteModel),
  /** The model for quick background jobs such as titling threads; null picks the thread provider's small model. */
  smallModelId: z.string().nullable(),
  /** The model subagents run on; null runs them on the thread's own model. */
  subagentModelId: z.string().nullable(),
  /** What subagents may do. */
  subagentAccess: SubagentAccess,
  /** The most model calls one subagent run makes before it stops, to be resumed if needed. */
  subagentMaxSteps: z.number(),
  /** How long one subagent run may take before it stops, to be resumed if needed, in minutes. */
  subagentTimeoutMinutes: z.number(),
  /** How many subagents one thread runs at the same time; more wait for a free slot. */
  subagentMaxConcurrent: z.number(),
  /** The model observational memory's Observer and Reflector run on; null uses the small model. */
  observerModelId: z.string().nullable(),
  /** The model that evaluates risky actions in Auto approval mode, always at its lowest effort; null uses the small model. */
  decisionModelId: z.string().nullable(),
  /** Realtime voice model id (e.g. 'openai/gpt-realtime-2.1', 'google/gemini-live-1', 'xai/grok-voice-2.0'); null picks automatically. */
  voiceModelId: z.string().nullable(),
  /** Preferred spoken voice name for the selected voice provider; null uses that provider's default. */
  voiceName: z.string().nullable(),
  /** Whether voice mode reads short confirmations and replies aloud by default. */
  voiceSpokenReplies: z.boolean(),
  /** How voice mode listens by default: hands-free ('live') or push-to-talk ('ptt'). */
  voiceInputMode: VoiceInputMode,
  /** Voice providers that currently have an API key available (from saved credentials or host env vars). */
  voiceAvailableProviders: z
    .array(z.enum(['openai', 'google', 'xai']))
    .optional(),
  /** Push worktree threads' snapshots (`refs/rokura/<thread>`) to the repository's origin after each turn. */
  pushSnapshots: z.boolean(),
  /** What a message sent while the agent is working does. */
  messageWhileRunning: MessageWhileRunning,
  /** Memory changes wait in Memory for the user's approval; off saves them at once. */
  memoryAskFirst: z.boolean(),
  /**
   * The agent moves its thread into a worktree (or between them) without a card, unless there are uncommitted
   * changes, whose fate stays the user's call. Off by default.
   */
  autoWorktrees: z.boolean(),
  /** The agent starts new threads without a card, where it proposed them. Off by default. */
  autoThreads: z.boolean(),
  /** Where new threads in a git project start unless the user picks another place: `checkout` by default. */
  startThreadsIn: StartThreadsIn,
  /** Automatically fast-forward the main checkout's default branch when clean and idle. Off by default. */
  autoPullDefaultBranch: z.boolean(),
  /**
   * After a finished turn, the empty composer offers the agent's guess at the user's next message, which Tab puts in
   * the box. Each guess is one extra request to the small model. On by default.
   */
  promptSuggestions: z.boolean(),
  /** End git commit messages with Co-Authored-By and Assisted-By trailers for the model and subagents that wrote them. Off by default. */
  commitAttribution: z.boolean(),
  /**
   * Gitignore-style patterns for files git ignores (like `.env`) that each new worktree gets a copy of from the main
   * checkout, in every project; a project can add to them or replace them.
   */
  worktreeCopy: z.array(z.string()),
  /** Days archived threads are kept before they and their blobs/worktrees are deleted; 0 keeps them forever. */
  archiveRetentionDays: z.number(),
  /** How much of each thread's per-turn changes is kept to rebuild it elsewhere, in MB; 0 keeps none. */
  turnHistoryMB: z.number(),
  /** The most model calls the agent makes in one turn before it stops. */
  maxSteps: z.number(),
  /** The most images and PDFs one request to the model carries; older ones are swapped for a note. */
  maxImages: z.number(),
  /** The most levels deep a bot team hierarchy can nest (e.g. 4 = top-level + 3 nested levels). */
  botTeamMaxDepth: z.number(),
  /** Which features still being built are on. */
  featureFlags: FeatureFlags,
  /** The app's theme: `n8n`, or the folder name of one of the user's themes in `~/.n8n-loop/themes`. */
  theme: z.string(),
  /** The app's file icon theme: `default`, or the folder name of a pack in `~/.n8n-werk/icon-themes`. */
  iconTheme: z.string(),
  /** Share anonymous product analytics and crash reports. On by default. */
  telemetryEnabled: z.boolean(),
  /** Anonymous persistent install identifier (`host_<uuid>`) used for analytics deduplication across releases. */
  hostId: z.string().optional(),
  /** Cloud sandbox settings. Keys are never sent back, only whether one is set. */
  daytona: z.object({
    hasApiKey: z.boolean(),
    apiUrl: z.string().nullable(),
    /** True when the host supplies its own cloud sandbox provider (so users never configure a provider key). */
    managed: z.boolean().optional(),
    /** A token for cloning and pushing private repositories from a cloud sandbox. */
    hasGitToken: z.boolean(),
    /** Account-wide default for where new threads run when signed in (or Cloud is enabled). */
    defaultPlacement: ThreadPlacementDefault,
    /** Account-wide default cloud sandbox machine size. */
    machineSize: CloudMachineSize,
  }),
});
export type SettingsView = z.infer<typeof SettingsView>;

/** Default number of days archived threads are kept before being permanently deleted; 0 keeps them until the user deletes them. */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 0;

const apiKey = text(4096);
const url = text(2048);

export const CredentialInput = z.strictObject({
  name: text(200),
  providerId: Id,
  /** Only used when `providerId` is "custom". */
  adapter: AdapterId.optional(),
  baseURL: url.optional(),
  /** Vertex AI with Application Default Credentials: the GCP project and location (e.g. `global`, `us-central1`). */
  project: text(200).optional(),
  location: text(100).optional(),
  /** Required to save (except Vertex AI with ADC); absent in a proposal whose client asks the user for it. */
  apiKey: apiKey.optional(),
  /** Custom HTTP headers sent with every request for this credential. */
  headers: CustomHeaders.optional(),
});
export type CredentialInput = z.infer<typeof CredentialInput>;

export const CredentialUpdate = z.strictObject({
  name: text(200).optional(),
  baseURL: url.optional(),
  project: text(200).optional(),
  location: text(100).optional(),
  /** A non-empty string replaces the key; empty string clears it (e.g. switching Vertex AI to ADC). */
  apiKey: apiKey.optional(),
  /** Replaces the credential's custom HTTP headers; pass `{}` to clear them. */
  headers: CustomHeaders.optional(),
});
export type CredentialUpdate = z.infer<typeof CredentialUpdate>;

export const AddModelInput = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('catalog'),
    providerId: Id,
    modelId: Id,
    credentialId: Id.optional(),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    name: text(200),
    modelId: text(200),
    /** Required: the credential supplies the key, endpoint and API type. */
    credentialId: Id.optional(),
    contextWindow: z.number().int().min(1000).max(100_000_000),
    /** Levels the model accepts, lowest first; empty for none. */
    reasoning: z.union([z.literal('toggle'), z.array(text(40)).max(20)]),
    /** What it costs; without one, its calls count tokens but no spend. */
    price: CustomModelPrice.optional(),
    /** Optional capability overrides for custom / local models. */
    capabilities: ModelCapabilities.optional(),
  }),
]);
export type AddModelInput = z.infer<typeof AddModelInput>;

/** A context-window cap in tokens. It can only lower a model's window, never raise it. */
export const ContextLimit = z.number().int().min(1000).max(100_000_000);

export const ModelUpdate = z.strictObject({
  effort: text(40).optional(),
  /** Enables or disables fast mode for this model (when supported by models.dev). */
  fast: z.boolean().optional(),
  /** Caps the context window threads on this model use; null lifts the cap. Can't exceed the model's window. */
  contextLimit: ContextLimit.nullable().optional(),
  /** The credential to connect with; null disconnects it. */
  credentialId: Id.nullable().optional(),
  /** Custom models only: what was entered when adding it. */
  name: text(200).optional(),
  modelId: text(200).optional(),
  contextWindow: z.number().int().min(1000).max(100_000_000).optional(),
  reasoning: z
    .union([z.literal('toggle'), z.array(text(40)).max(20)])
    .optional(),
  /** Custom models only: what it costs; null clears it. Applies to calls from then on. */
  price: CustomModelPrice.nullable().optional(),
  /** Capability overrides (e.g. vision, tool calling, structured output) for local/custom models. */
  capabilities: ModelCapabilities.nullable().optional(),
});
export type ModelUpdate = z.infer<typeof ModelUpdate>;

/** Changes to settings any client (desktop, mobile) sends to the host that keeps them. */
export const SettingsRequest = z.discriminatedUnion('type', [
  z.object({type: z.literal('settings.setPolicy'), policy: ApprovalPolicy}),
  z.object({type: z.literal('settings.addRule'), rule: PermissionRule}),
  z.object({type: z.literal('settings.removeRule'), rule: PermissionRule}),
  /**
   * Runs the thread on the model and makes it the default for new threads. In a thread, the thread takes the model's
   * effort and context window as they are now, or `effort` when given; without one, `effort` becomes the model's.
   */
  z.object({
    type: z.literal('settings.selectModel'),
    modelId: Id,
    threadId: Id.optional(),
    effort: text(40).optional(),
    fast: z.boolean().optional(),
  }),
  /** Caps the thread's context window below its model's setting; null goes back to the model's. */
  z.object({
    type: z.literal('settings.setThreadContext'),
    threadId: Id,
    contextLimit: ContextLimit.nullable(),
  }),
  /** Runs the thread's subagents on the model; null goes back to the app's subagent model. */
  z.object({
    type: z.literal('settings.setThreadSubagentModel'),
    threadId: Id,
    modelId: Id.nullable(),
  }),
  /**
   * Runs the thread's subagents at this reasoning effort, in place of their model's setting; null goes back to it. A level
   * their model doesn't offer is ignored.
   */
  z.object({
    type: z.literal('settings.setThreadSubagentEffort'),
    threadId: Id,
    effort: text(40).nullable(),
  }),
  /**
   * Changes the approval policy, network or reasoning effort of one thread, which keeps its own from when it started.
   * The policy applies from the agent's next action, even mid-turn; the network and effort from the next message.
   */
  z.object({
    type: z.literal('settings.setThreadAccess'),
    threadId: Id,
    policy: ApprovalPolicy.optional(),
    network: NetworkAccess.optional(),
    effort: text(40).optional(),
    fast: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('settings.addModels'),
    models: z.array(AddModelInput).min(1).max(200),
  }),
  z.object({
    type: z.literal('settings.updateModel'),
    modelId: Id,
    update: ModelUpdate,
  }),
  z.object({type: z.literal('settings.removeModel'), modelId: Id}),
  /** Saves a key and endpoint, and connects the provider's models that have none yet. */
  z.object({
    type: z.literal('settings.addCredential'),
    credential: CredentialInput,
  }),
  z.object({
    type: z.literal('settings.updateCredential'),
    credentialId: Id,
    update: CredentialUpdate,
  }),
  z.object({
    type: z.literal('settings.removeCredential'),
    credentialId: Id,
    /** An incomplete connection can have picked up models that the user saved earlier. */
    keepModels: z.boolean().optional(),
  }),
  /** Restyles every window: `n8n`, or a user theme's folder name. A theme that's gone shows as n8n. */
  z.object({type: z.literal('settings.setTheme'), theme: text(200)}),
  /** Switches file icons across every window: `default`, or a user icon pack's folder name. */
  z.object({type: z.literal('settings.setIconTheme'), iconTheme: text(200)}),
]);
export type SettingsRequest = z.infer<typeof SettingsRequest>;

/** Whether a request carries an API key, which only a client may send, straight to the host. */
export function carriesApiKey(req: SettingsRequest): boolean {
  if (req.type === 'settings.addCredential')
    return Boolean(
      req.credential.apiKey ||
      (req.credential.headers &&
        Object.keys(req.credential.headers).length > 0),
    );
  if (req.type === 'settings.updateCredential')
    return Boolean(
      req.update.apiKey ||
      (req.update.headers && Object.keys(req.update.headers).length > 0),
    );

  return false;
}
