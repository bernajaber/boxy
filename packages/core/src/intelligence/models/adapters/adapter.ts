import type {LanguageModel} from 'ai';

import type {ModelSubscription} from '../model-config.ts';

/**
 * How Boxy connects to one family of provider APIs. What to send them (options, caching, tool names) is the
 * model harness's job; see `harness/`.
 */
interface AdapterOptions {
  apiKey?: string;
  baseURL?: string;
  /** Extra HTTP headers sent on every request (e.g. gateway virtual key headers). */
  headers?: Record<string, string>;
  /** Extra top-level JSON body fields to ensure on every request (e.g. service_tier for gateway-prefixed OpenAI IDs). */
  extraBody?: Record<string, unknown>;
  /** Google Cloud project and region for Vertex AI Application Default Credentials. */
  project?: string;
  location?: string;
  /** Subscription transport (e.g. local Claude Code CLI or ChatGPT OAuth). */
  subscription?: ModelSubscription;
  /** Whether the OpenAI-compatible server supports json_schema structured outputs. */
  supportsStructuredOutputs?: boolean;
  providerName: string;
}

export interface Adapter {
  create(modelId: string, opts: AdapterOptions): Exclude<LanguageModel, string>;
}
