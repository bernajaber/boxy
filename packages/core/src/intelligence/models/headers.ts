import {randomUUID} from 'node:crypto';

import {BIFROST_PROVIDER_ID} from './bifrost.ts';
import {OPENCODE_GO_PROVIDER_ID} from './catalog.ts';
import type {UsageTags} from './usage/meter.ts';

/** Context passed to provider header builders when resolving a model. */
export interface ProviderHeaderContext {
  apiKey?: string;
  /** Stable per conversation when a thread, bot, or agent ID is known; generated per resolve otherwise. */
  sessionId: string;
}

export type ProviderHeaderBuilder = (
  ctx: ProviderHeaderContext,
) => Record<string, string>;

const WERK_USER_AGENT = 'n8n-werk/1.0';

export function sessionIdForTags(tags: UsageTags = {}): string {
  if (tags.threadId) return tags.threadId;
  if (tags.botId) return `bot-${tags.botId}`;
  if (tags.agentId) return `agent-${tags.agentId}`;

  return randomUUID();
}

/** Custom HTTP headers keyed by provider ID. */
export const PROVIDER_HEADERS: Record<string, ProviderHeaderBuilder> = {
  [BIFROST_PROVIDER_ID]: (ctx): Record<string, string> =>
    ctx.apiKey ? {'x-bf-vk': ctx.apiKey} : {},
  [OPENCODE_GO_PROVIDER_ID]: ctx => ({
    'x-opencode-session': ctx.sessionId,
    'user-agent': WERK_USER_AGENT,
  }),
};

/** Builds provider-specific headers for a resolved model. */
export function providerHeadersFor(
  providerId: string,
  opts: {apiKey?: string; tags?: UsageTags} = {},
): Record<string, string> {
  const build = PROVIDER_HEADERS[providerId];
  if (!build) return {};

  return build({
    apiKey: opts.apiKey,
    sessionId: sessionIdForTags(opts.tags),
  });
}

export {mergeHeaders, validateCustomHeaders} from './custom-headers.ts';
