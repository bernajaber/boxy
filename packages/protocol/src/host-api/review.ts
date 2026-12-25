import {z} from 'zod';

/** The most of a selection (quoted text, commented code) a review keeps. */
export const MAX_SELECTION = 50_000;

/** A review comment waiting to be sent, as the review page keeps it. */
export const SavedReviewComment = z.object({
  id: z.string().max(100),
  path: z.string().min(1).max(4096),
  stage: z.enum(['staged', 'unstaged', 'branch']).optional(),
  base: z.string().max(4096).optional(),
  /** The commit the branch was at when it was made, for a comment on the branch; older saves have none. */
  head: z.string().max(64).optional(),
  side: z.enum(['new', 'old']),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  anchor: z.number().int().min(0),
  code: z.string().max(MAX_SELECTION),
  text: z.string().max(20_000),
  /** When it was made, so it takes its place among the thread's quotes in the tray; older saves have none. */
  at: z.number().optional(),
});

/** Where a quote came from in the thread, which decides how it's labelled and how the agent is told. */
export const QuoteKind = z.enum([
  'reply',
  'message',
  'bot',
  'tool',
  'view',
  'file',
]);
export type QuoteKind = z.infer<typeof QuoteKind>;

/**
 * Something selected in a thread (a reply, the user's message, a tool's output, a card, a file in a side tab), quoted or
 * commented on, waiting to go to the agent with the thread's other comments.
 */
export const SavedQuote = z.object({
  id: z.string().max(100),
  kind: QuoteKind,
  /** For the user, e.g. "Your message" or "`pnpm test` output"; backticks show as code. */
  label: z.string().max(4096),
  /** For the agent, after "### ", e.g. "On your reply". */
  heading: z.string().max(4096),
  /** The selected prose; empty when it's code. */
  quote: z.string().max(MAX_SELECTION),
  /** The selected code: from a code block, or whole lines of a file. */
  code: z
    .object({
      text: z.string().max(MAX_SELECTION),
      lang: z.string().max(40).optional(),
      path: z.string().max(4096).optional(),
      startLine: z.number().int().min(1).optional(),
    })
    .optional(),
  comment: z.string().max(20_000),
  /** Where in the transcript it was selected, so its highlight comes back after a reload: the item, and where in it. */
  anchor: z
    .object({
      itemId: z.string().max(200),
      start: z.number().int().min(0),
      text: z.string().max(MAX_SELECTION),
    })
    .optional(),
  at: z.number(),
});
export type SavedQuote = z.infer<typeof SavedQuote>;

/** The most files a guide's step holds. */
export const MAX_STEP_FILES = 500;

export const ReviewGuideStep = z.object({
  id: z.string().max(100),
  title: z.string().max(300),
  /** Why these files changed together, for the reader to understand before reading the diff. */
  why: z.string().max(4000),
  /** Glue, renames, tests and wiring: read after the core steps, or skimmed. */
  supporting: z.boolean(),
  files: z
    .array(z.object({path: z.string().max(4096), note: z.string().max(1000)}))
    .max(MAX_STEP_FILES),
});
export type ReviewGuideStep = z.infer<typeof ReviewGuideStep>;

/** The changed files put in reading order, story first, for the diff they were made from. */
export const ReviewGuide = z.object({
  /** Of the diffs the guide was made from; another means the files changed since. */
  fingerprint: z.string().max(200),
  steps: z.array(ReviewGuideStep).max(100),
});
export type ReviewGuide = z.infer<typeof ReviewGuide>;

/** How much a review finding matters: must fix before merging, should fix, a nit, or something done well. */
export const FindingSeverity = z.enum(['must', 'should', 'nit', 'good']);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

/** Something the model's review found on lines of the changed files, and what the reviewer did with it. */
export const ReviewFinding = z.object({
  id: z.string().max(100),
  path: z.string().max(4096),
  /** Lines of the file as it is now. */
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  severity: FindingSeverity,
  title: z.string().max(300),
  comment: z.string().max(10_000),
  /** Replacement code for the lines, when the fix is that small. */
  suggestion: z.string().max(20_000).optional(),
  /** Added to the review as a pending comment, or dismissed; unset while undecided. */
  decision: z.enum(['added', 'dismissed']).optional(),
  /** The pending comment it became, so undoing removes it. */
  commentId: z.string().max(100).optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** The model's review of the changes, for the diff it was made from. */
export const ReviewFindings = z.object({
  /** Of the diffs the review was made from; another means the files changed since. */
  fingerprint: z.string().max(200),
  summary: z.string().max(10_000),
  findings: z.array(ReviewFinding).max(200),
});
export type ReviewFindings = z.infer<typeof ReviewFindings>;

/**
 * The agent review: a full agent in a hidden thread of its own (`reviewThreadId`) reads the change, may run commands, and
 * reports findings on lines as it goes. The findings land in `ReviewState.findings`.
 */
export const AgentReviewRun = z.object({
  reviewThreadId: z.string().max(100),
  /** Of the diffs it was started on; another means the files changed since. */
  fingerprint: z.string().max(200),
  /** The changed files it was asked to review; findings only go on these. */
  paths: z.array(z.string().max(4096)).max(10_000),
  startedAt: z.number(),
  status: z.enum(['running', 'done', 'failed', 'stopped']),
  error: z.string().max(4000).optional(),
  /** What it did so far, a line per step ("Read packages/host/src/app.ts", "Ran pnpm test"), newest last. */
  activity: z.array(z.string().max(300)).max(40).default([]),
});
export type AgentReviewRun = z.infer<typeof AgentReviewRun>;

/** A follow-up question in a question's thread, and its answer. */
export const ReviewAskReply = z.object({
  question: z.string().min(1).max(10_000),
  answer: z.string().max(100_000).optional(),
  error: z.string().max(4000).optional(),
});
export type ReviewAskReply = z.infer<typeof ReviewAskReply>;

/** A question about the change, answered on the side; never part of the conversation. */
export const ReviewAsk = z.object({
  id: z.string().max(100),
  question: z.string().min(1).max(10_000),
  /** The step it was asked from, when asked about a step. */
  stepId: z.string().max(100).optional(),
  /**
   * The comparison it was asked in: the branch against `base`, at `head`, or uncommitted changes. A comment made from
   * its answer stays on that comparison, whichever is open by then. Unset on questions saved before it was recorded.
   */
  stage: z.enum(['branch', 'uncommitted']).optional(),
  base: z.string().max(4096).optional(),
  head: z.string().max(64).optional(),
  /** The lines it was asked on, when asked on lines. */
  path: z.string().max(4096).optional(),
  side: z.enum(['new', 'old']).optional(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  anchor: z.number().int().min(0).optional(),
  code: z.string().max(MAX_SELECTION).optional(),
  answer: z.string().max(100_000).optional(),
  error: z.string().max(4000).optional(),
  /** Follow-ups asked in the same thread, oldest first. */
  replies: z.array(ReviewAskReply).max(100).optional(),
});
export type ReviewAsk = z.infer<typeof ReviewAsk>;

/** A thread's review page, kept with the thread so a reload or a thread switch doesn't lose it. */
export const ReviewState = z.object({
  /** Marks saved before {@link ReviewState.viewedDiffs}: not which diff was seen, so they count no more. */
  viewed: z.array(z.string().max(4096)).max(10_000),
  /** The files marked viewed, each with a hash of the diff that was seen: another diff isn't viewed. */
  viewedDiffs: z.record(z.string().max(4096), z.string().max(100)).default({}),
  comments: z.array(SavedReviewComment).max(1000),
  /** Quotes and comments on the thread itself; they go out with the diff comments, as one message. */
  quotes: z.array(SavedQuote).max(1000).default([]),
  /** One that can't be read, e.g. saved too big by an older version, costs the guide and not the whole review. */
  guide: ReviewGuide.nullable().catch(null),
  asks: z.array(ReviewAsk).max(1000),
  /** Reviews saved before findings existed have none. */
  findings: ReviewFindings.nullable().default(null),
  /** The latest agent review, running or finished; the host's to change. */
  agentReview: AgentReviewRun.nullable().default(null),
});
export type ReviewState = z.infer<typeof ReviewState>;

export const EMPTY_REVIEW: ReviewState = {
  viewed: [],
  viewedDiffs: {},
  comments: [],
  quotes: [],
  guide: null,
  asks: [],
  findings: null,
  agentReview: null,
};

/** What a question is about, for the model answering it. */
export const ReviewQuestion = ReviewAsk.pick({
  question: true,
  stepId: true,
  path: true,
  side: true,
  startLine: true,
  endLine: true,
  code: true,
}).extend({
  /** Optional branch diff scope when asking about a branch/PR review instead of uncommitted changes. */
  scope: z
    .object({
      stage: z.literal('branch'),
      base: z.string().min(1).max(300),
    })
    .optional(),
  /** The thread so far, for a follow-up: earlier questions and their answers, oldest first. */
  earlier: z
    .array(
      z.object({
        question: z.string().max(10_000),
        answer: z.string().max(100_000),
      }),
    )
    .max(100)
    .optional(),
});
export type ReviewQuestion = z.infer<typeof ReviewQuestion>;
