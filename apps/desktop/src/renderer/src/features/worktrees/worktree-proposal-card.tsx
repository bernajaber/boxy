import type {AppProposal} from '@n8n-werk/protocol';
import {GitBranchIcon, GitForkIcon} from 'lucide-react';
import {type KeyboardEvent, useEffect, useRef, useState} from 'react';

import {AlertIcon, SpinnerIcon, XIcon} from '@/components/icons';
import {
  Kbd,
  type ProposalCardProps,
  ProposalNote,
} from '@/components/proposal-card';
import {BranchLine, RunCard, RunMark} from '@/features/threads/started-card';
import {focusArrived} from '@/lib/focus';
import {cn} from '@/lib/utils';

type WorktreeProposal = Extract<AppProposal, {domain: 'worktree'}>;

/** How many uncommitted files a row's tooltip lists before folding the rest into "and N more". */
const SHOWN_FILES = 5;

/** The row the keyboard is on, or the pointer is over; the same tint the question card uses. */
const CURSOR = 'bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)]';

interface Choice {
  label: string;
  description?: string;
  title?: string;
  approved: boolean;
  carry?: boolean;
}

/**
 * The agent wants to move this thread to another checkout. Drawn like a question: the ask, a quiet line on where
 * and which branch, then a small menu: move, move with your uncommitted edits (only when there are any), or stay.
 * Edits never move unless that row is picked.
 */
export function WorktreeProposalCard({
  proposal,
  status,
  result,
  onAnswer,
}: ProposalCardProps<WorktreeProposal>) {
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  const pending = status === 'pending';
  useEffect(() => {
    if (pending) focusArrived(card.current);
  }, [pending]);

  const grouping = proposal.action === 'move_to_project';
  if (status === 'rejected')
    return (
      <ProposalNote icon={<XIcon size={12} />}>
        {grouping ? proposal.worktreeName + ' stayed' : 'Stayed'} in{' '}
        {proposal.from}
      </ProposalNote>
    );

  if (status === 'approved') {
    if (result?.status === 'error')
      return (
        <ProposalNote icon={<AlertIcon size={12} />}>
          Couldn't move: {result.summary}
        </ProposalNote>
      );

    if (grouping)
      return (
        <ProposalNote icon={<GitForkIcon size={12} />}>
          {result?.status === 'running' ? 'Moving' : 'Moved'} worktree{' '}
          {proposal.worktreeName} from {proposal.from} to {proposal.to}
        </ProposalNote>
      );

    return (
      <MovedCard proposal={proposal} moving={result?.status === 'running'} />
    );
  }

  const creating = proposal.action === 'create';
  const checkoutQuestion = creating
    ? 'Move this thread to a new worktree?'
    : `Move this thread to ${proposal.to}?`;

  const changes = grouping ? [] : proposal.changes;
  const files = `${changes.length} uncommitted ${changes.length === 1 ? 'file' : 'files'}`;
  const fileList =
    changes.slice(0, SHOWN_FILES).join('\n') +
    (changes.length > SHOWN_FILES
      ? `\nand ${changes.length - SHOWN_FILES} more`
      : '');

  const choices: Choice[] = [
    {
      label: 'Move',
      description: changes.length
        ? `Your ${files} ${changes.length === 1 ? 'stays' : 'stay'} here`
        : undefined,
      approved: true,
    },
    ...(changes.length
      ? [
          {
            label: `Move and bring my ${files}`,
            title: fileList,
            approved: true,
            carry: true,
          },
        ]
      : []),
    {label: 'Stay here', approved: false},
  ];

  const at = Math.min(cursor, choices.length - 1);

  const pick = async (c: Choice) => {
    if (busy) return;
    setBusy(true);
    await onAnswer(
      c.approved,
      c.approved && c.carry && !grouping
        ? {...proposal, carry: true}
        : undefined,
    ).catch(() => setBusy(false));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (busy) return;
    if (e.key === 'ArrowDown') setCursor(Math.min(choices.length - 1, at + 1));
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, at - 1));
    else if (e.key === 'Enter') void pick(choices[at]!);
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={card}
      role="presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex flex-col overflow-hidden rounded-(--radius-card) border border-hairline bg-surface shadow-(--shadow-md) outline-none"
    >
      <div className="flex flex-col gap-0.5 px-4 pt-3.5 pb-1">
        <h3 className="type-body text-pretty text-ink">
          {grouping
            ? `Move worktree ${proposal.worktreeName} from ${proposal.from} to ${proposal.to}?`
            : checkoutQuestion}
        </h3>
        {grouping ? (
          <p className="type-small text-muted-soft">
            Only the project changes. Files, branches and threads stay where
            they are.
          </p>
        ) : (
          <p className="min-w-0 truncate type-small text-muted-soft">
            On{' '}
            <span className="font-mono text-muted-ink">{proposal.branch}</span>
            {creating &&
              !proposal.existing &&
              proposal.base &&
              `, new from ${proposal.base}`}
            {creating && proposal.groupName && `, in ${proposal.groupName}`}
          </p>
        )}
        {proposal.reason && (
          <p className="type-small text-pretty text-muted-soft">
            {proposal.reason}
          </p>
        )}
      </div>

      <div className="flex flex-col p-1.5">
        {choices.map((c, n) => (
          <button
            key={c.label}
            type="button"
            title={c.title}
            disabled={busy}
            onMouseMove={() => setCursor(n)}
            onClick={() => void pick(c)}
            className={cn(
              'flex min-h-8 min-w-0 items-center gap-2.5 rounded-(--radius-control) px-2.5 py-1.5 text-left type-small outline-none',
              n === at && CURSOR,
            )}
          >
            <span
              aria-hidden
              className="size-3.5 shrink-0 rounded-full border border-muted-soft/60"
            />
            <span className="min-w-0 shrink-0 truncate text-ink">
              {c.label}
            </span>
            <span className="ml-auto min-w-0 truncate text-muted-soft">
              {busy && n === at ? <SpinnerIcon size={12} /> : c.description}
            </span>
          </button>
        ))}
      </div>

      <div className="flex h-10 items-center gap-3 border-t border-hairline-soft bg-surface-soft px-4 type-caption text-muted-soft">
        <span className="flex items-center gap-1">
          <Kbd>↑↓</Kbd> Move
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd> Pick
        </span>
      </div>
    </div>
  );
}

/**
 * The move, once approved: the subagent card's frame with one row for where the thread works now, its branch, and
 * whether the uncommitted edits came along.
 */
function MovedCard({
  proposal,
  moving,
}: {
  proposal: Exclude<WorktreeProposal, {action: 'move_to_project'}>;
  moving: boolean;
}) {
  const {changes, carry} = proposal;
  const files = `${changes.length} uncommitted ${changes.length === 1 ? 'file' : 'files'}`;
  const fresh = proposal.action === 'create' && !proposal.existing;
  const made = fresh && proposal.base ? `from ${proposal.base}` : undefined;

  // Into a worktree, or back to the main checkout (a switch with no worktree).
  const kind =
    proposal.action === 'create' || proposal.worktreeId ? 'worktree' : 'branch';

  // The branch line under it names the branch, so the title says only the place.
  const title =
    proposal.action === 'create'
      ? fresh
        ? 'New worktree'
        : 'Worktree'
      : kind === 'worktree'
        ? proposal.to
        : 'Main checkout';

  const edits = moving ? (
    <span className="truncate animate-thinking">Moving…</span>
  ) : !changes.length ? null : carry ? (
    <span className="truncate">{files} came along</span>
  ) : (
    <span className="truncate">Your {files} stayed behind</span>
  );

  return (
    <RunCard
      icon={
        kind === 'worktree' ? (
          <GitForkIcon size={14} />
        ) : (
          <GitBranchIcon size={14} />
        )
      }
      label="Moved this thread"
      progress={moving ? 'moving' : undefined}
      className="w-fit max-w-full"
    >
      <div className="flex items-start gap-2.5 px-3 py-2.5">
        <RunMark state={moving ? 'running' : 'done'} />
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="truncate type-small font-medium text-ink">
            {title}
          </span>
          {edits && (
            <span className="flex min-w-0 type-caption text-muted-ink">
              {edits}
            </span>
          )}
          <BranchLine branch={proposal.branch} kind={kind} note={made} />
        </span>
      </div>
    </RunCard>
  );
}
