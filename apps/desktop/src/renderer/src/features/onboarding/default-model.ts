import type {CatalogModelSummary} from '@n8n-werk/protocol/host-api/types';

/** Providers whose catalog is small and well known, so onboarding picks their model instead of asking. */
export const MAJOR_PROVIDERS = ['anthropic', 'openai', 'google'] as const;

/** Variants nobody wants as their everyday model: too small, too slow and expensive, or not for chat. Whole words: "gemini" has "mini" in it. */
const SIDE_VARIANT =
  /\b(?:mini|nano|pro|codex|audio|realtime|image|tts|search|preview|latest|chat|oss)\b|-\d{8}$/i;

/** The family each major provider recommends for everyday coding: capable, but not the slowest or priciest. */
const PREFERRED: Record<string, RegExp> = {
  anthropic: /sonnet/i,
  openai: /^gpt-[\d.]+(-[a-z]+)?$/i,
  google: /^gemini-4-hydrogen$|^gemini-[\d.]+-flash$/i,
};

const newestFirst = (a: CatalogModelSummary, b: CatalogModelSummary) =>
  b.releaseDate.localeCompare(a.releaseDate);

/** Ordering tier for Bifrost models so direct providers appear ahead of aggregator/OpenRouter lists. */
function bifrostTier(modelId: string): number {
  const id = modelId.toLowerCase();
  if (id.startsWith('anthropic/')) return 0;
  if (id.startsWith('openai/')) return 1;
  if (
    id.startsWith('google/') ||
    id.startsWith('vertex/') ||
    id.startsWith('gemini/')
  )
    return 2;
  if (id.startsWith('openrouter/')) return 4;

  return 3;
}

/** Sorts a provider's models for the onboarding picker. */
export function sortProviderModels(
  providerId: string,
  models: readonly CatalogModelSummary[],
): CatalogModelSummary[] {
  if (providerId === 'bifrost') {
    return [...models].sort(
      (a, b) =>
        bifrostTier(a.id) - bifrostTier(b.id) ||
        newestFirst(a, b) ||
        a.name.localeCompare(b.name),
    );
  }

  return [...models].sort(newestFirst);
}

/**
 * The model a new user of the provider starts on: the newest of its preferred family, else its newest everyday model,
 * else its newest of any kind. Undefined only for a provider with no models.
 */
export function defaultModel(
  providerId: string,
  models: CatalogModelSummary[],
): CatalogModelSummary | undefined {
  if (providerId === 'bifrost') {
    const sorted = sortProviderModels(providerId, models);
    const everyday = sorted.filter(m => !SIDE_VARIANT.test(m.id));
    const direct = everyday.filter(m => bifrostTier(m.id) < 4);

    return (
      direct.find(
        m =>
          m.id.toLowerCase().startsWith('anthropic/') && /sonnet/i.test(m.id),
      ) ??
      direct.find(m => m.id.toLowerCase().startsWith('openai/')) ??
      direct[0] ??
      everyday[0] ??
      sorted[0]
    );
  }

  const sorted = [...models].sort(newestFirst);
  const everyday = sorted.filter(m => !SIDE_VARIANT.test(m.id));
  const preferred = PREFERRED[providerId];

  return (
    (preferred && everyday.find(m => preferred.test(m.id))) ??
    everyday[0] ??
    sorted[0]
  );
}

/** Which provider an API key belongs to, from its prefix, or null when it can't tell. */
export function providerForKey(
  key: string,
): 'anthropic' | 'openai' | 'google' | 'openrouter' | 'bifrost' | null {
  const k = key.trim();
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('sk-bf-')) return 'bifrost';
  if (k.startsWith('AIza')) return 'google';
  if (k.startsWith('sk-')) return 'openai';

  return null;
}

/** Providers that front other keys, such as a LiteLLM proxy's `sk-…` key, so a pasted key never switches away from them. */
const KEEPS_PROVIDER_ON_KEY: readonly string[] = ['local', 'bifrost'];

/** The provider a pasted key should switch to, or null to stay on the current one. */
export function providerToSwitchTo(
  key: string,
  current: string,
): ReturnType<typeof providerForKey> {
  if (KEEPS_PROVIDER_ON_KEY.includes(current)) return null;
  const detected = providerForKey(key);

  return detected === current ? null : detected;
}
