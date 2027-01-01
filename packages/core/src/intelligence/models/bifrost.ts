import {
  type AdapterId,
  baseURLProblem,
  type Catalog,
  type CatalogModel,
  defaultEffort,
} from './catalog.ts';
import {mergeHeaders} from './custom-headers.ts';
import type {ModelConfig} from './model-config.ts';

export const BIFROST_PROVIDER_ID = 'bifrost';
export const BIFROST_DOC_URL = 'https://docs.getbifrost.ai';

/** Known Bifrost API suffixes a user might paste; stripped so we store the gateway root URL. */
const GATEWAY_API_SUFFIX =
  /\/(?:openai\/v1|openai|anthropic\/v1|anthropic|genai\/v1beta|genai\/v1|genai|v1)\/?$/i;

/** Canonical root URL for a Bifrost gateway (no trailing slash or API path suffix). */
export function normalizeBifrostGatewayURL(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');

  return trimmed.replace(GATEWAY_API_SUFFIX, '').replace(/\/+$/, '');
}

/**
 * Which native adapter should talk to a Bifrost model:
 * - Anthropic models use Bifrost's native `/anthropic/v1` endpoint (prompt caching, adaptive thinking, native tools).
 * - OpenAI models use Bifrost's native `/openai/v1` Responses API endpoint.
 * - Gemini models (direct or Vertex) use Bifrost's native `/genai/v1beta` endpoint (thought streaming, thinkingConfig, thought signatures).
 * - Everything else (OpenRouter, Bedrock, Vertex Claude, DeepSeek, etc.) uses `/openai/v1` via the OpenAI-compatible adapter.
 */
export function bifrostAdapterForModel(modelId: string): AdapterId {
  const id = modelId.trim().toLowerCase();
  if (
    id.startsWith('anthropic/') ||
    (!id.includes('/') && id.startsWith('claude-'))
  )
    return 'anthropic';
  if (
    id.startsWith('openai/') ||
    (!id.includes('/') && /^(?:gpt-|o[134](?:$|[-.])|codex-)/.test(id))
  )
    return 'openai';
  if (
    id.startsWith('gemini/') ||
    id.startsWith('google/') ||
    ((id.startsWith('vertex/') || id.startsWith('google-vertex/')) &&
      id.slice(id.indexOf('/') + 1).startsWith('gemini-')) ||
    id.startsWith('openrouter/google/gemini-') ||
    id.startsWith('openrouter/~google/gemini-') ||
    (!id.includes('/') && id.startsWith('gemini-'))
  )
    return 'google';

  return 'openai-compatible';
}

/** The Bifrost endpoint URL for a given gateway root and adapter. */
export function bifrostEndpointForAdapter(
  gatewayURL: string,
  adapter: AdapterId,
): string {
  const root = normalizeBifrostGatewayURL(gatewayURL);

  if (adapter === 'anthropic') return `${root}/anthropic/v1`;
  if (adapter === 'google') return `${root}/genai/v1beta`;

  return `${root}/openai/v1`;
}

/** Whether a Bifrost credential can serve a model that speaks `adapter`. */
export function isBifrostAdapterSupported(adapter: AdapterId): boolean {
  return (
    adapter === 'anthropic' ||
    adapter === 'openai' ||
    adapter === 'google' ||
    adapter === 'openai-compatible'
  );
}

const DATED_SUFFIX = /-\d{8}$|-\d{4}-\d{2}-\d{2}$/;

const KNOWN_LAB_PREFIXES: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  vertex: 'google',
  'google-vertex': 'google',
  gemini: 'google',
  xai: 'xai',
  deepseek: 'deepseek',
  mistral: 'mistral',
  meta: 'meta',
  cohere: 'cohere',
  moonshotai: 'moonshotai',
  zhipuai: 'zhipuai',
  minimax: 'minimax',
  alibaba: 'alibaba',
  qwen: 'alibaba',
  nvidia: 'nvidia',
};

function findInProvider(
  catalog: Catalog,
  providerId: string,
  modelId: string,
): CatalogModel | undefined {
  const models = catalog[providerId]?.models;
  if (!models) return undefined;
  const exact = models.find(m => m.id === modelId);
  if (exact) return exact;
  const stripped = modelId.replace(DATED_SUFFIX, '');

  if (stripped !== modelId) {
    return models.find(m => m.id === stripped);
  }

  return undefined;
}

function inferLab(parts: string[], leaf: string): string | undefined {
  for (const seg of parts) {
    const mapped = KNOWN_LAB_PREFIXES[seg.replace(/^~/, '').toLowerCase()];
    if (mapped) return mapped;
  }

  const lower = leaf.toLowerCase();
  if (lower.startsWith('claude')) return 'anthropic';
  if (/^(?:gpt-|o[134](?:$|[-.])|codex)/.test(lower)) return 'openai';
  if (lower.startsWith('gemini')) return 'google';

  return undefined;
}

/**
 * Looks up a Bifrost model ID (e.g. `anthropic/claude-sonnet-4-5`, `openrouter/google/gemini-2.5-pro`)
 * in the models.dev catalog to enrich it with display name, context window, reasoning, pricing, inputs, and lab.
 */
export function bifrostModelLookup(
  catalog: Catalog,
  modelId: string,
): {model?: CatalogModel; lab?: string} {
  const found = lookupModel(catalog, modelId);
  // Route variants models.dev doesn't list (e.g. `…/claude-opus-5.6:batch`) take the base model's metadata.
  const variant = /^(.+):([\w-]+)$/.exec(modelId);
  if (found.model || !variant) return found;
  const base = lookupModel(catalog, variant[1]!);
  if (!base.model) return found;
  const model = {...base.model, name: `${base.model.name} (${variant[2]})`};
  // A variant has its own prices and modes, which the base model's don't describe.
  delete model.cost;
  delete model.fastMode;

  return {model, lab: base.lab};
}

function lookupModel(
  catalog: Catalog,
  modelId: string,
): {model?: CatalogModel; lab?: string} {
  const parts = modelId.split('/').filter(Boolean);
  const leaf = parts[parts.length - 1] ?? modelId;

  // 1. Direct provider/model match (e.g. `anthropic/claude-sonnet-4-5`, `openai/gpt-5.1-codex`)
  if (parts.length >= 2) {
    const [prefix, ...restParts] = parts;
    const rest = restParts.join('/');
    const direct = findInProvider(catalog, prefix!, rest);
    if (direct)
      return {
        model: direct,
        lab: direct.lab ?? inferLab(parts, leaf),
      };

    // 2. Three-segment IDs like `openrouter/google/gemini-2.5-pro` -> try `google` / `gemini-2.5-pro`
    if (restParts.length >= 2) {
      const [innerProvider, ...innerRest] = restParts;
      const nested = findInProvider(
        catalog,
        innerProvider!,
        innerRest.join('/'),
      );

      if (nested) {
        return {
          model: nested,
          lab: nested.lab ?? inferLab(parts, leaf),
        };
      }
    }
  }

  // 3. Fallback search across pinned labs by trailing model segment
  for (const lab of ['anthropic', 'openai', 'google', 'openrouter']) {
    const match = findInProvider(catalog, lab, leaf);

    if (match) {
      // models.dev lists Vertex's fast mode under `google-vertex`, where Claude IDs end in `@default`.
      const vertexFast =
        !match.fastMode && parts[0]?.toLowerCase() === 'vertex'
          ? (
              findInProvider(catalog, 'google-vertex', leaf) ??
              findInProvider(catalog, 'google-vertex', `${leaf}@default`)
            )?.fastMode
          : undefined;

      const found = vertexFast ? {...match, fastMode: vertexFast} : match;

      return {
        model: found,
        lab:
          found.lab ??
          inferLab(parts, leaf) ??
          (lab === 'openrouter' ? undefined : lab),
      };
    }
  }

  // 4. Infer lab from prefix or model name even if not in catalog yet
  const inferred = inferLab(parts, leaf);

  return inferred ? {lab: inferred} : {};
}

const NON_CHAT_MODEL =
  /(?:^|[/-])(?:embedding|text-embedding|whisper|tts|dall-e|moderation|omni-moderation|rerank|babbage|davinci|audio-preview|realtime|transcribe|image-gen|imagen)(?:$|[/-])/i;

/**
 * Whether a gateway model can run a thread: not an embedding, audio or image model, and not a `:batch` route,
 * which answers asynchronously.
 */
export function isBifrostChatModel(modelId: string): boolean {
  return !NON_CHAT_MODEL.test(modelId) && !/:batch$/i.test(modelId);
}

function friendlyBifrostName(modelId: string): string {
  const leaf = modelId.includes('/')
    ? modelId.slice(modelId.lastIndexOf('/') + 1)
    : modelId;

  return leaf || modelId;
}

const DEFAULT_BIFROST_CONTEXT = 200_000;
const DEFAULT_CONTEXT_LIMIT = 200_000;

/**
 * Queries a Bifrost gateway's `/openai/v1/models` endpoint using the user's virtual key
 * and enriches each allowed model with metadata from the models.dev catalog.
 */
export async function discoverBifrostModels(
  gatewayURL: string,
  apiKey: string,
  catalog: Catalog,
  opts: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<CatalogModel[]> {
  const root = normalizeBifrostGatewayURL(gatewayURL);
  const problem = baseURLProblem(root);
  if (problem) throw new Error(problem);

  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const url = `${root}/openai/v1/models`;

  let res: Response;

  try {
    res = await doFetch(url, {
      method: 'GET',
      headers: mergeHeaders(
        {
          Authorization: `Bearer ${apiKey}`,
          'x-bf-vk': apiKey,
          Accept: 'application/json',
        },
        opts.headers,
      ),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    throw new Error(`Could not reach Bifrost gateway: ${msg}`);
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      'Bifrost rejected the virtual key (check key permissions).',
    );
  }

  if (!res.ok) {
    throw new Error(`Bifrost gateway returned HTTP ${res.status}.`);
  }

  let payload: unknown;

  try {
    payload = await res.json();
  } catch {
    throw new Error(
      'Bifrost gateway returned invalid JSON from /openai/v1/models.',
    );
  }

  const rawList =
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as {data?: unknown}).data)
      ? (payload as {data: unknown[]}).data
      : [];

  const seen = new Set<string>();
  const models: CatalogModel[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id =
      typeof (item as {id?: unknown}).id === 'string'
        ? (item as {id: string}).id.trim()
        : '';

    if (!id || seen.has(id) || !isBifrostChatModel(id)) continue;
    seen.add(id);

    const {model: match, lab} = bifrostModelLookup(catalog, id);
    models.push({
      id,
      name: match?.name ?? friendlyBifrostName(id),
      providerId: BIFROST_PROVIDER_ID,
      contextWindow: match?.contextWindow ?? DEFAULT_BIFROST_CONTEXT,
      maxOutput: match?.maxOutput ?? 0,
      reasoning: match?.reasoning ?? null,
      cost: match?.cost,
      ...(match?.fastMode ? {fastMode: match.fastMode} : {}),
      releaseDate: match?.releaseDate ?? '',
      input: match?.input ?? ['image'],
      ...(lab ? {lab} : {}),
    });
  }

  models.sort(
    (a, b) =>
      b.releaseDate.localeCompare(a.releaseDate) ||
      a.name.localeCompare(b.name),
  );

  return models;
}

/** Builds a self-contained ModelConfig for a Bifrost model, routing to its native adapter. */
export function configFromBifrostModel(
  modelId: string,
  catalog: Catalog,
  discovered?: CatalogModel,
): ModelConfig {
  const {model: catalogMatch} = bifrostModelLookup(catalog, modelId);
  const meta = discovered ?? catalogMatch;
  const adapter = bifrostAdapterForModel(modelId);
  const contextWindow = meta?.contextWindow ?? DEFAULT_BIFROST_CONTEXT;
  const reasoning = meta?.reasoning ?? null;

  return {
    id: `${BIFROST_PROVIDER_ID}/${modelId}`,
    source: 'catalog',
    providerId: BIFROST_PROVIDER_ID,
    providerName: 'Bifrost',
    modelId,
    name: meta?.name ?? friendlyBifrostName(modelId),
    adapter,
    envKey: 'BIFROST_API_KEY',
    contextWindow,
    ...(contextWindow > DEFAULT_CONTEXT_LIMIT
      ? {contextLimit: DEFAULT_CONTEXT_LIMIT}
      : {}),
    maxOutput: meta?.maxOutput ?? 0,
    reasoning,
    effort: defaultEffort(reasoning),
    ...(meta?.fastMode ? {fastMode: meta.fastMode} : {}),
  };
}
