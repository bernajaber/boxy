import type {CustomModelPrice, ModelCapabilities} from '@n8n-werk/protocol';
import type {LanguageModel, streamText} from 'ai';

import {DEFAULT_MODEL_INPUTS} from '../../shared/constants.ts';
import type {ModelInputs} from '../attachments.ts';
import {BIFROST_PROVIDER_ID, bifrostModelLookup} from './bifrost.ts';
import {
  type AdapterId,
  type Catalog,
  type CatalogModel,
  defaultEffort,
  type ModelMode,
  type ReasoningControl,
} from './catalog.ts';
import type {ModelHarness} from './harness/harness.ts';

export type ProviderOptions = NonNullable<
  Parameters<typeof streamText>[0]['providerOptions']
>;

/**
 * A model the user has enabled. It is self-contained: nothing else is needed to call it,
 * so it keeps working when the catalog changes or the model is custom.
 */
export interface ModelConfig {
  /** Stable identity, e.g. "anthropic/claude-sonnet-5-5" or "custom/3f2a…". */
  id: string;
  source: 'catalog' | 'custom';
  /** models.dev provider id, or "custom". */
  providerId: string;
  providerName: string;
  /** The canonical model id (also sent to the provider's API unless `cliModelId` overrides it for Claude CLI). */
  modelId: string;
  /** Original Claude CLI model selector (e.g. `claude-opus-6-0[1m]`) when it differs from canonical `modelId`. */
  cliModelId?: string;
  name: string;
  adapter: AdapterId;
  baseURL?: string;
  /** Environment variable that can supply the key when none is stored. */
  envKey?: string;
  contextWindow: number;
  /** The user's cap below `contextWindow`; absent to use all of it. */
  contextLimit?: number;
  maxOutput: number;
  reasoning: ReasoningControl | null;
  /** The chosen reasoning level; always one of `reasoning.levels`, or null without reasoning. */
  effort: string | null;
  /** Whether fast mode is enabled for this model. Only takes effect when `fastMode` is present. */
  fast?: boolean;
  /** Fast mode spec from models.dev, when the model supports one. */
  fastMode?: ModelMode;
  /** The stored credential this model connects with. Managed by the app; the core only needs what it resolves to. */
  credentialId?: string;
  /** Custom models: the price the user entered. Catalog models are priced from the catalog instead. */
  price?: CustomModelPrice;
  /** Detected or user-configured capabilities (tools, vision, pdf, reasoning, structuredOutput, streaming). */
  capabilities?: ModelCapabilities;
}

/** Subscription transport for models backed by a user's Claude or ChatGPT plan. */
export type ModelSubscription =
  | {kind: 'claude-cli'; configDir?: string; accountId?: string}
  | {
      kind: 'chatgpt-oauth';
      getAccessToken: (forceRefresh?: boolean) => Promise<string>;
    };

/** Static feature capabilities for each subscription transport. */
export interface SubscriptionCapabilities {
  supportsFastMode: boolean;
  supportsExplicitCachePoints: boolean;
  supportsVoiceRealtime: boolean;
  supportsCloudSignIn: boolean;
  requiresLocalCli: boolean;
}

export const SUBSCRIPTION_CAPABILITIES: Record<
  ModelSubscription['kind'],
  SubscriptionCapabilities
> = {
  'claude-cli': {
    supportsFastMode: true,
    supportsExplicitCachePoints: false,
    supportsVoiceRealtime: false,
    supportsCloudSignIn: false,
    requiresLocalCli: true,
  },
  'chatgpt-oauth': {
    supportsFastMode: false,
    supportsExplicitCachePoints: false,
    supportsVoiceRealtime: false,
    supportsCloudSignIn: false,
    requiresLocalCli: false,
  },
};

const subscriptionKinds = new WeakMap<object, ModelSubscription['kind']>();

/** Tags a resolved LanguageModel with its subscription transport kind for runtime error/timeout handling. */
export function markSubscriptionModel(
  model: LanguageModel,
  kind: ModelSubscription['kind'],
): void {
  if (model && typeof model === 'object') {
    subscriptionKinds.set(model, kind);
  }
}

/** Returns the subscription transport kind for a model created by `resolveModel`, if any. */
export function subscriptionKindOf(
  model: LanguageModel | undefined,
): ModelSubscription['kind'] | undefined {
  return model && typeof model === 'object'
    ? subscriptionKinds.get(model)
    : undefined;
}

/** What a model connects with: the key and endpoint of its credential, or keys by provider id. */
export interface ModelKeys {
  providers?: Record<string, string | undefined>;
  /** The model's own key, e.g. from its credential. Wins over `providers` and the environment. */
  model?: string;
  /** Endpoint from the model's credential; overrides the model's own base URL. */
  baseURL?: string;
  /** Google Cloud project and region for Vertex AI Application Default Credentials. */
  project?: string;
  location?: string;
  /** Subscription transport (Claude Code CLI or ChatGPT OAuth). */
  subscription?: ModelSubscription;
  /** Explicit opt-in for keyless custom OpenAI-compatible endpoints (e.g. local Ollama/LM Studio). */
  keyless?: boolean;
  /** Custom HTTP headers from the model's credential, sent with every request. */
  headers?: Record<string, string>;
}

export interface ResolvedModel {
  model: LanguageModel;
  /** "Provider: Model name" */
  label: string;
  contextWindow: number;
  providerOptions?: ProviderOptions;
  /** How to shape each call for this model; pass it to the session with the model. */
  modelHarness: ModelHarness;
  /** True when the model connects through a Claude or ChatGPT subscription. */
  subscription?: boolean;
}

export type KeySource = 'model' | 'provider' | 'env' | 'missing';

/** Finds the key for a model: its own override, then its provider's, then the environment. */
export function findApiKey(
  config: Pick<ModelConfig, 'providerId' | 'envKey'> & {
    adapter?: AdapterId;
    baseURL?: string;
  },
  keys: ModelKeys = {},
  env: NodeJS.ProcessEnv = process.env,
):
  | {key: string; source: Exclude<KeySource, 'missing'>}
  | {
      key?: undefined;
      project: string;
      location: string;
      source: 'model' | 'env';
    }
  | {
      key?: undefined;
      subscription: ModelSubscription;
      source: 'model';
    }
  | {
      key?: undefined;
      keyless: true;
      source: 'model';
    }
  | undefined {
  if (
    keys.subscription &&
    ((keys.subscription.kind === 'claude-cli' &&
      config.adapter === 'anthropic') ||
      (keys.subscription.kind === 'chatgpt-oauth' &&
        config.adapter === 'openai'))
  ) {
    return {subscription: keys.subscription, source: 'model'};
  }

  if (keys.model) return {key: keys.model, source: 'model'};

  if (config.adapter === 'google-vertex' && keys.project && keys.location) {
    return {project: keys.project, location: keys.location, source: 'model'};
  }

  const provider = keys.providers?.[config.providerId];
  if (provider) return {key: provider, source: 'provider'};

  if (config.adapter === 'google-vertex') {
    const vertexKey = env.GOOGLE_VERTEX_API_KEY;
    if (vertexKey) return {key: vertexKey, source: 'env'};
    const project = env.GOOGLE_VERTEX_PROJECT;
    const location = env.GOOGLE_VERTEX_LOCATION;
    if (project && location) return {project, location, source: 'env'};

    return undefined;
  }

  const fromEnv = config.envKey ? env[config.envKey] : undefined;
  if (fromEnv) return {key: fromEnv, source: 'env'};

  if (config.adapter === 'google') {
    const fallback =
      env.GOOGLE_GENERATIVE_AI_API_KEY ??
      env.GEMINI_API_KEY ??
      env.GOOGLE_API_KEY;

    if (fallback) return {key: fallback, source: 'env'};
  }

  if (
    keys.keyless &&
    config.adapter === 'openai-compatible' &&
    (keys.baseURL || config.baseURL)
  ) {
    return {keyless: true, source: 'model'};
  }

  return undefined;
}

/**
 * The context window a thread gets: the model's, lowered by the model's cap and then the thread's, if set.
 * A cap can never raise the window above what the model accepts.
 */
export function effectiveContextWindow(
  config: Pick<ModelConfig, 'contextWindow' | 'contextLimit'>,
  threadLimit?: number | null,
): number {
  return Math.min(
    config.contextWindow,
    threadLimit ?? config.contextLimit ?? Number.POSITIVE_INFINITY,
  );
}

/** The context window a newly added model is capped at; the user can raise it up to the model's full window. */
const DEFAULT_CONTEXT_LIMIT = 200_000;

/** The cap a newly added model starts with: `DEFAULT_CONTEXT_LIMIT`, or none when the model's window is no larger. */
function defaultContextLimit(contextWindow: number): {contextLimit?: number} {
  return contextWindow > DEFAULT_CONTEXT_LIMIT
    ? {contextLimit: DEFAULT_CONTEXT_LIMIT}
    : {};
}

/** Builds a config for a catalog or discovered model, starting at its default effort and context cap. */
export function configFromCatalogModel(
  provider: {
    id: string;
    name: string;
    adapter: AdapterId;
    baseURL?: string;
    env?: string[];
  },
  model: CatalogModel,
): ModelConfig {
  return {
    id: `${provider.id}/${model.id}`,
    source: 'catalog',
    providerId: provider.id,
    providerName: provider.name,
    modelId: model.id,
    ...(model.cliModelId ? {cliModelId: model.cliModelId} : {}),
    name: model.name,
    adapter: provider.adapter,
    baseURL: provider.baseURL,
    envKey: provider.env?.[0],
    contextWindow: model.contextWindow,
    ...defaultContextLimit(model.contextWindow),
    maxOutput: model.maxOutput,
    reasoning: model.reasoning,
    effort: defaultEffort(model.reasoning),
    ...(model.fastMode ? {fastMode: model.fastMode} : {}),
    ...(model.capabilities ? {capabilities: model.capabilities} : {}),
  };
}

/** Builds a config for a catalog model, starting at its default effort and context cap. */
export function configFromCatalog(
  catalog: Catalog,
  providerId: string,
  modelId: string,
): ModelConfig | undefined {
  const provider = catalog[providerId];
  const model = provider?.models.find(m => m.id === modelId);
  if (!provider || !model) return undefined;

  return configFromCatalogModel(provider, model);
}

export interface CustomModelInput {
  name: string;
  modelId: string;
  adapter: AdapterId;
  baseURL?: string;
  contextWindow: number;
  /** Reasoning levels the model accepts, lowest first; empty for none. `toggle` for an on/off switch. */
  reasoning: string[] | 'toggle';
  price?: CustomModelPrice;
  capabilities?: ModelCapabilities;
}

/** Builds a config for a model the user described by hand. `id` must be unique among their models. */
export function configFromCustom(
  id: string,
  input: CustomModelInput,
): ModelConfig {
  const reasoning: ReasoningControl | null =
    input.reasoning === 'toggle'
      ? {via: 'toggle', levels: ['off', 'on']}
      : input.reasoning.length > 0
        ? {via: 'effort', levels: input.reasoning}
        : null;

  return {
    id,
    source: 'custom',
    providerId: 'custom',
    providerName: 'Custom',
    modelId: input.modelId,
    name: input.name,
    adapter: input.adapter,
    baseURL: input.baseURL || undefined,
    contextWindow: input.contextWindow,
    ...defaultContextLimit(input.contextWindow),
    maxOutput: 0,
    reasoning,
    effort: defaultEffort(reasoning),
    ...(input.price ? {price: input.price} : {}),
    ...(input.capabilities ? {capabilities: input.capabilities} : {}),
  };
}

/**
 * What a model reads besides text, from the catalog. Models it doesn't list, such as custom ones, are assumed
 * to read images, as nearly all tool-calling models do, but not PDFs.
 */
/** Fast mode spec for a model from the catalog, when models.dev advertises one. */
export function modelFastMode(
  catalog: Catalog,
  config: Pick<ModelConfig, 'source' | 'providerId' | 'modelId'>,
): ModelMode | undefined {
  if (config.source === 'custom') return undefined;

  return (
    catalog[config.providerId]?.models.find(m => m.id === config.modelId)
      ?.fastMode ??
    (config.providerId === BIFROST_PROVIDER_ID
      ? bifrostModelLookup(catalog, config.modelId).model?.fastMode
      : undefined)
  );
}

export function modelInputs(
  catalog: Catalog,
  config: Pick<ModelConfig, 'providerId' | 'modelId' | 'capabilities'>,
): ModelInputs {
  const input =
    catalog[config.providerId]?.models.find(m => m.id === config.modelId)
      ?.input ??
    (config.providerId === BIFROST_PROVIDER_ID
      ? bifrostModelLookup(catalog, config.modelId).model?.input
      : undefined);

  const fallback = input
    ? {image: input.includes('image'), pdf: input.includes('pdf')}
    : {...DEFAULT_MODEL_INPUTS};

  return {
    image: config.capabilities?.vision ?? fallback.image,
    pdf: config.capabilities?.pdf ?? fallback.pdf,
  };
}

/** What `--model` picks when it names only a provider. */
export const DEFAULT_MODELS: Record<string, string> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-5.5',
  google: 'gemini-4-hydrogen',
  'google-vertex': 'gemini-4-hydrogen',
};

/**
 * Each provider's cheap, fast model, used when no small model is picked in Settings: it titles threads, writes memory
 * and runs bot checks. All reason, so they're called at their lowest effort (see `minimalReasoning`).
 */
export const DEFAULT_SMALL_MODELS: Record<string, string> = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  google: 'gemini-3.8-flash',
  'google-vertex': 'gemini-3.8-flash',
};

/**
 * Turns "anthropic", "openai/gpt-5.5" or "anthropic:claude-sonnet-5-5" into a config.
 * With no spec, picks the first preset provider whose key is in the environment.
 * A model the catalog doesn't list is still tried with default limits, since new models appear constantly.
 */
export function modelFromSpec(
  catalog: Catalog,
  spec: string | undefined,
  keys: ModelKeys = {},
  env: NodeJS.ProcessEnv = process.env,
): ModelConfig {
  let providerId: string;
  let modelId: string | undefined;

  if (spec) {
    const cut = spec.search(/[:/]/);
    providerId = cut === -1 ? spec : spec.slice(0, cut);
    modelId = cut === -1 ? undefined : spec.slice(cut + 1) || undefined;

    if (!catalog[providerId]) {
      throw new Error(
        `Unknown provider "${providerId}". Known providers: ${Object.keys(catalog).join(', ')}.`,
      );
    }
  } else {
    const found = Object.keys(DEFAULT_MODELS).find(
      p =>
        catalog[p] &&
        findApiKey(
          {
            providerId: p,
            envKey: catalog[p]!.env[0],
            adapter: catalog[p]!.adapter,
          },
          keys,
          env,
        ),
    );

    if (!found)
      throw new Error(
        'No API key found. Add a provider key or set e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY.',
      );
    providerId = found;
  }

  const provider = catalog[providerId]!;
  modelId ??= DEFAULT_MODELS[providerId] ?? provider.models[0]?.id;
  if (!modelId)
    throw new Error(
      `${provider.name} has no models listed. Use ${providerId}:<model>.`,
    );

  const known = configFromCatalog(catalog, providerId, modelId);
  if (known) return known;

  return {
    id: `${providerId}/${modelId}`,
    source: 'catalog',
    providerId,
    providerName: provider.name,
    modelId,
    name: modelId,
    adapter: provider.adapter,
    baseURL: provider.baseURL,
    envKey: provider.env[0],
    contextWindow: 200_000,
    maxOutput: 0,
    reasoning: null,
    effort: null,
  };
}
