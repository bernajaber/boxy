import type {ModelCapabilities, ModelPrice} from '@n8n-werk/protocol';

import {bifrostModelLookup, isBifrostChatModel} from './bifrost.ts';
import {
  baseURLProblem,
  type Catalog,
  type CatalogModel,
  defaultEffort,
} from './catalog.ts';
import {mergeHeaders} from './custom-headers.ts';
import {
  discoverLMStudioModels,
  discoverOllamaModels,
  isLocalBaseURL,
  isLocalProvider,
  LMSTUDIO_PROVIDER_ID,
  normalizeLocalBaseURL,
  OLLAMA_PROVIDER_ID,
  REASONING_NAME_RE,
} from './local-providers.ts';
import type {ModelConfig} from './model-config.ts';

const DEFAULT_OPENAI_COMPATIBLE_CONTEXT = 128_000;
const DEFAULT_CONTEXT_LIMIT = 200_000;

function friendlyModelName(modelId: string): string {
  const leaf = modelId.includes('/')
    ? modelId.slice(modelId.lastIndexOf('/') + 1)
    : modelId;

  return leaf || modelId;
}

/** What a LiteLLM proxy says about one of its models, from `/model/info`; prices in USD per million tokens. */
interface LiteLLMModelInfo {
  cost?: ModelPrice;
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  vision?: boolean;
  tools?: boolean;
}

/** USD per token, as LiteLLM lists it, in USD per million tokens; undefined when it isn't a price. */
function perMillion(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;

  // Rounded so 0.0000025 * 1e6 reads 2.5, not 2.4999999999999996.
  return Math.round(v * 1e12) / 1e6;
}

/**
 * The models a LiteLLM proxy describes at `GET /model/info`, by the name `/models` lists them under: its own prices,
 * which models.dev can't know for aliases and custom pricing, and its limits. Empty for any other server, or when the
 * key may not read it: this only adds to what `/models` found.
 */
async function liteLLMModelInfo(
  root: string,
  headers: Record<string, string>,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<Map<string, LiteLLMModelInfo>> {
  const found = new Map<string, LiteLLMModelInfo>();
  let payload: unknown;

  try {
    const res = await doFetch(`${root}/model/info`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) return found;
    payload = await res.json();
  } catch {
    return found;
  }

  const data =
    payload && typeof payload === 'object'
      ? (payload as {data?: unknown}).data
      : undefined;

  if (!Array.isArray(data)) return found;

  const positiveInt = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 1024
      ? Math.floor(v)
      : undefined;

  const flag = (v: unknown): boolean | undefined =>
    typeof v === 'boolean' ? v : undefined;

  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const {model_name: name, model_info: info} = item as {
      model_name?: unknown;
      model_info?: unknown;
    };

    // A model name served by several deployments is listed once each; the first describes it.
    if (typeof name !== 'string' || !name.trim() || found.has(name.trim()))
      continue;
    if (!info || typeof info !== 'object') continue;
    const m = info as Record<string, unknown>;
    const input = perMillion(m.input_cost_per_token);
    const output = perMillion(m.output_cost_per_token);
    const cacheRead = perMillion(m.cache_read_input_token_cost);
    const cacheWrite = perMillion(m.cache_creation_input_token_cost);

    found.set(name.trim(), {
      // Both rates or none: half a price would count spend wrong.
      ...(input !== undefined &&
        output !== undefined && {
          cost: {
            input,
            output,
            ...(cacheRead !== undefined && {cacheRead}),
            ...(cacheWrite !== undefined && {cacheWrite}),
          },
        }),
      contextWindow: positiveInt(m.max_input_tokens),
      maxOutput: positiveInt(m.max_output_tokens),
      reasoning: flag(m.supports_reasoning),
      vision: flag(m.supports_vision),
      tools: flag(m.supports_function_calling),
    });
  }

  return found;
}

function lookupProviderModel(
  catalog: Catalog,
  providerId: string,
  modelId: string,
): {model?: CatalogModel; lab?: string} {
  const providerModels = catalog[providerId]?.models;

  if (providerModels) {
    const exact = providerModels.find(m => m.id === modelId);
    if (exact) return {model: exact, lab: exact.lab};

    const lower = modelId.toLowerCase();
    const ci = providerModels.find(m => m.id.toLowerCase() === lower);
    if (ci) return {model: ci, lab: ci.lab};

    // Match when one side includes a provider/ prefix and the other omits it.
    const leaf = modelId.includes('/')
      ? modelId.slice(modelId.lastIndexOf('/') + 1).toLowerCase()
      : lower;

    const byLeaf = providerModels.find(m => {
      const mLeaf = m.id.includes('/')
        ? m.id.slice(m.id.lastIndexOf('/') + 1).toLowerCase()
        : m.id.toLowerCase();

      return mLeaf === leaf;
    });

    if (byLeaf) return {model: byLeaf, lab: byLeaf.lab};
  }

  return bifrostModelLookup(catalog, modelId);
}

/**
 * Queries an OpenAI-compatible provider's `GET /models` endpoint and enriches each live model
 * with metadata (context window, pricing, reasoning) from the models.dev catalog, or from the server itself when it's a
 * LiteLLM proxy, which lists its own prices and limits at `/model/info`.
 *
 * - Throws on HTTP 401 so invalid API keys fail fast and clearly.
 * - Returns `null` when `/models` is unavailable or lacks list-models permission (403/404/405/501,
 *   network error, invalid JSON, or no chat models), letting callers fall back to the static catalog.
 */
export async function discoverOpenAICompatibleModels(
  baseURL: string,
  apiKey: string | undefined,
  providerId: string,
  catalog: Catalog,
  opts: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    providerName?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<CatalogModel[] | null> {
  const root = normalizeLocalBaseURL(providerId, baseURL);
  const problem = baseURLProblem(root);
  if (problem) throw new Error(problem);

  // Use native metadata APIs for Ollama and LM Studio when available to get accurate
  // context windows, tool-calling, vision, and thinking capabilities; fall back to /models.
  if (providerId === OLLAMA_PROVIDER_ID) {
    const native = await discoverOllamaModels(root, apiKey, catalog, opts);
    if (native !== null) return native;
  } else if (providerId === LMSTUDIO_PROVIDER_ID) {
    const native = await discoverLMStudioModels(root, apiKey, catalog, opts);
    if (native !== null) return native;
  }

  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const url = `${root}/models`;
  const baseHeaders: Record<string, string> = {Accept: 'application/json'};

  if (apiKey?.trim()) {
    baseHeaders.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const headers = mergeHeaders(baseHeaders, opts.headers);

  let res: Response;
  // Asked alongside `/models`, so a server that isn't LiteLLM costs no extra wait.
  const liteLLM = liteLLMModelInfo(root, headers, doFetch, timeoutMs);

  try {
    res = await doFetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }

  if (res.status === 401) {
    const label = opts.providerName ?? catalog[providerId]?.name ?? providerId;
    throw new Error(`${label} rejected the API key (HTTP ${res.status}).`);
  }

  if (!res.ok) return null;

  let payload: unknown;

  try {
    payload = await res.json();
  } catch {
    return null;
  }

  const rawList = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as {data?: unknown}).data)
      ? (payload as {data: unknown[]}).data
      : [];

  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  const proxyInfo = await liteLLM;

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id =
      typeof (item as {id?: unknown}).id === 'string'
        ? (item as {id: string}).id.trim()
        : '';

    if (!id || seen.has(id) || !isBifrostChatModel(id)) continue;
    seen.add(id);

    const {model: match, lab} = lookupProviderModel(catalog, providerId, id);
    const proxy = proxyInfo.get(id);
    const rec = item as Record<string, unknown>;
    const positiveInt = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 1024 ? v : undefined;

    const meta =
      rec.meta && typeof rec.meta === 'object'
        ? (rec.meta as Record<string, unknown>)
        : undefined;

    const contextFromApi =
      positiveInt(rec.loaded_context_length) ??
      positiveInt(rec.max_model_len) ??
      positiveInt(rec.context_length) ??
      positiveInt(rec.max_context_length) ??
      positiveInt(meta?.n_ctx_train) ??
      proxy?.contextWindow;

    const localEndpoint = isLocalProvider(providerId) || isLocalBaseURL(root);
    const hasVision =
      proxy?.vision ?? (match ? match.input.includes('image') : !localEndpoint);

    const hasThinking =
      proxy?.reasoning ??
      (Boolean(match?.reasoning) || REASONING_NAME_RE.test(id));

    // The openai-compatible harness only sends reasoningEffort when via === 'effort'.
    const reasoningControl =
      match?.reasoning?.via === 'effort'
        ? {via: match.reasoning.via, levels: [...match.reasoning.levels]}
        : null;

    const capabilities: ModelCapabilities = {
      ...(proxy?.tools !== undefined
        ? {tools: proxy.tools}
        : match
          ? {tools: true}
          : {}),
      vision: hasVision,
      pdf: Boolean(match?.input.includes('pdf')),
      reasoning: hasThinking,
      streaming: true,
    };

    models.push({
      id,
      name: match?.name ?? friendlyModelName(id),
      providerId,
      contextWindow:
        contextFromApi ??
        match?.contextWindow ??
        DEFAULT_OPENAI_COMPATIBLE_CONTEXT,
      maxOutput: proxy?.maxOutput ?? match?.maxOutput ?? 0,
      reasoning: reasoningControl,
      // The proxy's own rates over models.dev's: it bills by them, custom pricing included.
      cost: proxy?.cost ?? match?.cost,
      ...(match?.fastMode ? {fastMode: match.fastMode} : {}),
      releaseDate: match?.releaseDate ?? '',
      input: match?.input ?? (hasVision ? ['image'] : []),
      capabilities,
      ...(lab ? {lab} : {}),
    });
  }

  if (models.length === 0) return null;

  models.sort(
    (a, b) =>
      b.releaseDate.localeCompare(a.releaseDate) ||
      a.name.localeCompare(b.name),
  );

  return models;
}

/**
 * Builds a self-contained ModelConfig for a live-discovered OpenAI-compatible model,
 * even when its slug is missing or renamed in models.dev.
 */
export function configFromOpenAICompatibleModel(
  providerId: string,
  providerName: string,
  modelId: string,
  catalog: Catalog,
  discovered?: CatalogModel,
  baseURL?: string,
): ModelConfig {
  const {model: catalogMatch} = lookupProviderModel(
    catalog,
    providerId,
    modelId,
  );

  const meta = discovered ?? catalogMatch;
  const provider = catalog[providerId];
  const contextWindow =
    meta?.contextWindow ?? DEFAULT_OPENAI_COMPATIBLE_CONTEXT;

  const reasoning = meta?.reasoning ?? null;

  return {
    id: `${providerId}/${modelId}`,
    source: 'catalog',
    providerId,
    providerName: provider?.name ?? providerName,
    modelId,
    name: meta?.name ?? friendlyModelName(modelId),
    adapter: 'openai-compatible',
    baseURL: baseURL ?? provider?.baseURL,
    envKey: provider?.env[0],
    contextWindow,
    ...(contextWindow > DEFAULT_CONTEXT_LIMIT
      ? {contextLimit: DEFAULT_CONTEXT_LIMIT}
      : {}),
    maxOutput: meta?.maxOutput ?? 0,
    reasoning,
    effort: defaultEffort(reasoning),
    ...(meta?.fastMode ? {fastMode: meta.fastMode} : {}),
    ...(meta?.capabilities ? {capabilities: meta.capabilities} : {}),
    // Its rates travel with it: the models.dev catalog has no entry to price it by under this provider.
    ...(meta?.cost && {price: endpointPrice(meta.cost)}),
  };
}

/** A discovered model's rates as a config keeps them: the base ones, without tiers or a separate thinking rate. */
export function endpointPrice(
  cost: ModelPrice,
): NonNullable<ModelConfig['price']> {
  return {
    input: cost.input,
    output: cost.output,
    ...(cost.cacheRead !== undefined && {cacheRead: cost.cacheRead}),
    ...(cost.cacheWrite !== undefined && {cacheWrite: cost.cacheWrite}),
  };
}
