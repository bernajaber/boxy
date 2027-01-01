import type {AppProposal} from '@n8n-werk/protocol';
import {Columns3Icon} from 'lucide-react';
import {useState} from 'react';

import type {ProposalCardProps} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {cn} from '@/lib/utils';

type BoardProposal = Extract<AppProposal, {domain: 'board'}>;

function proposalTitle(
  proposal: BoardProposal,
  tense: 'pending' | 'approved' | 'rejected',
): string {
  if (tense === 'pending') {
    if (proposal.action === 'send') {
      return proposal.createsCard
        ? `Create board card "${proposal.title}"${proposal.stage ? ` (${proposal.stage})` : ''}`
        : `Send "${proposal.title}" to board${proposal.stage ? ` (${proposal.stage})` : ''}`;
    }

    if (proposal.action === 'send_back') {
      return `Send "${proposal.title}" back to ${proposal.stage ?? 'earlier stage'}`;
    }

    if (proposal.action === 'remove') {
      return `Remove "${proposal.title}" from board`;
    }

    return `Move "${proposal.title}" to ${proposal.stage ?? 'next stage'}`;
  }

  if (tense === 'rejected') {
    if (proposal.action === 'send') {
      return proposal.createsCard
        ? `Declined creating board card "${proposal.title}"`
        : `Declined sending "${proposal.title}" to board`;
    }

    if (proposal.action === 'send_back') {
      return `Declined sending "${proposal.title}" back`;
    }

    if (proposal.action === 'remove') {
      return `Kept "${proposal.title}" on board`;
    }

    return `Declined moving "${proposal.title}" to ${proposal.stage ?? 'next stage'}`;
  }

  if (proposal.action === 'send') {
    return proposal.createsCard
      ? `Created board card "${proposal.title}"${proposal.stage ? ` (${proposal.stage})` : ''}`
      : `Sent "${proposal.title}" to board${proposal.stage ? ` (${proposal.stage})` : ''}`;
  }

  if (proposal.action === 'send_back') {
    return `Sent "${proposal.title}" back to ${proposal.stage ?? 'earlier stage'}`;
  }

  if (proposal.action === 'remove') {
    return `Removed "${proposal.title}" from board`;
  }

  return `Moved "${proposal.title}" to ${proposal.stage ?? 'next stage'}`;
}

function destinationDetail(proposal: BoardProposal): string | null {
  const parts: string[] = [];
  const placeLabel =
    proposal.placement === 'cloud'
      ? 'Cloud'
      : proposal.placement === 'local'
        ? 'Local'
        : null;

  if (proposal.workspaceName) {
    parts.push(
      placeLabel
        ? `Workspace: ${proposal.workspaceName} (${placeLabel})`
        : `Workspace: ${proposal.workspaceName}`,
    );
  } else if (placeLabel) {
    parts.push(`Placement: ${placeLabel}`);
  }

  if (proposal.createsWorktree) {
    parts.push(
      proposal.placement === 'cloud'
        ? 'May start Cloud machine and create a git worktree'
        : 'Creates a new git worktree',
    );
  } else if (proposal.createsCard) {
    parts.push('Uses workspace checkout');
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

export function BoardProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<BoardProposal>) {
  const [answering, setAnswering] = useState(false);
  const failed = status === 'approved' && result?.status === 'error';
  const detail = destinationDetail(proposal);

  async function answer(approved: boolean) {
    if (answering) return;
    setAnswering(true);

    try {
      await onAnswer(approved);
    } finally {
      setAnswering(false);
    }
  }

  if (status === 'pending') {
    return (
      <div
        {...CARD_TARGET}
        className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card"
      >
        <div className="flex items-start gap-2 px-4 pt-2.5 pb-1 type-small text-ink">
          <span className="flex h-5 w-[18px] shrink-0 items-center justify-center">
            <Columns3Icon size={14} className="text-muted-ink" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 leading-5 font-medium text-pretty">
              {proposalTitle(proposal, 'pending')}
            </span>
            {detail && (
              <span className="type-caption text-pretty text-muted-ink">
                {detail}
              </span>
            )}
            {proposal.reason && (
              <span className="type-caption text-pretty text-muted-ink">
                {proposal.reason}
              </span>
            )}
          </span>
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={answering}
            {...cardAnswerTarget('reject')}
            onClick={() => void answer(false)}
          >
            Decline
            <VimKeyHint command="card.reject" />
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={answering}
            {...cardAnswerTarget('allow')}
            onClick={() => void answer(true)}
          >
            Approve
            <VimKeyHint command="card.allow" />
          </Button>
        </div>
      </div>
    );
  }

  const heading = proposalTitle(
    proposal,
    status === 'rejected' ? 'rejected' : 'approved',
  );

  return (
    <div
      className={cn(
        'overflow-hidden rounded-[14px] border border-hairline bg-surface-card px-3.5 py-2.5 type-small text-ink',
        status === 'rejected' && 'opacity-65',
      )}
    >
      <div className="flex items-center gap-2">
        <Columns3Icon size={14} className="shrink-0 text-muted-ink" />
        <span className="truncate font-medium">{heading}</span>
      </div>
      {detail && (
        <p className="mt-1 pl-5.5 type-caption text-muted-ink">{detail}</p>
      )}
      {proposal.reason && (
        <p className="mt-1 pl-5.5 type-caption text-muted-ink">
          {proposal.reason}
        </p>
      )}
      {failed && result?.summary && (
        <p className="mt-1 pl-5.5 type-caption text-danger">{result.summary}</p>
      )}
    </div>
  );
}
