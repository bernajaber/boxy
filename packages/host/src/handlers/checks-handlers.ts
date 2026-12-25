import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

import {generatePullRequest} from '@n8n-werk/core';
import type {
  ChecksUnavailable,
  ChecksView,
  PrStack,
} from '@n8n-werk/protocol/host-api/checks';
import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {Placement} from '@n8n-werk/protocol/host-api/types';
import {commandEnv} from '@n8n-werk/sandbox';

import type {AppContext} from '../app-context';
import {type Handlers, ProjectNotFoundError} from '../dispatcher';
import {forgetBranchPr} from '../git/branch-pr';
import {currentBranch, defaultBranch, git, isRepo} from '../git/git';
import {sandboxMounts} from '../sources';
import type {StoredProject} from '../stores/workspace-store';
import {smallThreadModel} from '../thread-model';
import {
  appendPrFooter,
  classifyGhError,
  deleteCommentArgs,
  editCommentArgs,
  parseChecks,
  parsePrComments,
  parsePrView,
  parseReviewThreads,
  parseStack,
  postCommentArgs,
  stackPrsQuery,
  withStackPrs,
} from './checks-gh';

const run = promisify(execFile);
const GH_TIMEOUT = 20_000;
// The stack is an extra on the Checks view, read on every poll: a slow answer is dropped rather than waited for.
const STACK_TIMEOUT = 5000;
const MAX_BUFFER = 10 * 1024 * 1024;
const DIFF_CAP = 60_000;

type ChecksHandlers = Pick<
  Handlers,
  | 'getChecks'
  | 'getCheckLog'
  | 'createPullRequest'
  | 'suggestPullRequest'
  | 'replyToPrComment'
  | 'resolvePrThread'
  | 'postPrComment'
  | 'editPrComment'
  | 'deletePrComment'
>;

const PR_FIELDS =
  'number,title,state,url,isDraft,reviewDecision,mergeStateStatus,mergeable,baseRefName,headRefName';

const CHECK_FIELDS = 'name,bucket,state,link,startedAt,completedAt,workflow';

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 50) {
        nodes {
          id
          isResolved
          path
          line
          diffSide
          startLine
          startDiffSide
          comments(first: 50) {
            nodes { databaseId body createdAt url author { login avatarUrl } }
          }
        }
      }
      comments(first: 50) {
        nodes { databaseId body createdAt url author { login avatarUrl } }
      }
    }
  }
}`;

const RESOLVE_MUTATION = `mutation($id: ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { id } }
}`;

type GhResult =
  | {ok: true; stdout: string}
  | {ok: false; code?: string; stderr: string};

/**
 * Checks: a checkout's pull request, its CI checks and review comments, read and acted on with the `gh` CLI on the
 * host machine. Only the pull request itself has to be read: checks that couldn't be are null, and a GraphQL hiccup
 * hides review threads and comment replies.
 */
export function checksHandlers(ctx: AppContext): ChecksHandlers {
  const {store} = ctx;
  // Kept for the app's run once found: the signed-in gh user doesn't change while the host keeps running.
  let cachedLogin: string | undefined;
  // shortcut: each folder's `owner/repo` as gh first named it, kept for the app's run; a changed remote or `gh repo
  // set-default` shows after a restart. Only found repositories are kept, so signing in or installing gh shows at once.
  const repoOf = new Map<string, string>();

  function project(id: string): StoredProject {
    const p = store.project(id);
    if (!p) throw new ProjectNotFoundError();

    return p;
  }

  function placementOf(place: Place): Placement {
    if (ctx.env.cloudOnly) return 'cloud';
    if (!place.worktreeId) return place.placement ?? 'local';
    const w = project(place.projectId).worktrees?.find(
      x => x.id === place.worktreeId,
    );

    if (!w) throw new Error('Worktree not found.');

    return w.placement ?? 'local';
  }

  /** The place's repository folder on this machine: the first of its folders that is one. */
  async function repoDir(place: Place): Promise<string | null> {
    const p = project(place.projectId);
    const w = place.worktreeId
      ? p.worktrees?.find(x => x.id === place.worktreeId)
      : undefined;

    for (const {path} of sandboxMounts(p.sources, w))
      if (await isRepo(path)) return path;

    return null;
  }

  async function gh(
    args: string[],
    cwd: string,
    timeout = GH_TIMEOUT,
  ): Promise<GhResult> {
    try {
      const {stdout} = await run('gh', args, {
        cwd,
        timeout,
        maxBuffer: MAX_BUFFER,
        // gh runs git in the checkout, whose config can run a program; keep Boxy's secrets out of its environment.
        env: commandEnv(process.env),
      });

      return {ok: true, stdout};
    } catch (e) {
      const err = e as {code?: string; stderr?: string; message?: string};

      return {
        ok: false,
        code: err.code,
        stderr: err.stderr ?? err.message ?? '',
      };
    }
  }

  /** The signed-in gh user's login; null when it couldn't be read. */
  async function viewerLogin(dir: string): Promise<string | null> {
    if (cachedLogin) return cachedLogin;
    const r = await gh(['api', 'user', '--jq', '.login'], dir);
    if (r.ok) cachedLogin = r.stdout.trim();

    return cachedLogin || null;
  }

  /** The place's repository, as `gh` sees it (`owner/repo`), or why the Checks tab can't use it. */
  async function resolve(
    place: Place,
  ): Promise<
    | {dir: string; repo: string}
    | {kind: 'unavailable'; reason: ChecksUnavailable}
  > {
    if (placementOf(place) === 'cloud')
      return {kind: 'unavailable', reason: 'cloud'};
    const dir = await repoDir(place);
    if (!dir) return {kind: 'unavailable', reason: 'no-repo'};
    const known = repoOf.get(dir);
    if (known) return {dir, repo: known};
    const r = await gh(['repo', 'view', '--json', 'nameWithOwner'], dir);

    if (!r.ok) {
      const fail = classifyGhError(r.code, r.stderr);

      return {
        kind: 'unavailable',
        reason:
          fail.kind === 'no-gh' || fail.kind === 'no-auth'
            ? fail.kind
            : 'not-github',
      };
    }

    const repo = (JSON.parse(r.stdout) as {nameWithOwner: string})
      .nameWithOwner;

    repoOf.set(dir, repo);

    return {dir, repo};
  }

  /**
   * The `gh stack` stack the checkout's branch is in; undefined without the extension or outside a stack. Its pull
   * requests' titles and checks are best-effort, like review threads.
   */
  async function stackOf(
    dir: string,
    repo: string,
  ): Promise<PrStack | undefined> {
    const view = await gh(['stack', 'view', '--json'], dir, STACK_TIMEOUT);
    const stack = view.ok ? parseStack(view.stdout, repo) : null;
    if (!stack) return undefined;
    const numbers = stack.branches.flatMap(b => (b.pr ? [b.pr.number] : []));
    if (numbers.length === 0) return stack;
    const [owner, name] = repo.split('/');
    const prs = await gh(
      [
        'api',
        'graphql',
        '-f',
        `query=${stackPrsQuery(numbers)}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
      ],
      dir,
      STACK_TIMEOUT,
    );

    return prs.ok ? withStackPrs(stack, prs.stdout) : stack;
  }

  /** The full Checks view for an already-resolved repository folder. */
  async function viewOf(dir: string, repo: string): Promise<ChecksView> {
    const pr = await gh(['pr', 'view', '--json', PR_FIELDS], dir);

    if (!pr.ok) {
      const fail = classifyGhError(pr.code, pr.stderr);

      if (fail.kind === 'detached-head')
        return {kind: 'unavailable', reason: 'detached-head'};

      if (fail.kind === 'no-pr') {
        const [current, base] = await Promise.all([
          currentBranch(dir),
          defaultBranch(dir),
        ]);

        if (!current) return {kind: 'unavailable', reason: 'detached-head'};
        if (current === base)
          return {kind: 'unavailable', reason: 'default-branch'};
        const stack = await stackOf(dir, repo);

        return {kind: 'no-pr', ...(stack && {stack})};
      }

      // The repository lookup that would catch these is skipped once it's known.
      if (fail.kind === 'no-gh' || fail.kind === 'no-auth')
        return {kind: 'unavailable', reason: fail.kind};

      throw new Error(
        fail.kind === 'other' ? fail.message : 'gh pr view failed.',
      );
    }

    const info = parsePrView(pr.stdout);
    const [owner, name] = repo.split('/');
    const [checksResult, threadsResult, viewer, stack] = await Promise.all([
      gh(['pr', 'checks', String(info.number), '--json', CHECK_FIELDS], dir),
      gh(
        [
          'api',
          'graphql',
          '-f',
          `query=${THREADS_QUERY}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `name=${name}`,
          '-F',
          `number=${info.number}`,
        ],
        dir,
      ),
      viewerLogin(dir),
      stackOf(dir, repo),
    ]);

    // `gh pr checks` also exits with an error when the pull request has no checks.
    const noChecks =
      !checksResult.ok &&
      classifyGhError(checksResult.code, checksResult.stderr).kind ===
        'no-checks';

    return {
      kind: 'pr',
      pr: info,
      ...(stack && {stack}),
      checks: checksResult.ok
        ? parseChecks(checksResult.stdout)
        : noChecks
          ? []
          : null,
      threads: threadsResult.ok ? parseReviewThreads(threadsResult.stdout) : [],
      comments: threadsResult.ok ? parsePrComments(threadsResult.stdout) : [],
      viewer,
    };
  }

  return {
    async getChecks(place) {
      const r = await resolve(place);

      return 'kind' in r ? r : viewOf(r.dir, r.repo);
    },

    async getCheckLog(place, link) {
      const r = await resolve(place);
      if ('kind' in r) return null;
      const jobId = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(link)?.[1];
      if (!jobId) return null;
      const log = await gh(
        ['api', `repos/${r.repo}/actions/jobs/${jobId}/logs`],
        r.dir,
      );

      return log.ok ? log.stdout.split('\n').slice(-200).join('\n') : null;
    },

    async createPullRequest(place, input) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't create a pull request here.");
      const created = await gh(
        [
          'pr',
          'create',
          '--title',
          input.title,
          '--body',
          appendPrFooter(input.body, ctx.prFooterFor(input.threadId)),
          ...(input.base ? ['--base', input.base] : []),
        ],
        r.dir,
      );

      if (!created.ok) {
        const fail = classifyGhError(created.code, created.stderr);
        if (fail.kind !== 'other')
          throw new Error("Couldn't create the pull request.");
        const cleaned = fail.message.replace(/^aborted:\s*/i, '').trim();
        if (/must first push the current branch/i.test(cleaned))
          throw new Error(
            'Push this branch to the remote before creating a pull request.',
          );
        if (/no commits between/i.test(cleaned))
          throw new Error(
            'No commits between this branch and the base branch.',
          );
        throw new Error(cleaned || "Couldn't create the pull request.");
      }

      const branch = await currentBranch(r.dir);
      if (branch) forgetBranchPr(branch);

      const view = await viewOf(r.dir, r.repo);
      ctx.telemetry.track('pr_created', {
        is_draft: view.kind === 'pr' ? Boolean(view.pr.isDraft) : false,
        source: 'user',
      });

      return view;
    },

    async suggestPullRequest(place, input) {
      if (placementOf(place) === 'cloud')
        throw new Error(
          "Suggesting a pull request isn't available in the cloud yet.",
        );
      const dir = await repoDir(place);
      if (!dir) throw new Error('No git repository found for this workspace.');

      const rawBase = input?.base?.trim();
      const baseCandidates = rawBase
        ? rawBase.startsWith('origin/')
          ? [rawBase, rawBase.slice('origin/'.length)]
          : [rawBase, `origin/${rawBase}`]
        : await defaultBranch(dir).then(d => (d ? [`origin/${d}`, d] : []));

      let baseRef: string | null = null;

      for (const candidate of baseCandidates) {
        const ok = await git(dir, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${candidate}^{commit}`,
        ]).then(
          () => true,
          () => false,
        );

        if (ok) {
          baseRef = candidate;
          break;
        }
      }

      if (!baseRef)
        throw new Error('Could not find the base branch to compare against.');

      const [branch, commits, stat, patch] = await Promise.all([
        currentBranch(dir),
        git(dir, ['log', '-n', '30', '--format=%s', `${baseRef}..HEAD`]).then(
          out => out.split('\n').filter(Boolean),
          () => [] as string[],
        ),
        git(dir, [
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--stat',
          `${baseRef}...HEAD`,
        ]).catch(() => ''),
        git(dir, [
          'diff',
          '--no-color',
          '--no-ext-diff',
          `${baseRef}...HEAD`,
        ]).catch(() => ''),
      ]);

      const rawDiff = [stat.trim(), patch.trim()].filter(Boolean).join('\n\n');
      if (commits.length === 0 && !rawDiff)
        throw new Error('No commits or changes compared to the base branch.');

      const diff =
        rawDiff.length > DIFF_CAP
          ? `${rawDiff.slice(0, DIFF_CAP)}\n[cut: ${rawDiff.length - DIFF_CAP} more characters]`
          : rawDiff;

      const small = smallThreadModel(ctx, input?.threadId);
      if (!small)
        throw new Error('There is no model to use. Add one in Settings.');

      return generatePullRequest({
        model: small.model,
        providerOptions: small.providerOptions,
        branch: branch ?? undefined,
        base: baseRef.replace(/^origin\//, ''),
        commits,
        diff,
      });
    },

    async replyToPrComment(place, number, commentId, body) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't reply here.");
      const reply = await gh(
        [
          'api',
          `repos/${r.repo}/pulls/${number}/comments/${commentId}/replies`,
          '-f',
          `body=${body}`,
        ],
        r.dir,
      );

      if (!reply.ok) throw new Error("Couldn't send the reply.");

      return viewOf(r.dir, r.repo);
    },

    async resolvePrThread(place, threadId) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't resolve this thread here.");
      const resolved = await gh(
        [
          'api',
          'graphql',
          '-f',
          `query=${RESOLVE_MUTATION}`,
          '-f',
          `id=${threadId}`,
        ],
        r.dir,
      );

      if (!resolved.ok) throw new Error("Couldn't resolve the thread.");

      return viewOf(r.dir, r.repo);
    },

    async postPrComment(place, url, body) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't comment here.");
      const posted = await gh(postCommentArgs(url, body), r.dir);

      if (!posted.ok) throw new Error("Couldn't post the comment.");

      return viewOf(r.dir, r.repo);
    },

    async editPrComment(place, commentId, body) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't edit this comment here.");
      const edited = await gh(editCommentArgs(r.repo, commentId, body), r.dir);

      if (!edited.ok) throw new Error("Couldn't edit the comment.");

      return viewOf(r.dir, r.repo);
    },

    async deletePrComment(place, commentId) {
      const r = await resolve(place);
      if ('kind' in r) throw new Error("Can't delete this comment here.");
      const deleted = await gh(deleteCommentArgs(r.repo, commentId), r.dir);

      if (!deleted.ok) throw new Error("Couldn't delete the comment.");

      return viewOf(r.dir, r.repo);
    },
  };
}
