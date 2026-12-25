import {z} from 'zod';

/** Why the Checks tab has nothing to show for a place. */
export const ChecksUnavailable = z.enum([
  /** None of the place's folders is a git repository. */
  'no-repo',
  /** The place runs on the project's cloud machine; `gh` isn't available there. */
  'cloud',
  /** The `gh` CLI isn't installed. */
  'no-gh',
  /** `gh` isn't signed in. */
  'no-auth',
  /** The repository's remote isn't on github.com. */
  'not-github',
  /** The checkout is on the repository's default branch and has no pull request; a feature branch would. */
  'default-branch',
  /** The checkout isn't on a branch (detached HEAD), so it can't have or create a pull request. */
  'detached-head',
]);
export type ChecksUnavailable = z.infer<typeof ChecksUnavailable>;

/** How a check's run stands, as `gh pr checks --json bucket` groups it. */
export const CheckBucket = z.enum([
  'pass',
  'fail',
  'pending',
  'skipping',
  'cancel',
]);
export type CheckBucket = z.infer<typeof CheckBucket>;

export const CheckRun = z.object({
  name: z.string(),
  bucket: CheckBucket,
  state: z.string(),
  workflow: z.string().nullable(),
  link: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type CheckRun = z.infer<typeof CheckRun>;

/** One comment in a pull request's review thread. */
export const PrComment = z.object({
  /** The REST comment id; replying targets the thread's first comment. */
  id: z.number(),
  author: z.string().nullable(),
  authorAvatarUrl: z.string().nullable().optional(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
});
export type PrComment = z.infer<typeof PrComment>;

/** A review thread on a pull request's diff: its comments, and whether it's resolved. */
export const PrThread = z.object({
  /** The GraphQL node id, used to resolve the thread. */
  id: z.string(),
  resolved: z.boolean(),
  path: z.string().nullable(),
  /** First current line on the diff, absent for file-level or outdated comments. */
  line: z.number().int().positive().nullish(),
  comments: z.array(PrComment),
});
export type PrThread = z.infer<typeof PrThread>;

export const PullRequestInfo = z.object({
  number: z.number(),
  title: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  url: z.string(),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  mergeStateStatus: z.string().nullable(),
  mergeable: z.string().nullable(),
  baseRefName: z.string(),
  headRefName: z.string(),
});
export type PullRequestInfo = z.infer<typeof PullRequestInfo>;

/** The chain of branches `gh stack` keeps for a checkout's branch, each building on the one before. */
export const PrStack = z.object({
  /** The branch the stack lands on, e.g. `main`. */
  trunk: z.string(),
  /** From the trunk up. */
  branches: z.array(
    z.object({
      name: z.string(),
      /** It's the branch the place has checked out. */
      current: z.boolean(),
      merged: z.boolean(),
      /** The branch below it moved, so it has to be rebased onto it. */
      needsRebase: z.boolean(),
      /** Null until the branch has a pull request. */
      pr: z
        .object({
          number: z.number(),
          url: z.string(),
          /** Null when GitHub couldn't be asked for it. */
          title: z.string().nullable(),
          draft: z.boolean(),
          /** Closed without a merge. */
          closed: z.boolean(),
          /** How its checks stand as a whole; null when it has none, or GitHub couldn't be asked. */
          checks: z.enum(['success', 'failure', 'pending']).nullable(),
        })
        .nullable(),
    }),
  ),
});
export type PrStack = z.infer<typeof PrStack>;

/** The Checks tab's state for a place: nothing to show, a branch with no pull request yet, or one with its checks. */
export const ChecksView = z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('unavailable'), reason: ChecksUnavailable}),
  z.strictObject({
    kind: z.literal('no-pr'),
    /** Set when the branch is part of a `gh stack` stack. */
    stack: PrStack.optional(),
  }),
  z.strictObject({
    kind: z.literal('pr'),
    pr: PullRequestInfo,
    /** Set when the branch is part of a `gh stack` stack. */
    stack: PrStack.optional(),
    /** Null when GitHub couldn't be asked for them; empty when the pull request has none. */
    checks: z.array(CheckRun).nullable(),
    threads: z.array(PrThread),
    /** The pull request's top-level (issue) comments, not on a line of the diff. */
    comments: z.array(PrComment),
    /** The signed-in gh user's login, so the Checks tab knows which comments are the viewer's own. */
    viewer: z.string().nullable(),
  }),
]);
export type ChecksView = z.infer<typeof ChecksView>;

export const CreatePullRequestInput = z.strictObject({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536),
  /** Omitted uses the repository's default branch. */
  base: z.string().trim().min(1).max(255).optional(),
  /** The thread the work was done in, whose model the description's footer names. */
  threadId: z.string().min(1).max(128).optional(),
});
export type CreatePullRequestInput = z.infer<typeof CreatePullRequestInput>;

export const SuggestPullRequestInput = z.strictObject({
  /** Omitted uses the repository's default branch. */
  base: z.string().trim().min(1).max(255).optional(),
  threadId: z.string().min(1).max(128).optional(),
});
export type SuggestPullRequestInput = z.infer<typeof SuggestPullRequestInput>;

export interface PullRequestDraft {
  title: string;
  body: string;
}

/** Overall status of a pull request's checks, for the Checks tab's dot; null when there's nothing to roll up. */
export function checksStatus(
  checks: readonly CheckRun[],
): 'success' | 'failure' | 'pending' | 'cancelled' | null {
  if (checks.some(c => c.bucket === 'fail')) return 'failure';
  if (checks.some(c => c.bucket === 'pending')) return 'pending';
  if (checks.some(c => c.bucket === 'pass')) return 'success';
  if (checks.some(c => c.bucket === 'cancel')) return 'cancelled';

  return null;
}

/** Whether a comment is the signed-in viewer's own, for showing Edit/Delete only on it. */
export function isOwnComment(
  author: string | null,
  viewer: string | null,
): boolean {
  return viewer !== null && author === viewer;
}

/** Whether the pull request has merge conflicts with its base branch, for the Checks tab's conflict banner. */
export function hasConflicts(pr: Pick<PullRequestInfo, 'mergeable'>): boolean {
  return pr.mergeable === 'CONFLICTING';
}
