import {useMemo, useSyncExternalStore} from 'react';

/** Unsaved edits to a file open in a tab. A file with none has no draft: its tab shows what was read. */
export interface FileDraft {
  /** What the edits started from: the file as it was read, or last saved. */
  base: string;
  /** What's in the editor. */
  text: string;
  /** What the file holds now, when the agent changed it while it had unsaved edits: one of the two has to be picked. */
  theirs?: string;
  /** A file the user is creating: nothing is on disk until it's first saved, so it's unsaved even when empty. */
  created?: boolean;
}

/**
 * Drafts by thread and path, kept outside the tabs so switching threads (which unmounts their tabs) doesn't lose
 * them. Kept in memory only, until the app quits.
 */
const drafts = new Map<string, FileDraft>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (scope: string, path: string) => `${scope}\n${path}`;

export function getDraft(scope: string, path: string): FileDraft | undefined {
  return drafts.get(keyOf(scope, path));
}

/**
 * Sets a file's draft, or drops it (null); a draft with nothing unsaved and nothing to pick is dropped too, unless
 * it's a new file's, which is unsaved until it's on disk.
 */
export function setDraft(
  scope: string,
  path: string,
  draft: FileDraft | null,
): void {
  const key = keyOf(scope, path);
  const keep =
    draft &&
    (draft.text !== draft.base ||
      draft.theirs !== undefined ||
      !!draft.created);

  if (!keep && !drafts.has(key)) return;
  if (keep) drafts.set(key, draft);
  else drafts.delete(key);
  version++;
  for (const l of listeners) l();
}

/**
 * A file's draft once the file is found to hold `text`: null when that's what the draft says too, else with that text to
 * pick from, unless it's the one the edits started from.
 */
export function draftAgainst(draft: FileDraft, text: string): FileDraft | null {
  if (text === draft.text) return null;
  const same = !draft.created && text === draft.base;

  return {...draft, theirs: same ? undefined : text};
}

/** Starts a new file the user named: an empty draft, with nothing on disk until it's saved. A draft it has is kept. */
export function startNewFile(scope: string, path: string): void {
  if (getDraft(scope, path)) return;
  setDraft(scope, path, {base: '', text: '', created: true});
}

/** Moves one key's drafts to another, with the tabs: a new thread's page to the thread it started. */
export function adoptDrafts(from: string, to: string): void {
  const prefix = `${from}\n`;
  // Picked out first, since the moved ones are added to the map being read.
  const moving = [...drafts.keys()].filter(k => k.startsWith(prefix));
  if (moving.length === 0) return;

  for (const key of moving) {
    const draft = drafts.get(key)!;
    drafts.delete(key);
    drafts.set(keyOf(to, key.slice(prefix.length)), draft);
  }

  version++;
  for (const l of listeners) l();
}

function subscribe(fn: () => void) {
  listeners.add(fn);

  return () => listeners.delete(fn);
}

const snapshot = () => version;

/** A file's draft, re-rendering when it changes. */
export function useDraft(scope: string, path: string): FileDraft | undefined {
  useSyncExternalStore(subscribe, snapshot);

  return getDraft(scope, path);
}

/** The paths with unsaved edits in a thread, for the tabs' dots and the question on closing one. */
export function useDirtyPaths(scope: string | null): ReadonlySet<string> {
  const v = useSyncExternalStore(subscribe, snapshot);

  return useMemo(() => {
    void v;
    if (!scope) return new Set();
    const prefix = `${scope}\n`;

    return new Set(
      [...drafts.keys()]
        .filter(k => k.startsWith(prefix))
        .map(k => k.slice(prefix.length)),
    );
  }, [scope, v]);
}

/** Paths of user-created files in a thread that have not been saved to disk yet. */
export function useCreatedPaths(scope: string | null): ReadonlySet<string> {
  const v = useSyncExternalStore(subscribe, snapshot);

  return useMemo(() => {
    void v;
    if (!scope) return new Set();
    const prefix = `${scope}\n`;

    return new Set(
      [...drafts.entries()]
        .filter(([k, d]) => k.startsWith(prefix) && d.created)
        .map(([k]) => k.slice(prefix.length)),
    );
  }, [scope, v]);
}

/** The lines of `after` that differ from `before`, as one range from the first change to the last; null if none. */
export function changedLines(
  before: string,
  after: string,
): {start: number; end: number} | null {
  if (before === after) return null;
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  // Lines only removed leave nothing to mark but the line after the gap.
  const start = Math.min(head + 1, b.length);

  return {start, end: Math.max(start, b.length - tail)};
}
