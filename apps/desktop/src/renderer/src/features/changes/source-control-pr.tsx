import {
  type ChecksUnavailable,
  type ChecksView,
  type CreatePullRequestInput,
  hasConflicts,
  type PrStack,
  type PullRequestInfo,
} from '@n8n-werk/protocol/host-api/checks';
import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {BranchPr} from '@n8n-werk/protocol/host-api/types';
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  InfoIcon,
  Loader2Icon,
  MessageSquareIcon,
  SparklesIcon,
  Trash2Icon,
  XCircleIcon,
} from 'lucide-react';
import {type FormEvent, type ReactNode, useState} from 'react';

import {PanelEmpty} from '@/components/panel-header';
import {Alert, AlertDescription} from '@/components/ui/alert';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {ChecksList} from '@/features/checks/checks-list';
import {fixCheckPrompt} from '@/features/checks/checks-pure';
import {PrComments} from '@/features/checks/pr-comments';
import {ReviewThreads} from '@/features/checks/review-threads';
import type {ChecksApi} from '@/features/checks/use-checks';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {SectionHeading} from './commit-timeline';

const UNAVAILABLE_TEXT: Record<
  ChecksUnavailable,
  {title: string; detail: string}
> = {
  'no-repo': {
    title: 'No repository',
    detail: "None of this checkout's folders is a git repository.",
  },
  cloud: {
    title: 'Not on this computer',
    detail:
      "Pull request details aren't available for a checkout on the workspace's cloud machine yet.",
  },
  'no-gh': {
    title: 'GitHub CLI not found',
    detail:
      'Install the `gh` command to see this branch’s pull request, checks, and review threads.',
  },
  'no-auth': {
    title: 'Not signed in',
    detail: 'Run `gh auth login` in a terminal, then come back to this tab.',
  },
  'not-github': {
    title: 'Not a GitHub repository',
    detail: "This repository's remote isn't on github.com.",
  },
  'default-branch': {
    title: 'On the default branch',
    detail: 'Switch to a feature branch before creating a pull request.',
  },
  'detached-head': {
    title: 'Detached HEAD',
    detail: 'Check out a branch to view or create a pull request.',
  },
};

export interface PrGlanceSummary {
  passed: number;
  failed: number;
  pending: number;
  total: number;
  openThreads: number;
  reviewDecision: string | null;
}

function summarizeChecksView(view: ChecksView | null): PrGlanceSummary | null {
  if (view?.kind !== 'pr') return null;
  const passed = view.checks.filter(c => c.bucket === 'pass').length;
  const failed = view.checks.filter(c => c.bucket === 'fail').length;
  const pending = view.checks.filter(c => c.bucket === 'pending').length;
  const openThreads = view.threads.filter(t => !t.resolved).length;

  return {
    passed,
    failed,
    pending,
    total: view.checks.length,
    openThreads,
    reviewDecision: view.pr.reviewDecision,
  };
}

function prStateMeta(
  state: BranchPr['state'] | PullRequestInfo['state'],
  isDraft?: boolean,
) {
  if (isDraft || state === 'draft') {
    return {
      icon: GitPullRequestDraftIcon,
      label: 'Draft',
      iconClass: 'text-muted-soft',
      pillClass: 'bg-surface text-muted-ink',
    };
  }

  if (state === 'merged' || state === 'MERGED') {
    return {
      icon: GitMergeIcon,
      label: 'Merged',
      iconClass: 'text-muted-ink',
      pillClass: 'bg-surface text-ink',
    };
  }

  if (state === 'closed' || state === 'CLOSED') {
    return {
      icon: GitPullRequestClosedIcon,
      label: 'Closed',
      iconClass: 'text-error-ink',
      pillClass: 'bg-surface text-error-ink',
    };
  }

  return {
    icon: GitPullRequestIcon,
    label: 'Open',
    iconClass: 'text-diff-insert-ink',
    pillClass: 'bg-diff-insert-line text-diff-insert-ink',
  };
}

function formatReviewDecision(decision: string | null): {
  label: string;
  tone: 'good' | 'warn' | 'muted';
} {
  if (decision === 'APPROVED') return {label: 'Approved', tone: 'good'};
  if (decision === 'CHANGES_REQUESTED') return {label: 'Changes', tone: 'warn'};
  if (decision === 'REVIEW_REQUIRED') return {label: 'Pending', tone: 'muted'};

  return {label: 'None', tone: 'muted'};
}

/** Inline PR check status and number shown inside the Source Control PR tab. */
export function PrTabStatus({
  number,
  view,
}: {
  number: number;
  view: ChecksView | null;
}): ReactNode {
  const summary = summarizeChecksView(view);
  let statusIcon: ReactNode = null;

  if (summary && summary.total > 0) {
    if (summary.failed > 0) {
      statusIcon = <XCircleIcon size={10} className="text-diff-delete-ink" />;
    } else if (summary.pending > 0) {
      statusIcon = <Loader2Icon size={10} className="animate-spin" />;
    } else {
      statusIcon = (
        <CheckCircle2Icon size={10} className="text-diff-insert-ink" />
      );
    }
  }

  return (
    <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums opacity-80">
      {statusIcon}
      <span>#{number}</span>
    </span>
  );
}

function PrNotice({
  icon,
  title,
  detail,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  detail: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-3 px-3.5 py-4">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
          {icon && <span className="shrink-0 text-muted-soft">{icon}</span>}
          <span className="min-w-0">{title}</span>
        </div>
        <p className="text-[12px] leading-relaxed text-muted-soft">{detail}</p>
      </div>
      {children}
    </div>
  );
}

/** Compact destructive alert for errors inside the PR tab. */
function PrErrorBanner({message}: {message: string}) {
  return (
    <Alert
      variant="destructive"
      className="rounded-(--radius-sm) px-3 py-2 text-[12px] *:[svg]:size-3.5"
    >
      <CircleAlertIcon />
      <AlertDescription className="text-[12px] leading-relaxed">
        {message}
      </AlertDescription>
    </Alert>
  );
}

function carryOverSummary(
  uncommittedCount: number,
  aheadCount: number,
): string | null {
  const parts: string[] = [];

  if (uncommittedCount > 0) {
    parts.push(
      `${uncommittedCount} uncommitted ${uncommittedCount === 1 ? 'change' : 'changes'}`,
    );
  }

  if (aheadCount > 0) {
    parts.push(
      `${aheadCount} unpushed ${aheadCount === 1 ? 'commit' : 'commits'}`,
    );
  }

  if (parts.length === 0) return null;

  return `Your ${parts.join(' and ')} will come along to the new branch.`;
}

function DefaultBranchNotice({
  branch,
  uncommittedCount,
  aheadCount,
  onCreateBranch,
}: {
  branch: string | null;
  uncommittedCount: number;
  aheadCount: number;
  onCreateBranch?: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const carryOver = carryOverSummary(uncommittedCount, aheadCount);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || !onCreateBranch || busy) return;
    setBusy(true);
    setError(null);

    try {
      await onCreateBranch(trimmed);
      setName('');
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const branchCode = branch ? (
    <code className="rounded-(--radius-xs) bg-surface px-1 py-px font-mono text-[11px] font-medium text-ink">
      {branch}
    </code>
  ) : (
    'the default branch'
  );

  return (
    <PrNotice
      icon={<GitBranchIcon size={14} />}
      title={
        <span className="inline-flex items-center gap-1.5">
          <span>Can&apos;t open a PR from {branchCode}</span>
          {carryOver && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={carryOver}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
                  />
                }
              >
                <InfoIcon size={13} />
              </TooltipTrigger>
              <TooltipContent className="max-w-[240px]">
                {carryOver}
              </TooltipContent>
            </Tooltip>
          )}
        </span>
      }
      detail={
        <>
          {branchCode} is this repo&apos;s default branch, so a pull request
          can&apos;t merge it into itself. Create a feature branch to open a PR.
        </>
      }
    >
      {onCreateBranch && (
        <form onSubmit={e => void submit(e)} className="space-y-1.5">
          <div className="flex items-center gap-1.5 rounded-(--radius-sm) bg-surface p-1.5 pl-3 transition-shadow focus-within:ring-1 focus-within:ring-hairline">
            <input
              type="text"
              value={name}
              onChange={e => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="feat/my-branch"
              aria-label="New branch name"
              disabled={busy}
              className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink placeholder:text-muted-soft focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!name.trim() || busy}
              className={cn(
                'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-2.5 text-[11.5px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40',
                name.trim() && !busy
                  ? 'bg-ink text-surface hover:bg-ink/85'
                  : 'bg-floor-hover text-ink',
              )}
            >
              {busy ? (
                <>
                  <Loader2Icon size={12} className="animate-spin" />
                  Creating…
                </>
              ) : (
                'Create branch'
              )}
            </button>
          </div>
          {error && <PrErrorBanner message={error} />}
        </form>
      )}
    </PrNotice>
  );
}

/** The form that opens a pull request for the checkout's branch, shown when it doesn't have one yet. */
function CreatePrForm({
  place,
  threadId,
  defaultBase = '',
  basePicker,
  onCreated,
}: {
  place: Place;
  threadId?: string | null;
  defaultBase?: string;
  basePicker?: ReactNode;
  onCreated: () => void;
}) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [baseOverride, setBaseOverride] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = baseOverride ?? defaultBase;

  const suggest = async () => {
    setSuggesting(true);
    setError(null);

    const normalizedBase = base.trim().replace(/^origin\//, '');

    try {
      const draft = await host.suggestPullRequest(place, {
        ...(normalizedBase ? {base: normalizedBase} : {}),
        ...(threadId ? {threadId} : {}),
      });

      if (draft.title) setTitle(draft.title);
      if (draft.body) setBody(draft.body);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setSuggesting(false);
    }
  };

  const submit = async () => {
    if (!title.trim()) return;
    setBusy(true);
    setError(null);

    const normalizedBase = base.trim().replace(/^origin\//, '');
    const input: CreatePullRequestInput = {
      title: title.trim(),
      body,
      ...(normalizedBase ? {base: normalizedBase} : {}),
      ...(threadId ? {threadId} : {}),
    };

    try {
      await host.createPullRequest(place, input);
      onCreated();
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2.5 px-3.5 py-4">
      <div className="space-y-1">
        <p className="text-[13px] font-semibold text-ink">
          No pull request yet
        </p>
        <p className="text-[12px] leading-relaxed text-muted-soft">
          Create one for this branch below.
        </p>
      </div>
      <div className="space-y-2">
        <input
          dir="auto"
          type="text"
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder="Title"
          aria-label="Pull request title"
          className="h-8 w-full rounded-(--radius-sm) bg-surface px-3 text-[12.5px] text-ink placeholder:text-muted-soft transition-shadow focus:ring-1 focus:ring-hairline focus:outline-none"
        />
        {basePicker ?? (
          <input
            type="text"
            value={base}
            onChange={e => setBaseOverride(e.target.value)}
            placeholder="Base branch (default: repo default)"
            aria-label="Base branch"
            className="h-8 w-full rounded-(--radius-sm) bg-surface px-3 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-muted-soft transition-shadow focus:ring-1 focus:ring-hairline focus:outline-none"
          />
        )}
        <div className="rounded-(--radius-sm) bg-surface transition-shadow focus-within:ring-1 focus-within:ring-hairline">
          <textarea
            dir="auto"
            value={body}
            onChange={e => setBody(e.target.value)}
            placeholder="Description"
            aria-label="Pull request description"
            rows={4}
            className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-[12.5px] leading-[1.45] text-ink placeholder:text-muted-soft focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2 px-2 pb-2">
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <button
                  type="button"
                  aria-label="Suggest title and description"
                  disabled={suggesting || busy}
                  onClick={() => void suggest()}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1.5 text-[11px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40"
                >
                  {suggesting ? (
                    <Loader2Icon size={12} className="animate-spin" />
                  ) : (
                    <SparklesIcon size={12} />
                  )}
                  <span>Suggest</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {suggesting
                  ? 'Suggesting title and description…'
                  : 'Suggest title and description'}
              </TooltipContent>
            </Tooltip>
            <button
              type="button"
              disabled={!title.trim() || busy || suggesting}
              onClick={() => void submit()}
              className={cn(
                'inline-flex h-6 cursor-pointer items-center gap-1 rounded-(--radius-xs) px-2.5 text-[11.5px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40',
                title.trim() && !busy && !suggesting
                  ? 'bg-ink text-surface hover:bg-ink/85'
                  : 'bg-floor-hover text-ink',
              )}
            >
              {busy ? (
                <>
                  <Loader2Icon size={12} className="animate-spin" />
                  Creating…
                </>
              ) : (
                'Create pull request'
              )}
            </button>
          </div>
        </div>
      </div>
      {error && <PrErrorBanner message={error} />}
    </div>
  );
}

function PrStackRow({branch}: {branch: PrStack['branches'][number]}) {
  const {pr} = branch;
  const meta = pr
    ? prStateMeta(
        branch.merged ? 'merged' : pr.closed ? 'closed' : 'open',
        pr.draft && !pr.closed,
      )
    : null;

  const Icon = meta?.icon ?? GitBranchIcon;
  const row = cn(
    'flex h-8 items-center gap-2 rounded-(--radius-sm) px-2',
    branch.current && 'bg-surface',
    pr && 'transition-colors hover:bg-floor-hover',
  );

  const content = (
    <>
      <Icon
        size={13}
        aria-label={meta?.label ?? 'No pull request'}
        className={cn('shrink-0', meta?.iconClass ?? 'text-muted-soft')}
      />
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-[12.5px]',
          pr?.title ? '' : 'font-mono text-[12px]',
          branch.current ? 'font-medium text-ink' : 'text-muted-ink',
        )}
      >
        {pr?.title ?? branch.name}
      </span>
      {branch.needsRebase && (
        <span
          title="The branch below it moved. Rebase the stack with `gh stack rebase`."
          className="shrink-0 text-[11px] text-attention-ink"
        >
          Needs rebase
        </span>
      )}
      {pr && (
        <span className="shrink-0 font-mono text-[11px] text-muted-soft tabular-nums">
          #{pr.number}
        </span>
      )}
      {pr?.checks === 'failure' && (
        <XCircleIcon
          size={12}
          aria-label="Checks failing"
          className="shrink-0 text-diff-delete-ink"
        />
      )}
      {pr?.checks === 'pending' && (
        <Loader2Icon
          size={12}
          aria-label="Checks running"
          className="shrink-0 animate-spin text-muted-soft"
        />
      )}
      {pr?.checks === 'success' && (
        <CheckCircle2Icon
          size={12}
          aria-label="Checks passing"
          className="shrink-0 text-diff-insert-ink"
        />
      )}
    </>
  );

  return (
    <li>
      {pr ? (
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          title={`${branch.name}: open #${pr.number} on GitHub`}
          className={row}
        >
          {content}
        </a>
      ) : (
        <div title={branch.name} className={row}>
          {content}
        </div>
      )}
    </li>
  );
}

/** The `gh stack` stack the branch is in: top first, as a log reads, down to the trunk. A row opens its pull request. */
function PrStackSection({stack}: {stack: PrStack}) {
  const [open, setOpen] = useState(true);
  const at = stack.branches.findIndex(b => b.current);
  const total = stack.branches.length;

  return (
    <section className="px-2.5 py-2.5">
      <SectionHeading
        title="Stack"
        count={at >= 0 ? `${at + 1} of ${total}` : total}
        collapsible
        open={open}
        onToggle={() => setOpen(o => !o)}
      />
      {open && (
        <ul>
          {[...stack.branches].reverse().map(b => (
            <PrStackRow key={b.name} branch={b} />
          ))}
          <li className="flex h-7 items-center gap-2 px-2 text-[11px] text-muted-soft">
            <GitBranchIcon size={13} className="shrink-0" />
            <span className="truncate font-mono">{stack.trunk}</span>
          </li>
        </ul>
      )}
    </section>
  );
}

/** The PR tab body inside Source Control (2A style), wired to the real Checks API. */
export function SourceControlPrTab({
  place,
  threadId,
  checks,
  branchPr,
  branch,
  headCommit,
  adopted = false,
  defaultBase,
  basePicker,
  uncommittedCount = 0,
  dirtyFiles,
  aheadCount = 0,
  onCreateBranch,
  onAskAgent,
  onReviewBranch,
}: {
  place: Place | undefined;
  threadId?: string | null;
  checks: ChecksApi;
  branchPr: BranchPr | null;
  branch?: string | null;
  headCommit?: string | null;
  adopted?: boolean;
  defaultBase?: string;
  basePicker?: ReactNode;
  uncommittedCount?: number;
  dirtyFiles?: readonly string[];
  aheadCount?: number;
  onCreateBranch?: (name: string) => Promise<void>;
  onAskAgent?: (text: string) => void;
  onReviewBranch?: () => void;
}) {
  const {view, loadError, error, act} = checks;
  const [cleaningUp, setCleaningUp] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);

  const cleanupWorktree = async (prInfo?: {
    number?: number;
    url?: string;
    headRefName?: string;
    baseRefName?: string;
  }) => {
    if (!place?.worktreeId || cleaningUp || adopted) return;

    const dirtyTotal = dirtyFiles?.length ?? uncommittedCount;
    if (dirtyTotal > 0) return;

    setCleaningUp(true);
    setCleanupError(null);

    const targetBranch = prInfo?.headRefName || branch || undefined;

    try {
      const res = await host.removeWorktree(
        place.workspaceId,
        place.worktreeId,
        {
          threads: 'archive',
          force: false,
          ...(targetBranch && {expectedBranch: targetBranch}),
          ...(headCommit && {expectedHead: headCommit}),
          ...(prInfo?.baseRefName && {prBaseBranch: prInfo.baseRefName}),
          ...(prInfo?.number !== undefined && {
            expectedPrNumber: prInfo.number,
          }),
          ...(prInfo?.url && {expectedPrUrl: prInfo.url}),
        },
      );

      showNotice({
        tone: res.warnings.length > 0 ? 'warning' : 'done',
        title: res.message,
        ...(res.warnings.length > 0 ? {lines: res.warnings} : {}),
      });
    } catch (err) {
      setCleanupError(ipcErrorMessage(err));
    } finally {
      setCleaningUp(false);
    }
  };

  if (!place) {
    if (branchPr) {
      const meta = prStateMeta(branchPr.state);
      const Icon = meta.icon;

      return (
        <div className="space-y-3 px-3.5 py-3.5">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium',
                    meta.pillClass,
                  )}
                >
                  <Icon size={11} />
                  {meta.label}
                </span>
                <span className="font-mono text-muted-soft tabular-nums">
                  #{branchPr.number}
                </span>
              </div>
              <a
                href={branchPr.url}
                target="_blank"
                rel="noreferrer"
                className="flex shrink-0 items-center gap-1 rounded-(--radius-sm) bg-surface px-2 py-1 text-[11px] font-medium text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
              >
                GitHub
                <ExternalLinkIcon size={11} />
              </a>
            </div>
            <h3 className="text-[13.5px] leading-snug font-semibold text-ink">
              {branchPr.title}
            </h3>
          </div>
          <p className="text-[12px] text-muted-soft">
            Detailed checks and review threads are only available for local
            checkouts.
          </p>
        </div>
      );
    }

    return (
      <PanelEmpty title="No checkout">
        Open a local workspace to see its pull request and checks.
      </PanelEmpty>
    );
  }

  if (!view) {
    return loadError ? (
      <PrNotice
        icon={<GitPullRequestIcon size={14} />}
        title="Couldn't load the pull request"
        detail={loadError}
      />
    ) : (
      <p className="px-3.5 py-4 text-[12px] text-muted-soft">
        Loading pull request…
      </p>
    );
  }

  if (view.kind === 'unavailable') {
    if (view.reason === 'default-branch') {
      return (
        <DefaultBranchNotice
          branch={branch ?? null}
          uncommittedCount={uncommittedCount}
          aheadCount={aheadCount}
          onCreateBranch={onCreateBranch}
        />
      );
    }

    const text = UNAVAILABLE_TEXT[view.reason];

    return <PanelEmpty title={text.title}>{text.detail}</PanelEmpty>;
  }

  if (view.kind === 'no-pr') {
    return (
      <div className="divide-y divide-hairline-soft">
        {view.stack && <PrStackSection stack={view.stack} />}
        <CreatePrForm
          place={place}
          threadId={threadId}
          defaultBase={defaultBase}
          basePicker={basePicker}
          onCreated={() => void checks.reload()}
        />
      </div>
    );
  }

  const {pr, checks: checkRuns, threads, comments, stack} = view;
  const summary = summarizeChecksView(view);
  const meta = prStateMeta(pr.state, pr.isDraft);
  const StateIcon = meta.icon;
  const review = formatReviewDecision(pr.reviewDecision);

  return (
    <div className="divide-y divide-hairline-soft">
      {stack && <PrStackSection stack={stack} />}
      {/* PR hero */}
      <section className="space-y-3 px-3.5 py-3.5">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span
              className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                meta.pillClass,
              )}
            >
              <StateIcon size={11} />
              {meta.label}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {onReviewBranch && (
                <button
                  type="button"
                  onClick={onReviewBranch}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-sm) bg-surface px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-floor-hover"
                >
                  Review
                </button>
              )}
              <a
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="flex shrink-0 items-center gap-1 rounded-(--radius-sm) bg-surface px-2 py-1 text-[11px] font-medium text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
              >
                GitHub
                <ExternalLinkIcon size={11} />
              </a>
            </div>
          </div>
          <h3 className="text-[13.5px] leading-snug font-semibold text-ink">
            {pr.title}
          </h3>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-soft">
            <span className="shrink-0 font-mono tabular-nums">
              #{pr.number}
            </span>
            <span>into</span>
            <span className="truncate font-mono">{pr.baseRefName}</span>
          </div>
        </div>

        {/* 3-up glance strip */}
        {summary && (
          <div className="grid grid-cols-3 gap-1.5">
            <div className="min-w-0 rounded-(--radius-sm) bg-surface px-2 py-1.5">
              <div className="text-[10px] text-muted-soft">Checks</div>
              <div className="mt-0.5 flex items-center gap-1 font-mono text-[12px] font-medium whitespace-nowrap text-ink tabular-nums">
                {summary.failed > 0 ? (
                  <XCircleIcon
                    size={11}
                    className="shrink-0 text-diff-delete-ink"
                  />
                ) : summary.pending > 0 ? (
                  <Loader2Icon
                    size={11}
                    className="shrink-0 animate-spin text-muted-soft"
                  />
                ) : (
                  <CheckCircle2Icon
                    size={11}
                    className={cn(
                      'shrink-0',
                      summary.total > 0
                        ? 'text-diff-insert-ink'
                        : 'text-muted-soft',
                    )}
                  />
                )}
                {summary.total > 0 ? `${summary.passed}/${summary.total}` : '-'}
              </div>
            </div>
            <div className="min-w-0 rounded-(--radius-sm) bg-surface px-2 py-1.5">
              <div className="text-[10px] text-muted-soft">Review</div>
              <div
                className={cn(
                  'mt-0.5 flex items-center gap-1 text-[12px] font-medium whitespace-nowrap',
                  review.tone === 'good'
                    ? 'text-diff-insert-ink'
                    : review.tone === 'warn'
                      ? 'text-diff-delete-ink'
                      : 'text-muted-soft',
                )}
              >
                {review.tone === 'good' && (
                  <CheckIcon size={11} className="shrink-0" />
                )}
                <span className="truncate">{review.label}</span>
              </div>
            </div>
            <div
              className="min-w-0 rounded-(--radius-sm) bg-surface px-2 py-1.5"
              title={`${summary.openThreads} open ${summary.openThreads === 1 ? 'thread' : 'threads'}`}
            >
              <div className="text-[10px] text-muted-soft">Threads</div>
              <div className="mt-0.5 flex items-center gap-1 font-mono text-[12px] font-medium whitespace-nowrap text-ink tabular-nums">
                <MessageSquareIcon
                  size={11}
                  className="shrink-0 text-muted-soft"
                />
                {summary.openThreads}
              </div>
            </div>
          </div>
        )}

        {pr.state === 'MERGED' && place.worktreeId && !adopted && (
          <div className="space-y-2 rounded-(--radius-sm) bg-surface px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="min-w-0 text-[11.5px] leading-snug text-muted-soft">
                {(dirtyFiles?.length ?? uncommittedCount) > 0
                  ? 'Commit or discard uncommitted changes before cleaning up this worktree.'
                  : 'Archive its threads and remove this clean worktree; local branches not directly merged into HEAD are kept.'}
              </p>
              <button
                type="button"
                disabled={
                  cleaningUp || (dirtyFiles?.length ?? uncommittedCount) > 0
                }
                onClick={() =>
                  void cleanupWorktree({
                    number: pr.number,
                    url: pr.url,
                    headRefName: pr.headRefName,
                    baseRefName: pr.baseRefName,
                  })
                }
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-(--radius-xs) bg-ink px-2.5 text-[11.5px] font-medium text-surface transition-colors hover:bg-ink/85 disabled:pointer-events-none disabled:opacity-40"
              >
                {cleaningUp ? (
                  <>
                    <Loader2Icon size={12} className="animate-spin" />
                    Cleaning up…
                  </>
                ) : (
                  <>
                    <Trash2Icon size={12} />
                    Clean up worktree
                  </>
                )}
              </button>
            </div>
            {cleanupError && <PrErrorBanner message={cleanupError} />}
          </div>
        )}

        {hasConflicts(pr) && (
          <PrErrorBanner
            message={`This branch has conflicts with ${pr.baseRefName}. Resolve them before merging.`}
          />
        )}
        {error && <PrErrorBanner message={error} />}
      </section>

      {/* Checks */}
      <section className="py-2">
        <ChecksList
          checks={checkRuns}
          onFixCheck={
            onAskAgent ? check => onAskAgent(fixCheckPrompt(check)) : undefined
          }
        />
      </section>

      {/* Review threads */}
      {threads.length > 0 && (
        <section>
          <ReviewThreads threads={threads} act={act} />
        </section>
      )}

      {/* Top-level PR comments */}
      {comments.length > 0 && (
        <section>
          <PrComments comments={comments} />
        </section>
      )}
    </div>
  );
}
