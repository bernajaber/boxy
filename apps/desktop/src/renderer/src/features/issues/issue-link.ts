import type {TodoSourceId} from '@n8n-werk/protocol/host-api/todos';
import type {
  LinearIssue,
  LinearStatus,
  LinkedTask,
  ThreadSummary,
  ThreadTaskLink,
} from '@n8n-werk/protocol/host-api/types';

/** The issue a worktree shows: its oldest thread's that has one, or null when none of them is linked. */
export function worktreeIssueId(
  threads: readonly Pick<ThreadSummary, 'createdAt' | 'issue'>[],
): string | null {
  let oldest: {at: number; id: string} | null = null;

  for (const t of threads) {
    const id = t.issue?.id;
    if (id && (!oldest || t.createdAt < oldest.at))
      oldest = {at: t.createdAt, id};
  }

  return oldest?.id ?? null;
}

/** Non-unlinked task links on a thread (excluding Linear when already represented by `thread.issue`). */
export function activeThreadLinks(
  thread: Pick<ThreadSummary, 'links'>,
): ThreadTaskLink[] {
  const seen = new Set<string>();
  const out: ThreadTaskLink[] = [];

  for (const l of thread.links ?? []) {
    if (l.unlinked || l.source === 'linear') continue;
    const k = `${l.source}:${l.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }

  return out;
}

/** Whether a thread has any linked issue or task (Linear, Plain, or any Todo source). */
export function threadHasAnyLink(
  thread: Pick<ThreadSummary, 'issue' | 'links'> | null | undefined,
): boolean {
  if (!thread) return false;

  return Boolean(thread.issue?.id) || activeThreadLinks(thread).length > 0;
}

/** Deduped non-Linear task links across a worktree's threads, oldest thread first. */
export function worktreeTaskLinks(
  threads: readonly Pick<ThreadSummary, 'createdAt' | 'links'>[],
): ThreadTaskLink[] {
  const ordered = [...threads].sort((a, b) => a.createdAt - b.createdAt);
  const seen = new Set<string>();
  const out: ThreadTaskLink[] = [];

  for (const t of ordered) {
    for (const l of activeThreadLinks(t)) {
      const k = `${l.source}:${l.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(l);
    }
  }

  return out;
}

export const linkedTaskKey = (source: TodoSourceId, id: string): string =>
  `${source}:${id}`;

/** The issue & task IDs threads link to, sorted and joined: what says a project's links changed. */
export const linkedIssueIds = (
  threads: readonly Pick<ThreadSummary, 'issue' | 'links'>[],
): string =>
  [
    ...new Set(
      threads.flatMap(t => [
        ...(t.issue?.id ? [t.issue.id] : []),
        ...activeThreadLinks(t).map(l => `${l.source}:${l.id}`),
      ]),
    ),
  ]
    .sort()
    .join(',');

export type StatusKind =
  | 'backlog'
  | 'unstarted'
  | 'progress'
  | 'review'
  | 'blocked'
  | 'done'
  | 'canceled';

/**
 * How Linear draws a status: by its type, with the started ones told apart by name (Review a fuller pie than In
 * Progress), and Blocked by its name whatever its type.
 */
export function statusKind({name, type}: LinearStatus): StatusKind {
  if (/blocked/i.test(name)) return 'blocked';
  if (type === 'completed') return 'done';
  if (type === 'canceled') return 'canceled';
  if (type === 'unstarted') return 'unstarted';
  if (type === 'started') return /review/i.test(name) ? 'review' : 'progress';

  return 'backlog';
}

const SOURCE_LABELS: Record<TodoSourceId, string> = {
  local: 'Boxy',
  todoist: 'Todoist',
  reminders: 'Reminders',
  linear: 'Linear',
  plain: 'Plain',
  github: 'GitHub',
  notion: 'Notion',
  gmail: 'Gmail',
};

export function sourceLabel(source: TodoSourceId): string {
  return SOURCE_LABELS[source] ?? source;
}

/** The chip's tooltip, one fact per line: ID, title, status, assignee, and where a click goes. */
export function issueTooltipLines(issue: LinearIssue): string[] {
  return [
    issue.id,
    issue.title,
    issue.status.name,
    issue.assignee ? `Assigned to ${issue.assignee}` : 'Unassigned',
    'Click to open in Linear',
  ];
}

/** Tooltip lines for a linked task/ticket from Plain or any other Todo source. */
export function taskTooltipLines(task: LinkedTask): string[] {
  const lines: string[] = [
    `${sourceLabel(task.source)} · ${task.key}`,
    task.title,
  ];

  if (task.plain?.customerName || task.plain?.companyName) {
    const who = [task.plain.customerName, task.plain.companyName]
      .filter(Boolean)
      .join(' · ');

    lines.push(task.plain.tier ? `${who} (${task.plain.tier})` : who);
  }

  if (task.status?.name) lines.push(task.status.name);
  if (task.plain?.sla) lines.push(`SLA: ${task.plain.sla}`);
  if (task.url) lines.push(`Click to open in ${sourceLabel(task.source)}`);

  return lines;
}
