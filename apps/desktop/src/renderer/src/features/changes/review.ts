import type {ReviewAsk} from '@n8n-werk/protocol/host-api/review';
import type {ChangeStage, DiffScope} from '@n8n-werk/protocol/host-api/types';

import {formatReviewMessage} from '../../lib/review-message';

/** A comment on lines of a file, waiting to be sent to the agent with the rest of the review. */
export interface ReviewComment {
  id: string;
  path: string;
  /** Reopen the comparison this comment came from, even after its tab closes. */
  stage?: ChangeStage;
  base?: string;
  /** For a comment on the branch, the commit it was at then; its lines may not match a later one. */
  head?: string;
  /** "new" for lines of the file as it is now, "old" for lines the change removed. */
  side: 'new' | 'old';
  /** 1-based lines on that side. */
  startLine: number;
  endLine: number;
  /** The line of the file as it is now that the comment shows under. */
  anchor: number;
  /** The commented lines, so the agent sees what was meant even after the file moves on. */
  code: string;
  text: string;
  /** When it was made, for its place among the thread's quotes in the tray; comments saved before have none. */
  at?: number;
}

/** Where a new comment goes and what it says; the review gives it its id, time and comparison. */
export type NewComment = Omit<ReviewComment, 'id' | 'at'>;

/** The comparison on screen, as recorded on a comment: the branch at its head, or nothing for uncommitted. */
function viewOf(scope: DiffScope | undefined): {
  stage?: 'branch';
  base?: string;
  head?: string;
} {
  return scope
    ? {stage: 'branch', base: scope.base, ...(scope.head && {head: scope.head})}
    : {};
}

/**
 * The comparison on screen, as recorded on a question. Uncommitted is recorded too, so a question saved before views
 * were recorded (no `stage`) can be told apart from one asked on uncommitted lines.
 */
export function askedIn(
  scope: DiffScope | undefined,
): Pick<ReviewAsk, 'stage' | 'base' | 'head'> {
  return scope ? viewOf(scope) : {stage: 'uncommitted'};
}

/** Whether a question shows under these lines of a file in this view: only in the view it was asked in. */
export function askOnLines(
  ask: ReviewAsk,
  path: string,
  branchView: boolean,
): boolean {
  return (
    ask.path === path &&
    ask.startLine !== undefined &&
    ask.stage === (branchView ? 'branch' : 'uncommitted')
  );
}

/**
 * Questions on lines saved before the view they were asked in was recorded. Their lines may be the branch's or
 * uncommitted ones, so they show in a list of their own in either view, never on a file's lines.
 */
export function unrecordedAsks(asks: ReviewAsk[]): ReviewAsk[] {
  return asks.filter(a => a.path !== undefined && a.stage === undefined);
}

/**
 * A comment made now, in the comparison on screen: in the branch view it's on the branch, so it can go to the PR.
 * Every way of making a comment on lines on screen goes through here, so none comes out looking like an uncommitted one.
 */
export function newComment(
  comment: NewComment,
  scope: DiffScope | undefined,
): ReviewComment {
  return {
    ...comment,
    ...(!comment.stage && viewOf(scope)),
    id: crypto.randomUUID(),
    at: Date.now(),
  };
}

/** Things on lines of files, by the file they're on. */
export function byPath<T extends {path: string}>(items: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();

  for (const item of items) {
    const list = grouped.get(item.path);
    if (list) list.push(item);
    else grouped.set(item.path, [item]);
  }

  return grouped;
}

export function lineLabel(c: {
  side: 'new' | 'old';
  startLine: number;
  endLine: number;
}): string {
  const lines =
    c.startLine === c.endLine
      ? `line ${c.startLine}`
      : `lines ${c.startLine}–${c.endLine}`;

  return c.side === 'old'
    ? `Removed ${lines}`
    : lines[0]!.toUpperCase() + lines.slice(1);
}

export function formatReview(
  comments: ReviewComment[],
  summary: string,
): string {
  return formatReviewMessage({
    summary,
    comments: comments.map(c => ({
      path: c.path,
      lines: lineLabel(c).toLowerCase(),
      startLine: c.startLine,
      code: c.code,
      text: c.text,
    })),
  });
}

/** A question's whole thread as a review comment's text, for the agent to act on. */
function askAsComment(ask: ReviewAsk): string {
  const turns = [ask, ...(ask.replies ?? [])];
  const log = turns
    .map(t => `Q: ${t.question}\nA: ${t.answer ?? '(no answer)'}`)
    .join('\n\n');

  return `${turns.at(-1)!.question}\n\n(What I asked while reviewing, and the answers I got:\n${log})`;
}

/**
 * A question on lines of a file, made into a comment on those lines, in the comparison it was asked in rather than the
 * one open now: a question on uncommitted lines stays uncommitted, so it can't land on the PR's same-numbered lines.
 * So does one saved before its view was recorded, as its lines may not be the PR's.
 */
export function askToComment(ask: ReviewAsk, path: string): ReviewComment {
  return {
    ...(ask.stage === 'branch' && {
      stage: 'branch',
      ...(ask.base && {base: ask.base}),
      ...(ask.head && {head: ask.head}),
    }),
    id: crypto.randomUUID(),
    at: Date.now(),
    path,
    side: ask.side ?? 'new',
    startLine: ask.startLine ?? 1,
    endLine: ask.endLine ?? 1,
    anchor: ask.anchor ?? ask.endLine ?? 1,
    code: ask.code ?? '',
    text: askAsComment(ask),
  };
}

/** Why this individual comment can't go on the PR at `reviewedHead`, or null when it can. */
export function commentGithubIssue(
  comment: ReviewComment,
  reviewedHead: string | null | undefined,
): 'uncommitted' | 'earlier commit' | null {
  if (comment.stage !== 'branch') return 'uncommitted';

  if (reviewedHead && comment.head && comment.head !== reviewedHead) {
    return 'earlier commit';
  }

  return null;
}

/** Why the review can't be posted to the PR from here, or null when it can. */
export function githubBlocked(
  prNumber: number,
  branchView: boolean,
  reviewedHead: string | null | undefined,
  comments: ReviewComment[],
): string | null {
  if (!branchView) {
    return `Uncommitted changes aren't in the PR. Switch to PR #${prNumber} to post a review there.`;
  }

  const local = comments.filter(c => c.stage !== 'branch').length;

  if (local > 0) {
    return local === 1
      ? "1 comment is on uncommitted changes, which aren't in the PR. Remove it or send it to the agent."
      : `${local} comments are on uncommitted changes, which aren't in the PR. Remove them or send them to the agent.`;
  }

  if (!reviewedHead) {
    return "Couldn't read which commit the branch is at, so there's nothing to post the review against.";
  }

  const older = comments.filter(c => c.head && c.head !== reviewedHead).length;

  if (older > 0) {
    return older === 1
      ? '1 comment was made on an earlier commit of the branch, so its lines may have moved. Remove it or send it to the agent.'
      : `${older} comments were made on an earlier commit of the branch, so their lines may have moved. Remove them or send them to the agent.`;
  }

  return null;
}
