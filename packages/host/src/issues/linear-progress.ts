import type {LinearStatus} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {asRecord, asString, parseJsonLoose} from '../mcp-results';
import {mcpConnectionState} from '../todos/adapters';
import {parseIssueRef} from './issue-link';
import {parseIssue, parseStatuses} from './issue-service';
import {
  isBlockedStatusName,
  normalizeStatusName,
  ticketDetail,
} from './ticket-plan';

export type LinearProgressTarget = 'started' | 'review' | 'completed';

const PROGRESS_RE =
  /\b(in progress|progress|em andamento|em progresso|fazendo|doing|working)\b/;

const REVIEW_RE =
  /\b(in review|code review|pr review|review|em revisao|revisao|revisar)\b/;

const DONE_RE =
  /\b(done|concluido|concluida|feito|feita|finalizado|finalizada|completo|completa|shipped|entregue)\b/;

function uniqueMatch(statuses: LinearStatus[]): LinearStatus | undefined {
  return statuses.length === 1 ? statuses[0] : undefined;
}

function hasDuplicateNames(statuses: LinearStatus[]): boolean {
  const seen = new Set<string>();

  for (const s of statuses) {
    const key = normalizeStatusName(s.name);
    if (seen.has(key)) return true;
    seen.add(key);
  }

  return false;
}

/** Resolve the team's destination workflow state from `status.type` and localized/custom names. */
export function resolveTargetStatus(
  statuses: LinearStatus[],
  target: LinearProgressTarget,
): LinearStatus | undefined {
  if (target === 'started') {
    const candidates = statuses.filter(
      s =>
        s.type === 'started' &&
        !isBlockedStatusName(s.name) &&
        !REVIEW_RE.test(normalizeStatusName(s.name)),
    );

    if (!candidates.length || hasDuplicateNames(candidates)) return undefined;
    const named = candidates.filter(s =>
      PROGRESS_RE.test(normalizeStatusName(s.name)),
    );

    if (named.length > 0) return uniqueMatch(named);

    return candidates[0];
  }

  if (target === 'review') {
    const candidates = statuses.filter(
      s =>
        s.type === 'started' &&
        !isBlockedStatusName(s.name) &&
        REVIEW_RE.test(normalizeStatusName(s.name)),
    );

    return uniqueMatch(candidates);
  }

  const completed = statuses.filter(s => s.type === 'completed');
  if (!completed.length || hasDuplicateNames(completed)) return undefined;
  if (completed.length === 1) return completed[0];
  const named = completed.filter(s =>
    DONE_RE.test(normalizeStatusName(s.name)),
  );

  if (named.length > 0) return uniqueMatch(named);

  return completed[0];
}

/** Best-effort: only advance an unchanged issue through its team's explicit workflow. */
export async function advanceLinearIssue(
  ctx: Pick<AppContext, 'mcpService' | 'todos'>,
  id: string,
  target: LinearProgressTarget,
): Promise<boolean> {
  const mcp = ctx.mcpService;
  // Same server the cache and issue service read through, so the write reaches the account that was read.
  const server = ctx.todos?.linearServer() ?? 'linear';
  if (
    !mcp ||
    parseIssueRef(id) !== id ||
    mcpConnectionState(mcp, server) !== 'connected'
  )
    return false;

  const read = async (tool: string, args: Record<string, unknown>) => {
    const result = await mcp.callToolRaw(server, tool, args);

    return result.ok && !result.needsAuth
      ? parseJsonLoose(result.text, result.structuredContent)
      : null;
  };

  const team = id.split('-')[0];

  const current = async () => {
    const raw = asRecord(await read('get_issue', {id, includeRelations: true}));
    const issue = parseIssue(raw, '');
    if (!raw || !issue || issue.id !== id || issue.team.key !== team) return;

    // The display parser defaults missing types to unstarted. Never use that fallback to authorize a write.
    const state = asRecord(raw.state) ?? asRecord(raw.status);
    const type = asString(state?.type) ?? asString(raw.statusType);
    const name = normalizeStatusName(issue.status.name);
    const detail = ticketDetail(issue, raw);
    if (
      (raw.statusType != null && raw.statusType !== type) ||
      (typeof raw.status === 'string' &&
        normalizeStatusName(raw.status) !== name) ||
      detail.archived ||
      detail.completed ||
      detail.canceled ||
      !detail.blockers ||
      raw.archived ||
      raw.blocked ||
      isBlockedStatusName(name) ||
      name === 'unknown'
    )
      return;

    if (target === 'started') {
      if (detail.started || (type !== 'backlog' && type !== 'unstarted'))
        return;
    } else if (type !== 'started') {
      return;
    }

    return {
      name,
      type,
      blockers: detail.blockers,
      fingerprint: detail.fingerprint,
    };
  };

  try {
    const before = await current();
    if (!before || before.blockers.length > 25) return false;
    const statuses = parseStatuses(await read('list_issue_statuses', {team}));
    const source = statuses.filter(
      s => normalizeStatusName(s.name) === before.name,
    );

    const destination = resolveTargetStatus(statuses, target);

    if (
      source.length !== 1 ||
      source[0]?.type !== before.type ||
      !destination ||
      normalizeStatusName(destination.name) === before.name
    )
      return false;

    if (target === 'review') {
      const startedState = resolveTargetStatus(statuses, 'started');
      if (
        !startedState ||
        normalizeStatusName(startedState.name) !== before.name
      )
        return false;
    }

    // Linear retains dependency links after the blocker closes. Canceled blockers stay dead-blockers (E1).
    for (const blocker of before.blockers) {
      const issue = parseIssue(await read('get_issue', {id: blocker}), '');
      if (issue?.id !== blocker || issue.status.type !== 'completed')
        return false;
    }

    // save_issue lacks a conditional write. Recheck after all other MCP calls, without retrying on conflict.
    const latest = await current();
    if (
      !latest ||
      latest.name !== before.name ||
      latest.type !== before.type ||
      latest.fingerprint !== before.fingerprint
    )
      return false;
    const saved = await mcp.callToolRaw(server, 'save_issue', {
      id,
      state: destination.name,
    });

    return saved.ok && !saved.needsAuth;
  } catch {
    return false;
  }
}
