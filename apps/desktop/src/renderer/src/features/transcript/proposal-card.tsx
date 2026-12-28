import {
  type AppDomain,
  type AppProposal,
  normalizeAppProposal,
} from '@n8n-werk/protocol';
import {type ComponentType, useContext} from 'react';

import type {ProposalCardProps} from '@/components/proposal-card';
import {BoardProposalCard} from '@/features/board/board-proposal-card';
import {BotProposalCard} from '@/features/bots/bot-proposal-card';
import {McpProposalCard} from '@/features/mcp';
import {MemoryProposalCard} from '@/features/memory/memory-proposal-card';
import {SettingsProposalCard} from '@/features/settings';
import {ThreadProposalCard} from '@/features/threads/thread-proposal-card';
import {ProjectProposalCard} from '@/features/worktrees/project-proposal-card';
import {WorktreeProposalCard} from '@/features/worktrees/worktree-proposal-card';

import type {ApprovalItem, ToolItem} from './group-items';
import {LiveProposals} from './live-proposals';
import type {Answer} from './transcript-reducer';

/** The card for each domain's proposals. */
const CARDS: {
  [D in AppDomain]: ComponentType<
    ProposalCardProps<Extract<AppProposal, {domain: D}>>
  >;
} = {
  mcp: McpProposalCard,
  settings: SettingsProposalCard,
  memory: MemoryProposalCard,
  worktree: WorktreeProposalCard,
  workspace: ProjectProposalCard,
  thread: ThreadProposalCard,
  bot: BotProposalCard,
  board: BoardProposalCard,
};

/** A change to Boxy the agent proposed, drawn by its domain's card; it stays in place, live, once answered. */
export function ProposalCard({
  item,
  call,
  onAnswer,
}: {
  item: ApprovalItem;
  call?: ToolItem;
  onAnswer: Answer;
}) {
  const live = useContext(LiveProposals);
  if (item.action.kind !== 'app') return null;
  const proposal = normalizeAppProposal(item.action.proposal);
  // A thread saved by a newer build can hold a domain this build has no card for; skip it rather than crash.
  const Card = CARDS[proposal.domain] as
    | ComponentType<ProposalCardProps>
    | undefined;

  if (!Card) return null;

  return (
    <Card
      proposal={proposal}
      status={item.status}
      live={live ? live.has(item.id) : true}
      result={call && {status: call.status, summary: call.summary}}
      onAnswer={(approved, revised, note) =>
        onAnswer(
          item.id,
          approved,
          note,
          revised && {kind: 'app', proposal: revised},
        )
      }
    />
  );
}
