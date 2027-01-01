import {mkdir, readFile, stat, utimes, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

import type {
  AdapterId,
  ModelCapabilities,
  ModelPrice,
} from '@n8n-werk/protocol';

import snapshot from './catalog-snapshot.json' with {type: 'json'};
import {isLocalBaseURL, LOCAL_PROVIDERS} from './local-providers.ts';

export type {AdapterId};

export const OPENCODE_GO_PROVIDER_ID = 'opencode-go';

/** Maps a models.dev `npm` package to the adapter that speaks to it. */
const ADAPTER_BY_NPM: Record<string, AdapterId> = {
  '@ai-sdk/anthropic': 'anthropic',
  '@ai-sdk/openai': 'openai',
  '@ai-sdk/google': 'google',
  '@ai-sdk/google-vertex': 'google-vertex',
  '@ai-sdk/openai-compatible': 'openai-compatible',
  '@ai-sdk/deepseek': 'openai-compatible',
  // OpenRouter's own SDK wraps an OpenAI-compatible API (models.dev lists its endpoint).
  '@openrouter/ai-sdk-provider': 'openai-compatible',
};

/** Listed first, in this order; the rest follow alphabetically. */
const PINNED_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'google-vertex',
  'openrouter',
  'bifrost',
  'ollama',
  'lmstudio',
];

const pinRank = (id: string) => {
  const i = PINNED_PROVIDERS.indexOf(id);

  return i === -1 ? PINNED_PROVIDERS.length : i;
};

/**
 * How a model exposes reasoning. Every style is reduced to an ordered list of named levels,
 * so the UI and the stored config never need to know how the provider wants it expressed.
 */
export interface ReasoningControl {
  /** `effort`: a provider effort level. `budget`: thinking token budget. `toggle`: on/off only. */
  via: 'effort' | 'budget' | 'toggle';
  /** Lowest to highest. */
  levels: string[];
  /** For `budget`: tokens for each level, same order as `levels`. */
  budgets?: number[];
}

/** An alternate execution mode from models.dev (e.g. `fast` or `priority`), with its own pricing and wire payload. */
export interface ModelMode {
  /** USD per million tokens when this mode is active. */
  cost?: ModelPrice;
  /** Extra top-level request body fields (e.g. `{service_tier: 'priority'}` or `{speed: 'fast'}`). */
  body?: Record<string, unknown>;
  /** Extra HTTP headers (e.g. `{'anthropic-beta': 'fast-mode-2026-02-01'}`). */
  headers?: Record<string, string>;
}

export interface CatalogModel {
  id: string;
  name: string;
  providerId: string;
  contextWindow: number;
  /** Maximum output tokens, 0 when unknown. */
  maxOutput: number;
  /** Null when the model has no reasoning control Boxy can drive. */
  reasoning: ReasoningControl | null;
  /** USD per million tokens. Cache prices are absent when the catalog doesn't list them. */
  cost?: ModelPrice;
  /** Fast / priority mode from models.dev `experimental.modes`, when the model advertises one. */
  fastMode?: ModelMode;
  releaseDate: string;
  /** What the model reads besides text, e.g. "image" or "pdf". Empty when unknown. */
  input: string[];
  /** models.dev id of the lab that made the model (e.g. "anthropic"), when known; may differ from `providerId`. */
  lab?: string;
  /** Detected or configured model capabilities (tool calling, vision, structured output, streaming). */
  capabilities?: ModelCapabilities;
  /** Original CLI model selector (e.g. `claude-opus-6-0[1m]`) when it differs from canonical `id`. */
  cliModelId?: string;
}

interface CatalogProvider {
  id: string;
  name: string;
  adapter: AdapterId;
  /** Environment variables that can hold the API key; the first is the canonical one. */
  env: string[];
  /** Base URL for OpenAI-compatible providers. */
  baseURL?: string;
  docUrl?: string;
  models: CatalogModel[];
}

export type Catalog = Record<string, CatalogProvider>;

const NO_REASONING_LEVELS = new Set(['none', 'minimal', 'off']);
const BUDGET_STEPS = [1, 4, 16] as const;

interface RawOption {
  type?: string;
  values?: string[];
  min?: number;
  max?: number;
}

/** Reduces models.dev `reasoning_options` to one control: effort levels beat budgets beat a toggle. */
export function reasoningControl(
  reasoning: boolean | undefined,
  options: RawOption[] | undefined,
  maxOutput = 0,
): ReasoningControl | null {
  if (!reasoning) return null;
  if (!Array.isArray(options)) options = undefined;
  const effort = options?.find(
    o => o?.type === 'effort' && strings(o.values).length > 0,
  );

  if (effort)
    return {via: 'effort', levels: [...new Set(strings(effort.values))]};
  const budget = options?.find(o => o?.type === 'budget_tokens');

  if (budget) {
    const min = Math.max(1024, num(budget.min));
    const outputCap = maxOutput > 0 ? maxOutput - 1 : Infinity;
    const budgetMax = num(budget.max) > 0 ? num(budget.max) : Infinity;
    const cap = Math.max(min, Math.min(outputCap, budgetMax));

    return {
      via: 'budget',
      levels: ['low', 'medium', 'high'],
      budgets: BUDGET_STEPS.map(m => Math.min(cap, min * m)),
    };
  }

  if (options?.some(o => o?.type === 'toggle'))
    return {via: 'toggle', levels: ['off', 'on']};

  return null;
}

/** Effort levels a newly added model prefers, best first. */
const PREFERRED_EFFORTS = ['medium', 'high', 'low'];

/**
 * The effort a newly added model starts with: medium, else high, else low, else the lowest level that still reasons.
 * "none" and "minimal" turn reasoning off or close to it, so they are skipped unless nothing else exists.
 * A toggle starts off, since the only other choice is full reasoning.
 */
export function defaultEffort(
  reasoning: ReasoningControl | null,
): string | null {
  if (!reasoning) return null;
  if (reasoning.via === 'toggle') return 'off';

  return (
    PREFERRED_EFFORTS.find(l => reasoning.levels.includes(l)) ??
    reasoning.levels.find(l => !NO_REASONING_LEVELS.has(l)) ??
    reasoning.levels[0] ??
    null
  );
}

/** Keeps `effort` if the model supports it, otherwise falls back to the default. */
export function validEffort(
  reasoning: ReasoningControl | null,
  effort: string | null | undefined,
): string | null {
  if (!reasoning) return null;

  return effort && reasoning.levels.includes(effort)
    ? effort
    : defaultEffort(reasoning);
}

interface RawMode {
  cost?: RawModel['cost'];
  provider?: {
    body?: Record<string, unknown>;
    headers?: Record<string, unknown>;
  };
}

interface RawModel {
  id?: string;
  name?: string;
  family?: string;
  reasoning?: boolean;
  reasoning_options?: RawOption[];
  tool_call?: boolean;
  status?: string;
  release_date?: string;
  modalities?: {input?: string[]; output?: string[]};
  limit?: {context?: number; output?: number};
  cost?: RawRates & {
    context_over_200k?: RawRates;
    tiers?: (RawRates & {tier?: {type?: string; size?: number}})[];
  };
  experimental?: {
    modes?: Record<string, RawMode>;
  };
}

interface RawRates {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
}

const rate = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

/** The rates models.dev lists in one block, leaving out those it doesn't. */
function rates(raw: RawRates | undefined) {
  const out: Partial<
    Record<
      'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'reasoning',
      number
    >
  > = {};

  if (!raw || typeof raw !== 'object') return out;
  const pairs = [
    ['input', raw.input],
    ['output', raw.output],
    ['cacheRead', raw.cache_read],
    ['cacheWrite', raw.cache_write],
    ['reasoning', raw.reasoning],
  ] as const;

  for (const [key, value] of pairs) {
    const r = rate(value);
    if (r !== undefined) out[key] = r;
  }

  return out;
}

/**
 * A model's prices from models.dev's `cost`: the base rates, and the long-context tiers. `tiers` lists them by context
 * size; older entries only have `context_over_200k`. Undefined without both an input and an output price.
 */
export function parsePrice(raw: RawModel['cost']): ModelPrice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const base = rates(raw);
  if (base.input === undefined || base.output === undefined) return undefined;
  const tiers: NonNullable<ModelPrice['tiers']> = [];

  if (Array.isArray(raw.tiers))
    for (const t of raw.tiers) {
      const size = rate(t?.tier?.size);
      const r = rates(t);
      if (t?.tier?.type === 'context' && size && Object.keys(r).length > 0)
        tiers.push({above: size, ...r});
    }

  const over200k = rates(raw.context_over_200k);
  if (tiers.length === 0 && Object.keys(over200k).length > 0)
    tiers.push({above: 200_000, ...over200k});
  tiers.sort((a, b) => a.above - b.above);

  return {
    ...base,
    input: base.input,
    output: base.output,
    ...(tiers.length > 0 ? {tiers} : {}),
  };
}

function parseMode(raw: RawMode | undefined): ModelMode | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cost = parsePrice(raw.cost);
  const rawBody = raw.provider?.body;
  const body =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? {...rawBody}
      : undefined;

  const rawHeaders = raw.provider?.headers;
  let headers: Record<string, string> | undefined;

  if (
    rawHeaders &&
    typeof rawHeaders === 'object' &&
    !Array.isArray(rawHeaders)
  ) {
    const entries = Object.entries(rawHeaders).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    );

    if (entries.length > 0) headers = Object.fromEntries(entries);
  }

  if (!body && !headers) return undefined;

  return {
    ...(cost ? {cost} : {}),
    ...(body ? {body} : {}),
    ...(headers ? {headers} : {}),
  };
}

interface RawProvider {
  id?: string;
  name?: string;
  npm?: string;
  api?: string;
  env?: string[];
  doc?: string;
  models?: Record<string, RawModel>;
}

/**
 * Why a base URL can't carry an API key, or null if it can. Keys only travel over HTTPS,
 * except to local/private network hosts, where local model servers usually speak plain HTTP.
 */
export function baseURLProblem(url: string): string | null {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return "The base URL isn't a valid URL.";
  }

  if (parsed.username || parsed.password)
    return 'Put the key in the API key field, not in the URL.';
  if (parsed.protocol === 'https:') return null;
  if (parsed.protocol === 'http:' && isLocalBaseURL(url)) return null;

  return 'The base URL must use https:// (plain http:// is only allowed for localhost or local network hosts).';
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : undefined;

const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * models.dev providers that are labs serving their own models, most specific first. models.dev has no
 * "made by" field, so a model's lab is the first of these that lists a model of the same `family`.
 * The order settles families that several list: labs that also host others' models come last.
 */
const LABS = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'moonshotai',
  'zhipuai',
  'minimax',
  'xiaomi',
  'meta',
  'cohere',
  'mistral',
  'alibaba',
  'nvidia',
] as const;

/** Model family → the lab that makes it, from the labs' own model lists. */
function labsByFamily(raw: Record<string, RawProvider>): Map<string, string> {
  const byFamily = new Map<string, string>();

  for (const lab of LABS) {
    const models = raw[lab]?.models;
    if (!models || typeof models !== 'object') continue;

    for (const m of Object.values(models)) {
      const family = str(m?.family);
      if (family && !byFamily.has(family)) byFamily.set(family, lab);
    }
  }

  return byFamily;
}

const isLab = (id: string) => (LABS as readonly string[]).includes(id);

/** Dated snapshots like `claude-haiku-4-5-20251001` duplicate their alias; hide them when the alias exists. */
const DATED_SUFFIX = /-\d{8}$|-\d{4}-\d{2}-\d{2}$/;

/**
 * Normalizes a models.dev `api.json` payload. Providers Boxy has no adapter for are dropped,
 * as are models that can't call tools or produce text, and deprecated ones.
 */
export function parseCatalog(raw: unknown): Catalog {
  const catalog: Catalog = {};
  if (!raw || typeof raw !== 'object') return catalog;
  const labs = labsByFamily(raw as Record<string, RawProvider>);

  for (const [key, value] of Object.entries(
    raw as Record<string, RawProvider>,
  )) {
    // This is downloaded data: check every field's type, and never trust an endpoint that could leak keys.
    const npm = str(value?.npm);
    const adapter =
      npm && Object.hasOwn(ADAPTER_BY_NPM, npm)
        ? ADAPTER_BY_NPM[npm]
        : undefined;

    if (!adapter || !value.models || typeof value.models !== 'object') continue;
    const api = str(value.api);
    if (api && baseURLProblem(api)) continue;
    if (adapter === 'openai-compatible' && !api) continue;

    const ids = new Set(Object.keys(value.models));
    const models: CatalogModel[] = [];

    for (const [id, m] of Object.entries(value.models)) {
      if (
        !m ||
        typeof m !== 'object' ||
        m.tool_call !== true ||
        m.status === 'deprecated'
      )
        continue;
      const outputs = m.modalities?.output;
      if (Array.isArray(outputs) && !outputs.includes('text')) continue;
      const contextWindow = num(m.limit?.context);
      if (!contextWindow) continue;
      if (DATED_SUFFIX.test(id) && ids.has(id.replace(DATED_SUFFIX, '')))
        continue;
      const maxOutput = num(m.limit?.output);
      const family = str(m.family);
      const lab =
        (family && labs.get(family)) || (isLab(key) ? key : undefined);

      const cost = parsePrice(m.cost);
      const fastMode = parseMode(
        m.experimental?.modes?.fast ?? m.experimental?.modes?.priority,
      );

      models.push({
        id,
        name: str(m.name) ?? id,
        providerId: key,
        contextWindow,
        maxOutput,
        reasoning: reasoningControl(
          m.reasoning === true,
          m.reasoning_options,
          maxOutput,
        ),
        cost,
        ...(fastMode ? {fastMode} : {}),
        releaseDate: str(m.release_date) ?? '',
        input: strings(m.modalities?.input).filter(i => i !== 'text'),
        ...(lab ? {lab} : {}),
      });
    }

    models.sort(
      (a, b) =>
        b.releaseDate.localeCompare(a.releaseDate) ||
        a.name.localeCompare(b.name),
    );

    catalog[key] = {
      id: key,
      name: str(value.name) ?? key,
      adapter,
      env: strings(value.env),
      baseURL: api,
      docUrl: str(value.doc),
      models,
    };
  }

  return catalog;
}

/** The catalog bundled with the app: the providers shown in the UI by default, always available offline. */
export function snapshotCatalog(): Catalog {
  return parseCatalog(snapshot);
}

const CATALOG_URL = 'https://models.dev/api.json';
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface LoadCatalogOptions {
  /** Where to cache the downloaded catalog. Without it, nothing is cached. */
  cacheFile?: string;
  fetch?: typeof fetch;
  /** Skip the network and use the cache or snapshot only. */
  offline?: boolean;
  /** Ignore a fresh cache and fetch from models.dev now. */
  force?: boolean;
  timeoutMs?: number;
}

/**
 * The catalog, freshest source first: a cache younger than 6 hours, then models.dev,
 * then a stale cache, then the bundled snapshot. Never throws.
 */
/** The key a cache file holds an already parsed catalog under, rather than models.dev's raw file. */
const TRIMMED = 'rokura:parsed';

/** Bump when parseCatalog changes what it keeps, so caches parsed the old way are refreshed. */
const PARSE_VERSION = 5;

export async function loadCatalog(
  opts: LoadCatalogOptions = {},
): Promise<Catalog> {
  const {cacheFile, offline = false, force = false, timeoutMs = 8000} = opts;
  const doFetch = opts.fetch ?? fetch;

  let cached: Catalog | undefined;
  let fresh = false;

  if (cacheFile) {
    try {
      const [text, info] = await Promise.all([
        readFile(cacheFile, 'utf8'),
        stat(cacheFile),
      ]);

      const data = JSON.parse(text) as {
        [TRIMMED]?: Catalog;
        version?: number;
      };

      cached = data[TRIMMED] ?? parseCatalog(data);
      const stale = !!data[TRIMMED] && data.version !== PARSE_VERSION;

      // A raw file from an older version is trimmed once, so later launches read the small one.
      if (!data[TRIMMED] && Object.keys(cached).length > 0) {
        // Its time is kept, so it's still refreshed when it would have been.
        await writeFile(
          cacheFile,
          JSON.stringify({[TRIMMED]: cached, version: PARSE_VERSION}),
        )
          .then(() => utimes(cacheFile, info.atime, info.mtime))
          .catch(() => {});
      }

      fresh = !stale && Date.now() - info.mtimeMs < MAX_AGE_MS;
    } catch {}
  }

  if (
    cached &&
    ((fresh && !force) || offline) &&
    Object.keys(cached).length > 0
  )
    return cached;

  if (!offline) {
    try {
      const res = await doFetch(CATALOG_URL, {
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) throw new Error(`models.dev responded ${res.status}`);
      const raw: unknown = await res.json();
      const parsed = parseCatalog(raw);

      if (Object.keys(parsed).length > 0) {
        if (cacheFile) {
          await mkdir(dirname(cacheFile), {recursive: true});
          // Only what was parsed out is kept: a fraction of models.dev's file, which is quicker to read at launch.
          await writeFile(
            cacheFile,
            JSON.stringify({[TRIMMED]: parsed, version: PARSE_VERSION}),
          );
        }

        return parsed;
      }
    } catch {}
  }

  return cached && Object.keys(cached).length > 0 ? cached : snapshotCatalog();
}

/** The providers Boxy can connect to, without their model lists. */
export interface ProviderInfo {
  id: string;
  name: string;
  adapter: AdapterId;
  env: string[];
  baseURL?: string;
}

export function listProviders(catalog: Catalog): ProviderInfo[] {
  const providers: ProviderInfo[] = Object.values(catalog).map(
    ({id, name, adapter, env, baseURL}) => ({
      id,
      name,
      adapter,
      env,
      baseURL,
    }),
  );

  // Built-in gateway provider: discovers models live from the user's Bifrost deployment.
  if (!catalog.bifrost) {
    providers.push({
      id: 'bifrost',
      name: 'Bifrost',
      adapter: 'openai-compatible',
      env: ['BIFROST_API_KEY'],
    });
  }

  // Built-in local inference providers (Ollama, LM Studio).
  for (const local of LOCAL_PROVIDERS) {
    if (!catalog[local.id]) {
      providers.push({
        id: local.id,
        name: local.name,
        adapter: local.adapter,
        env: [],
        baseURL: local.defaultBaseURL,
      });
    }
  }

  return providers.sort(
    (a, b) => pinRank(a.id) - pinRank(b.id) || a.name.localeCompare(b.name),
  );
}
