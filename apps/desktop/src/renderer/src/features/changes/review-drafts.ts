import {viewState} from '../../lib/view-state';
import type {ReviewComment} from './review';

export type Draft = Pick<
  ReviewComment,
  'stage' | 'base' | 'side' | 'startLine' | 'endLine' | 'anchor' | 'code'
>;

/** An in-progress line comment or question, kept per thread so navigating away never loses typed text. */
export interface ReviewDraft extends Draft {
  /** Stable identity for the draft: path + side + line range + anchor. */
  key: string;
  path: string;
  text: string;
}

/** Where unsent review line drafts are kept between runs of the app, in the host's view state. */
const KEY = 'reviewDrafts';

/** How many threads' review drafts are kept in view state; the oldest drop out first. */
const MAX_THREADS = 50;

/** How long typing has to pause before drafts are written to the host. */
const WRITE_DELAY = 300;

export function draftKey(path: string, draft: Draft): string {
  const source = draft.stage ? `${draft.stage}\0${draft.base ?? ''}\0` : '';

  return `${source}${path}\0${draft.side}:${draft.startLine}:${draft.endLine}:${draft.anchor}`;
}

function isReviewDraft(value: unknown): value is ReviewDraft {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;

  return (
    (d.stage === undefined ||
      d.stage === 'staged' ||
      d.stage === 'unstaged' ||
      d.stage === 'branch') &&
    (d.base === undefined || typeof d.base === 'string') &&
    typeof d.key === 'string' &&
    typeof d.path === 'string' &&
    (d.side === 'new' || d.side === 'old') &&
    typeof d.startLine === 'number' &&
    typeof d.endLine === 'number' &&
    typeof d.anchor === 'number' &&
    typeof d.code === 'string' &&
    typeof d.text === 'string'
  );
}

function read(): Map<string, ReviewDraft[]> {
  const parsed = viewState.get(KEY);
  if (typeof parsed !== 'object' || parsed === null) return new Map();

  return new Map(
    Object.entries(parsed).flatMap(([threadId, list]) => {
      const kept = Array.isArray(list)
        ? list.filter(isReviewDraft).filter(d => d.text.trim() !== '')
        : [];

      return kept.length ? [[threadId, kept] as const] : [];
    }),
  );
}

/** Read once view state has loaded, which is before anything renders. */
let loaded: Map<string, ReviewDraft[]> | undefined;
const drafts = () => (loaded ??= read());

/** Unsent review summary notes per thread, kept in memory across page switches. */
const summaries = new Map<string, string>();

/** Unsent follow-up or step question text per key, kept in memory across page switches. */
const askDrafts = new Map<string, string>();

function keep() {
  const kept = [...drafts()]
    .map(([id, list]) => [id, list.filter(d => d.text.trim() !== '')] as const)
    .filter(([, list]) => list.length > 0)
    .slice(-MAX_THREADS);

  viewState.set(
    KEY,
    kept.length ? Object.fromEntries(kept) : undefined,
    WRITE_DELAY,
  );
}

export function getReviewDrafts(threadId: string | null): ReviewDraft[] {
  if (!threadId) return [];

  return drafts().get(threadId) ?? [];
}

/**
 * Opens a draft on `path`'s lines. Any empty draft elsewhere is closed so exploring doesn't leave empty boxes,
 * while drafts with typed text stay open so nothing the user typed is lost.
 */
export function startReviewDraft(
  threadId: string | null,
  path: string,
  draft: Draft,
): ReviewDraft[] {
  const key = draftKey(path, draft);
  const current = threadId ? (drafts().get(threadId) ?? []) : [];
  const existing = current.find(d => d.key === key);
  const kept = current.filter(d => d.key === key || d.text.trim() !== '');
  const next = existing ? kept : [...kept, {key, path, ...draft, text: ''}];

  if (threadId) {
    // Move this thread to the end so recently edited threads stay within MAX_THREADS.
    drafts().delete(threadId);
    drafts().set(threadId, next);
  }

  return next;
}

/** Updates a draft's text without forcing the review page to re-render on every keystroke. */
export function updateReviewDraftText(
  threadId: string | null,
  key: string,
  text: string,
): void {
  if (!threadId) return;
  const list = drafts().get(threadId);
  if (!list) return;
  const target = list.find(d => d.key === key);
  if (!target) return;
  target.text = text;
  drafts().delete(threadId);
  drafts().set(threadId, list);
  keep();
}

export function removeReviewDraft(
  threadId: string | null,
  key: string,
): ReviewDraft[] {
  if (!threadId) return [];
  const next = (drafts().get(threadId) ?? []).filter(d => d.key !== key);
  if (next.length) drafts().set(threadId, next);
  else drafts().delete(threadId);
  keep();

  return next;
}

export function getReviewSummary(threadId: string | null): string {
  return (threadId && summaries.get(threadId)) || '';
}

export function setReviewSummary(threadId: string | null, text: string): void {
  if (!threadId) return;
  if (text) summaries.set(threadId, text);
  else summaries.delete(threadId);
}

export function getAskDraft(key: string): string {
  return askDrafts.get(key) ?? '';
}

export function setAskDraft(key: string, text: string): void {
  if (text) askDrafts.set(key, text);
  else askDrafts.delete(key);
}

export interface CommentEdits {
  get: (id: string) => string | undefined;
  subscribe: (listener: () => void) => () => void;
  start: (comment: Pick<ReviewComment, 'id' | 'text'>) => void;
  change: (id: string, text: string) => void;
  cancel: (id: string) => void;
  retain: (comments: Pick<ReviewComment, 'id'>[]) => void;
}

/** Edits outlive a diff editor and thread switches, but never change the pending comment until Save.
 * Only opening and closing an editor needs to re-render the review. */
export function createCommentEdits(refresh: () => void) {
  const byThread = new Map<string, Map<string, string>>();
  const listeners = new Set<() => void>();

  const threadMap = (threadId: string) => {
    let map = byThread.get(threadId);

    if (!map) {
      map = new Map();
      byThread.set(threadId, map);
    }

    return map;
  };

  return {
    forThread(threadId: string | null): CommentEdits {
      return {
        get: (id: string) =>
          threadId ? byThread.get(threadId)?.get(id) : undefined,
        // Only mounted editors need keystrokes, not the entire review.
        subscribe(listener: () => void) {
          listeners.add(listener);

          return () => {
            listeners.delete(listener);
          };
        },
        start(comment: Pick<ReviewComment, 'id' | 'text'>) {
          if (!threadId) return;
          const edits = threadMap(threadId);
          if (edits.has(comment.id)) return;
          edits.set(comment.id, comment.text);
          refresh();
        },
        change(id: string, text: string) {
          if (!threadId) return;
          const edits = byThread.get(threadId);
          if (!edits?.has(id)) return;
          edits.set(id, text);
          for (const listener of listeners) listener();
        },
        cancel(id: string) {
          if (!threadId) return;
          const edits = byThread.get(threadId);
          if (!edits?.delete(id)) return;
          if (edits.size === 0) byThread.delete(threadId);
          refresh();
        },
        retain(comments: Pick<ReviewComment, 'id'>[]) {
          if (!threadId) return;
          const edits = byThread.get(threadId);
          if (!edits) return;
          const ids = new Set(comments.map(c => c.id));

          for (const id of edits.keys()) {
            if (!ids.has(id)) edits.delete(id);
          }

          if (edits.size === 0) byThread.delete(threadId);
        },
      };
    },
  };
}

/**
 * The ids of the comments open for editing, joined; empty when none is. The edits stay the same object as one opens or
 * closes, so this is what tells a memoized card.
 */
export const openEdits = (
  edits: Pick<CommentEdits, 'get'>,
  comments: Pick<ReviewComment, 'id'>[],
): string =>
  comments
    .filter(c => edits.get(c.id) !== undefined)
    .map(c => c.id)
    .join();
