import type {
  CommentOp,
  CommentThread,
} from '@n8n-werk/protocol/host-api/comments';
import {useEffect, useState, useSyncExternalStore} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

/** What the agent is called on pins and buttons. */
export const AGENT_NAME = 'Boxy';

// ---------- a thread's comments, shared by its tabs and cards ----------

const EMPTY: CommentThread[] = [];
const cache = new Map<string, CommentThread[]>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

const subscribe = (l: () => void) => {
  listeners.add(l);

  return () => listeners.delete(l);
};

/**
 * The comment threads of a thread, loaded again whenever `revision` changes: the agent answers with a tool call,
 * so a change in the transcript is when they may have changed.
 */
export function useThreadComments(
  threadId: string | null,
  revision: string | undefined,
): CommentThread[] {
  useEffect(() => {
    if (!threadId) return;
    let live = true;
    host.listComments(threadId).then(
      threads => {
        if (!live) return;
        cache.set(threadId, threads);
        emit();
      },
      () => {},
    );

    return () => {
      live = false;
    };
  }, [threadId, revision]);

  return useSyncExternalStore(subscribe, () =>
    threadId ? (cache.get(threadId) ?? EMPTY) : EMPTY,
  );
}

export async function editThreadComments(
  threadId: string,
  op: CommentOp,
): Promise<CommentThread[] | null> {
  try {
    const threads = await host.editComments(threadId, op);
    cache.set(threadId, threads);
    emit();

    return threads;
  } catch (err) {
    notify(`Couldn't save the comment: ${ipcErrorMessage(err)}`, 'error');

    return null;
  }
}

const SEND_NOW_KEY = 'loop.commentSendNow';

/** The "Send to Loop" tick in the comment box: on by default, and kept as the user last left it. */
export function useSendNow(): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => localStorage.getItem(SEND_NOW_KEY) !== '0');

  return [
    v,
    next => {
      localStorage.setItem(SEND_NOW_KEY, next ? '1' : '0');
      setV(next);
    },
  ];
}
