import type {ReactNode} from 'react';

import {type BotPeer, BotPeersContext} from '@/features/transcript';

import type {BotOwner, BotWork} from './bot-owner';
import {BotOwnersContext, BotWorkContext} from './bot-owner-context';

/** What the whole shell knows of the user's bots: who they are, which threads they run, and what each has going. */
export function BotsProvider({
  peers,
  owners,
  work,
  children,
}: {
  peers: readonly BotPeer[];
  owners: readonly BotOwner[];
  work: ReadonlyMap<string, BotWork>;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <BotPeersContext.Provider value={peers}>
      <BotOwnersContext.Provider value={owners}>
        <BotWorkContext.Provider value={work}>
          {children}
        </BotWorkContext.Provider>
      </BotOwnersContext.Provider>
    </BotPeersContext.Provider>
  );
}
