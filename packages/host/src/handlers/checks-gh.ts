import {formatAttributionLabel} from '@n8n-werk/core';
import {
  CheckRun,
  type PrComment,
  type PrStack,
  type PrThread,
  PullRequestInfo,
} from '@n8n-werk/protocol/host-api/checks';
import {z} from 'zod';

/** What went wrong running `gh`, from its exit code and stderr. */
export type GhFailure =
  | {kind: 'no-gh'}
  | {kind: 'no-auth'}
  | {kind: 'detached-head'}
  | {kind: 'no-pr'}
  | {kind: 'no-checks'}
  | {kind: 'other'; message: string};

/** Sorts a failed `gh` call into a state the Checks tab knows how to show, from its own wording. */
export function classifyGhError(
  code: string | undefined,
  stderr: string,
): GhFailure {
  if (code === 'ENOENT') return {kind: 'no-gh'};
  if (/gh auth login/i.test(stderr)) return {kind: 'no-auth'};
  if (/not on any branch|detached HEAD/i.test(stderr))
    return {kind: 'detached-head'};
  if (/no pull requests found/i.test(stderr)) return {kind: 'no-pr'};
  if (/no checks reported/i.test(stderr)) return {kind: 'no-checks'};

  return {kind: 'other', message: stderr.trim() || 'gh failed.'};
}

/** `gh pr view --json ...`'s stdout, as our `PullRequestInfo`. */
export function parsePrView(json: string): PullRequestInfo {
  return PullRequestInfo.parse(JSON.parse(json));
}

/** `gh pr checks --json ...`'s stdout, as our `CheckRun`s. */
export function parseChecks(json: string): CheckRun[] {
  return z.array(CheckRun).parse(JSON.parse(json));
}

/** `gh stack view --json`'s shape, trimmed to what we read. */
const GhStack = z.object({
  trunk: z.string(),
  branches: z.array(
    z.object({
      name: z.string(),
      isCurrent: z.boolean().optional(),
      isMerged: z.boolean().optional(),
      needsRebase: z.boolean().optional(),
      pr: z.object({number: z.number(), url: z.string().optional()}).nullish(),
    }),
  ),
});

/**
 * `gh stack view --json`'s stdout, as our `PrStack` with each pull request's title and checks still unknown; null
 * when it isn't a stack, e.g. the extension's own message that the branch is in none.
 */
export function parseStack(stdout: string, repo: string): PrStack | null {
  let json: unknown;

  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }

  const stack = GhStack.safeParse(json);
  if (!stack.success) return null;

  return {
    trunk: stack.data.trunk,
    branches: stack.data.branches.map(b => ({
      name: b.name,
      current: b.isCurrent ?? false,
      merged: b.isMerged ?? false,
      needsRebase: b.needsRebase ?? false,
      pr: b.pr
        ? {
            number: b.pr.number,
            url: b.pr.url ?? `https://github.com/${repo}/pull/${b.pr.number}`,
            title: null,
            draft: false,
            closed: false,
            checks: null,
          }
        : null,
    })),
  };
}

/** One GraphQL query for the title, state, address and checks of each of these pull requests. */
export function stackPrsQuery(numbers: number[]): string {
  const prs = numbers.map(
    n =>
      `pr${n}: pullRequest(number: ${n}) { title isDraft state url commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`,
  );

  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${prs.join(' ')} } }`;
}

/** A `stackPrsQuery` response's shape. */
interface StackPrsResponse {
  data?: {
    repository?: Record<
      string,
      {
        title: string;
        isDraft: boolean;
        state?: string;
        url?: string;
        commits?: {
          nodes?: {commit?: {statusCheckRollup?: {state: string} | null}}[];
        };
      } | null
    >;
  };
}

const ROLLUP: Record<string, 'success' | 'failure' | 'pending'> = {
  SUCCESS: 'success',
  FAILURE: 'failure',
  ERROR: 'failure',
  PENDING: 'pending',
  EXPECTED: 'pending',
};

/** The stack with what a `stackPrsQuery` response says of its pull requests; one it doesn't name stays as it was. */
export function withStackPrs(stack: PrStack, json: string): PrStack {
  let prs: NonNullable<StackPrsResponse['data']>['repository'];

  try {
    prs = (JSON.parse(json) as StackPrsResponse).data?.repository;
  } catch {
    return stack;
  }

  if (!prs) return stack;

  return {
    ...stack,
    branches: stack.branches.map(b => {
      const found = b.pr && prs[`pr${b.pr.number}`];
      if (!b.pr || !found) return b;
      const rollup = found.commits?.nodes?.[0]?.commit?.statusCheckRollup;

      return {
        ...b,
        pr: {
          ...b.pr,
          // GitHub's own address is right on any host; the one made up without it assumes github.com.
          url: found.url ?? b.pr.url,
          title: found.title,
          draft: found.isDraft,
          closed: found.state === 'CLOSED',
          checks: (rollup && ROLLUP[rollup.state]) ?? null,
        },
      };
    }),
  };
}

/** A GraphQL comment node's shape, trimmed to what we read. */
interface CommentNode {
  databaseId: number;
  body: string;
  createdAt: string;
  url: string;
  author: {login: string; avatarUrl?: string | null} | null;
}

/** A `reviewThreads` GraphQL response's shape, trimmed to what we read. */
interface ThreadsResponse {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          nodes?: {
            id: string;
            isResolved: boolean;
            path: string | null;
            line?: number | null;
            diffSide: 'LEFT' | 'RIGHT';
            startLine?: number | null;
            startDiffSide?: 'LEFT' | 'RIGHT' | null;
            comments?: {nodes?: CommentNode[]};
          }[];
        };
        /** The pull request's top-level (issue) comments. */
        comments?: {nodes?: CommentNode[]};
      };
    };
  };
}

/** `gh api graphql`'s review-threads response, as our `PrThread`s. */
export function parseReviewThreads(json: string): PrThread[] {
  const nodes = (JSON.parse(json) as ThreadsResponse).data?.repository
    ?.pullRequest?.reviewThreads?.nodes;

  return nodes
    ? nodes.map(n => ({
        id: n.id,
        resolved: n.isResolved,
        path: n.path,
        // LEFT coordinates refer to the base file, not the version we open.
        line:
          (n.startDiffSide === 'RIGHT' ? n.startLine : null) ??
          (n.diffSide === 'RIGHT' ? n.line : null) ??
          null,
        comments: (n.comments?.nodes ?? []).map(c => ({
          id: c.databaseId,
          author: c.author?.login ?? null,
          authorAvatarUrl: c.author?.avatarUrl ?? null,
          body: c.body,
          createdAt: c.createdAt,
          url: c.url,
        })),
      }))
    : [];
}

/** `gh api graphql`'s top-level `comments` field, as our `PrComment`s. */
export function parsePrComments(json: string): PrComment[] {
  const nodes = (JSON.parse(json) as ThreadsResponse).data?.repository
    ?.pullRequest?.comments?.nodes;

  return (nodes ?? []).map(c => ({
    id: c.databaseId,
    author: c.author?.login ?? null,
    authorAvatarUrl: c.author?.avatarUrl ?? null,
    body: c.body,
    createdAt: c.createdAt,
    url: c.url,
  }));
}

/** Subtle footer for GitHub pull request descriptions, naming the provider and model that did the work when known. */
export function prFooter(
  model?: {providerName: string; name: string} | null,
): string {
  const parts = [
    'Made with [**Boxy**](https://github.com/bernajaber/boxy)',
    ...(model ? [model.providerName, formatAttributionLabel(model.name)] : []),
  ];

  return `<sub>${parts.join(' · ')}</sub>`;
}

/** Appends the footer to a PR description unless it already has one, whichever model it names. */
export function appendPrFooter(body: string, footer = prFooter()): string {
  if (/<sub>Made with \[?\*\*(?:Boxy|n8n Loop)\*\*/.test(body)) return body;
  const trimmed = body.trimEnd();

  return trimmed ? `${trimmed}\n\n---\n${footer}` : footer;
}

/** Arguments for `gh pr comment`, posting a top-level comment on the pull request at this URL. */
export function postCommentArgs(prUrl: string, body: string): string[] {
  return ['pr', 'comment', prUrl, '--body', body];
}

/** Arguments for `gh api -X PATCH`, editing one of the viewer's own review comments by its REST id. */
export function editCommentArgs(
  repo: string,
  commentId: number,
  body: string,
): string[] {
  return [
    'api',
    '-X',
    'PATCH',
    `repos/${repo}/pulls/comments/${commentId}`,
    '-f',
    `body=${body}`,
  ];
}

/** Arguments for `gh api -X DELETE`, deleting one of the viewer's own review comments by its REST id. */
export function deleteCommentArgs(repo: string, commentId: number): string[] {
  return ['api', '-X', 'DELETE', `repos/${repo}/pulls/comments/${commentId}`];
}
