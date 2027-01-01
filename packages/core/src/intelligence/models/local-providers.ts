import type {AdapterId, ModelCapabilities} from '@n8n-werk/protocol';

import {bifrostModelLookup, isBifrostChatModel} from './bifrost.ts';
import type {Catalog, CatalogModel, ReasoningControl} from './catalog.ts';
import {mergeHeaders} from './custom-headers.ts';

export const OLLAMA_PROVIDER_ID = 'ollama';
export const LMSTUDIO_PROVIDER_ID = 'lmstudio';

export interface LocalProviderDef {
  id: 'ollama' | 'lmstudio';
  name: string;
  defaultBaseURL: string;
  docUrl: string;
  adapter: 'openai-compatible';
}

export const LOCAL_PROVIDERS: readonly LocalProviderDef[] = [
  {
    id: OLLAMA_PROVIDER_ID,
    name: 'Ollama',
    defaultBaseURL: 'http://localhost:11434/v1',
    docUrl: 'https://ollama.com',
    adapter: 'openai-compatible',
  },
  {
    id: LMSTUDIO_PROVIDER_ID,
    name: 'LM Studio',
    defaultBaseURL: 'http://localhost:1234/v1',
    docUrl: 'https://lmstudio.ai',
    adapter: 'openai-compatible',
  },
] as const;

const LOCAL_PROVIDER_MAP = new Map<string, LocalProviderDef>(
  LOCAL_PROVIDERS.map(p => [p.id, p]),
);

const DEFAULT_LOCAL_CONTEXT = 32_768;
const SHOW_CONCURRENCY = 6;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
export const REASONING_NAME_RE =
  /(?:^|[-_/:])(r1|qwq|thinking|reasoner|deepseek-r1|gpt-oss)(?:$|[-_/:.])/i;

export function isLocalProvider(providerId: string): boolean {
  return LOCAL_PROVIDER_MAP.has(providerId);
}

export function localProviderDef(
  providerId: string,
): LocalProviderDef | undefined {
  return LOCAL_PROVIDER_MAP.get(providerId);
}

/**
 * Providers that may connect without an API key when configured with a base URL
 * on the OpenAI-compatible adapter (Ollama, LM Studio, and custom local endpoints).
 */
export function isKeylessOpenAICompatible(
  providerId: string,
  adapter: AdapterId,
): boolean {
  return (
    adapter === 'openai-compatible' &&
    (providerId === 'custom' || isLocalProvider(providerId))
  );
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(p => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some(n => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  // Tailscale / CGNAT (100.64.0.0/10)
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;

  return false;
}

/**
 * True when `url` points to this machine or a local/private network host
 * (localhost, loopback, RFC 1918 LAN, Tailscale CGNAT, or mDNS `.local`).
 */
export function isLocalBaseURL(url: string | undefined): boolean {
  if (!url) return false;

  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) return true;
    if (host.endsWith('.local') || host.endsWith('.localhost')) return true;
    if (isPrivateIPv4(host)) return true;
    // IPv6 ULA (fc00::/7) or link-local (fe80::/10)
    const bare =
      host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

    if (/^(?:fc|fd|fe[89ab])/i.test(bare) && bare.includes(':')) return true;

    return false;
  } catch {
    return false;
  }
}

/**
 * Normalizes a local provider's base URL so users can paste either
 * `http://localhost:11434` or `http://localhost:11434/v1`.
 */
export function normalizeLocalBaseURL(
  providerId: string,
  baseURL: string,
): string {
  const trimmed = baseURL.trim().replace(/\/+$/, '');
  if (!trimmed || !isLocalProvider(providerId)) return trimmed;

  try {
    const parsed = new URL(trimmed);

    if (!parsed.pathname || parsed.pathname === '/') {
      return `${trimmed}/v1`;
    }
  } catch {
    // Let baseURLProblem report invalid URLs downstream.
  }

  return trimmed;
}

/**
 * Derives the server root (without `/v1`) for calling native Ollama (`/api/*`)
 * or LM Studio (`/api/v0/*`) metadata endpoints.
 */
export function nativeApiRoot(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, '');

  return trimmed.replace(/\/v1$/i, '');
}

function authHeaders(
  apiKey?: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {Accept: 'application/json'};
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

  return mergeHeaders(headers, extra);
}

function friendlyLocalName(id: string): string {
  const leaf = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;

  return leaf || id;
}

function catalogEnrichment(
  catalog: Catalog,
  modelId: string,
): {model?: CatalogModel; lab?: string} {
  const direct = bifrostModelLookup(catalog, modelId);
  if (direct.model) return direct;

  // Strip Ollama tag suffix (e.g. `qwen3:30b` -> `qwen3`) for fallback lookup.
  const colon = modelId.indexOf(':');

  if (colon > 0) {
    const base = modelId.slice(0, colon);

    return bifrostModelLookup(catalog, base);
  }

  return {};
}

function parseNumCtx(parameters: unknown): number | undefined {
  if (typeof parameters !== 'string') return undefined;
  const m = /\bnum_ctx\s+(\d+)/i.exec(parameters);
  if (!m) return undefined;
  const n = Number(m[1]);

  return Number.isFinite(n) && n >= 1024 ? n : undefined;
}

function parseModelInfoContext(modelInfo: unknown): number | undefined {
  if (!modelInfo || typeof modelInfo !== 'object') return undefined;

  for (const [key, val] of Object.entries(
    modelInfo as Record<string, unknown>,
  )) {
    if (
      key.endsWith('.context_length') &&
      typeof val === 'number' &&
      Number.isFinite(val) &&
      val >= 1024
    ) {
      return val;
    }
  }

  return undefined;
}

function templateSupportsTools(template: unknown): boolean | undefined {
  if (typeof template !== 'string' || !template.trim()) return undefined;

  return /\{\{\s*-?\s*(?:if\s+)?\.Tools\b/.test(template);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({length: items.length});
  let next = 0;

  const workers = Array.from(
    {length: Math.min(limit, items.length)},
    async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx]!);
      }
    },
  );

  await Promise.all(workers);

  return results;
}

interface OllamaTagModel {
  name?: unknown;
  model?: unknown;
  details?: {family?: unknown; parameter_size?: unknown};
}

interface OllamaShowResponse {
  capabilities?: unknown;
  parameters?: unknown;
  template?: unknown;
  model_info?: unknown;
  projector_info?: unknown;
}

/**
 * Discovers installed Ollama models and inspects each model via `POST /api/show`
 * (plus `GET /api/ps` for active context windows) to detect exact context length,
 * tool calling, vision, thinking/reasoning, and structured output capabilities.
 */
export async function discoverOllamaModels(
  baseURL: string,
  apiKey: string | undefined,
  catalog: Catalog,
  opts: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<CatalogModel[] | null> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const root = nativeApiRoot(baseURL);
  const headers = authHeaders(apiKey, opts.headers);

  let tagsRes: Response;

  try {
    tagsRes = await doFetch(`${root}/api/tags`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }

  if (tagsRes.status === 401) {
    throw new Error('Ollama rejected the API key (HTTP 401).');
  }

  if (!tagsRes.ok) return null;

  let tagsPayload: unknown;

  try {
    tagsPayload = await tagsRes.json();
  } catch {
    return null;
  }

  if (
    !tagsPayload ||
    typeof tagsPayload !== 'object' ||
    !Array.isArray((tagsPayload as {models?: unknown}).models)
  ) {
    return null;
  }

  const rawModels = (tagsPayload as {models: OllamaTagModel[]}).models;

  const names: string[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    const id =
      typeof item?.name === 'string'
        ? item.name.trim()
        : typeof item?.model === 'string'
          ? item.model.trim()
          : '';

    if (!id || seen.has(id) || !isBifrostChatModel(id)) continue;
    seen.add(id);
    names.push(id);
  }

  if (names.length === 0) return [];

  // Best-effort query of running models for active context_length.
  const activeContext = new Map<string, number>();

  try {
    const psRes = await doFetch(`${root}/api/ps`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(Math.min(timeoutMs, 2_500)),
    });

    if (psRes.ok) {
      const psData = (await psRes.json()) as {
        models?: Array<{
          name?: unknown;
          model?: unknown;
          context_length?: unknown;
        }>;
      };

      for (const m of psData?.models ?? []) {
        const key =
          typeof m.name === 'string'
            ? m.name
            : typeof m.model === 'string'
              ? m.model
              : '';

        if (
          key &&
          typeof m.context_length === 'number' &&
          m.context_length >= 1024
        ) {
          activeContext.set(key, m.context_length);
        }
      }
    }
  } catch {
    // /api/ps is optional.
  }

  const inspected = await mapWithConcurrency(
    names,
    SHOW_CONCURRENCY,
    async (id): Promise<CatalogModel | null> => {
      let show: OllamaShowResponse | null = null;

      try {
        const showRes = await doFetch(`${root}/api/show`, {
          method: 'POST',
          headers: {...headers, 'Content-Type': 'application/json'},
          body: JSON.stringify({model: id}),
          signal: AbortSignal.timeout(Math.min(timeoutMs, 4_000)),
        });

        if (showRes.ok) {
          show = (await showRes.json()) as OllamaShowResponse;
        }
      } catch {
        // Proceed with fallback metadata if /api/show fails for one model.
      }

      const rawCaps = Array.isArray(show?.capabilities)
        ? show.capabilities.filter((c): c is string => typeof c === 'string')
        : null;

      // Skip pure embedding models that Ollama reports as embedding-only.
      if (
        rawCaps &&
        rawCaps.includes('embedding') &&
        !rawCaps.includes('completion')
      ) {
        return null;
      }

      const {model: match, lab} = catalogEnrichment(catalog, id);

      const hasTools = rawCaps
        ? rawCaps.includes('tools')
        : (templateSupportsTools(show?.template) ?? (match ? true : undefined));

      const hasVision = rawCaps
        ? rawCaps.includes('vision')
        : show?.projector_info != null
          ? true
          : match
            ? match.input.includes('image')
            : false;

      const hasThinking = rawCaps
        ? rawCaps.includes('thinking')
        : Boolean(match?.reasoning) || REASONING_NAME_RE.test(id);

      // The openai-compatible harness only sends reasoningEffort when via === 'effort'.
      const reasoning: ReasoningControl | null =
        match?.reasoning?.via === 'effort' ? match.reasoning : null;

      const contextWindow =
        activeContext.get(id) ??
        parseNumCtx(show?.parameters) ??
        parseModelInfoContext(show?.model_info) ??
        match?.contextWindow ??
        DEFAULT_LOCAL_CONTEXT;

      const capabilities: ModelCapabilities = {
        ...(hasTools !== undefined ? {tools: hasTools} : {}),
        vision: hasVision,
        pdf: false,
        reasoning: hasThinking,
        structuredOutput: true,
        streaming: true,
      };

      return {
        id,
        name: friendlyLocalName(id),
        providerId: OLLAMA_PROVIDER_ID,
        contextWindow,
        maxOutput: match?.maxOutput ?? 0,
        reasoning,
        releaseDate: match?.releaseDate ?? '',
        input: hasVision ? ['image'] : [],
        capabilities,
        ...(lab ? {lab} : {}),
      };
    },
  );

  const models = inspected.filter((m): m is CatalogModel => m !== null);
  models.sort((a, b) => a.name.localeCompare(b.name));

  return models;
}

interface LMStudioV0Model {
  id?: unknown;
  type?: unknown;
  state?: unknown;
  max_context_length?: unknown;
  loaded_context_length?: unknown;
  capabilities?: unknown;
  architecture?: unknown;
}

/**
 * Discovers LM Studio models using its native `GET /api/v0/models` endpoint,
 * which reports model type (`llm`/`vlm`/`embeddings`), tool-use capability,
 * and both max and loaded context window lengths.
 */
export async function discoverLMStudioModels(
  baseURL: string,
  apiKey: string | undefined,
  catalog: Catalog,
  opts: {
    fetch?: typeof fetch;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<CatalogModel[] | null> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const root = nativeApiRoot(baseURL);
  const headers = authHeaders(apiKey, opts.headers);

  let res: Response;

  try {
    res = await doFetch(`${root}/api/v0/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }

  if (res.status === 401) {
    throw new Error('LM Studio rejected the API key (HTTP 401).');
  }

  if (!res.ok) return null;

  let payload: unknown;

  try {
    payload = await res.json();
  } catch {
    return null;
  }

  const rawList = Array.isArray(payload)
    ? (payload as LMStudioV0Model[])
    : payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as {data?: unknown}).data)
      ? (payload as {data: LMStudioV0Model[]}).data
      : null;

  if (rawList === null) return null;

  const seen = new Set<string>();
  const models: CatalogModel[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;

    const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';
    if (type === 'embeddings' || type === 'embedding') continue;
    if (!isBifrostChatModel(id)) continue;
    seen.add(id);

    const {model: match, lab} = catalogEnrichment(catalog, id);
    const rawCaps = Array.isArray(item.capabilities)
      ? item.capabilities.filter((c): c is string => typeof c === 'string')
      : null;

    const hasVision =
      type === 'vlm' ||
      (rawCaps ? rawCaps.includes('vision') : false) ||
      Boolean(match?.input.includes('image'));

    const hasTools = rawCaps
      ? rawCaps.includes('tool_use') || rawCaps.includes('tools')
      : match
        ? true
        : undefined;

    const loadedCtx =
      typeof item.loaded_context_length === 'number' &&
      item.loaded_context_length >= 1024
        ? item.loaded_context_length
        : undefined;

    const maxCtx =
      typeof item.max_context_length === 'number' &&
      item.max_context_length >= 1024
        ? item.max_context_length
        : undefined;

    const contextWindow =
      loadedCtx ?? maxCtx ?? match?.contextWindow ?? DEFAULT_LOCAL_CONTEXT;

    const hasThinking =
      Boolean(match?.reasoning) ||
      (rawCaps
        ? rawCaps.includes('reasoning') || rawCaps.includes('thinking')
        : false) ||
      REASONING_NAME_RE.test(id);

    // The openai-compatible harness only sends reasoningEffort when via === 'effort'.
    const reasoning: ReasoningControl | null =
      match?.reasoning?.via === 'effort' ? match.reasoning : null;

    const capabilities: ModelCapabilities = {
      ...(hasTools !== undefined ? {tools: hasTools} : {}),
      vision: hasVision,
      pdf: false,
      reasoning: hasThinking,
      structuredOutput: true,
      streaming: true,
    };

    models.push({
      id,
      name: friendlyLocalName(id),
      providerId: LMSTUDIO_PROVIDER_ID,
      contextWindow,
      maxOutput: match?.maxOutput ?? 0,
      reasoning,
      releaseDate: match?.releaseDate ?? '',
      input: hasVision ? ['image'] : [],
      capabilities,
      ...(lab ? {lab} : {}),
    });
  }

  models.sort((a, b) => a.name.localeCompare(b.name));

  return models;
}

interface DetectedLocalModel {
  id: string;
  name: string;
  contextWindow: number;
  reasoning: ReasoningControl | null;
  cost?: {input: number; output: number};
  releaseDate: string;
  lab?: string;
  capabilities?: ModelCapabilities;
}

export interface DetectedLocalServer {
  providerId: 'ollama' | 'lmstudio';
  name: string;
  baseURL: string;
  running: boolean;
  modelCount: number;
  models: DetectedLocalModel[];
}

function toSummary(m: CatalogModel): DetectedLocalModel {
  return {
    id: m.id,
    name: m.name,
    contextWindow: m.contextWindow,
    reasoning: m.reasoning,
    ...(m.cost ? {cost: {input: m.cost.input, output: m.cost.output}} : {}),
    releaseDate: m.releaseDate,
    ...(m.lab ? {lab: m.lab} : {}),
    ...(m.capabilities ? {capabilities: m.capabilities} : {}),
  };
}

/**
 * Probes default localhost endpoints for Ollama and LM Studio in parallel.
 * Returns one entry per built-in local provider with `running`, `modelCount`, and discovered `models`.
 */
export async function detectLocalProviders(
  catalog: Catalog,
  opts: {fetch?: typeof fetch; timeoutMs?: number} = {},
): Promise<DetectedLocalServer[]> {
  const timeoutMs = opts.timeoutMs ?? 1_800;

  return Promise.all(
    LOCAL_PROVIDERS.map(async (def): Promise<DetectedLocalServer> => {
      try {
        const discovered =
          def.id === OLLAMA_PROVIDER_ID
            ? await discoverOllamaModels(
                def.defaultBaseURL,
                undefined,
                catalog,
                {
                  fetch: opts.fetch,
                  timeoutMs,
                },
              )
            : await discoverLMStudioModels(
                def.defaultBaseURL,
                undefined,
                catalog,
                {
                  fetch: opts.fetch,
                  timeoutMs,
                },
              );

        if (discovered !== null) {
          return {
            providerId: def.id,
            name: def.name,
            baseURL: def.defaultBaseURL,
            running: true,
            modelCount: discovered.length,
            models: discovered.map(toSummary),
          };
        }

        // Fallback probe for older LM Studio builds that only expose /v1/models.
        if (def.id === LMSTUDIO_PROVIDER_ID) {
          const fallbackRes = await (opts.fetch ?? fetch)(
            `${def.defaultBaseURL}/models`,
            {
              method: 'GET',
              headers: {Accept: 'application/json'},
              signal: AbortSignal.timeout(timeoutMs),
            },
          );

          if (fallbackRes.ok) {
            const payload = (await fallbackRes.json().catch(() => null)) as {
              data?: Array<{id?: unknown}>;
            } | null;

            const ids = (payload?.data ?? [])
              .map(m => (typeof m?.id === 'string' ? m.id.trim() : ''))
              .filter(id => Boolean(id) && isBifrostChatModel(id));

            return {
              providerId: def.id,
              name: def.name,
              baseURL: def.defaultBaseURL,
              running: true,
              modelCount: ids.length,
              models: ids.map(id => ({
                id,
                name: friendlyLocalName(id),
                contextWindow: DEFAULT_LOCAL_CONTEXT,
                reasoning: null,
                releaseDate: '',
                capabilities: {vision: false, streaming: true},
              })),
            };
          }
        }
      } catch {
        // Server not running or rejected probe.
      }

      return {
        providerId: def.id,
        name: def.name,
        baseURL: def.defaultBaseURL,
        running: false,
        modelCount: 0,
        models: [],
      };
    }),
  );
}
