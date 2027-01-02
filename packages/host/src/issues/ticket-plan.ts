import {createHash} from 'node:crypto';

import type {
  LinearIssue,
  ProjectTicket,
} from '@n8n-werk/protocol/host-api/types';

import {asRecord, asString} from '../mcp-results';
import {parseIssueRef} from './issue-link';

export interface TicketDetail {
  issue: LinearIssue;
  blockers: string[] | null;
  completed: boolean;
  canceled: boolean;
  started: boolean;
  archived: boolean;
  fingerprint: string;
}

/** An absent or unreadable relation list is different from a verified empty list. */
function blockerIds(raw: Record<string, unknown>): string[] | undefined {
  const rows = asRecord(raw.relations)?.blockedBy;
  if (!Array.isArray(rows)) return undefined;
  const ids = new Set<string>();

  for (const item of rows) {
    const row = asRecord(item);
    const id = parseIssueRef(
      asString(row?.identifier) ?? asString(row?.id) ?? asString(item) ?? '',
    );

    if (!id) return undefined;
    ids.add(id);
  }

  return [...ids].sort();
}

const CLOSED = new Set(['completed']);
const OPEN = new Set(['started', 'unstarted', 'backlog', 'triage']);
const BLOCKED_STATUS_NAMES = new Set([
  'blocked',
  'bloqueado',
  'bloqueada',
  'impedido',
  'impedida',
]);

export function normalizeStatusName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function isBlockedStatusName(name: string): boolean {
  return BLOCKED_STATUS_NAMES.has(normalizeStatusName(name));
}

function classify(
  {issue, completed, canceled, started, archived, blockers}: TicketDetail,
  statuses: Map<string, string>,
): Pick<ProjectTicket, 'state' | 'reason'> {
  const type = issue.status.type;
  if (type === 'completed' || completed)
    return {state: 'done', reason: 'Completed in Linear.'};
  if (type === 'canceled' || canceled)
    return {state: 'canceled', reason: 'Canceled in Linear.'};
  if (isBlockedStatusName(issue.status.name))
    return {state: 'blocked', reason: 'Marked blocked in Linear.'};
  if (type === 'started' || started)
    return {state: 'active', reason: 'In progress in Linear.'};
  if (!blockers)
    return {state: 'unknown', reason: 'Could not verify Linear dependencies.'};
  const unknown = blockers.filter(id => {
    const status = statuses.get(id) ?? '';

    return !CLOSED.has(status) && !OPEN.has(status) && status !== 'canceled';
  });

  if (unknown.length)
    return {
      state: 'unknown',
      reason: 'Unverified blockers: ' + unknown.join(', '),
    };
  const dead = blockers.filter(id => statuses.get(id) === 'canceled');
  const pending = blockers.filter(id => OPEN.has(statuses.get(id) ?? ''));

  if (dead.length) {
    const detail = pending.length
      ? `; waiting on ${pending.join(', ')}`
      : ' (needs triage).';

    return {
      state: 'blocked',
      reason: `Blocked by canceled ${dead.join(', ')}${detail}`,
    };
  }

  if (pending.length)
    return {state: 'blocked', reason: 'Waiting on ' + pending.join(', ')};
  if (archived || (type !== 'unstarted' && type !== 'backlog'))
    return {state: 'unknown', reason: 'Not verified as available in Linear.'};

  return {
    state: 'ready',
    reason: blockers.length ? 'All blockers are closed.' : 'No blockers.',
  };
}

const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low'];

/** Keep revision sensitivity to all relation changes without storing raw Linear metadata. */
export function ticketDetail(
  issue: LinearIssue,
  raw: Record<string, unknown>,
): TicketDetail {
  const value = asRecord(raw.priority)?.value ?? raw.priority;
  const priority = typeof value === 'number' && PRIORITIES[value - 1];

  return {
    issue: !issue.priority && priority ? {...issue, priority} : issue,
    blockers: blockerIds(raw) ?? null,
    completed: Boolean(raw.completedAt),
    canceled: Boolean(raw.canceledAt),
    started: Boolean(raw.startedAt),
    archived: Boolean(raw.archivedAt),
    fingerprint: createHash('sha256')
      .update(
        JSON.stringify({updatedAt: raw.updatedAt, relations: raw.relations}),
      )
      .digest('hex'),
  };
}

/** A JSON store may reorder object keys between refresh and launch. */
export function revisionJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    const row = asRecord(item);

    return row
      ? Object.fromEntries(
          Object.keys(row)
            .sort()
            .map(key => [key, row[key]]),
        )
      : item;
  });
}

const ORDER: ProjectTicket['state'][] = [
  'ready',
  'active',
  'blocked',
  'unknown',
  'done',
  'canceled',
];

export function orderTickets(
  details: TicketDetail[],
  statuses: Map<string, string>,
  scope: string,
): ProjectTicket[] {
  const remaining = details.map(detail => {
    const {issue, fingerprint, blockers} = detail;
    const priority = PRIORITIES.indexOf(issue.priority ?? '');
    const branch = 'boxy/' + issue.id.toLowerCase();
    const {state, reason} = classify(detail, statuses);
    const revision = createHash('sha256')
      .update(scope)
      .update(
        revisionJson({
          issue,
          branch,
          state,
          fingerprint,
          dependencies: blockers?.map(id => [id, statuses.get(id)]),
        }),
      )
      .digest('hex');

    return {
      issue,
      branch,
      state,
      reason,
      blockers: blockers ?? [],
      revision,
      priority: priority < 0 ? PRIORITIES.length : priority,
    };
  });

  remaining.sort(
    (a, b) =>
      ORDER.indexOf(a.state) - ORDER.indexOf(b.state) ||
      a.priority - b.priority ||
      a.issue.id.localeCompare(b.issue.id),
  );

  // Emit each open prerequisite before its dependents. Cycles stay blocked, in priority order.
  const pending = new Set(
    remaining
      .filter(
        t =>
          !CLOSED.has(t.issue.status.type) &&
          t.issue.status.type !== 'canceled',
      )
      .map(t => t.issue.id),
  );

  const ordered: ProjectTicket[] = [];

  while (remaining.length) {
    const index = remaining.findIndex(
      t => !t.blockers.some(id => pending.has(id)),
    );

    const [next] = remaining.splice(Math.max(0, index), 1);
    if (!next) break;
    const {priority: _priority, ...ticket} = next;
    pending.delete(ticket.issue.id);
    ordered.push(ticket);
  }

  return ordered;
}
