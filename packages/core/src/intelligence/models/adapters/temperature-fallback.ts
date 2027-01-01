import {APICallError, type LanguageModelV4Middleware} from '@ai-sdk/provider';

const MAX_CACHE_ENTRIES = 512;

/** Models/endpoints observed to reject explicit `temperature` parameters in this process. */
const unsupportedTemperatureModels = new Set<string>();

/** Clears the in-process unsupported-temperature cache (intended for tests). */
export function clearUnsupportedTemperatureCache(): void {
  unsupportedTemperatureModels.clear();
}

function rememberUnsupportedTemperature(cacheKey: string): void {
  if (unsupportedTemperatureModels.size >= MAX_CACHE_ENTRIES) {
    const oldest = unsupportedTemperatureModels.values().next().value;
    if (oldest !== undefined) unsupportedTemperatureModels.delete(oldest);
  }

  unsupportedTemperatureModels.add(cacheKey);
}

const TEMPERATURE_AFTER_RE =
  /\btemperature\b(?:[^.\n{};]|\.(?=\d)){0,80}(?:unsupported|not supported|does not support|doesn't support|not allowed|cannot be set|may only be set|must be|only the default|only supports|not accepted|is not valid|invalid value|forbidden|unexpected|unknown)/i;

const TEMPERATURE_BEFORE_RE =
  /(?:unsupported(?:\s+(?:parameter|param|field|value))?|not supported|does not support|doesn't support|unknown parameter|invalid parameter|invalid value for|extra_forbidden|drop_params|UnsupportedParamsError|cannot set|disallowed)(?:[^.\n;]|\.(?=\d)){0,80}\btemperature\b/i;

const TEMPERATURE_STRUCTURED_RE =
  /"param"\s*:\s*"temperature"|"loc"\s*:\s*\[[^\]]*"temperature"[^\]]*\]/i;

function extractErrorDetails(err: unknown): {
  statusCode?: number;
  text: string;
} {
  const parts: string[] = [];
  let statusCode: number | undefined;

  const inspect = (value: unknown, depth: number) => {
    if (!value || depth > 3) return;

    if (APICallError.isInstance(value)) {
      if (statusCode === undefined && value.statusCode !== undefined) {
        statusCode = value.statusCode;
      }

      if (value.message) parts.push(value.message);
      if (value.responseBody) parts.push(value.responseBody);

      if (value.data !== undefined) {
        try {
          parts.push(
            typeof value.data === 'string'
              ? value.data
              : JSON.stringify(value.data),
          );
        } catch {}
      }

      inspect(value.cause, depth + 1);

      return;
    }

    if (value instanceof Error) {
      if (value.message) parts.push(value.message);
      const rec = value as unknown as Record<string, unknown>;

      if (statusCode === undefined && typeof rec.statusCode === 'number') {
        statusCode = rec.statusCode;
      }

      if (typeof rec.responseBody === 'string') {
        parts.push(rec.responseBody);
      }

      inspect(value.cause, depth + 1);

      return;
    }

    if (typeof value === 'string') {
      parts.push(value);
    }
  };

  inspect(err, 0);

  return {statusCode, text: parts.join('\n')};
}

/**
 * Whether a provider or gateway error indicates that the explicit `temperature` parameter
 * is rejected for this model (e.g. LiteLLM `UnsupportedParamsError`, OpenAI reasoning models,
 * Anthropic extended thinking, or proxies that forbid non-default temperature).
 */
export function isUnsupportedTemperatureError(err: unknown): boolean {
  const {statusCode, text} = extractErrorDetails(err);

  if (statusCode !== undefined && statusCode !== 400 && statusCode !== 422) {
    return false;
  }

  return (
    TEMPERATURE_AFTER_RE.test(text) ||
    TEMPERATURE_BEFORE_RE.test(text) ||
    TEMPERATURE_STRUCTURED_RE.test(text)
  );
}

/**
 * Transparently retries a model call once without `temperature` when a provider or proxy
 * rejects explicit temperature values, and remembers that model/endpoint for subsequent calls.
 */
export function temperatureFallbackMiddleware(
  cacheKey: string,
): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',

    transformParams: async ({params}) => {
      if (
        params.temperature !== undefined &&
        unsupportedTemperatureModels.has(cacheKey)
      ) {
        const {temperature: _omit, ...rest} = params;

        return rest;
      }

      return params;
    },

    wrapGenerate: async ({doGenerate, params, model}) => {
      try {
        return await doGenerate();
      } catch (err) {
        if (
          params.temperature === undefined ||
          params.abortSignal?.aborted ||
          !isUnsupportedTemperatureError(err)
        ) {
          throw err;
        }

        const {temperature: _omit, ...rest} = params;
        const result = await model.doGenerate(rest);
        rememberUnsupportedTemperature(cacheKey);

        return result;
      }
    },

    wrapStream: async ({doStream, params, model}) => {
      try {
        return await doStream();
      } catch (err) {
        if (
          params.temperature === undefined ||
          params.abortSignal?.aborted ||
          !isUnsupportedTemperatureError(err)
        ) {
          throw err;
        }

        const {temperature: _omit, ...rest} = params;
        const result = await model.doStream(rest);
        rememberUnsupportedTemperature(cacheKey);

        return result;
      }
    },
  };
}
