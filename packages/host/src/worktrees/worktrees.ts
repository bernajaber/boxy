import {basename, dirname, join} from 'node:path';

import type {
  BranchStatus,
  RepoBranchStatus,
  WorktreeRepo,
} from '@n8n-werk/protocol/host-api/types';

import {
  type Git,
  localRepos,
  type Strategy,
  unfinishedMessage,
} from '../git/git';
import type {GitHost} from '../git/git-host';
import {logger} from '../log';

const log = logger('worktrees');

/**
 * Worktrees: creating, updating, landing and removing them, and swapping one's branch with Local's. A branch can only
 * be checked out in one place. Every step that can fail undoes what it did, and a stash is only dropped once it has
 * applied. Each takes the `Git` of the machine the checkouts are on, this computer's by default.
 */

export interface Report {
  warnings: string[];
  conflicts: string[];
}

const name = (root: string) => basename(root);

/**
 * Where a new worktree's checkouts go: a folder that gets one subfolder per repository, or a function giving each
 * repository's checkout its own path.
 */
export type WorktreeDir = string | ((root: string) => Promise<string>);

/** Applies a stash and drops it; one that conflicts stays in the stash list and is reported. */
async function restore(
  cwd: string,
  sha: string | null,
  what: string,
  report: Report,
  g: Git,
): Promise<void> {
  if (!sha) return;
  if (await g.stashApply(cwd, sha)) await g.stashDrop(cwd, sha);
  else
    report.warnings.push(
      `${what} conflicted when put back, so it was kept in the stash list (git stash list).`,
    );
}

/** `err` along with the report's warnings, such as work left in the stash list: throwing drops the report. */
function withWarnings(err: unknown, report: Report): unknown {
  if (!report.warnings.length) return err;
  const message = err instanceof Error ? err.message : String(err);

  return new Error([message, ...report.warnings].join('\n'), {cause: err});
}

/**
 * Quietly fetches each repository's default branch from `origin` so new worktrees start from the latest remote commit
 * without touching the local checkout. Never prompts and never throws when offline or when no `origin` exists.
 */
export async function fetchDefaultBranches(
  roots: string[],
  g: Git = localRepos,
  options?: {timeoutMs?: number},
): Promise<void> {
  const timeoutMs =
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : undefined;

  const deadlineAt =
    timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;

  await Promise.all(
    roots.map(async root => {
      const defBudget =
        deadlineAt !== undefined
          ? Math.max(1, deadlineAt - Date.now())
          : undefined;

      const def = await g
        .git(
          root,
          ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
          undefined,
          defBudget !== undefined ? {timeoutMs: defBudget} : undefined,
        )
        .then(out => out.trim().replace(/^origin\//, '') || null)
        .catch(() => {
          const fallbackBudget =
            deadlineAt !== undefined ? deadlineAt - Date.now() : undefined;

          if (fallbackBudget !== undefined && fallbackBudget <= 0) return null;

          return g
            .defaultBranch(
              root,
              fallbackBudget !== undefined
                ? {timeoutMs: fallbackBudget}
                : undefined,
            )
            .catch(() => null);
        });

      if (!def) return;
      const remaining =
        deadlineAt !== undefined ? deadlineAt - Date.now() : undefined;

      if (remaining !== undefined && remaining <= 0) return;
      await sharedFetch(g, root, def, remaining);
    }),
  );
}

/**
 * Quietly fetches specific remote branches (`origin/<branch>`) from `origin` so worktree syncs pick up new commits
 * on non-default base branches too. Never prompts and never throws when offline or when no `origin` exists.
 */
export async function fetchRemoteBranches(
  targets: readonly {root: string; branch: string}[],
  g: Git = localRepos,
  options?: {timeoutMs?: number},
): Promise<void> {
  const timeoutMs =
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : undefined;

  await Promise.all(
    targets.map(({root, branch}) => {
      const remoteBranch = branch.startsWith('origin/')
        ? branch.slice('origin/'.length)
        : branch;

      if (!remoteBranch) return Promise.resolve();

      return sharedFetch(g, root, remoteBranch, timeoutMs);
    }),
  );
}

/** Default upper bound (ms) on background/default-branch fetches so a shared fetch can never hang unboundedly. */
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/** Fetches under way, per machine (`GitHost`), by repository (its shared git folder) and branch. */
const fetching = new WeakMap<GitHost, Map<string, Promise<void>>>();

/**
 * Fetches a branch from `origin`, or joins the fetch of it already running for the same repository. Every checkout of
 * a repository (the main one and its worktrees) shares its remote-tracking refs, so two fetches of the same branch at
 * once would fight over the same ref lock; the second just waits for the first's result instead.
 * Every shared fetch is bounded by a real command deadline (`timeoutMs` or `DEFAULT_FETCH_TIMEOUT_MS`) and keeps its
 * in-flight entry until the git process settles so retries never overlap stale work.
 */
async function sharedFetch(
  g: Git,
  root: string,
  branch: string,
  timeoutMs?: number,
): Promise<void> {
  const effectiveTimeoutMs = timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const startedAt = Date.now();
  const repo = await g
    .git(
      root,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      undefined,
      {timeoutMs: effectiveTimeoutMs},
    )
    .then(out => out.trim())
    .catch(() => root);

  const remainingForJoin = Math.max(
    1,
    effectiveTimeoutMs - (Date.now() - startedAt),
  );

  const key = `${repo}\0${branch}`;
  let inFlight = fetching.get(g.host);
  if (!inFlight) fetching.set(g.host, (inFlight = new Map()));

  const running = inFlight.get(key);

  if (running) {
    // Cap a shorter waiter without evicting the shared in-flight entry so no overlapping retry can start.
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        running,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, remainingForJoin);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    return;
  }

  const fetchPromise: Promise<void> = g
    .git(
      root,
      ['fetch', '-q', 'origin', branch],
      {GIT_TERMINAL_PROMPT: '0'},
      {timeoutMs: remainingForJoin},
    )
    // Offline or no `origin`: nothing to do, as before.
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (inFlight.get(key) === fetchPromise) inFlight.delete(key);
    });

  inFlight.set(key, fetchPromise);

  return fetchPromise;
}

/**
 * A fresh worktree on a new branch, cut from `from` (a local or remote branch) or else each repository's current branch
 * (or `origin/<default>` when `preferRemoteDefault` is set). The branch's base is what it was cut from.
 */
export async function createWorktrees(
  roots: string[],
  dir: WorktreeDir,
  branch: string,
  from?: string,
  g: Git = localRepos,
  /** Patterns of files git ignores to copy in from each main checkout; see `copyIgnored`. */
  copy: readonly string[] = [],
  options?: {preferRemoteDefault?: boolean},
): Promise<WorktreeRepo[]> {
  return addWorktrees(g, roots, dir, copy, async root => {
    const localFrom = from ? await g.branchExists(root, from) : false;
    const remoteFrom =
      from && !localFrom ? await g.remoteBranchExists(root, from) : false;

    // Starting somewhere else than asked would put the work on the wrong base without anyone noticing.
    if (from && !localFrom && !remoteFrom)
      throw new Error(`${name(root)} has no branch called ${from}.`);

    let start: string | null = localFrom || remoteFrom ? from! : null;
    let isRemote = Boolean(remoteFrom);

    if (!start && options?.preferRemoteDefault) {
      const def = await g.defaultBranch(root);
      const remoteDef = def ? `origin/${def}` : null;

      if (remoteDef && (await g.remoteBranchExists(root, remoteDef))) {
        start = remoteDef;
        isRemote = true;
      } else {
        start = def ?? (await g.currentBranch(root));
      }
    }

    if (!start) {
      start = (await g.currentBranch(root)) ?? (await g.defaultBranch(root));
    }

    if (!start) throw new Error(`${name(root)} has no commits to branch from.`);
    if (await g.branchExists(root, branch))
      throw new Error(`${name(root)} already has a branch called ${branch}.`);

    // Cutting `branch` from its own remote ref (e.g. `origin/<branch>`) is really checking out that
    // existing remote branch: track it and use the default branch as baseBranch, not `origin/<branch>`.
    const remoteStart =
      isRemote && start.endsWith(`/${branch}`)
        ? await g.splitRemoteBranch(root, start)
        : null;

    const isSameRemoteBranch = remoteStart?.branch === branch;
    let base: string | null = start;

    if (isSameRemoteBranch) {
      const main = await g.defaultBranch(root);
      base = main && main !== branch ? main : null;
    }

    return {
      branch,
      // --no-track keeps a new branch cut from another remote ref (e.g. origin/main) from tracking origin/main.
      args: path => [
        'worktree',
        'add',
        ...(isRemote ? [isSameRemoteBranch ? '--track' : '--no-track'] : []),
        '-b',
        branch,
        path,
        start,
      ],
      created: true,
      base,
    };
  });
}

/**
 * A worktree on a branch that exists already: a local one, or a remote one (`origin/x`), which gets a local branch of
 * the same name that tracks it. Its base is the default branch. A repository of the project without that branch gets a
 * new one of the same name, cut from its current branch, so every repository's worktree is on the same name.
 */
export async function existingBranchWorktrees(
  roots: string[],
  dir: WorktreeDir,
  existing: string,
  g: Git = localRepos,
  copy: readonly string[] = [],
): Promise<WorktreeRepo[]> {
  const first = roots[0];
  if (!first)
    throw new Error("None of this project's folders is a git repository.");
  const remote = (await g.branchExists(first, existing))
    ? null
    : await g.splitRemoteBranch(first, existing);

  if (!remote && !(await g.branchExists(first, existing)))
    throw new Error(`There's no branch called ${existing}.`);
  const branch = remote?.branch ?? existing;

  if (remote && (await g.branchExists(first, branch))) {
    throw new Error(
      `There's a local ${branch} already. Pick it from the local branches instead.`,
    );
  }

  return addWorktrees(g, roots, dir, copy, async root => {
    const fallback = async () =>
      (await g.currentBranch(root)) ?? (await g.defaultBranch(root));

    const main = await g.defaultBranch(root);
    const base = main && main !== branch ? main : null;

    if (!remote && (await g.branchExists(root, branch))) {
      return {
        branch,
        args: path => ['worktree', 'add', path, branch],
        created: false,
        base,
      };
    }

    if (
      remote &&
      !(await g.branchExists(root, branch)) &&
      (await g.remoteBranchExists(root, existing))
    ) {
      return {
        branch,
        args: path => [
          'worktree',
          'add',
          '--track',
          '-b',
          branch,
          path,
          existing,
        ],
        created: true,
        base,
      };
    }

    const start = await fallback();
    if (!start) throw new Error(`${name(root)} has no commits to branch from.`);
    if (await g.branchExists(root, branch))
      throw new Error(`${name(root)} already has a branch called ${branch}.`);

    return {
      branch,
      args: path => ['worktree', 'add', '-b', branch, path, start],
      created: true,
      base: start,
    };
  });
}

interface WorktreePlan {
  branch: string;
  /** The `git worktree add` arguments for the folder it goes in. */
  args: (path: string) => string[];
  /** The branch is new, so undoing a failure deletes it; an existing one is always kept. */
  created: boolean;
  base: string | null;
}

/**
 * Adds a worktree in each repository as `plan` says, in folders under `dir`, with the ignored files `copy` names copied
 * in; a failure takes all of them back down.
 */
async function addWorktrees(
  g: Git,
  roots: string[],
  dir: WorktreeDir,
  copy: readonly string[],
  plan: (root: string) => Promise<WorktreePlan>,
): Promise<WorktreeRepo[]> {
  const done: {repo: WorktreeRepo; created: boolean}[] = [];
  if (typeof dir === 'string') await g.host.mkdir(dir);

  try {
    const used = new Set<string>();

    for (const root of roots) {
      const p = await plan(root);
      const path =
        typeof dir === 'string'
          ? join(dir, uniqueName(name(root), used))
          : await dir(root);

      if (typeof dir !== 'string') await g.host.mkdir(dirname(path));
      await g.git(root, p.args(path));
      // Missing files only make the worktree less ready, so a copy that fails doesn't stop it being made.
      await copyIgnored(g, root, path, copy).catch(
        log.ignore(`Copying ignored files into ${path}`),
      );

      // Where it started, so a snapshot or another host can rebuild the worktree from the repository alone.
      const baseCommit = (
        await g.git(path, ['rev-parse', 'HEAD']).catch(() => '')
      ).trim();

      done.push({
        repo: {
          repoRoot: root,
          path,
          branch: p.branch,
          baseBranch: p.base,
          ...(baseCommit && {baseCommit}),
        },
        created: p.created,
      });
    }

    return done.map(d => d.repo);
  } catch (err) {
    for (const {repo: r, created} of done) {
      await g
        .removeWorktree(r.repoRoot, r.path)
        .catch(log.ignore(`Rolling back: removing the worktree at ${r.path}`));

      if (created)
        await g
          .git(r.repoRoot, ['branch', '-D', r.branch])
          .catch(log.ignore(`Rolling back: deleting branch ${r.branch}`));
    }

    // Each checkout of its own was taken down above; only a shared folder is left to clear.
    if (typeof dir === 'string') await g.host.remove(dir);
    throw err;
  }
}

/**
 * Copies the files git ignores in the main checkout at `root` that `patterns` match into the new worktree at `path`, e.g.
 * `.env`, which `git worktree add` leaves behind as it only checks out tracked files. The patterns read like
 * .gitignore lines: one without a slash matches a name at any depth, `!` takes files back out, and the last match
 * wins. Ignored folders git reports whole (node_modules/) are never looked inside, so this stays quick. Files already
 * in the worktree are kept. Returns the files copied, relative to the checkout.
 */
async function copyIgnored(
  g: Git,
  root: string,
  path: string,
  patterns: readonly string[],
): Promise<string[]> {
  const rules = patterns
    .map(p => p.trim())
    .filter(p => p && !p.startsWith('#'))
    .map(p =>
      p.startsWith('!')
        ? {take: false, match: pathMatcher(p.slice(1))}
        : {take: true, match: pathMatcher(p)},
    );

  if (!rules.some(r => r.take)) return [];
  const listed = await g.host.gitRaw(root, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
  ]);

  const files = listed
    .split('\0')
    .filter(f => f && !f.endsWith('/'))
    .filter(f => rules.reduce((on, r) => (r.match(f) ? r.take : on), false));

  for (const f of files) await g.host.copyFile(join(root, f), join(path, f));

  return files;
}

/** Whether a path relative to the checkout matches one .gitignore-style pattern, itself or through a folder it's in. */
function pathMatcher(pattern: string): (rel: string) => boolean {
  const dirOnly = pattern.endsWith('/');
  const body = pattern.replace(/\/+$/, '');
  const anchored = body.includes('/');
  const re = globRegex(body.replace(/^\//, ''));

  return rel => {
    const parts = rel.split('/');

    return parts.some((part, i) => {
      if (dirOnly && i === parts.length - 1) return false;

      return re.test(anchored ? parts.slice(0, i + 1).join('/') : part);
    });
  };
}

function globRegex(glob: string): RegExp {
  let out = '';

  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;

    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }

  return new RegExp(`^${out}$`);
}

/**
 * Checks out `branch` in each repository's main checkout (Local), as `git checkout` would: uncommitted changes come
 * along unless they clash with it, in which case git refuses. A failure puts the repositories already switched back.
 */
export async function checkoutLocal(
  roots: string[],
  branch: string,
  g: Git = localRepos,
  /** Cuts `branch` from where each repository is instead, as `git checkout -b` would. */
  create = false,
): Promise<void> {
  // Where each one was: its branch, or the commit it was detached at.
  const done: {root: string; was: string}[] = [];

  // Git lets go of a merge whose conflicts are all resolved when the branch is switched, without a word.
  for (const root of roots) {
    const on = await g.currentBranch(root);
    if (on !== branch) await assertMainCheckoutFree(root, g);
  }

  try {
    for (const root of roots) {
      const on = await g.currentBranch(root);
      if (on === branch) continue;
      const was = on ?? (await g.headCommit(root));
      await g.git(
        root,
        create ? ['checkout', '-b', branch] : ['checkout', branch, '--'],
      );

      done.push({root, was});
    }
  } catch (err) {
    for (const {root, was} of done.reverse()) {
      await g
        .git(root, ['checkout', was, '--'])
        .catch(log.ignore(`Rolling back: checking out ${was} in ${root}`));

      if (create)
        await g
          .git(root, ['branch', '-D', branch])
          .catch(log.ignore(`Rolling back: deleting branch ${branch}`));
    }

    throw err;
  }
}

function uniqueName(base: string, used: Set<string>): string {
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base}-${i}`;
  used.add(n);

  return n;
}

/**
 * Brings each worktree's base branch into it. A dirty worktree is stashed around the update. When the update conflicts
 * with the base, or the stashed work no longer fits on top of it, that worktree is put back exactly as it was and
 * `blocked` is set: the user can commit the work first (`commit`), after which the conflicts are left to resolve in place.
 */
/** Fails fast with a plain message when a checkout already has conflicts or an unfinished merge/rebase. */
async function assertNoIntegrationInProgress(
  r: Pick<WorktreeRepo, 'repoRoot' | 'path' | 'branch'>,
  g: Git,
): Promise<void> {
  const [inProgress, unmerged] = await Promise.all([
    g.operationInProgress(r.path),
    g.unmergedFiles(r.path),
  ]);

  const where = `${name(r.repoRoot)} (${r.branch})`;

  if (unmerged.length > 0) {
    const noun = unmerged.length === 1 ? 'file' : 'files';

    throw new Error(
      `${where} has ${unmerged.length} conflicted ${noun}. Resolve them or abort the ${inProgress ?? 'merge or rebase'} first.`,
    );
  }

  if (inProgress) throw new Error(unfinishedMessage(where, inProgress));
}

/** The same for a repository's main checkout. */
async function assertMainCheckoutFree(repoRoot: string, g: Git): Promise<void> {
  const branch = (await g.currentBranch(repoRoot)) ?? 'detached HEAD';
  await assertNoIntegrationInProgress({repoRoot, path: repoRoot, branch}, g);
}

export async function syncWorktrees(
  repos: WorktreeRepo[],
  strategy: Strategy,
  options: {commit: boolean} = {commit: false},
  g: Git = localRepos,
): Promise<Report & {updated: number; blocked: boolean}> {
  const report: Report & {updated: number; blocked: boolean} = {
    warnings: [],
    conflicts: [],
    updated: 0,
    blocked: false,
  };

  for (const r of repos) {
    if (
      !r.baseBranch ||
      (!(await g.branchExists(r.repoRoot, r.baseBranch)) &&
        !(await g.remoteBranchExists(r.repoRoot, r.baseBranch)))
    )
      continue;
    await assertNoIntegrationInProgress(r, g);
    const {ahead, behind} = await g.aheadBehind(r.path, r.baseBranch, r.branch);
    if (behind === 0) continue;
    const dirty = (await g.changedFiles(r.path)).length > 0;

    if (dirty && options.commit) {
      await g.git(r.path, ['add', '--all']);
      await g.git(r.path, ['commit', '-m', `Work in progress on ${r.branch}`]);
    }

    const sha =
      dirty && !options.commit
        ? await g.stash(
            r.path,
            `n8n-werk: updating ${r.branch} from ${r.baseBranch}`,
          )
        : null;

    const before = await g.headCommit(r.path);
    let conflicts: string[];

    try {
      conflicts = await g.integrate(r.path, r.baseBranch, strategy);
    } catch (err) {
      await restore(r.path, sha, 'Your uncommitted work', report, g);
      throw withWarnings(err, report);
    }

    const where = `${name(r.repoRoot)} (${r.branch})`;

    if (conflicts.length && sha) {
      // Can't leave a merge half done on top of work that was stashed away; undo it and let the user commit first.
      await g.abortIntegration(r.path, strategy);
      await restore(r.path, sha, 'Your uncommitted work', report, g);
      report.blocked = true;
      report.warnings.push(
        `${r.baseBranch} conflicts with ${where} in ${conflicts.join(', ')}. Nothing was changed. Commit your work first, then the conflicts can be resolved in place.`,
      );

      continue;
    }

    if (conflicts.length) {
      report.conflicts.push(...conflicts.map(f => `${name(r.repoRoot)}/${f}`));
      continue;
    }

    if (sha && !(await g.stashApply(r.path, sha))) {
      // The update went in, but the uncommitted work clashes with it. Leaving conflict markers in files nobody
      // committed breaks the checkout with no merge to finish, so the update is undone and the work put back.
      const clashing = await g.unmergedFiles(r.path);
      await g.undoStashApply(r.path, sha, before);

      if (await g.stashApply(r.path, sha)) await g.stashDrop(r.path, sha);
      else {
        await g.undoStashApply(r.path, sha, before);
        report.warnings.push(
          'Your uncommitted work was kept in the stash list (git stash list); restore it from there.',
        );
      }

      report.blocked = true;
      report.warnings.push(
        `Your uncommitted changes${clashing.length ? ` to ${clashing.join(', ')}` : ''} in ${where} clash with what ${r.baseBranch} changed, so it wasn't updated. Commit them first, then the conflicts can be resolved in place.`,
      );

      continue;
    }

    if (sha) await g.stashDrop(r.path, sha);

    // Fast-forwarding an empty branch from its base shouldn't make it look like it committed and merged.
    if (ahead === 0 && !(dirty && options.commit) && r.baseCommit) {
      const after = await g.headCommit(r.path).catch(() => '');
      if (after) r.baseCommit = after;
    }

    report.updated++;
  }

  return report;
}

/** A merge that can go ahead once the user agrees to something; says what, so the UI can offer it. */
export class MergeBlockedError extends Error {
  constructor(
    message: string,
    readonly commit: boolean,
    readonly switchTo: string | null,
  ) {
    super(message);
  }
}

/**
 * Merges each worktree's branch into the branch it was made from (a stacked branch lands on its parent), or the
 * repository's default branch when that's gone or was never recorded, in the main checkout. Everything is checked
 * before anything changes. Uncommitted work in a worktree, or a main checkout on another branch, stops it with a
 * `MergeBlockedError` unless `commit` / `switchMain` say the user agreed to fix that. A conflict is left in the main
 * checkout to resolve.
 */
export async function mergeWorktrees(
  repos: WorktreeRepo[],
  options: {commit: boolean; switchMain: boolean},
  g: Git = localRepos,
): Promise<Report & {merged: number; target: string | null}> {
  const report: Report & {merged: number; target: string | null} = {
    warnings: [],
    conflicts: [],
    merged: 0,
    target: null,
  };

  const plan: {
    r: WorktreeRepo;
    target: string;
    dirty: boolean;
    here: string | null;
  }[] = [];

  const blocked: string[] = [];
  let needCommit = false;
  let switchTo: string | null = null;

  for (const r of repos) {
    const target = await mergeTarget(r, g);
    if (!target)
      throw new Error(
        `${name(r.repoRoot)} has no default branch to merge into.`,
      );
    if (target === r.branch)
      throw new Error(
        `${r.branch} is the default branch; there is nothing to merge it into.`,
      );
    if (!(await g.exists(r.path)))
      throw new Error(`${name(r.repoRoot)}'s worktree folder is missing.`);
    await assertNoIntegrationInProgress(r, g);
    const dirty = (await g.changedFiles(r.path)).length > 0;
    const here = await g.currentBranch(r.repoRoot);

    // The merge runs in the main checkout, which may still hold an earlier one the user is finishing by hand. A
    // repository with nothing to merge is left alone, whatever its main checkout is doing.
    if (dirty || (await g.aheadBehind(r.repoRoot, target, r.branch)).ahead > 0)
      await assertMainCheckoutFree(r.repoRoot, g);

    if (dirty && !options.commit) {
      needCommit = true;
      blocked.push(
        `${r.branch} has uncommitted changes that wouldn't be merged`,
      );
    }

    if (here !== target && !options.switchMain) {
      switchTo = target;
      blocked.push(`Local is on ${here ?? 'a detached HEAD'}, not ${target}`);
    }

    plan.push({r, target, dirty, here});
  }

  if (blocked.length) {
    throw new MergeBlockedError(
      `Can't merge yet: ${blocked.join(', and ')}.`,
      needCommit,
      switchTo,
    );
  }

  for (const {r, target, dirty, here} of plan) {
    report.target = target;

    if (dirty) {
      await g.git(r.path, ['add', '--all']);
      await g.git(r.path, ['commit', '-m', `Work in progress on ${r.branch}`]);
    }

    if ((await g.aheadBehind(r.repoRoot, target, r.branch)).ahead === 0)
      continue;
    // Uncommitted work in the main checkout travels with it to the other branch and back.
    const moving = here !== target;
    const mainDirty = moving && (await g.changedFiles(r.repoRoot)).length > 0;
    // A detached HEAD has no branch to go back to, so the commit is kept to detach at again.
    const from =
      moving && !here ? await g.headCommit(r.repoRoot).catch(() => null) : null;

    const stashed = `n8n-werk: merging ${r.branch} into ${target}`;
    const sha = mainDirty ? await g.stash(r.repoRoot, stashed) : null;
    let conflicts: string[];

    try {
      if (moving) await g.checkout(r.repoRoot, target);
      conflicts = await g.integrate(r.repoRoot, r.branch, 'merge');
    } catch (err) {
      throw withWarnings(
        await putBackAfterFailedMerge(
          r.repoRoot,
          err,
          {branch: here, commit: from},
          {sha, message: stashed},
          g,
        ),
        report,
      );
    }

    if (conflicts.length) {
      report.conflicts.push(...conflicts.map(f => `${name(r.repoRoot)}/${f}`));
      if (sha)
        report.warnings.push(
          'Your earlier uncommitted work is in the stash list (git stash list) until the merge is resolved.',
        );
      continue;
    }

    report.merged++;
    await restore(r.repoRoot, sha, 'Your uncommitted work', report, g);
  }

  return report;
}

/**
 * Puts the main checkout back as it was after a merge failed without conflicts: undoes a merge left half done, goes
 * back to the branch (or detached commit) it was on, and applies the stashed work. The stash is only dropped once its
 * work is back on disk. Gives the error to throw: the merge's own once everything is back, else one that also says
 * what wasn't put back and where the stashed work is.
 */
async function putBackAfterFailedMerge(
  root: string,
  err: unknown,
  was: {branch: string | null; commit: string | null},
  stash: {sha: string | null; message: string},
  g: Git,
): Promise<unknown> {
  const problem = await putBack(root, was, stash.sha, g);
  if (!problem) return err;
  const why = err instanceof Error ? err.message : String(err);
  const kept = stash.sha
    ? ` Your uncommitted work is kept in the stash list as "${stash.message}" (commit ${stash.sha.slice(0, 7)}); find it with git stash list.`
    : '';

  return new Error(`${why}\n\n${problem}${kept}`, {cause: err});
}

/** The steps of `putBackAfterFailedMerge`; says what couldn't be done, or null when everything is back. */
async function putBack(
  root: string,
  was: {branch: string | null; commit: string | null},
  sha: string | null,
  g: Git,
): Promise<string | null> {
  // A rejected hook stops a merge with its result staged; `integrate` aborts it, but that can fail too. Only a merge is
  // ours to undo: anything else open here wasn't started by this attempt.
  if ((await g.integrationInProgress(root)) === 'merge')
    await g.abortIntegration(root, 'merge');
  const left = await g.integrationInProgress(root);
  if (left)
    return `The failed merge couldn't be undone in ${name(root)}: a ${left} is still in progress; finish it or abort it with git ${left} --abort.`;

  const back = was.branch ?? was.commit;
  if (!back)
    return `${name(root)} couldn't be switched back: the commit it was on is unknown.`;

  try {
    if (was.branch) await g.checkout(root, was.branch);
    else await g.git(root, ['checkout', '--detach', back]);
  } catch {
    // git also fails a checkout whose post-checkout hook fails, after switching; only a switch that didn't happen counts.
    const switched = was.branch
      ? (await g.currentBranch(root)) === was.branch
      : (await g.currentBranch(root)) === null &&
        (await g.headCommit(root).catch(() => null)) === back;

    if (!switched)
      return `${name(root)} couldn't be switched back to ${was.branch ?? `commit ${back.slice(0, 7)}`}.`;
  }

  if (!sha) return null;
  // A failed apply can leave part of the work on disk, so the stash is kept as the full copy.
  if (!(await g.stashApply(root, sha)))
    return `Your uncommitted work in ${name(root)} couldn't be put back in full.`;
  // The work is back either way; a stash that wouldn't drop is only clutter.
  await g.stashDrop(root, sha).catch(() => undefined);

  return null;
}

/**
 * Where a worktree's branch merges: its base, while that's still a local branch other than its own (a remote base
 * like `origin/x` can't take a merge), else the default branch.
 */
async function mergeTarget(
  r: WorktreeRepo,
  g: Git = localRepos,
): Promise<string | null> {
  if (
    r.baseBranch &&
    r.baseBranch !== r.branch &&
    (await g.branchExists(r.repoRoot, r.baseBranch))
  )
    return r.baseBranch;

  return g.defaultBranch(r.repoRoot);
}

/**
 * Merges the branch checked out in each main checkout into the repository's default branch, and leaves the main
 * checkout on the default branch. Everything is checked before anything changes. Uncommitted work stops it with a
 * `MergeBlockedError` unless `commit` says the user agreed to commit it first. The default branch must not be checked
 * out in another folder, since git won't check it out twice. A conflict is left in the main checkout to resolve.
 */
export async function mergeCurrent(
  roots: string[],
  options: {commit: boolean},
  g: Git = localRepos,
): Promise<
  Report & {merged: number; target: string | null; branch: string | null}
> {
  const report: Report & {
    merged: number;
    target: string | null;
    branch: string | null;
  } = {
    warnings: [],
    conflicts: [],
    merged: 0,
    target: null,
    branch: null,
  };

  const plan: {root: string; branch: string; target: string; dirty: boolean}[] =
    [];

  const dirtyBranches: string[] = [];

  for (const root of roots) {
    const branch = await g.currentBranch(root);
    await assertMainCheckoutFree(root, g);
    if (!branch)
      throw new Error(
        `${name(root)} isn't on a branch (detached HEAD), so there is nothing to merge.`,
      );
    const target = await g.defaultBranch(root);
    if (!target)
      throw new Error(`${name(root)} has no default branch to merge into.`);
    if (branch === target)
      throw new Error(
        `${branch} is the default branch; there is nothing to merge it into.`,
      );
    const elsewhere = (await g.listWorktrees(root)).find(
      w => w.branch === target,
    );

    if (elsewhere) {
      throw new Error(
        `${target} is checked out in another folder (${elsewhere.path}), so Local can't switch to it. Swap that worktree with Local first.`,
      );
    }

    const dirty = (await g.changedFiles(root)).length > 0;
    if (dirty && !options.commit) dirtyBranches.push(branch);
    plan.push({root, branch, target, dirty});
  }

  if (dirtyBranches.length) {
    throw new MergeBlockedError(
      `Can't merge yet: ${dirtyBranches.join(', ')} has uncommitted changes that wouldn't be merged.`,
      true,
      null,
    );
  }

  for (const {root, branch, target, dirty} of plan) {
    report.target = target;
    report.branch = branch;

    if (dirty) {
      await g.git(root, ['add', '--all']);
      await g.git(root, ['commit', '-m', `Work in progress on ${branch}`]);
    }

    if ((await g.aheadBehind(root, target, branch)).ahead === 0) continue;
    let conflicts: string[];

    try {
      await g.checkout(root, target);
      conflicts = await g.integrate(root, branch, 'merge');
    } catch (err) {
      await g
        .checkout(root, branch)
        .catch(log.ignore(`Rolling back: checking out ${branch} in ${root}`));

      throw err;
    }

    if (conflicts.length) {
      report.conflicts.push(...conflicts.map(f => `${name(root)}/${f}`));
      continue;
    }

    report.merged++;
  }

  return report;
}

/** The commit checked out in a worktree when no branch, tag or remote has it, so that removing the worktree loses it. */
async function strandedCommit(
  path: string,
  g: Git = localRepos,
): Promise<string> {
  const out = await g.git(path, [
    'rev-list',
    '--max-count=1',
    'HEAD',
    '--not',
    '--branches',
    '--tags',
    '--remotes',
  ]);

  return out.trim();
}

const MISSING_REPO_RE =
  /not a git repository|cannot change to .*:\s*(no such file or directory|not a directory)/i;

/**
 * Whether `repoRoot` is genuinely absent or no longer a git repository, as opposed to an operational failure
 * (such as WSL stopping, permission denied, or a missing git binary), which is rethrown.
 */
async function isRepoMissing(g: Git, repoRoot: string): Promise<boolean> {
  try {
    await g.host.git(repoRoot, ['rev-parse', '--is-inside-work-tree']);

    return false;
  } catch (err) {
    const detail = `${(err as {stderr?: string})?.stderr ?? ''}\n${err instanceof Error ? err.message : String(err)}`;
    if (MISSING_REPO_RE.test(detail)) return true;
    throw err;
  }
}

function qualifiedTargetRefs(
  defaultBranch: string | null,
  baseBranch: string | null,
  prBaseBranch?: string,
): string[] {
  const refs = new Set<string>();

  const addName = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('refs/')) {
      refs.add(trimmed);

      return;
    }

    if (trimmed.startsWith('origin/')) {
      const short = trimmed.slice('origin/'.length);

      if (short) {
        refs.add(`refs/remotes/origin/${short}`);
        refs.add(`refs/heads/${short}`);
      }

      return;
    }

    refs.add(`refs/remotes/origin/${trimmed}`);
    refs.add(`refs/heads/${trimmed}`);
  };

  addName(prBaseBranch);
  addName(defaultBranch);
  addName(baseBranch);

  return [...refs];
}

/**
 * Checks whether all changes at `branchSha` are contained byte-for-byte in a qualified base/default ref
 * (either as an ancestor commit or via a squash-merge whose 3-way merge into the target produces the exact same tree).
 */
async function isBranchSquashMerged(
  g: Git,
  repoRoot: string,
  branch: string,
  branchSha: string,
  defaultBranch: string | null,
  baseBranch: string | null,
  prBaseBranch?: string,
): Promise<boolean> {
  // Exclude legacy self-upstream baseBranch (e.g. `origin/<same branch>`) so a branch is never compared to itself.
  let effectiveBase = baseBranch && baseBranch !== branch ? baseBranch : null;

  if (effectiveBase && effectiveBase.endsWith(`/${branch}`)) {
    const remote = await g.splitRemoteBranch(repoRoot, effectiveBase);
    if (remote?.branch === branch) effectiveBase = null;
  }

  const targets = qualifiedTargetRefs(
    defaultBranch,
    effectiveBase,
    prBaseBranch && prBaseBranch !== branch ? prBaseBranch : undefined,
  ).filter(
    ref =>
      ref !== `refs/heads/${branch}` && ref !== `refs/remotes/origin/${branch}`,
  );

  for (const target of targets) {
    const targetSha = await g
      .git(repoRoot, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`])
      .then(out => out.trim())
      .catch(() => '');

    if (!targetSha) continue;

    // Exact ancestry containment (handles branches merged into origin/<default> when HEAD is elsewhere).
    const isAncestor = await g
      .git(repoRoot, ['merge-base', '--is-ancestor', branchSha, targetSha])
      .then(
        () => true,
        () => false,
      );

    if (isAncestor) return true;

    const mergeBase = await g
      .git(repoRoot, ['merge-base', targetSha, branchSha])
      .then(out => out.trim())
      .catch(() => '');

    // A squash-merge requires target to have advanced past the merge-base with the squashed commit.
    if (!mergeBase || mergeBase === targetSha) continue;

    const [targetTree, branchTree, mergeBaseTree] = await Promise.all([
      g
        .git(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${targetSha}^{tree}`,
        ])
        .then(out => out.trim())
        .catch(() => ''),
      g
        .git(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${branchSha}^{tree}`,
        ])
        .then(out => out.trim())
        .catch(() => ''),
      g
        .git(repoRoot, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${mergeBase}^{tree}`,
        ])
        .then(out => out.trim())
        .catch(() => ''),
    ]);

    // An empty-commit-only branch (same tree as merge-base) was not squash-merged; preserve its unlanded commits.
    if (!targetTree || !branchTree || !mergeBaseTree) continue;
    if (branchTree === mergeBaseTree) continue;

    // Exact tree equality: zero byte difference between branch and target.
    if (branchTree === targetTree) return true;

    // Exact 3-way in-memory merge: if merging `branchSha` into `targetSha` succeeds with zero conflicts
    // AND produces the exact `targetTree` OID AND every path changed on `mergeBase..branchSha` is byte-for-byte
    // identical between `targetSha` and `branchSha` (protecting against custom `.gitattributes` merge drivers),
    // then every byte of `branchSha`'s changes is already in `targetSha`.
    const mergedTree = await g
      .git(repoRoot, ['merge-tree', '--write-tree', targetSha, branchSha])
      .then(out => out.trim().split('\n')[0]?.trim() ?? '')
      .catch(() => '');

    if (!mergedTree || mergedTree !== targetTree) continue;

    const changedPathsRaw = await g
      .git(repoRoot, ['diff', '--name-only', '-z', mergeBase, branchSha])
      .catch(() => '');

    const changedPaths = changedPathsRaw.split('\0').filter(Boolean);
    if (changedPaths.length === 0) continue;

    const allPathsIdentical = await g
      .git(repoRoot, [
        'diff',
        '--quiet',
        targetSha,
        branchSha,
        '--',
        ...changedPaths,
      ])
      .then(
        () => true,
        () => false,
      );

    if (allPathsIdentical) return true;
  }

  return false;
}

/**
 * Deletes only explicitly owned `refs/werk/pull/<pr>` refs in their recorded repository when no remaining worktree
 * uses them and the ref still points to its recorded OID (keeping the ref if worktree enumeration fails or the ref
 * was replaced).
 */
async function cleanupTempRefs(
  g: Git,
  repoRoot: string,
  ownedPrRefs?: readonly {repoRoot: string; pr: number; oid: string}[],
): Promise<void> {
  const matchingPrs = (ownedPrRefs ?? []).filter(
    ref => ref.repoRoot === repoRoot,
  );

  if (matchingPrs.length === 0) return;

  // Do not swallow listWorktrees errors: if active worktrees cannot be verified, keep the PR ref.
  let remaining: {path: string; branch: string | null}[];

  try {
    remaining = await g.listWorktrees(repoRoot);
  } catch {
    return;
  }

  const activeHeads = new Set<string>();
  let headCheckFailed = false;

  for (const w of remaining) {
    try {
      const head = await g.headCommit(w.path);
      if (head) activeHeads.add(head);
    } catch {
      headCheckFailed = true;
    }
  }

  if (headCheckFailed) return;

  const activeBranches = new Set(remaining.map(w => w.branch).filter(Boolean));

  for (const {pr, oid} of matchingPrs) {
    const ref = `refs/werk/pull/${pr}`;
    const observedSha = await g
      .git(repoRoot, ['rev-parse', '--verify', '--quiet', ref])
      .then(out => out.trim())
      .catch(() => '');

    if (!observedSha || observedSha !== oid) continue;
    if (activeHeads.has(observedSha)) continue;
    if (
      [...activeBranches].some(
        b => b === `pr-${pr}` || b?.startsWith(`pr-${pr}-`),
      )
    )
      continue;

    // Atomic compare-and-delete against the recorded owned OID.
    await g.git(repoRoot, ['update-ref', '-d', ref, oid]).catch(() => {});
  }
}

/**
 * Whether `branch` is currently checked out, mid-rebase, or mid-bisect in any worktree of `repoRoot`.
 * Fails closed (`true`) if worktree enumeration or git-dir inspection fails.
 */
/**
 * Reads a git metadata file directly via `readFile`, returning `missing` only when the error reports
 * `ENOENT`/`ENOTDIR` (either via typed `errno` code or WSL/cloud adapter error text) and `error` for any
 * permission, I/O, or unknown failure.
 */
async function readOptionalGitMeta(
  g: Git,
  path: string,
): Promise<
  {status: 'ok'; content: string} | {status: 'missing'} | {status: 'error'}
> {
  try {
    return {status: 'ok', content: (await g.host.readFile(path)).trim()};
  } catch (err) {
    const e = err as {code?: string; stderr?: string; message?: string};

    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
      return {status: 'missing'};
    }

    const text = `${e?.stderr ?? ''} ${e?.message ?? ''}`;

    if (/no such file or directory|not a directory|enoent/i.test(text)) {
      return {status: 'missing'};
    }

    return {status: 'error'};
  }
}

/**
 * Checks whether `branch` is checked out, rebasing, or bisecting in any worktree without relying on `existsSync`
 * or `test -e` (which turn metadata access errors into `false`). Fails closed to `true` on any read or enumeration
 * error so in-use branches are preserved.
 */
async function isBranchInUse(
  g: Git,
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  let list: {path: string; branch: string | null}[];

  try {
    list = await g.listWorktrees(repoRoot);
  } catch {
    return true;
  }

  if (list.some(w => w.branch === branch)) return true;

  const fullRef = `refs/heads/${branch}`;
  const symRef = `ref: ${fullRef}`;

  for (const w of list) {
    let gitDir: string;

    try {
      gitDir = (
        await g.git(w.path, [
          'rev-parse',
          '--path-format=absolute',
          '--git-dir',
        ])
      ).trim();
    } catch {
      return true;
    }

    if (!gitDir) return true;

    const head = await readOptionalGitMeta(g, join(gitDir, 'HEAD'));
    if (head.status !== 'ok' || head.content === symRef) return true;

    for (const sub of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
      const meta = await readOptionalGitMeta(g, join(gitDir, sub));
      if (meta.status === 'error') return true;
      if (meta.status === 'ok' && meta.content === fullRef) return true;
    }

    // Fail closed if a bisect is active on this branch (BISECT_START stores the original branch name).
    const bisect = await readOptionalGitMeta(g, join(gitDir, 'BISECT_START'));
    if (bisect.status === 'error') return true;

    if (
      bisect.status === 'ok' &&
      (bisect.content === branch || bisect.content === fullRef)
    )
      return true;
  }

  return false;
}

/**
 * Removes worktrees. Without `force`, one with uncommitted changes stops it before anything is removed. Commits that are
 * on no branch get one.
 */
export async function removeWorktrees(
  repos: WorktreeRepo[],
  options: {
    deleteBranch: boolean;
    force: boolean;
    /** Base branch a merged PR targeted, checked alongside the repository default branch. */
    prBaseBranch?: string;
    /** Pull request refs explicitly owned by this worktree checkout and no other active worktree. */
    prRefs?: readonly {repoRoot: string; pr: number; oid: string}[];
  },
  g: Git = localRepos,
): Promise<Report> {
  const report: Report = {warnings: [], conflicts: []};

  if (!options.force) {
    for (const r of repos) {
      if (
        r.path &&
        (await g.exists(r.path)) &&
        (await g.changedFiles(r.path)).length
      ) {
        throw new Error(
          `${name(r.repoRoot)}'s worktree has uncommitted changes. Commit them or discard them first.`,
        );
      }
    }
  }

  for (const r of repos) {
    // A worktree synced from another computer has no local paths here, and a moved or deleted repo has nothing left
    // for git to remove or prune: skip git cleanup so the worktree can still be removed from n8n Werk. Operational
    // failures (e.g. WSL unreachable, permissions, I/O) still propagate so a healthy checkout isn't forgotten.
    if (!r.repoRoot || !r.path || (await isRepoMissing(g, r.repoRoot))) {
      continue;
    }

    // Nothing to read when its folder is gone, or before its first commit.
    const stranded = await strandedCommit(r.path, g).catch(() => '');

    if (stranded) {
      const branch = `${r.branch}-rescued-${stranded.slice(0, 7)}`;
      await g.git(r.repoRoot, ['branch', branch, stranded]);
      report.warnings.push(
        `Commits in ${name(r.repoRoot)} that were on no branch are now on ${branch}.`,
      );
    }

    const branchSha = await g
      .git(r.repoRoot, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${r.branch}`,
      ])
      .then(out => out.trim())
      .catch(() => '');

    await g.removeWorktree(r.repoRoot, r.path, options.force);

    // The default branch is never deleted, and a branch checked out or mid-rebase in any worktree is preserved.
    const defBranch = await g.defaultBranch(r.repoRoot);

    if (options.deleteBranch && r.branch !== defBranch && branchSha) {
      const safelyMerged = await isBranchSquashMerged(
        g,
        r.repoRoot,
        r.branch,
        branchSha,
        defBranch,
        r.baseBranch,
        options.prBaseBranch,
      );

      if (!safelyMerged) {
        report.warnings.push(
          `Branch ${r.branch} in ${name(r.repoRoot)} was kept: it has commits that aren't merged.`,
        );
      } else if (await isBranchInUse(g, r.repoRoot, r.branch)) {
        report.warnings.push(
          `Branch ${r.branch} in ${name(r.repoRoot)} was kept: it is checked out, rebasing, or bisecting in another worktree.`,
        );
      } else {
        // Atomic compare-and-delete against the verified tip immediately after confirming not in use.
        await g
          .git(r.repoRoot, [
            'update-ref',
            '-d',
            `refs/heads/${r.branch}`,
            branchSha,
          ])
          .catch(() =>
            report.warnings.push(
              `Branch ${r.branch} in ${name(r.repoRoot)} was kept: it moved or has commits that aren't merged.`,
            ),
          );
      }
    }

    await cleanupTempRefs(g, r.repoRoot, options.prRefs);
  }

  return report;
}

export async function branchStatus(
  repos: WorktreeRepo[],
  g: Git = localRepos,
): Promise<BranchStatus> {
  const status: BranchStatus = {
    dirty: 0,
    ahead: 0,
    behind: 0,
    missing: false,
    conflicts: 0,
    unfinished: false,
  };

  // The repositories side by side: one after another they add up to seconds in large repositories.
  const read = await Promise.all(
    repos.map(async r => {
      if (!r.path || !r.repoRoot) return null;

      // Legacy worktrees created with `from: origin/<branch>` stored their own remote ref as baseBranch.
      // Compare against the default branch instead so ahead/behind and merged detection don't compare a branch to itself.
      let effectiveBase = r.baseBranch;

      if (effectiveBase && effectiveBase.endsWith(`/${r.branch}`)) {
        const remote = await g.splitRemoteBranch(r.repoRoot, effectiveBase);

        if (remote?.branch === r.branch) {
          const main = await g.defaultBranch(r.repoRoot);
          effectiveBase = main && main !== r.branch ? main : null;
        }
      }

      const [one, head] = await Promise.all([
        checkoutStatus(
          r.path,
          effectiveBase ? {base: effectiveBase, branch: r.branch} : null,
          g,
        ),
        r.baseCommit
          ? g.headCommit(r.path).catch(() => '')
          : Promise.resolve(''),
      ]);

      return (
        one && {
          r:
            effectiveBase === r.baseBranch
              ? r
              : {...r, baseBranch: effectiveBase},
          ...one,
          moved: !!r.baseCommit && !!head && head !== r.baseCommit,
        }
      );
    }),
  );

  const each: RepoBranchStatus[] = [];
  let moved = false;

  for (const one of read) {
    if (!one) {
      status.missing = true;
      continue;
    }

    const {r, dirty, ahead} = one;
    status.dirty += dirty;
    status.conflicts += one.conflicts;
    status.unfinished ||= one.unfinished;
    status.ahead += ahead;
    status.behind += one.behind;
    if (one.unpushed > 0)
      status.unpushed = (status.unpushed ?? 0) + one.unpushed;
    moved ||= one.moved;
    each.push({
      name: name(r.repoRoot),
      branch: r.branch,
      baseBranch: r.baseBranch,
      dirty,
      ahead,
    });
  }

  if (moved) status.movedFromBase = true;

  return repos.length > 1 ? {...status, repos: each} : status;
}

/** One checkout's side of `BranchStatus`. */
interface CheckoutStatus {
  dirty: number;
  conflicts: number;
  unfinished: boolean;
  ahead: number;
  behind: number;
  unpushed: number;
  upstreamBehind: number | null;
}

/**
 * Commits on HEAD that have not been pushed to its remote tracking branch (`@{u}` or `origin/<branch>`).
 * Uses `upstreamAhead` from `git status --porcelain=v2 --branch` when present, falling back to `origin/<branch>`
 * and then `ahead` when the branch has never been pushed yet.
 */
async function unpushedCount(
  path: string,
  branch: string | null,
  ahead: number,
  upstreamAhead: number | null,
  g: Git,
): Promise<number> {
  if (upstreamAhead !== null) return upstreamAhead;

  if (branch) {
    const fromOrigin = await g.revListCount(path, `origin/${branch}..HEAD`);
    if (fromOrigin !== null) return fromOrigin;
  }

  return ahead;
}

/**
 * A checkout's uncommitted and conflicted files, whether a merge or rebase waits to be finished, and how far its branch
 * is from `compare.base`; null when its folder is gone. Its git calls run side by side, `git status` the slow one, so
 * `compare` may still be on its way.
 */
async function checkoutStatus(
  path: string,
  compare:
    | {base: string; branch: string}
    | null
    | Promise<{base: string; branch: string} | null>,
  g: Git,
): Promise<CheckoutStatus | null> {
  if (!(await g.exists(path))) return null;
  const resolved = Promise.resolve(compare);
  const [files, unfinished, counts] = await Promise.all([
    g.statusSummary(path),
    g.integrationInProgress(path),
    resolved.then(c =>
      // HEAD, not the branch: commits made after it was detached count too.
      c ? g.aheadBehind(path, c.base, 'HEAD') : {ahead: 0, behind: 0},
    ),
  ]);

  const c = await resolved;
  const unpushed = await unpushedCount(
    path,
    c?.branch ?? files.branch,
    counts.ahead,
    files.upstreamAhead,
    g,
  );

  return {
    dirty: files.changed,
    conflicts: files.unmerged,
    unfinished: unfinished !== null,
    ...counts,
    unpushed,
    upstreamBehind: files.upstreamBehind,
  };
}

/**
 * The main checkouts' git state: the first one's branch and default branch, and their status taken together. Their
 * uncommitted changes count only on a branch, unless none is on one (mid-rebase, say); conflicts count everywhere.
 * With several repositories each gets a line, detached ones too. Every repository is read once, its branch and
 * `git status` side by side, as status takes about half a second in a large repository.
 */
export async function currentStatus(
  roots: string[],
  g: Git = localRepos,
): Promise<{
  branch: string | null;
  defaultBranch: string | null;
  current: BranchStatus;
}> {
  const read = await Promise.all(
    roots.map(async root => {
      const names = Promise.all([g.currentBranch(root), g.defaultBranch(root)]);
      const [[branch, main], state] = await Promise.all([
        names,
        checkoutStatus(
          root,
          names.then(([b, d]) =>
            b && d && d !== b ? {base: d, branch: b} : null,
          ),
          g,
        ),
      ]);

      let upstreamBehind = 0;
      let headCommitAt: number | undefined;

      if (branch && main && branch === main && state) {
        if (state.upstreamBehind !== null) {
          upstreamBehind = state.upstreamBehind;
        } else {
          const fromOrigin = await g
            .git(root, ['rev-list', '--count', `HEAD..origin/${main}`])
            .then(out => Number.parseInt(out.trim(), 10))
            .catch(() => 0);

          upstreamBehind = Number.isNaN(fromOrigin) ? 0 : fromOrigin;
        }

        if (upstreamBehind > 0) {
          headCommitAt = (await g.headInfo(root))?.commitAt;
        }
      }

      return {root, branch, main, state, upstreamBehind, headCommitAt};
    }),
  );

  const current: BranchStatus = {
    dirty: 0,
    ahead: 0,
    behind: 0,
    missing: false,
    conflicts: 0,
    unfinished: false,
  };

  const anyOnBranch = read.some(r => r.branch);

  for (const {branch, state, upstreamBehind, headCommitAt} of read) {
    current.conflicts += state?.conflicts ?? 0;
    current.unfinished ||= state?.unfinished ?? false;
    if (branch || !anyOnBranch) current.dirty += state?.dirty ?? 0;
    if (!branch) continue;
    if (!state) current.missing = true;
    current.ahead += state?.ahead ?? 0;
    current.behind += state?.behind ?? 0;
    if (state && state.unpushed > 0)
      current.unpushed = (current.unpushed ?? 0) + state.unpushed;

    if (upstreamBehind > 0) {
      current.upstreamBehind = (current.upstreamBehind ?? 0) + upstreamBehind;

      if (
        headCommitAt !== undefined &&
        (current.headCommitAt === undefined ||
          headCommitAt < current.headCommitAt)
      ) {
        current.headCommitAt = headCommitAt;
      }
    }
  }

  const repos =
    roots.length > 1
      ? read.map(({root, branch, main, state}) => ({
          name: name(root),
          branch,
          baseBranch: branch && main && main !== branch ? main : null,
          dirty: state?.dirty ?? 0,
          ahead: branch ? (state?.ahead ?? 0) : 0,
        }))
      : undefined;

  return {
    branch: read[0]?.branch ?? null,
    defaultBranch: read[0]?.main ?? null,
    current: {...current, repos},
  };
}

/**
 * Trades places: each repository's main checkout takes the worktree's branch, and the worktree takes the branch the
 * main checkout was on. Uncommitted work stays with its branch. It is its own inverse, so doing it again swaps back.
 * The base follows the branch too: the branch arriving in the worktree is based on the default branch, as it was in the
 * main checkout, rather than inheriting the base of the branch that left.
 */
export async function swapWorktrees(
  repos: WorktreeRepo[],
  g: Git = localRepos,
): Promise<{repos: WorktreeRepo[]} & Report> {
  const report: Report = {warnings: [], conflicts: []};
  const done: {was: WorktreeRepo; now: WorktreeRepo}[] = [];

  // Both sides are stashed and switched, which drops the state of an unfinished merge.
  for (const r of repos) {
    if (!(await g.exists(r.path))) continue;
    await assertNoIntegrationInProgress(r, g);
    await assertMainCheckoutFree(r.repoRoot, g);
  }

  try {
    for (const r of repos) {
      if (!(await g.exists(r.path))) {
        throw new Error(
          `${name(r.repoRoot)}'s worktree folder is missing, so there is nothing to swap with.`,
        );
      }

      const main = await g.currentBranch(r.repoRoot);
      if (!main)
        throw new Error(
          `${name(r.repoRoot)} isn't on a branch (detached HEAD), so it can't be swapped.`,
        );
      const base = await g.defaultBranch(r.repoRoot);
      await swapRepo(g, r, main, r.branch, report);
      done.push({
        was: r,
        now: {
          ...r,
          branch: main,
          baseBranch: base && base !== main ? base : null,
        },
      });
    }
  } catch (err) {
    // The main checkout now has what the worktree had; swapping the same pair again puts each branch back.
    for (const {was, now} of done.reverse()) {
      await swapRepo(g, now, was.branch, now.branch, report).catch(
        log.ignore(`Rolling back: swapping ${now.path} back`),
      );
    }

    throw withWarnings(err, report);
  }

  return {repos: done.map(d => d.now), ...report};
}

/** Puts `incoming` in the main checkout and `outgoing`, which the main checkout has now, in the worktree. */
async function swapRepo(
  g: Git,
  r: WorktreeRepo,
  outgoing: string,
  incoming: string,
  report: Report,
): Promise<void> {
  const mainStash = (await g.changedFiles(r.repoRoot)).length
    ? await g.stash(r.repoRoot, `n8n-werk: swapping ${outgoing}`)
    : null;

  let wtStash: string | null = null;

  try {
    if ((await g.changedFiles(r.path)).length)
      wtStash = await g.stash(r.path, `n8n-werk: swapping ${incoming}`);

    // A branch is only free once nothing has it checked out, so the worktree lets go first.
    await g.checkout(r.path, null);
    await g.checkout(r.repoRoot, incoming);
    await g.checkout(r.path, outgoing);
  } catch (err) {
    await g
      .checkout(r.path, null)
      .catch(log.ignore(`Rolling back: detaching ${r.path}`));

    await g
      .checkout(r.repoRoot, outgoing)
      .catch(
        log.ignore(`Rolling back: checking out ${outgoing} in ${r.repoRoot}`),
      );

    await g
      .checkout(r.path, incoming)
      .catch(log.ignore(`Rolling back: checking out ${incoming} in ${r.path}`));

    await restore(
      r.repoRoot,
      mainStash,
      "The main checkout's changes",
      report,
      g,
    );

    await restore(r.path, wtStash, "The worktree's changes", report, g);
    throw err;
  }

  await restore(
    r.path,
    mainStash,
    `Changes that were on ${outgoing}`,
    report,
    g,
  );

  await restore(
    r.repoRoot,
    wtStash,
    `Changes that were on ${incoming}`,
    report,
    g,
  );
}
