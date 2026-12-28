import type {ModelMessage, SystemModelMessage, ToolSet} from 'ai';

import type {ImageLimits} from '../../attachments.ts';
import type {MemoryModel} from '../../memory/types.ts';
import type {ModelConfig, ProviderOptions} from '../model-config.ts';

/** Which models a harness layer applies to. Every field given must match; an empty rule matches every model. */
export interface ModelHarnessMatch {
  adapter?: ModelConfig['adapter'];
  providerId?: string;
  /** Tested against the model id sent to the provider, e.g. /^claude-/. */
  model?: RegExp | ((id: string) => boolean);
}

/** What a per-call hook knows about the call it shapes. */
export interface CallInfo {
  sessionId: string;
  /** Groups calls that share a prompt prefix, for providers that route on it. */
  cacheKey: string;
  /** Groups sessions that start from the same workspace text, for providers that keep a separate cache per key. */
  workspaceKey?: string;
  /** The request stands alone, as in `ModelUse.oneShot`. */
  oneShot?: boolean;
  /** The step within the turn, from 0. */
  step: number;
  /** The model's context window in tokens, when known. */
  contextWindow?: number;
  /** Time since this session's previous model call, in ms; absent before its first. */
  idleMs?: number;
}

/** When observational memory writes observations and continues from them; see session/memory/index.ts. */
export interface MemoryPolicy {
  /**
   * Share of the context window the messages since the last observation must take before a finished turn observes
   * again, so short exchanges are written up together rather than one at a time.
   */
  observeNewShare: number;
  /** Share of the context window at which a running turn starts observing in the background, to swap in when ready. */
  observeMidTurnAtShare: number;
  /** Share of the context window at which a running turn waits for those observations rather than go on. */
  waitAtShare: number;
  /**
   * Share of the context window the conversation must take before finished turns are observed, and before an expired
   * cache makes a turn continue from those observations: below it, the whole conversation costs little to send again,
   * and observations would go unused.
   */
  observeAtShare: number;
  /**
   * Share of the context window the observation log may take before the Reflector rewrites it shorter. Kept well
   * below `observeMidTurnAtShare`: the log is sent with every request, so what it takes is what a long turn doesn't
   * get back when it continues from observations.
   */
  reflectAtShare: number;
  /** Share of the context window the Reflector aims for, below `reflectAtShare` so it doesn't run at every observation. */
  reflectToShare: number;
  /** Share of the context window the working set (the plan's checklist, the commands that work) may take. */
  workingSetShare: number;
  /** How long after the last model call the prompt cache is taken to have expired. */
  cacheTtlMs: number;
  /** How long after a failed observation it's tried again, between turns. */
  retryMs: number;
}

/** What a memory policy hook knows about the model. */
interface MemoryInfo {
  /** The model's context window in tokens, when known. */
  contextWindow?: number;
}

/** How a resolved model is going to be called. */
export interface ModelUse {
  /**
   * Each request stands alone, like the memory's: none of its prompt is sent again, so asking the provider to cache it
   * would only add to what it costs.
   */
  oneShot?: boolean;
  /** Calls go straight to the provider's own API, not through a gateway or a subscription's relay. */
  direct?: boolean;
}

/** The tools as the model sees them. `names` maps a name the model sees back to Boxy's own, for renamed tools. */
interface ModelTools {
  tools: ToolSet;
  names: Record<string, string>;
}

/**
 * One layer of how Boxy talks to a model: everything that differs by provider, family or model lives here, so the
 * session never checks which model it runs on. Each hook is optional and gets the previous layer's result.
 */
export interface ModelHarnessLayer {
  name: string;
  match: ModelHarnessMatch;
  /** Request options fixed for the model's config, e.g. reasoning effort. Computed once when the model resolves. */
  providerOptions?: (
    config: ModelConfig,
    prev: ProviderOptions,
    use: ModelUse,
  ) => ProviderOptions;
  /** The system prompt. */
  system?: (prompt: string, call: CallInfo) => string;
  /** The system prompt as the message it's sent in, e.g. to give it a cache point of its own. */
  systemMessage?: (
    message: SystemModelMessage,
    call: CallInfo,
  ) => SystemModelMessage;
  /** The tool definitions; rename by changing keys and recording the new name in `names`. */
  tools?: (tools: ModelTools, call: CallInfo) => ModelTools;
  /** The conversation sent on this call, e.g. to compact or to mark cache points. Must not mutate the history. */
  messages?: (messages: ModelMessage[], call: CallInfo) => ModelMessage[];
  /** Per-call request options, e.g. a cache key. */
  request?: (options: ProviderOptions, call: CallInfo) => ProviderOptions;
  /** When observational memory runs for this model, e.g. a provider whose prompt cache lasts longer. */
  memory?: (policy: MemoryPolicy, info: MemoryInfo) => MemoryPolicy;
  /** What one request may carry, given the user's setting and the defaults, e.g. lowered to a provider's own limits. */
  imageLimits?: (limits: ImageLimits) => ImageLimits;
}

/** The layers that apply to one model, folded into one set of hooks. */
export interface ModelHarness {
  /** Output and thinking budgets when this model compacts its own context. */
  compactionLimits?: Pick<MemoryModel, 'maxOutput' | 'thinkingTokens'>;
  /** The layers applied, outermost first, e.g. ["base", "anthropic"]. */
  layers: string[];
  providerOptions(config: ModelConfig, use?: ModelUse): ProviderOptions;
  system(prompt: string, call: CallInfo): string;
  systemMessage(
    message: SystemModelMessage,
    call: CallInfo,
  ): SystemModelMessage;
  tools(tools: ToolSet, call: CallInfo): ModelTools;
  messages(messages: ModelMessage[], call: CallInfo): ModelMessage[];
  request(options: ProviderOptions, call: CallInfo): ProviderOptions;
  memory(policy: MemoryPolicy, info: MemoryInfo): MemoryPolicy;
  imageLimits(limits: ImageLimits): ImageLimits;
}

export function matches(
  rule: ModelHarnessMatch,
  config: Pick<ModelConfig, 'adapter' | 'providerId' | 'modelId'>,
): boolean {
  if (rule.adapter && rule.adapter !== config.adapter) return false;
  if (rule.providerId && rule.providerId !== config.providerId) return false;
  if (typeof rule.model === 'function') return rule.model(config.modelId);
  if (rule.model && !rule.model.test(config.modelId)) return false;

  return true;
}

/** Folds layers into a harness, each hook running on the previous layer's output in order. */
export function composeModelHarness(
  layers: readonly ModelHarnessLayer[],
): ModelHarness {
  const pipe =
    <T>(key: 'system' | 'systemMessage' | 'tools' | 'messages' | 'request') =>
    (value: T, call: CallInfo): T =>
      layers.reduce((v, l) => {
        const hook = l[key] as ((v: T, c: CallInfo) => T) | undefined;

        return hook ? hook(v, call) : v;
      }, value);

  const tools = pipe<ModelTools>('tools');

  return {
    layers: layers.map(l => l.name),
    providerOptions: (config, use = {}) =>
      layers.reduce(
        (v, l) => (l.providerOptions ? l.providerOptions(config, v, use) : v),
        {} as ProviderOptions,
      ),
    system: pipe('system'),
    systemMessage: pipe('systemMessage'),
    tools: (set, call) => tools({tools: set, names: {}}, call),
    messages: pipe('messages'),
    request: pipe('request'),
    memory: (policy, info) =>
      layers.reduce((v, l) => (l.memory ? l.memory(v, info) : v), policy),
    imageLimits: limits =>
      layers.reduce((v, l) => (l.imageLimits ? l.imageLimits(v) : v), limits),
  };
}
