import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

export type BoardCardDisplayState =
  | 'done'
  | 'needs-approval'
  | 'sent-back'
  | 'bot-failed'
  | 'waiting-gate'
  | 'waiting-bot'
  | 'working'
  | 'idle';

/**
 * Resolves the primary visual status of a board card.
 * Pending chat approvals (`card.status === 'waiting'`) take precedence even on completed cards
 * so an unresolved approval is never hidden behind `Done`.
 */
export function resolveBoardCardDisplayState(
  card: ThreadSummary,
): BoardCardDisplayState {
  const b = card.board;
  if (!b) return 'idle';
  if (card.status === 'waiting') return 'needs-approval';
  if (b.status === 'done') return 'done';
  if (b.status === 'sent-back') return 'sent-back';

  if (
    b.botReview?.phase === 'failed' ||
    (b.botReview?.failedBotIds?.length ?? 0) > 0
  ) {
    return 'bot-failed';
  }

  if (b.status === 'waiting') return 'waiting-gate';

  if (
    b.botReview?.phase === 'waiting' &&
    b.botReview.pendingBotIds.length > 0
  ) {
    return 'waiting-bot';
  }

  if (card.status === 'running') return 'working';

  return 'idle';
}

export function boardCardNeedsAttention(card: ThreadSummary): boolean {
  if (!card.board || card.archivedAt || card.reviewOf || card.privateTo) {
    return false;
  }

  const state = resolveBoardCardDisplayState(card);

  return (
    state === 'needs-approval' ||
    state === 'waiting-gate' ||
    state === 'sent-back' ||
    state === 'bot-failed'
  );
}

/** Counts board cards that need user attention, shared by the sidebar and board header. */
export function countBoardAttention(threads: readonly ThreadSummary[]): number {
  let count = 0;

  for (const t of threads) {
    if (boardCardNeedsAttention(t)) count++;
  }

  return count;
}
