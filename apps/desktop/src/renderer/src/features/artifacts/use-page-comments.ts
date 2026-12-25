import {
  awaitsReply,
  type CommentAnchor,
  commentsMessage,
  type CommentThread,
  isUnsent,
} from '@n8n-werk/protocol/host-api/comments';
import {useContext, useRef, useState} from 'react';

import {notify} from '@/lib/notify';

import {
  AGENT_NAME,
  editThreadComments,
  useThreadComments,
} from './comment-store';
import {CommentsRevisionContext, useArtifacts} from './context';

/**
 * Where a pin is in the page's viewport, as the page reports it; `found: false` when its element is gone, `hidden`
 * when it is there but not drawn.
 */
export interface Place {
  x: number;
  y: number;
  found: boolean;
  hidden?: boolean;
}

/** Where a sent comment is: the agent works on it now, or it waits behind the response that runs. */
export type Progress = 'working' | 'waiting';

/** Counts the sends, so each one's queue key is its own and never replaces another. */
let sends = 0;

/** The queue key each sent comment went with, to tell one that waits in the queue from one the agent works on. */
const sentKeys = new Map<string, string>();

/**
 * The comments on one page of an artifact, and what the user does with them in its tab: comment mode, the comment
 * being written, the open thread, and sending to the agent. `enabled` is false where the tab can't comment (on
 * mobile, or comparing versions); comments also need a thread and a way to send to it.
 */
export function usePageComments({
  group,
  page,
  pageLabel,
  title,
  version,
  enabled,
}: {
  group: string;
  page: string;
  /** The page's label, when the version has several. */
  pageLabel?: string;
  title: string;
  version: number;
  enabled: boolean;
}) {
  const {threadId, fix} = useArtifacts();
  const commentsRevision = useContext(CommentsRevisionContext);
  const threads = useThreadComments(threadId, commentsRevision).filter(
    t => t.group === group && t.page === page,
  );

  const canComment = enabled && !!threadId && !!fix;
  const [commenting, setCommenting] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [draft, setDraft] = useState<CommentAnchor | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [places, setPlaces] = useState<Map<string, Place>>(new Map());
  const [reveal, setReveal] = useState<{id: string} | null>(null);
  // A send still on its way, so a double click doesn't send the same comments twice.
  const sending = useRef(false);

  // Another page or version is shown in the same tab: what was picked or open on the last one doesn't carry over.
  const shown = `${group}\n${page}\n${version}`;
  const [lastShown, setLastShown] = useState(shown);

  if (lastShown !== shown) {
    setLastShown(shown);
    setDraft(null);
    setActiveId(null);
    setPlaces(new Map());
    setReveal(null);
  }

  const open = threads.filter(t => t.status === 'open');
  const unsent = open.filter(isUnsent);

  const progress = (t: CommentThread): Progress | null => {
    if (!fix || !awaitsReply(t)) return null;
    const key = sentKeys.get(t.id);
    if (!key) return null;
    if (fix.queued(key)) return 'waiting';

    // Only while the turn that carried it runs: a later turn is not working on it.
    return fix.running(key) ? 'working' : null;
  };

  const send = async (list: CommentThread[]) => {
    if (!threadId || !fix || !list.length || sending.current) return;
    sending.current = true;

    try {
      const key = `loop-comments:${++sends}`;
      const queues = fix.busy;
      const message = commentsMessage(title, version, list, {
        file: page,
        label: pageLabel,
      });

      // Marked sent only once the message went out or into the queue; else the comments stay unsent to send again.
      if (!(await fix.send(message, key))) return;
      for (const t of list) sentKeys.set(t.id, key);
      await editThreadComments(threadId, {
        op: 'sent',
        ids: list.map(t => t.id),
      });

      const what =
        list.length === 1 ? 'The comment' : `${list.length} comments`;

      notify(
        queues
          ? `${what} will go to ${AGENT_NAME} after the current response`
          : `${what} went to ${AGENT_NAME}`,
      );
    } finally {
      sending.current = false;
    }
  };

  return {
    canComment,
    threads,
    openCount: open.length,
    resolvedCount: threads.length - open.length,
    unsent,
    working: open.filter(t => progress(t) === 'working').length,
    waiting: open.filter(t => progress(t) === 'waiting').length,
    progress,
    commenting: canComment && commenting,
    showResolved,
    toggleShowResolved: () => setShowResolved(v => !v),
    draft,
    activeId,
    places,
    reveal,
    setPlaces,
    setActiveId,

    toggleCommenting() {
      setCommenting(c => !c);
      setDraft(null);
    },

    /** The user clicked the page in comment mode: a new comment goes there. */
    pick(anchor: CommentAnchor) {
      setActiveId(null);
      setDraft(anchor);
    },

    cancelDraft: () => setDraft(null),

    /** Opens a thread from the panel and scrolls the page to its pin. */
    show(id: string) {
      setDraft(null);

      if (threads.find(t => t.id === id)?.status === 'resolved') {
        setShowResolved(true);
      }

      setActiveId(id);
      setReveal({id});
    },

    /** Posts the new comment; comment mode stays on for the next one. */
    async add(text: string, sendNow: boolean) {
      if (!threadId || !draft) return;
      setDraft(null);
      const all = await editThreadComments(threadId, {
        op: 'add',
        group,
        page,
        version,
        anchor: draft,
        text,
      });

      const made = all?.at(-1);
      if (made && sendNow) await send([made]);
    },

    async reply(t: CommentThread, text: string, sendNow: boolean) {
      if (!threadId) return;
      const all = await editThreadComments(threadId, {
        op: 'reply',
        id: t.id,
        text,
      });

      const after = all?.find(x => x.id === t.id);
      if (after && sendNow) await send([after]);
    },

    sendOne: (t: CommentThread) => send([t]),

    sendUnsent: () => send(unsent),

    setStatus(t: CommentThread, status: 'open' | 'resolved') {
      if (!threadId) return;
      void editThreadComments(threadId, {op: 'status', id: t.id, status});
      if (status === 'resolved') setActiveId(null);
    },

    remove(t: CommentThread) {
      if (!threadId) return;
      void editThreadComments(threadId, {op: 'delete', id: t.id});
      setActiveId(null);
    },

    /** Escape closes the open comment first, then leaves comment mode. False when there was nothing to close. */
    escape(): boolean {
      if (draft || activeId) {
        setDraft(null);
        setActiveId(null);

        return true;
      }

      if (canComment && commenting) {
        setCommenting(false);

        return true;
      }

      return false;
    },
  };
}
