import {MAX_ANSWER_CHARS} from '@n8n-werk/protocol';
import type {
  ProjectActivity,
  WorkspaceGroup,
  ThreadSummary,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  GitMerge,
  History,
  MessageSquare,
  FlaskConical,
  FilePenLine,
  GitBranch,
  MessageCircleQuestion,
  TriangleAlert,
} from 'lucide-react';
import {useState, useEffect, type ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Textarea} from '@/components/ui/textarea';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {relativeTime, useRelativeTimeTick} from '@/lib/relative-time';
import {viewState} from '@/lib/view-state';

import {findResumeUpdate, groupQuestions} from './catch-up-rows';
import {lastThreadKey, visitKey} from './state';
import {useActivity} from './use-activity';
import {useProjectPrData} from './use-project-pr-data';

interface Props {
  projectId: string;
  group: WorkspaceGroup;
  threads: ThreadSummary[];
  trees: Worktree[];
}
interface Update {
  id: string;
  title: string;
  outcome?: ProjectActivity['outcome'];
  duplicate?: boolean;
  sharedHeadline?: boolean;
  source: string;
  at: number;
  unread: boolean;
  thread?: ThreadSummary;
  url?: string;
}
interface Ask {
  thread: ThreadSummary;
  question: NonNullable<ProjectActivity['question']>;
}
const openThread = (id: string) => void host.openThread(id);
const count = (n: number, word: string) =>
  n + ' ' + word + (n === 1 ? '' : 's');

function duplicates(values: string[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();

  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }

  return repeated;
}

interface Visit {
  firstVisit: number;
  through: number;
  merges: Record<string, number>;
}

function useUpdates({projectId, group, threads, trees}: Props, open: boolean) {
  const key = visitKey(projectId, group.id);
  const [visit, setVisit] = useState<Visit>(() => {
    const saved = viewState.get(key) as Visit | number | undefined;
    if (saved && typeof saved === 'object') return saved;

    return {firstVisit: saved || Date.now(), through: saved || 0, merges: {}};
  });

  useEffect(() => {
    if (!viewState.get(key)) viewState.set(key, visit.firstVisit);
  }, [key, visit.firstVisit]);

  const last = viewState.get(lastThreadKey(projectId, group.id));
  const {prs} = useProjectPrData(projectId, trees);

  const updates: Update[] = [];
  const asks: Ask[] = [];
  const attention: ThreadSummary[] = [];
  const names = new Map(trees.map(t => [t.id, t.name]));
  const idle = threads.filter(t => t.status === 'idle');
  const resume = idle.find(t => t.id === last) ?? idle.find(t => !t.unread);

  const {byId, error, reload} = useActivity(
    projectId,
    group.id,
    threads,
    open,
    resume?.id,
  );

  const repeated = duplicates(threads.map(t => t.title));
  const shared = duplicates(
    [...byId.values()].flatMap(r => (r.outcome ? [r.outcome.title] : [])),
  );

  for (const t of threads) {
    const activity = byId.get(t.id);
    if (t.status === 'waiting') {
      if (activity?.question)
        asks.push({thread: t, question: activity.question});
      else attention.push(t);
    } else if (
      t.failed ||
      t.interrupted ||
      ['waiting', 'sent-back'].includes(t.board?.status ?? '')
    )
      attention.push(t);
    else if (t.status === 'idle')
      updates.push({
        id: t.id,
        title: t.title,
        outcome: activity?.outcome,
        duplicate: repeated.has(t.title),
        sharedHeadline: shared.has(activity?.outcome?.title ?? ''),
        at: t.updatedAt,
        thread: t,
        source: t.worktreeId
          ? (names.get(t.worktreeId) ?? 'Worktree')
          : 'Main checkout',
        unread: t.unread,
      });
  }

  const merged = new Set<string>();

  for (const tree of trees) {
    const pr = prs[tree.id];
    if (!pr?.closedAt || pr.state !== 'merged' || merged.has(pr.url)) continue;
    merged.add(pr.url);
    updates.push({
      id: pr.url,
      title: pr.title,
      source: 'PR #' + pr.number + ' merged · ' + tree.name,
      at: pr.closedAt,
      url: pr.url,
      unread: pr.closedAt > (visit.merges[tree.id] ?? visit.firstVisit),
    });
  }

  updates.sort((a, b) => b.at - a.at);
  const unread = updates.filter(u => u.unread);

  async function mark() {
    const ids = unread.flatMap(u => (u.thread ? [u.thread.id] : []));
    // A slow or failed PR lookup must not inherit another worktree's read time.
    const merges: Record<string, number> = {};

    for (const tree of trees) {
      const pr = prs[tree.id];
      const at =
        pr?.state === 'merged' && pr.closedAt
          ? pr.closedAt
          : visit.merges[tree.id];

      if (at) merges[tree.id] = at;
    }

    const next = {
      ...visit,
      through: Math.max(visit.through, updates[0]?.at ?? 0),
      merges,
    };

    if (ids.length) await host.markThreadsRead(ids, true);
    viewState.set(key, next);
    setVisit(next);
  }

  return {
    updates,
    unread,
    asks,
    attention,
    resume,
    seen: visit.through,
    mark,
    error,
    reload,
  };
}

export function CatchUp(props: Props): ReactNode {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [marking, setMarking] = useState(false);
  const [error, setError] = useState('');
  const {
    updates,
    unread,
    asks,
    attention,
    resume,
    seen,
    mark,
    error: loadError,
    reload,
  } = useUpdates(props, open);

  useRelativeTimeTick();
  const waiting = asks.length + attention.length;
  const caught = waiting + unread.length === 0;
  const shown = history ? updates : unread;
  const questions = groupQuestions(asks);
  const resumeUpdate = findResumeUpdate(updates, resume);
  const rows = resumeUpdate
    ? [...shown.filter(item => item !== resumeUpdate), resumeUpdate]
    : shown;

  const [expanded, setExpanded] = useState<string>();
  const hasHistory = updates.some(
    item => !item.unread && item !== resumeUpdate,
  );

  async function read() {
    setMarking(true);
    setError('');

    try {
      await mark();
      setOpen(false);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setMarking(false);
    }
  }

  const lastSeen = seen ? visitTime(seen) : null;

  return (
    <>
      <button
        className="flex w-full cursor-pointer flex-wrap items-center gap-3 rounded-lg border border-hairline-soft bg-surface-card px-3 py-2.5 text-left text-sm transition-colors hover:bg-floor-hover"
        onClick={() => {
          setHistory(false);
          setExpanded(undefined);
          setOpen(true);
        }}
      >
        {caught ? (
          <Check size={15} className="text-success-ink" />
        ) : (
          <History size={15} className="text-muted-ink" />
        )}
        <span className="font-medium">
          {caught ? 'You’re caught up' : 'Since you last visited'}
        </span>
        {waiting > 0 && (
          <span className="flex items-center gap-1.5 text-[13px]">
            <span className="size-1.5 rounded-full bg-warning-ink" />
            {waiting} awaiting review
          </span>
        )}
        {unread.length > 0 && (
          <span className="text-muted-ink text-[13px]">
            {count(unread.length, 'update')}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1 type-caption">
          {caught ? 'View catch-up' : 'Catch up'}
          <ChevronRight size={14} />
        </span>
      </button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            flush
            className="top-0 right-0 left-auto flex h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 flex-col rounded-none sm:max-w-[490px] wco:top-10 wco:h-[calc(100dvh-2.5rem)] wco:max-h-[calc(100dvh-2.5rem)]"
          >
            <DialogHeader className="border-b border-hairline-soft p-5">
              <DialogTitle>Since you last visited</DialogTitle>
              <DialogDescription>
                {lastSeen && lastSeen + ' · '}
                {props.group.name}
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-ink">
              {loadError && (
                <p role="alert">
                  {loadError}{' '}
                  <Button size="xs" onClick={reload}>
                    Retry
                  </Button>
                </p>
              )}
              {waiting > 0 && (
                <section className="space-y-3">
                  {questions.map(([key, batch]) => (
                    <QuestionPrompt
                      key={key}
                      projectId={props.projectId}
                      groupId={props.group.id}
                      asks={batch}
                      reload={reload}
                    />
                  ))}
                  {attention.map(t => (
                    <button
                      key={t.id}
                      className="flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-floor-hover"
                      onClick={() => openThread(t.id)}
                    >
                      <TriangleAlert
                        size={15}
                        className="shrink-0 text-warning-ink"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{t.title}</span>
                        <span className="type-caption text-muted-ink">
                          {attentionReason(t)}
                        </span>
                      </span>
                      <ArrowUpRight size={14} />
                    </button>
                  ))}
                </section>
              )}
              <section className="space-y-5">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium">
                    {history ? 'Recent history' : 'What changed'}
                  </h3>
                  {hasHistory && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setHistory(!history)}
                    >
                      {history ? 'Hide history' : 'Show history'}
                    </Button>
                  )}
                </div>
                <div className="divide-y divide-hairline-soft">
                  {rows.map(item => (
                    <UpdateRow
                      key={item.id}
                      item={item}
                      resume={resumeUpdate === item}
                      expanded={expanded === item.id}
                      onToggle={() =>
                        setExpanded(expanded === item.id ? undefined : item.id)
                      }
                    />
                  ))}
                </div>
                {!rows.length && (
                  <p className="text-muted-ink">No new updates.</p>
                )}
              </section>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-hairline-soft p-4">
              {error && (
                <span role="alert" className="text-danger">
                  {error}
                </span>
              )}
              {!unread.length && (
                <Button onClick={() => setOpen(false)}>Close</Button>
              )}
              {unread.length > 0 && (
                <Button disabled={marking} onClick={() => void read()}>
                  Mark updates as read
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function attentionReason(t: ThreadSummary) {
  if (t.status === 'waiting') return 'Open the thread to review the request';
  if (t.failed) return 'Last turn failed';
  if (t.interrupted) return 'Turn interrupted';

  return 'Board review required';
}

function visitTime(at: number) {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, {timeStyle: 'short'});

  return (
    (date.toDateString() === new Date().toDateString()
      ? 'Today'
      : date.toLocaleDateString()) +
    ', ' +
    time
  );
}

function age(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes > 0 && minutes < 60) return minutes + ' min ago';
  if (minutes >= 60 && minutes < 1440)
    return Math.floor(minutes / 60) + 'h ago';

  return relativeTime(at);
}

function UpdateRow({
  item,
  resume,
  expanded,
  onToggle,
}: {
  item: Update;
  resume: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const outcome = item.outcome;
  const label = item.duplicate ? item.title + ' · ' + item.source : item.title;
  const source = item.thread
    ? item.thread.title + ' · ' + item.source
    : item.source;

  const title = item.sharedHeadline ? label : (outcome?.title ?? label);
  if (resume)
    return (
      <div className="flex items-center gap-3 py-3">
        <GitBranch size={15} className="shrink-0 text-muted-ink" />
        <div className="min-w-0 flex-1">
          <p className="wrap-anywhere">{label}</p>
          <span className="type-caption text-muted-ink wrap-anywhere">
            {outcome?.next ??
              outcome?.detail ??
              (item.duplicate ? relativeTime(item.at) : item.source)}
          </span>
        </div>
        <Button size="xs" variant="ghost" onClick={() => openThread(item.id)}>
          Resume thread
          <ArrowRight />
        </Button>
      </div>
    );
  const icons = {
    test: FlaskConical,
    change: FilePenLine,
    decision: MessageCircleQuestion,
    other: MessageSquare,
  };

  const Icon = item.thread ? icons[outcome?.kind ?? 'other'] : GitMerge;

  return (
    <div>
      <button
        onClick={onToggle}
        className="flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-3 text-left transition-colors hover:bg-floor-hover"
        aria-expanded={expanded}
      >
        <Icon
          size={15}
          className={
            item.thread
              ? 'shrink-0 text-warning-ink'
              : 'shrink-0 text-success-ink'
          }
        />
        <span className="min-w-0 flex-1 wrap-anywhere">{title}</span>
        <span className="type-caption text-muted-ink">{age(item.at)}</span>
        <ChevronRight size={13} className={expanded ? 'rotate-90' : ''} />
      </button>
      {expanded && (
        <div className="space-y-2 pb-3 pl-7 text-muted-ink">
          {outcome && <p className="wrap-anywhere">{outcome.detail}</p>}
          {item.thread && (
            <button
              className="inline-flex items-center gap-1 text-left hover:text-ink"
              onClick={() => openThread(item.id)}
            >
              {source}
              <ArrowUpRight size={13} />
            </button>
          )}
          {item.url && (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 hover:text-ink"
            >
              {source}
              <ArrowUpRight size={13} />
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function QuestionPrompt({
  projectId,
  groupId,
  asks,
  reload,
}: {
  projectId: string;
  groupId: string;
  asks: Ask[];
  reload: () => void;
}) {
  const [replying, setReplying] = useState(false);

  return (
    <>
      <div className="flex items-center gap-3 py-2">
        <MessageCircleQuestion
          size={16}
          className="shrink-0 text-warning-ink"
        />
        <div className="min-w-0 flex-1">
          <span className="font-medium wrap-anywhere">
            {asks[0]?.question.prompt}
          </span>
          <span className="ml-2 type-caption text-muted-ink">
            {count(asks.length, 'agent')} waiting
          </span>
        </div>
        <Button size="sm" variant="outline" onClick={() => setReplying(true)}>
          Review & reply
          <ArrowRight />
        </Button>
      </div>
      {replying && (
        <Dialog open onOpenChange={setReplying}>
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>Review & reply</DialogTitle>
              <DialogDescription>
                Select the questions that should receive the same answer.
              </DialogDescription>
            </DialogHeader>
            <Questions
              projectId={projectId}
              groupId={groupId}
              asks={asks}
              onSent={() => {
                reload();
                setReplying(false);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function Questions({
  projectId,
  groupId,
  asks,
  onSent,
}: {
  projectId: string;
  groupId: string;
  asks: Ask[];
  onSent: () => void;
}) {
  const [selected, select] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const targets = asks.filter(a =>
    selected.includes(a.thread.id + ':' + a.question.requestId),
  );

  async function send() {
    if (busy || !targets.length || !text.trim()) return;
    setBusy(true);
    setError('');

    try {
      const out = await host.replyProjectQuestions(
        projectId,
        groupId,
        targets.map(a => ({
          threadId: a.thread.id,
          requestId: a.question.requestId,
        })),
        text.trim(),
      );

      const errors = out.filter(r => r.error);
      select(
        targets
          .filter(a => errors.some(r => r.threadId === a.thread.id))
          .map(a => a.thread.id + ':' + a.question.requestId),
      );

      if (errors.length) setError(errors.map(r => r.error).join(' '));
      else onSent();
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {asks.map(({thread, question: q}) => (
        <div key={thread.id + ':' + q.requestId} className="space-y-1">
          <label className="flex items-start gap-2">
            <input
              className="mt-1"
              type="checkbox"
              disabled={busy}
              checked={selected.includes(thread.id + ':' + q.requestId)}
              onChange={e =>
                select(
                  e.target.checked
                    ? [...selected, thread.id + ':' + q.requestId]
                    : selected.filter(
                        id => id !== thread.id + ':' + q.requestId,
                      ),
                )
              }
            />
            <span className="wrap-anywhere">{q.prompt}</span>
          </label>
          <button
            onClick={() => openThread(thread.id)}
            className="ml-5 inline-flex items-center gap-1 text-muted-ink type-caption"
          >
            {thread.title}
            <ArrowUpRight size={12} />
          </button>
          {q.details && (
            <details className="ml-5 type-caption text-muted-ink">
              <summary className="cursor-pointer">Question details</summary>
              <p className="whitespace-pre-wrap wrap-anywhere">{q.details}</p>
            </details>
          )}
        </div>
      ))}
      {targets.length > 0 && (
        <>
          <Textarea
            aria-label="Your reply"
            maxLength={MAX_ANSWER_CHARS}
            value={text}
            onChange={e => setText(e.target.value)}
            placeholder="Answer the selected questions…"
          />
          <Button
            size="sm"
            disabled={busy || !text.trim()}
            onClick={() => void send()}
          >
            Send to {count(targets.length, 'thread')}
            <ArrowRight />
          </Button>
        </>
      )}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
