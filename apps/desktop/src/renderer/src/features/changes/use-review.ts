import {
  type AgentReviewRun,
  EMPTY_REVIEW,
  type ReviewAsk,
  type ReviewFinding,
  type ReviewFindings,
  type ReviewGuide,
  type ReviewQuestion,
  type ReviewState,
  type SavedQuote,
} from '@n8n-werk/protocol/host-api/review';
import type {DiffScope} from '@n8n-werk/protocol/host-api/types';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {telemetry} from '@/lib/telemetry';

import {
  type NewComment,
  type ReviewComment,
  askedIn,
  newComment,
} from './review';
import {
  type CommentEdits,
  type Draft,
  type ReviewDraft,
  createCommentEdits,
  getReviewDrafts,
  removeReviewDraft,
  startReviewDraft,
  updateReviewDraftText,
} from './review-drafts';
import type {LoadedDiff} from './use-file-diffs';

/** How long changes settle before they're saved, so ticking through files writes once. */
const SAVE_DELAY_MS = 500;

/** A quote as made in the thread; the review gives it its id and time. */
type NewQuote = Omit<SavedQuote, 'id' | 'at'>;

export interface ReviewApi {
  threadId: string | null;
  comments: ReviewComment[];
  drafts: ReviewDraft[];
  startDraft(path: string, draft: Draft): void;
  changeDraft(key: string, text: string): void;
  cancelDraft(key: string): void;
  addComment(key: string, text: string): void;
  /** Adds a comment made some other way than a draft, such as from a question's answer, on the comparison it names. */
  makeComment(comment: ReviewComment): void;
  /** New comments in it get the time they were made, for their place in the thread's tray. */
  setComments: (comments: ReviewComment[]) => void;
  commentEdits: CommentEdits;
  updateComment: (id: string, text: string) => void;
  removeComment: (id: string) => void;
  /** Drops these comments, e.g. once they were posted, keeping any made since. */
  removeComments: (ids: string[]) => void;
  /** Quotes and comments on the thread itself, waiting to go out with the diff comments. */
  quotes: SavedQuote[];
  addQuote: (quote: NewQuote) => SavedQuote;
  updateQuote: (id: string, comment: string) => void;
  removeQuote: (id: string) => void;
  /** Drops the thread's quotes and diff comments both: Clear in the tray, or after they went to the agent. */
  clearAll: () => void;
  viewed: Set<string>;
  setViewed: (viewed: Set<string>) => void;
  toggleViewed: (path: string) => void;
  /** Every changed file in the current scope has a loaded diff (so fingerprints are complete). */
  diffsLoaded: boolean;
  guide: ReviewGuide | null;
  /** The diffs differ from the ones the guide was made from. */
  guideStale: boolean;
  generating: boolean;
  guideError: string | null;
  generateGuide: () => void;
  asks: ReviewAsk[];
  /** Ids of questions still being answered. */
  asking: Set<string>;
  ask: (q: ReviewQuestion & {anchor?: number}) => void;
  /** Asks a follow-up in a question's thread, with the thread so far. */
  reply: (id: string, text: string) => void;
  dismissAsk: (id: string) => void;
  /** The agent review's findings on lines, with what the user decided on each; they come in while it runs. */
  findings: ReviewFindings | null;
  /** The diffs differ from the ones the review was made from. */
  findingsStale: boolean;
  /** The latest agent review, running or finished: a full agent in a hidden thread of its own. */
  agentReview: AgentReviewRun | null;
  /** An agent review is starting or running. */
  reviewing: boolean;
  /** Why the review couldn't start, or why it failed. */
  reviewError: string | null;
  /** Starts an agent review of the changed files, replacing the last one and its findings. */
  runReview: () => void;
  stopReview: () => void;
  /** Adds a finding to the review as a pending comment, dismisses it, or (null) takes that back. */
  decideFinding: (id: string, decision: 'added' | 'dismissed' | null) => void;
}

/** A short fingerprint of the diffs, so a saved guide knows when the files moved on. */
function diffFingerprint(
  diffs: Map<string, LoadedDiff>,
  scope?: DiffScope,
): string {
  let h = 5381;

  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  };

  if (scope) feed(`scope:branch:${scope.base}\0`);

  for (const path of [...diffs.keys()].sort()) {
    const d = diffs.get(path)!;
    feed(path);
    if ('error' in d) continue;
    feed(`\0${d.original.length}\0${d.modified}`);
  }

  return `${diffs.size}-${(h >>> 0).toString(36)}`;
}

/**
 * A thread's review: viewed files, pending comments, its guide and questions, kept by the host with the thread so
 * a reload or a thread switch comes back to them.
 */
export function useReview(
  threadId: string | null,
  diffs: Map<string, LoadedDiff>,
  paths: string[],
  scope?: DiffScope,
  diffsReady = true,
): ReviewApi {
  // All mounted tabs share the same drafts. Typing stays local to the editor.
  const [, refreshDrafts] = useState(0);

  const [commentEditStore] = useState(() =>
    createCommentEdits(() => refreshDrafts(n => n + 1)),
  );

  const commentEdits = useMemo(
    () => commentEditStore.forThread(threadId),
    [commentEditStore, threadId],
  );

  const cancelDraft = (key: string) => {
    removeReviewDraft(threadId, key);
    refreshDrafts(n => n + 1);
  };

  const [status, setStatus] = useState<{
    threadId: string | null;
    generating: boolean;
    guideError: string | null;
    starting: boolean;
    startError: string | null;
  }>({
    threadId: null,
    generating: false,
    guideError: null,
    starting: false,
    startError: null,
  });

  const sameThread = status.threadId === threadId;
  const generating = sameThread ? status.generating : false;
  const guideError = sameThread ? status.guideError : null;
  const starting = sameThread ? status.starting : false;
  const startError = sameThread ? status.startError : null;
  const patchStatus = useCallback(
    (
      tid: string | null,
      patch: Partial<{
        generating: boolean;
        guideError: string | null;
        starting: boolean;
        startError: string | null;
      }>,
    ) =>
      setStatus(prev =>
        prev.threadId === tid
          ? {...prev, ...patch}
          : {
              threadId: tid,
              generating: false,
              guideError: null,
              starting: false,
              startError: null,
              ...patch,
            },
      ),
    [],
  );

  const [asking, setAsking] = useState<Set<string>>(() => new Set());
  const {review, reviewLoaded, setState, latest, update, flush} =
    useReviewStore(threadId);

  // Comments may also disappear when the review is sent or cleared from the tray.
  useEffect(() => {
    if (reviewLoaded) commentEdits.retain(review.comments);
  }, [commentEdits, reviewLoaded, review.comments]);

  const viewed = useMemo(() => new Set(review.viewed), [review.viewed]);
  // Hashing every diff takes tens of milliseconds in a thread that changed many files, so it's worked out only when a
  // guide or review needs comparing or starting, not each time the diffs change, e.g. while a long thread opens.
  const fingerprint = useMemo(() => {
    let hash: string | undefined;

    return () => (hash ??= diffFingerprint(diffs, scope));
  }, [diffs, scope]);

  const loaded =
    diffsReady && paths.length > 0 && paths.every(p => diffs.has(p));

  const generateGuide = () => {
    if (!threadId || generating || !loaded) return;
    patchStatus(threadId, {generating: true, guideError: null});
    host
      .generateReviewGuide(threadId, paths, fingerprint(), scope)
      .then(guide =>
        setState(prev =>
          prev.threadId === threadId
            ? {threadId, review: {...prev.review, guide}}
            : prev,
        ),
      )
      .catch((err: unknown) =>
        patchStatus(threadId, {guideError: ipcErrorMessage(err)}),
      )
      .finally(() => patchStatus(threadId, {generating: false}));
  };

  const agentReview = review.agentReview;
  const reviewing = starting || agentReview?.status === 'running';

  const runReview = () => {
    if (!threadId || reviewing || !loaded) return;
    // Saves decisions made so far first, so the new review's push doesn't race them.
    flush();
    patchStatus(threadId, {starting: true, startError: null});
    const started = fingerprint();
    host
      .startAgentReview(threadId, paths, started, scope)
      .then(run =>
        setState(prev =>
          prev.threadId === threadId &&
          prev.review.agentReview?.reviewThreadId !== run.reviewThreadId
            ? {
                threadId,
                review: {
                  ...prev.review,
                  findings: {
                    fingerprint: started,
                    summary: '',
                    findings: [],
                  },
                  agentReview: run,
                },
              }
            : prev,
        ),
      )
      .catch((err: unknown) =>
        patchStatus(threadId, {startError: ipcErrorMessage(err)}),
      )
      .finally(() => patchStatus(threadId, {starting: false}));
  };

  const stopReview = () => {
    if (!threadId) return;
    host
      .stopAgentReview(threadId)
      .catch((err: unknown) =>
        patchStatus(threadId, {startError: ipcErrorMessage(err)}),
      );
  };

  const decideFinding: ReviewApi['decideFinding'] = (id, decision) =>
    update(r => {
      const f = r.findings?.findings.find(x => x.id === id);
      if (!r.findings || !f) return r;
      // Undoing or changing an added finding takes its pending comment back out.
      let comments = f.commentId
        ? r.comments.filter(c => c.id !== f.commentId)
        : r.comments;

      let next: ReviewFinding = {
        ...f,
        decision: decision ?? undefined,
        commentId: undefined,
      };

      if (decision === 'added') {
        const comment = newComment(findingComment(f, diffs.get(f.path)), scope);

        comments = [...comments, comment];
        next = {...next, commentId: comment.id};
      }

      return {
        ...r,
        comments,
        findings: {
          ...r.findings,
          findings: r.findings.findings.map(x => (x.id === id ? next : x)),
        },
      };
    });

  const send = (
    id: string,
    question: ReviewQuestion,
    apply: (
      a: ReviewAsk,
      result: {answer?: string; error?: string},
    ) => ReviewAsk,
  ) => {
    if (!threadId) return;
    setAsking(prev => new Set(prev).add(id));
    host
      .askReview(threadId, scope ? {...question, scope} : question)
      .then(
        answer => ({answer}),
        (err: unknown) => ({error: ipcErrorMessage(err)}),
      )
      .then(result => {
        setAsking(prev => {
          const next = new Set(prev);
          next.delete(id);

          return next;
        });

        update(r => ({
          ...r,
          asks: r.asks.map(a => (a.id === id ? apply(a, result) : a)),
        }));
      });
  };

  const ask: ReviewApi['ask'] = q => {
    if (!threadId) return;
    const id = crypto.randomUUID();
    update(r => ({...r, asks: [...r.asks, {id, ...q, ...askedIn(scope)}]}));
    const {anchor: _, ...question} = q;
    send(id, question, (a, result) => ({...a, ...result}));
  };

  const reply: ReviewApi['reply'] = (id, text) => {
    const a = latest.current.asks.find(x => x.id === id);
    if (!a || asking.has(id)) return;
    const index = a.replies?.length ?? 0;
    // Only answered turns are context; a failed one adds nothing for the model.
    const earlier = [
      {question: a.question, answer: a.answer},
      ...(a.replies ?? []),
    ].flatMap(t =>
      t.answer ? [{question: t.question, answer: t.answer}] : [],
    );

    update(r => ({
      ...r,
      asks: r.asks.map(x =>
        x.id === id
          ? {...x, replies: [...(x.replies ?? []), {question: text}]}
          : x,
      ),
    }));

    send(
      id,
      {
        question: text,
        stepId: a.stepId,
        path: a.path,
        side: a.side,
        startLine: a.startLine,
        endLine: a.endLine,
        code: a.code,
        earlier,
      },
      (x, result) => ({
        ...x,
        replies: (x.replies ?? []).map((t, i) =>
          i === index ? {...t, ...result} : t,
        ),
      }),
    );
  };

  return {
    threadId,
    comments: review.comments,
    drafts: getReviewDrafts(threadId),
    startDraft: (path, draft) => {
      startReviewDraft(threadId, path, draft);
      refreshDrafts(n => n + 1);
    },
    changeDraft: (key, text) => updateReviewDraftText(threadId, key, text),
    cancelDraft,
    addComment: (key, text) => {
      const target = getReviewDrafts(threadId).find(d => d.key === key);
      if (!target) return;
      const {key: _key, ...where} = target;
      const comment = newComment({...where, text}, scope);

      update(r => ({...r, comments: [...r.comments, comment]}));
      cancelDraft(key);
      telemetry.track('comment_created', {kind: 'diff', action: 'add'});
    },
    makeComment: comment =>
      update(r => ({...r, comments: [...r.comments, comment]})),
    setComments: comments =>
      update(r => {
        const known = new Set(r.comments.map(c => c.id));
        const now = Date.now();

        return {
          ...r,
          comments: comments.map(c =>
            c.at !== undefined || known.has(c.id) ? c : {...c, at: now},
          ),
        };
      }),
    commentEdits,
    updateComment: (id, text) => {
      commentEdits.cancel(id);
      update(r => ({
        ...r,
        comments: r.comments.map(c => (c.id === id ? {...c, text} : c)),
      }));
    },
    removeComment: id =>
      update(r => ({...r, comments: r.comments.filter(c => c.id !== id)})),
    removeComments: ids => {
      const drop = new Set(ids);
      update(r => ({...r, comments: r.comments.filter(c => !drop.has(c.id))}));
    },
    quotes: review.quotes,
    addQuote: quote => {
      const made = {...quote, id: crypto.randomUUID(), at: Date.now()};
      update(r => ({...r, quotes: [...r.quotes, made]}));
      telemetry.track('comment_created', {kind: 'quote', action: 'add'});

      return made;
    },
    updateQuote: (id, comment) =>
      update(r => ({
        ...r,
        quotes: r.quotes.map(q => (q.id === id ? {...q, comment} : q)),
      })),
    removeQuote: id =>
      update(r => ({...r, quotes: r.quotes.filter(q => q.id !== id)})),
    clearAll: () => update(r => ({...r, comments: [], quotes: []})),
    viewed,
    setViewed: next => update(r => ({...r, viewed: [...next]})),
    toggleViewed: path =>
      update(r => ({
        ...r,
        viewed: r.viewed.includes(path)
          ? r.viewed.filter(p => p !== path)
          : [...r.viewed, path],
      })),
    diffsLoaded: loaded,
    guide: review.guide,
    guideStale:
      review.guide !== null &&
      loaded &&
      review.guide.fingerprint !== fingerprint(),
    generating,
    guideError,
    generateGuide,
    asks: review.asks,
    asking,
    ask,
    reply,
    dismissAsk: id =>
      update(r => ({...r, asks: r.asks.filter(a => a.id !== id)})),
    findings: review.findings,
    findingsStale:
      review.findings !== null &&
      loaded &&
      review.findings.fingerprint !== fingerprint(),
    agentReview,
    reviewing,
    reviewError:
      startError ??
      (agentReview?.status === 'failed' ? (agentReview.error ?? null) : null),
    runReview,
    stopReview,
    decideFinding,
  };
}

/** The host's findings, with the decisions made here on the ones it already had. */
function withDecisions(
  host: ReviewFindings | null,
  local: ReviewFindings | null,
): ReviewFindings | null {
  if (!host || !local) return host;
  const decided = new Map(local.findings.map(f => [f.id, f]));

  return {
    ...host,
    findings: host.findings.map(f => {
      const d = decided.get(f.id);

      return d ? {...f, decision: d.decision, commentId: d.commentId} : f;
    }),
  };
}

/** A finding as a pending comment on its lines, in words the agent can act on. */
function findingComment(
  f: ReviewFinding,
  diff: LoadedDiff | undefined,
): NewComment {
  const code =
    diff && !('error' in diff)
      ? diff.modified
          .split('\n')
          .slice(f.startLine - 1, f.endLine)
          .join('\n')
      : '';

  const suggestion = f.suggestion
    ? `\n\nSuggested change:\n\`\`\`\n${f.suggestion}\n\`\`\``
    : '';

  return {
    path: f.path,
    side: 'new',
    startLine: f.startLine,
    endLine: f.endLine,
    anchor: f.endLine,
    code,
    text: `${f.title}. ${f.comment}${suggestion}`,
  };
}

export type ReviewStore = ReturnType<typeof useReviewStore>;

function useReviewStore(threadId: string | null) {
  const [state, setState] = useState<{
    threadId: string | null;
    review: ReviewState;
  }>({threadId: null, review: EMPTY_REVIEW});

  const reviewLoaded = threadId !== null && state.threadId === threadId;
  const review = reviewLoaded ? state.review : EMPTY_REVIEW;
  const latest = useRef(review);
  const current = useRef(threadId);
  useLayoutEffect(() => {
    latest.current = review;
    current.current = threadId;
  });

  // Once unmounted nothing renders this store, so a late change (a send that finished after its view closed) is
  // applied to the host's latest review instead of saving this stale copy over it.
  useLayoutEffect(
    () => () => {
      current.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!threadId) return undefined;
    let live = true;
    void host
      .getReview(threadId)
      .catch(() => EMPTY_REVIEW)
      .then(r => live && setState({threadId, review: r}));

    // The agent review runs on the host: its progress and findings come in as it goes. Decisions made here and not yet
    // saved win over the host's.
    const off = host.onReviewChanged(({threadId: id, review: r}) => {
      if (!live || id !== threadId) return;
      setState(prev =>
        prev.threadId === threadId
          ? {
              threadId,
              review: {
                ...prev.review,
                findings: withDecisions(r.findings, prev.review.findings),
                agentReview: r.agentReview,
              },
            }
          : prev,
      );
    });

    return () => {
      live = false;
      off();
    };
  }, [threadId]);

  // Saves after changes settle; a pending save still goes out when the thread changes.
  const pending = useRef<{threadId: string; timer: number} | null>(null);
  const flush = useCallback(() => {
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.timer);
    pending.current = null;
    void host.saveReview(p.threadId, latest.current).catch(() => {});
  }, []);

  useLayoutEffect(() => flush, [threadId, flush]);

  const update = useCallback(
    (change: (r: ReviewState) => ReviewState) => {
      // A late answer for a thread no longer open goes straight to that thread's file.
      if (!threadId) return;

      if (current.current !== threadId) {
        void host
          .getReview(threadId)
          .then(r => host.saveReview(threadId, change(r)))
          .catch(() => {});

        return;
      }

      setState(prev =>
        prev.threadId === threadId
          ? {threadId, review: change(prev.review)}
          : prev,
      );

      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = {
        threadId,
        timer: window.setTimeout(flush, SAVE_DELAY_MS),
      };
    },
    [threadId, flush],
  );

  return {threadId, review, reviewLoaded, setState, latest, update, flush};
}
