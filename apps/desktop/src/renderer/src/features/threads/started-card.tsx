import type {AppProposal, ThreadPlace} from '@n8n-werk/protocol';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  ClockIcon,
  CloudIcon,
  GitBranchIcon,
  GitForkIcon,
  MessageSquareIcon,
} from 'lucide-react';
import {type ReactNode, useContext} from 'react';

import {BOT_ROW} from '@/components/bot-row';
import {
  CheckIcon,
  ChevronRightIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {NEED_DOT} from '@/features/sidebar/thread-needs';
import {revealIn, useRevealTarget} from '@/features/transcript/reveal';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {workspaceNameOf} from './started-project';
import {
  ProjectsContext,
  ShownThreadContext,
  ThreadsContext,
} from './threads-context';

type ThreadProposal = Extract<AppProposal, {domain: 'thread'}>;

/**
 * What a row's mark shows: work going on, a message waiting for the thread to finish what it's doing, a thread waiting
 * on the user, done, or cut off.
 */
export type RunState = 'running' | 'queued' | 'waiting' | 'done' | 'stopped';

/**
 * The subagent card's frame (see AgentsCard), for something this thread set going elsewhere: a header line saying what
 * and how it's doing, then a panel with its row.
 */
export function RunCard({
  icon,
  label,
  progress,
  chip,
  className,
  children,
}: {
  icon: ReactNode;
  label: string;
  progress?: string;
  /** A quiet pill at the end of the header, e.g. the project. */
  chip?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-[16px] border border-hairline bg-surface-card',
        className,
      )}
    >
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 type-small font-medium text-ink">
        <span className="flex text-muted-ink">{icon}</span>
        {label}
        {progress && (
          <span className="type-caption font-normal text-muted-ink">
            · {progress}
          </span>
        )}
        {chip && (
          <span className="ml-auto inline-flex h-5 max-w-[180px] items-center truncate rounded-full border border-hairline-soft bg-surface px-2 type-caption font-normal text-muted-ink">
            {chip}
          </span>
        )}
      </div>
      <div className="mx-2 mb-2 overflow-hidden rounded-[12px] border border-hairline-soft bg-surface">
        {children}
      </div>
    </div>
  );
}

/** The subagent row's round mark; a thread waiting on the user gets the sidebar's attention dot in it. */
export function RunMark({state}: {state: RunState}) {
  return (
    <span
      className={cn(
        'mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full',
        state === 'stopped'
          ? 'bg-warning-soft text-warning-ink'
          : 'bg-surface-card text-muted-ink',
      )}
    >
      {state === 'running' ? (
        <SpinnerIcon size={12} />
      ) : state === 'queued' ? (
        <ClockIcon size={12} />
      ) : state === 'waiting' ? (
        <span className={NEED_DOT.waiting} />
      ) : state === 'stopped' ? (
        <XIcon size={12} />
      ) : (
        <CheckIcon size={12} />
      )}
    </span>
  );
}

/** Where a thread works, for its icon: a worktree, the main checkout's branch, or its cloud machine. */
export type PlaceKind = 'worktree' | 'branch' | 'cloud';

/** The icons the titlebar and sidebar use for each kind of place. */
const PLACE_ICON = {
  worktree: GitForkIcon,
  branch: GitBranchIcon,
  cloud: CloudIcon,
} as const;

/** A branch, as the row's last line: monospace, with what it was made from. */
export function BranchLine({
  branch,
  kind,
  note,
}: {
  branch: string;
  kind: PlaceKind;
  note?: string;
}) {
  const Icon = PLACE_ICON[kind];

  return (
    <span className="flex min-w-0 items-center gap-1 type-caption text-muted-soft">
      <Icon size={11} className="shrink-0" />
      <span className="min-w-0 truncate font-mono text-[11.5px]">{branch}</span>
      {note && <span className="shrink-0">· {note}</span>}
    </span>
  );
}

/** The header's words for the threads, as the subagent card's "· 1 running, 2 done", in this order. */
const PROGRESS: [RunState, string][] = [
  ['queued', 'queued'],
  ['running', 'running'],
  ['waiting', 'needs approval'],
  ['done', 'done'],
  ['stopped', 'stopped'],
];

/** A thread this one started: its proposal, as approved, and whether its tool call is still starting it. */
export interface Started {
  proposal: ThreadProposal;
  starting?: boolean;
}

function stateOf(thread: ThreadSummary | undefined): RunState {
  if (thread?.status === 'running') return 'running';
  if (thread?.status === 'waiting') return 'waiting';
  if (thread?.interrupted || thread?.failed) return 'stopped';

  return 'done';
}

function chosenPlace(p: ThreadProposal): ThreadPlace | undefined {
  return p.places.find(
    x =>
      x.workspaceId === p.workspaceId &&
      x.worktreeId === p.worktreeId &&
      x.placement === p.placement,
  );
}

/**
 * Threads this one started, together in one card as the subagent card holds subagents started together: a row each,
 * following the thread live from the sidebar's threads. The project is named once in the header when they share one,
 * else on each row.
 */
export function StartedThreadsCard({
  started,
  avatar,
}: {
  started: readonly Started[];
  /**
   * In a bot's conversation, its face: on the card's left, as beside its bubbles and the report the thread sends back
   * (ThreadReportCard), so starting a thread and hearing back from it read as the same card.
   */
  avatar?: ReactNode;
}) {
  const threads = useContext(ThreadsContext);
  const shown = useContext(ShownThreadContext);
  const projects = useContext(ProjectsContext);
  const rows = started.map(s => {
    const thread = threads.find(t => t.id === s.proposal.threadId);
    // A message this thread sent, still waiting for that thread's turn to end.
    const queued =
      s.proposal.action === 'message' &&
      !!shown &&
      !!thread?.waitingFrom?.includes(shown);

    return {
      ...s,
      thread,
      project: workspaceNameOf(s.proposal, projects, thread?.workspaceId),
      state: (s.starting
        ? 'running'
        : queued
          ? 'queued'
          : stateOf(thread)) as RunState,
    };
  });

  const messages = rows.every(r => r.proposal.action === 'message');

  const progress = PROGRESS.flatMap(([state, word]) => {
    const n = rows.filter(r => r.state === state).length;

    if (!n) return [];

    return [rows.length === 1 ? word : `${n} ${word}`];
  }).join(', ');

  const named = new Set(rows.map(r => r.project));
  const shared = named.size === 1 ? [...named][0] : undefined;

  const card = (
    <RunCard
      icon={<MessageSquareIcon size={14} />}
      label={
        messages
          ? rows.length === 1
            ? 'Message'
            : 'Messages'
          : rows.length === 1
            ? 'Thread'
            : 'Threads'
      }
      progress={progress}
      chip={shared}
    >
      <ul>
        {rows.map(r => (
          <li
            key={r.proposal.threadId}
            className="[&+&]:border-t [&+&]:border-hairline-soft"
          >
            <StartedRow
              proposal={r.proposal}
              thread={r.thread}
              state={r.state}
              starting={r.starting}
              project={shared ? undefined : r.project}
            />
          </li>
        ))}
      </ul>
    </RunCard>
  );

  if (!avatar) return card;

  return (
    <div className={cn(BOT_ROW, 'w-full')}>
      {/* At the size and drop of a bot's face beside its bubbles, in line with the card's first line. */}
      <span className="mt-2.5 flex size-[22px] shrink-0">{avatar}</span>
      <div className="min-w-0 flex-1">{card}</div>
    </div>
  );
}

/** One started thread: how it's doing, and where it works. A click opens it. */
function StartedRow({
  proposal,
  thread,
  state,
  starting,
  project,
}: {
  proposal: ThreadProposal;
  thread: ThreadSummary | undefined;
  state: RunState;
  starting?: boolean;
  /** Named on the row when the card's threads are in different projects. */
  project?: string;
}) {
  const chosen = chosenPlace(proposal);
  const messaged = proposal.action === 'message';
  // A message sent there: the thread shows it as "From …", whose click lands here, and this row's click lands on it.
  const target = useRevealTarget<HTMLButtonElement>(
    messaged ? proposal.prompt : undefined,
  );

  // Like a subagent row: a line under the title only for live work, or what it needs.
  const subtitle = starting ? (
    <span className="truncate animate-thinking">
      {messaged ? 'Sending…' : 'Starting…'}
    </span>
  ) : state === 'queued' ? (
    <span className="truncate">
      Queued · it reads this once its current work is done
    </span>
  ) : state === 'running' ? (
    <span className="truncate animate-thinking">Working…</span>
  ) : state === 'waiting' ? (
    <span className="truncate text-ink">Needs approval</span>
  ) : state === 'stopped' ? (
    <span className="truncate text-warning-ink">
      Interrupted when Boxy closed
    </span>
  ) : null;

  return (
    <button
      ref={target}
      type="button"
      disabled={starting || !thread}
      onClick={e =>
        messaged
          ? revealIn(proposal.threadId, proposal.prompt, e.currentTarget)
          : void host.openThread(proposal.threadId)
      }
      className="group flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-[background-color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover disabled:cursor-default disabled:hover:bg-transparent"
    >
      <RunMark state={state} />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate type-small font-medium text-ink">
            {thread?.title ?? proposal.title}
          </span>
          {project && (
            <span className="shrink-0 type-caption text-muted-soft">
              {project}
            </span>
          )}
        </span>
        {subtitle && (
          <span className="flex min-w-0 type-caption text-muted-ink">
            {subtitle}
          </span>
        )}
        {proposal.newWorktree ? (
          <BranchLine
            branch={proposal.newWorktree.branch}
            kind="worktree"
            note={
              proposal.newWorktree.existing || !proposal.newWorktree.base
                ? 'new worktree'
                : `new worktree from ${proposal.newWorktree.base}`
            }
          />
        ) : (
          chosen && (
            <BranchLine
              branch={placeName(chosen)}
              kind={
                chosen.placement === 'cloud'
                  ? 'cloud'
                  : chosen.worktreeId
                    ? 'worktree'
                    : 'branch'
              }
            />
          )
        )}
      </span>
      {thread && !starting && (
        <ChevronRightIcon
          size={14}
          className="mt-[3px] shrink-0 text-muted-ink transition-colors duration-(--duration-fast) group-hover:text-ink"
        />
      )}
    </button>
  );
}

/** A place's name, with "cloud" when it's on the project's cloud machine. */
function placeName(p: ThreadPlace): string {
  return p.placement === 'cloud' ? `${p.name} (cloud)` : p.name;
}
