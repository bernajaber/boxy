import type {
  ProjectTicket,
  ProjectTicketPlan,
  WorkspaceGroup,
  ThreadSummary,
  ProjectLaunchResult,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowRight,
  ExternalLink,
  CircleCheck,
  Clock3,
  Layers,
  OctagonPause,
  Play,
  RefreshCw,
  CircleHelp,
  CircleX,
} from 'lucide-react';
import {useState, type ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

import type {LinearView} from './use-project-linear';

type Filter = ProjectTicket['state'] | 'all';
const states = {
  all: {label: 'All', icon: Layers, tone: 'text-muted-ink'},
  ready: {label: 'Ready', icon: Play, tone: 'text-success-ink'},
  active: {label: 'In progress', icon: Clock3, tone: 'text-warning-ink'},
  blocked: {label: 'Blocked', icon: OctagonPause, tone: 'text-danger'},
  done: {label: 'Done', icon: CircleCheck, tone: 'text-unread'},
  unknown: {label: 'Unverified', icon: CircleHelp, tone: 'text-muted-ink'},
  canceled: {label: 'Canceled', icon: CircleX, tone: 'text-muted-ink'},
} as const;

const filters = Object.keys(states) as Filter[];

export function ProjectTickets({
  view,
  workspaceId,
  plain,
  group,
  threads,
  onStart,
}: {
  view: LinearView;
  workspaceId: string;
  plain: boolean;
  group: WorkspaceGroup;
  threads: ThreadSummary[];
  onStart?: (issue: ProjectTicket['issue']) => void;
}): ReactNode {
  const groupId = group.id;
  const linked = Boolean(
    group.issueIds.length ||
    group.linearProjectIds.length ||
    group.linearInitiativeIds?.length,
  );

  const {plan, checking, error, refresh, reload} = view;
  const [review, setReview] = useState<ProjectTicketPlan>();
  const [results, setResults] = useState<ProjectLaunchResult[]>([]);
  const tickets = plan?.tickets ?? [];
  const reviewButton = !plain && plan && tickets.length > 0 && (
    <Button
      size="sm"
      onClick={() => {
        setReview(plan);
      }}
    >
      Review plan
      <ArrowRight />
    </Button>
  );

  return (
    <div className="space-y-6">
      <section className="space-y-2 empty:hidden">
        {view.warning && (
          <output className="type-caption text-warning-ink">
            {view.warning}
          </output>
        )}
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        {results.map(({issueId, threadId, error: failure}) => (
          <div key={issueId}>
            {issueId} ·{' '}
            {threadId ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void host.openThread(threadId)}
              >
                Open started thread
              </Button>
            ) : (
              <span role="alert" className="text-danger">
                {failure}
              </span>
            )}
          </div>
        ))}
      </section>
      {linked && (
        <TicketList
          plan={plan}
          threads={threads}
          onStart={onStart}
          checking={checking}
          onRefresh={refresh}
          reviewButton={reviewButton}
        />
      )}
      {!plain && review && (
        <Review
          data={{
            ...review,
            name: group.name,
            auto: group.autoLinearStatus !== false,
          }}
          workspaceId={workspaceId}
          groupId={groupId}
          onClose={() => setReview(undefined)}
          onResults={out => {
            setResults(out);
            setReview(undefined);
            reload();
          }}
        />
      )}
    </div>
  );
}

function TicketList({
  plan,
  threads,
  onStart,
  onRefresh,
  checking,
  reviewButton,
}: {
  plan?: ProjectTicketPlan;
  threads: ThreadSummary[];
  onStart?: (issue: ProjectTicket['issue']) => void;
  onRefresh: () => void;
  checking: boolean;
  reviewButton: ReactNode;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const tickets = plan?.tickets ?? [];
  const visible = tickets.filter(t => filter === 'all' || t.state === filter);

  function show(id: string) {
    setFilter('all');
    requestAnimationFrame(() =>
      document.getElementById('brief-' + id)?.focus(),
    );
  }

  return (
    <section>
      {tickets.length > 0 && (
        <fieldset
          aria-label="Execution status"
          className="mb-4 flex flex-wrap items-center gap-1 border-b border-hairline-soft pb-3"
        >
          {filters.map(id => {
            const {label, icon: Icon, tone} = states[id];
            const count = tickets.filter(
              t => id === 'all' || t.state === id,
            ).length;

            if (
              !count &&
              id !== filter &&
              (id === 'unknown' || id === 'canceled')
            )
              return null;

            return (
              <button
                key={id}
                aria-pressed={filter === id}
                className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] text-muted-ink transition-colors hover:bg-floor-hover aria-pressed:bg-selected aria-pressed:font-medium aria-pressed:text-ink"
                onClick={() => setFilter(id)}
              >
                <Icon size={14} className={tone} />
                {label} <span className="tabular-nums">{count}</span>
              </button>
            );
          })}
          <span className="flex-1" />
          {reviewButton}
        </fieldset>
      )}
      <div className="flex items-center gap-2">
        <h3 className="shrink-0 font-semibold">Linear tickets</h3>
        <span className="min-w-0 flex-1 truncate type-caption text-muted-ink">
          {plan?.projects.map(p => p.name).join(', ')}
        </span>
        <span className="type-caption text-muted-ink">
          {visible.length} of {tickets.length}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={checking}
          title="Refresh ticket status without AI"
          aria-label="Refresh ticket status"
          onClick={onRefresh}
        >
          <RefreshCw className={checking ? 'animate-spin' : 'text-muted-ink'} />
        </Button>
      </div>
      {plan?.warnings.map(w => (
        <p key={w} className="type-caption text-warning-ink">
          {w}
        </p>
      ))}
      <div className="divide-y divide-hairline-soft">
        {visible.map(t => (
          <TicketRow
            key={t.issue.id}
            anchor={'brief-' + t.issue.id}
            issue={t.issue}
            ticket={t}
            thread={threads.find(x => x.issue?.id === t.issue.id)?.id}
            onStart={onStart}
            blockerLinks={
              filter === 'blocked' &&
              t.blockers.map(
                id =>
                  tickets.some(x => x.issue.id === id) && (
                    <Button
                      key={id}
                      size="xs"
                      variant="outline"
                      onClick={() => show(id)}
                    >
                      View {id}
                    </Button>
                  ),
              )
            }
          />
        ))}
        {!visible.length && !checking && (
          <p className="py-3 text-muted-ink">No tickets to show.</p>
        )}
      </div>
    </section>
  );
}

export function TicketRow({
  issue,
  ticket,
  thread,
  onStart,
  anchor,
  blockerLinks,
  children,
}: {
  issue: ProjectTicket['issue'];
  ticket?: ProjectTicket;
  thread?: string;
  onStart?: (issue: ProjectTicket['issue']) => void;
  anchor?: string;
  blockerLinks?: ReactNode;
  children?: ReactNode;
}): ReactNode {
  return (
    <TaskRow
      state={ticket?.state ?? 'unknown'}
      reason={ticket?.reason}
      title={issue.title}
      label={issue.id}
      url={issue.url}
      source="Linear"
      anchor={anchor}
      thread={thread}
      onStart={onStart && (() => onStart(issue))}
      blockerLinks={blockerLinks}
    >
      {children}
    </TaskRow>
  );
}

export function TaskRow({
  state,
  reason,
  title,
  label,
  url,
  source,
  anchor,
  thread,
  onStart,
  blockerLinks,
  children,
}: {
  state: ProjectTicket['state'];
  reason?: string;
  title: string;
  label: string;
  url?: string;
  source: string;
  anchor?: string;
  thread?: string;
  onStart?: () => void;
  blockerLinks?: ReactNode;
  children?: ReactNode;
}): ReactNode {
  const {label: statusLabel, icon: Icon, tone} = states[state];

  return (
    <div className="-mx-1.5 flex items-center gap-3 rounded-md px-2.5 py-2.5 transition-colors hover:bg-floor-hover">
      <Icon size={15} className={cn(tone, 'shrink-0')} />
      {url ? (
        <a
          id={anchor}
          href={url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${label} in ${source}`}
          title={'Open in ' + source}
          className="inline-flex shrink-0 items-center gap-1 type-caption text-muted-ink hover:text-ink hover:underline"
        >
          {label}
          <ExternalLink size={12} />
        </a>
      ) : (
        <span className="shrink-0 whitespace-nowrap type-caption text-muted-ink">
          {label}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate font-medium" title={title}>
        {title}
      </span>
      <span
        className="max-w-[35%] truncate type-caption text-muted-ink"
        title={reason}
      >
        {state === 'blocked' ? reason : statusLabel}
      </span>
      {blockerLinks}
      {thread && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => void host.openThread(thread)}
        >
          Open thread
        </Button>
      )}
      {state === 'ready' && !thread && (
        <Button
          size="xs"
          variant="outline"
          disabled={!onStart}
          onClick={onStart}
        >
          Start work
        </Button>
      )}
      {children}
    </div>
  );
}

function Review({
  data,
  workspaceId,
  groupId,
  onClose,
  onResults,
}: {
  data: ProjectTicketPlan & {name: string; auto: boolean};
  workspaceId: string;
  groupId: string;
  onClose: () => void;
  onResults: (out: ProjectLaunchResult[]) => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function start() {
    if (!ids.length || busy) return;
    setBusy(true);

    try {
      const selected = data.tickets
        .filter(t => ids.includes(t.issue.id))
        .map(t => ({
          issueId: t.issue.id,
          branch: t.branch,
          revision: t.revision,
        }));

      onResults(
        await host.launchProjectTickets(workspaceId, groupId, selected),
      );
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={v => {
        if (!v && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Review plan · {data.name}</DialogTitle>
          <DialogDescription>
            Ordered by readiness, dependencies and priority. Select up to five
            ready tickets. Each starts an agent in a separate local worktree.
            They can run in parallel.{' '}
            {data.auto
              ? 'Each ticket moves to In Progress in Linear when its agent starts.'
              : 'Linear stays unchanged.'}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] divide-y divide-hairline-soft overflow-auto">
          {data.tickets.map(({issue, branch, state, reason}, i) => {
            const checked = ids.includes(issue.id);

            return (
              <div key={issue.id} className="py-3">
                <label className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1"
                    aria-label={'Start ' + issue.id}
                    checked={checked}
                    disabled={
                      busy || state !== 'ready' || (!checked && ids.length >= 5)
                    }
                    onChange={e =>
                      setIds(
                        e.target.checked
                          ? [...ids, issue.id]
                          : ids.filter(id => id !== issue.id),
                      )
                    }
                  />
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    <span className="text-muted-ink">
                      {i + 1}. {issue.id} ·{' '}
                    </span>
                    {issue.title}
                    <span className="mt-1 block type-caption text-muted-ink">
                      {issue.priority && issue.priority + ' · '}
                      {reason}
                    </span>
                    {state === 'ready' && (
                      <code className="type-caption">{branch}</code>
                    )}
                  </span>
                  <span className="type-caption capitalize">{state}</span>
                </label>
                {issue.description && (
                  <details className="ml-6 mt-1 type-caption text-muted-ink">
                    <summary className="cursor-pointer">
                      Ticket description
                    </summary>
                    <p className="whitespace-pre-wrap wrap-anywhere">
                      {issue.description}
                    </p>
                  </details>
                )}
              </div>
            );
          })}
        </div>
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !ids.length} onClick={() => void start()}>
            {busy
              ? 'Rechecking and starting…'
              : 'Approve and start (' + ids.length + ')'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
