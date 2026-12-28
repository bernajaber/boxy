import {useSyncExternalStore} from 'react';

/** The commit message being written for a checkout. */
export interface CommitDraft {
  text: string;
  /** A model suggested it. */
  generated: boolean;
  /** A model is writing one now. */
  writing: boolean;
}

const EMPTY: CommitDraft = {text: '', generated: false, writing: false};

/**
 * Drafts by checkout, kept outside the panel: it stays mounted while other threads open, and one checkout's message
 * must not be committed in another. Kept in memory only, until the app quits.
 */
const drafts = new Map<string | null, CommitDraft>();
const listeners = new Set<() => void>();

export const getCommitDraft = (checkout: string | null): CommitDraft =>
  drafts.get(checkout) ?? EMPTY;

export function setCommitDraft(
  checkout: string | null,
  change: Partial<CommitDraft>,
): void {
  drafts.set(checkout, {...getCommitDraft(checkout), ...change});
  for (const l of listeners) l();
}

/** Fills the checkout's draft with what `suggest` answers, also when another checkout is on screen by then. */
export async function suggestCommitDraft(
  checkout: string | null,
  suggest: () => Promise<string>,
): Promise<void> {
  setCommitDraft(checkout, {writing: true});

  try {
    setCommitDraft(checkout, {text: await suggest(), generated: true});
  } finally {
    setCommitDraft(checkout, {writing: false});
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => void listeners.delete(listener);
};

export const useCommitDraft = (checkout: string | null): CommitDraft =>
  useSyncExternalStore(subscribe, () => getCommitDraft(checkout));
