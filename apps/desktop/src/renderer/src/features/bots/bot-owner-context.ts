import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {createContext, useContext, useMemo} from 'react';

import {type BotOwner, type BotWork, ownerOf} from './bot-owner';

const NO_BOTS: readonly BotOwner[] = [];

/** The user's bots, so a thread shows the one that runs it wherever it's listed. */
export const BotOwnersContext = createContext<readonly BotOwner[]>(NO_BOTS);

/** What each bot has going, by bot id, for the lists of bots. */
export const BotWorkContext = createContext<ReadonlyMap<string, BotWork>>(
  new Map(),
);

/** The bot that runs a thread; undefined for the user's own. */
export function useThreadOwner(
  thread: Pick<ThreadSummary, 'startedBy' | 'privateTo'>,
): BotOwner | undefined {
  return ownerOf(useContext(BotOwnersContext), thread);
}

/**
 * What threads show of the bots, kept from one render to the next while none of it changes: the host sends the bots
 * again with every word of what they're doing, and each thread row reads this.
 */
export function useBotOwners(
  bots: readonly BotOwner[] | undefined,
): readonly BotOwner[] {
  const key = JSON.stringify(
    (bots ?? NO_BOTS).map(({id, name, threadId, face, shape}) => ({
      id,
      name,
      threadId,
      face,
      shape,
    })),
  );

  return useMemo(() => JSON.parse(key) as BotOwner[], [key]);
}
