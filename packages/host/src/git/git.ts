import {basename, isAbsolute, join} from 'node:path';

import {type GitHost, localGit} from './git-host';
import {porcelainCounts, porcelainV2Summary, UNMERGED_CODES} from './parse';
import {byRefs, readLocalBranch, readLocalIntegration} from './ref-cache';

export type Strategy = 'merge' | 'rebase';

export type Operation = Strategy | 'cherry-pick' | 'revert';

/** Why nothing else can start in a checkout. The app has no way to finish a cherry-pick or revert, so it names git's. */
export function unfinishedMessage(where: string, operation: Operation): string {
  const way =
    operation === 'merge' || operation === 'rebase'
      ? 'Finish or abort it first.'
      : `Run "git ${operation} --continue" or "git ${operation} --abort" there first.`;

  return `${where} is in the middle of a ${operation}. ${way}`;
}

/**
 * `git status` listing every untracked file, with git's untracked cache on. Finding untracked files is most of what
 * status costs in a large repository (it opens every folder: ~400ms of ~450ms on n8n); the cache, kept in the index,
 * remembers each folder's listing by its modified and changed times so later calls open only folders that changed
 * (~90ms). git only uses the cache for the mode set in config, never one given as a flag, hence
 * `status.showUntrackedFiles` rather than `--untracked-files=all`, and never with a pathspec. The first call, and
 * the first after the user's own `git status` in another mode, builds it at the old speed; when the index is locked
 * git just doesn't save it.
 */
const CACHED_STATUS = [
  '-c',
  'core.untrackedCache=true',
  '-c',
  'status.showUntrackedFiles=all',
  'status',
];

const PLAIN_STATUS = ['status', '--untracked-files=all'];

/**
 * Whether git is 2.37 or later: the first that uses the untracked cache when every untracked file is listed (before,
 * it's skipped, so it only costs), and well past 2.31's fix to how the cache was sized in memory.
 */
export function cachesUntracked(version: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(version);

  return (
    !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 37))
  );
}

/** Takes the paths given to git as names, not patterns: `[id].tsx` must not also match `i.tsx`. */
export const LITERAL = '--literal-pathspecs';

const untrackedCacheOk = new WeakMap<GitHost, Promise<boolean>>();

/**
 * Whether a git failure was another process holding a lock on a remote-tracking ref (or the packed refs) for a moment:
 * a fetch elsewhere, an IDE's auto-fetch, an agent's own git. Git gives up before changing anything when it can't take
 * the lock, so trying the same fetch again once the other process is done is safe.
 */
export function isRefLockError(message: string): boolean {
  return /cannot lock ref 'refs\/remotes\/|unable to update local ref|packed-refs\.lock/i.test(
    message,
  );
}

/** The git subcommand in a list of arguments, past any leading `-c key=value` and other options. */
function subcommand(args: readonly string[]): string | undefined {
  let skip = false;

  for (const a of args) {
    if (skip) skip = false;
    else if (a === '-c' || a === '-C') skip = true;
    else if (!a.startsWith('-')) return a;
  }

  return undefined;
}

/**
 * Commands retried when another process held a ref lock. Both only fail that way in their fetch step, before anything
 * in the checkout changes; nothing else is retried, so no half-done command ever runs twice.
 */
const RETRIED_ON_REF_LOCK = new Set(['fetch', 'pull']);
const REF_LOCK_RETRY_DELAYS_MS = [200, 600];

/**
 * The git work Rokura does on a place's checkouts, on whichever machine holds them: `localRepos` for this computer, or
 * a `Git` made from a cloud machine's `GitHost`. Every call is the same either way.
 */
export class Git {
  constructor(readonly host: GitHost) {}

  /** git in a folder, with failures carrying git's own message. `env` adds to the environment, e.g. GIT_INDEX_FILE. */
  async git(
    cwd: string,
    args: string[],
    env?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<string> {
    const retried = RETRIED_ON_REF_LOCK.has(subcommand(args) ?? '');
    const deadlineAt =
      options?.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Date.now() + options.timeoutMs
        : undefined;

    for (let attempt = 0; ; attempt++) {
      const remaining =
        deadlineAt !== undefined ? deadlineAt - Date.now() : undefined;

      if (remaining !== undefined && remaining <= 0) {
        throw new Error(
          `git ${args.slice(0, 2).join(' ')} timed out after ${options!.timeoutMs}ms.`,
        );
      }

      try {
        return await this.host.gitRaw(
          cwd,
          args,
          env,
          remaining !== undefined ? {timeoutMs: remaining} : undefined,
        );
      } catch (err) {
        const delay = REF_LOCK_RETRY_DELAYS_MS[attempt];

        if (
          !retried ||
          delay === undefined ||
          !isRefLockError(err instanceof Error ? err.message : String(err))
        )
          throw err;

        if (deadlineAt !== undefined && Date.now() + delay >= deadlineAt)
          throw err;

        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  private ok(cwd: string, args: string[], options?: {timeoutMs?: number}) {
    return this.git(cwd, args, undefined, options).then(
      () => true,
      () => false,
    );
  }

  exists(abs: string) {
    return this.host.exists(abs);
  }

  isRepo(root: string) {
    return this.ok(root, ['rev-parse', '--is-inside-work-tree']);
  }

  hasUpstream(root: string) {
    return this.ok(root, ['rev-parse', '--abbrev-ref', '@{u}']);
  }

  /** The top of the repository a folder is in, as a real path, or null outside git. */
  async repoRoot(dir: string): Promise<string | null> {
    try {
      return await this.host.realpath(
        (await this.git(dir, ['rev-parse', '--show-toplevel'])).trim(),
      );
    } catch {
      return null;
    }
  }

  /** The branch checked out, or null when HEAD is detached or the repository has no commits. */
  async currentBranch(cwd: string): Promise<string | null> {
    if (this.host === localGit) {
      const fast = readLocalBranch(cwd);
      if (fast !== undefined) return fast;
    }

    try {
      return (
        (
          await this.git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
        ).trim() || null
      );
    } catch {
      return null;
    }
  }

  branchExists(cwd: string, branch: string, options?: {timeoutMs?: number}) {
    return this.ok(
      cwd,
      ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      options,
    );
  }

  /** A remote branch git knows about, as `origin/x`, from the last fetch. */
  remoteBranchExists(cwd: string, ref: string) {
    return this.ok(cwd, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/${ref}`,
    ]);
  }

  /** The local branch a remote one would get, and its remote: `origin/feat/x` is `feat/x` on `origin`; null when the
   * name starts with no remote this repository has. */
  async splitRemoteBranch(
    cwd: string,
    ref: string,
  ): Promise<{remote: string; branch: string} | null> {
    return splitRemoteRef(await this.remoteNames(cwd), ref);
  }

  async remoteNames(cwd: string) {
    return (await this.git(cwd, ['remote']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
  }

  /** Local and remote branches, the most recently committed to first, without the remotes' HEAD pointers. */
  async allBranches(
    cwd: string,
  ): Promise<{name: string; kind: 'local' | 'remote'; committedAt: number}[]> {
    const out = await this.git(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%09%(committerdate:unix)',
      'refs/heads',
      'refs/remotes',
    ]);

    const branches: {
      name: string;
      kind: 'local' | 'remote';
      committedAt: number;
    }[] = [];

    for (const line of out.split('\n')) {
      const [ref, time] = line.split('\t');
      if (!ref) continue;
      const local = ref.startsWith('refs/heads/');
      const name = ref.replace(/^refs\/(heads|remotes)\//, '');
      if (!local && name.endsWith('/HEAD')) continue;
      branches.push({
        name,
        kind: local ? 'local' : 'remote',
        committedAt: Number(time) * 1000,
      });
    }

    return branches;
  }

  /** `main` or whatever the remote calls its default, else `main` or `master` if there is one, else null. */
  async defaultBranch(
    cwd: string,
    options?: {timeoutMs?: number},
  ): Promise<string | null> {
    const deadlineAt =
      options?.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Date.now() + options.timeoutMs
        : undefined;

    const remainingOpt = () => {
      if (deadlineAt === undefined) return undefined;
      const left = deadlineAt - Date.now();

      return left > 0 ? {timeoutMs: left} : null;
    };

    const opt = remainingOpt();
    if (opt === null) return null;

    // Asked all at once: each is a git process, and this is on the path of every status the UI shows.
    const [remote, hasMain, hasMaster] = await Promise.all([
      this.git(
        cwd,
        ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
        undefined,
        opt,
      )
        .then(ref => ref.trim().replace(/^origin\//, ''))
        // No remote default; the usual names then.
        .catch(() => ''),
      this.branchExists(cwd, 'main', opt),
      this.branchExists(cwd, 'master', opt),
    ]);

    if (remote) {
      if (remote === 'main') {
        if (hasMain) return remote;
      } else if (remote === 'master') {
        if (hasMaster) return remote;
      } else {
        const nextOpt = remainingOpt();

        if (nextOpt !== null && (await this.branchExists(cwd, remote, nextOpt)))
          return remote;
      }
    }

    return hasMain ? 'main' : hasMaster ? 'master' : null;
  }

  /**
   * The start of a `git status` that lists every untracked file, with the untracked cache when this git has it (see
   * CACHED_STATUS). Add `--porcelain` and the like after it, and no pathspec when the cache should be used.
   */
  async statusAll(cwd: string): Promise<string[]> {
    let ok = untrackedCacheOk.get(this.host);

    if (!ok) {
      ok = this.host
        .gitRaw(cwd, ['--version'])
        .then(cachesUntracked, () => false);

      untrackedCacheOk.set(this.host, ok);
    }

    return [...((await ok) ? CACHED_STATUS : PLAIN_STATUS)];
  }

  /** Files with uncommitted changes, untracked ones included. */
  async changedFiles(cwd: string): Promise<string[]> {
    const out = await this.git(cwd, [
      ...(await this.statusAll(cwd)),
      '--porcelain',
    ]);

    return out.split('\n').filter(l => l.trim());
  }

  /**
   * How many files `changedFiles` would list, and how many of them have conflicts. Status is the slow part of reading a
   * checkout in a large repository (it looks at every file), so the conflicts come from the same call rather than a
   * second pass over the files. Nothing changed when git can't tell.
   */
  async changeCounts(
    cwd: string,
  ): Promise<{changed: number; unmerged: number}> {
    try {
      return porcelainCounts(
        await this.git(cwd, [...(await this.statusAll(cwd)), '--porcelain']),
      );
    } catch {
      return {changed: 0, unmerged: 0};
    }
  }

  /**
   * Like `changeCounts`, using `--porcelain=v2 --branch` so the same `git status` call also reports the branch name
   * and commits ahead of its configured upstream (`@{u}`), avoiding a follow-up `rev-list @{u}..HEAD` process.
   */
  async statusSummary(cwd: string): Promise<{
    changed: number;
    unmerged: number;
    branch: string | null;
    upstreamAhead: number | null;
    upstreamBehind: number | null;
  }> {
    try {
      return porcelainV2Summary(
        await this.git(cwd, [
          ...(await this.statusAll(cwd)),
          '--porcelain=v2',
          '--branch',
        ]),
      );
    } catch {
      return {
        changed: 0,
        unmerged: 0,
        branch: null,
        upstreamAhead: null,
        upstreamBehind: null,
      };
    }
  }

  /** Commits on `branch` that `base` lacks (`ahead`), and the other way round (`behind`). */
  async aheadBehind(
    cwd: string,
    base: string,
    branch: string,
  ): Promise<{ahead: number; behind: number}> {
    // Let errors reject out of byRefs() so transient git failures are never cached as {ahead: 0, behind: 0}.
    const read = async () => {
      const [behind, ahead] = (
        await this.git(cwd, [
          'rev-list',
          '--left-right',
          '--count',
          `${base}...${branch}`,
        ])
      )
        .trim()
        .split(/\s+/)
        .map(Number);

      return {ahead: ahead || 0, behind: behind || 0};
    };

    try {
      return this.host === localGit
        ? await byRefs(cwd, `aheadBehind:${base}...${branch}`, read)
        : await read();
    } catch {
      return {ahead: 0, behind: 0};
    }
  }

  /** Number of commits in `range` (e.g. `origin/feat..HEAD`), or `null` when either ref doesn't exist. */
  async revListCount(cwd: string, range: string): Promise<number | null> {
    const read = async () => {
      try {
        const out = await this.git(cwd, ['rev-list', '--count', range]);
        const n = Number.parseInt(out.trim(), 10);

        return Number.isNaN(n) ? null : n;
      } catch (err) {
        // Exit 128 ("unknown revision") is a deterministic ref-state answer (ref absent); rethrow other errors so
        // byRefs() doesn't cache transient failures.
        const msg = err instanceof Error ? err.message : String(err);

        if (/unknown revision|bad revision|ambiguous argument/i.test(msg)) {
          return null;
        }

        throw err;
      }
    };

    try {
      return this.host === localGit
        ? await byRefs(cwd, `revListCount:${range}`, read)
        : await read();
    } catch {
      return null;
    }
  }

  private async stashTip(cwd: string) {
    return (
      await this.git(cwd, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(
        () => '',
      )
    ).trim();
  }

  /**
   * Stashes every change, untracked files included, and returns the stash's commit, or null when there was nothing.
   * Stashes are shared by a repository's worktrees, so the commit is how it is found again.
   */
  async stash(cwd: string, message: string): Promise<string | null> {
    const before = await this.stashTip(cwd);

    try {
      await this.git(cwd, [
        'stash',
        'push',
        '--include-untracked',
        '-m',
        message,
      ]);
    } catch {
      // Another git process, such as an editor refreshing its status, can hold the index for a moment.
      await new Promise(resolve => setTimeout(resolve, 400));
      await this.git(cwd, [
        'stash',
        'push',
        '--include-untracked',
        '-m',
        message,
      ]);
    }

    const after = await this.stashTip(cwd);

    return after && after !== before ? after : null;
  }

  /** Applies a stash made by `stash`; false when it conflicts, in which case the stash is kept either way. */
  stashApply(cwd: string, sha: string) {
    return this.ok(cwd, ['stash', 'apply', sha]);
  }

  /**
   * Undoes a `stashApply` that conflicted: the checkout goes back to `commit` with nothing uncommitted, and the files the
   * stash had brought back untracked are removed. The stash itself still holds all of it.
   */
  async undoStashApply(
    cwd: string,
    sha: string,
    commit: string,
  ): Promise<void> {
    await this.git(cwd, ['reset', '--hard', '-q', commit]);
    // A stash made with --include-untracked keeps those files in its third parent; only those are removed.
    const untracked = await this.git(cwd, [
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      `${sha}^3`,
    ]).catch(() => '');

    for (const file of untracked.split('\0').filter(Boolean))
      await this.host.remove(join(cwd, file));
  }

  /** The commit checked out. */
  async headCommit(cwd: string) {
    return (await this.git(cwd, ['rev-parse', 'HEAD'])).trim();
  }

  /** The checked-out commit's SHA and committer timestamp (Unix ms), or null when HEAD is unborn/unreadable. */
  async headInfo(cwd: string): Promise<{sha: string; commitAt: number} | null> {
    const out = await this.git(cwd, [
      'show',
      '-s',
      '--format=%H%n%ct',
      'HEAD',
    ]).catch(() => '');

    const [sha, sec] = out.trim().split('\n');
    const seconds = Number(sec);
    if (!sha || !Number.isFinite(seconds)) return null;

    return {sha, commitAt: seconds * 1000};
  }

  /** Files left with conflicts, by a merge, rebase or stash apply. */
  async unmergedFiles(cwd: string): Promise<string[]> {
    return (
      await this.git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(
        () => '',
      )
    )
      .split('\n')
      .filter(Boolean);
  }

  async stashDrop(cwd: string, sha: string): Promise<void> {
    const list = (await this.git(cwd, ['stash', 'list', '--format=%H'])).split(
      '\n',
    );

    const index = list.indexOf(sha);
    if (index >= 0) await this.git(cwd, ['stash', 'drop', `stash@{${index}}`]);
  }

  /** Local branches, the most recently committed to first. */
  async localBranches(cwd: string, limit: number): Promise<string[]> {
    const out = await this.git(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      `--count=${limit}`,
      '--format=%(refname:short)',
      'refs/heads',
    ]);

    return out.split('\n').filter(Boolean);
  }

  /** Checks out a branch, or detaches HEAD at the current commit when `branch` is null. */
  async checkout(cwd: string, branch: string | null): Promise<void> {
    await this.git(
      cwd,
      branch ? ['checkout', branch] : ['checkout', '--detach'],
    );
  }

  /** Removes a worktree (with `--force` only when `force` is true), or forgets one whose folder is already gone. */
  async removeWorktree(cwd: string, path: string, force = true): Promise<void> {
    const real = await this.host.realpath(path).catch(() => path);

    try {
      await this.git(
        cwd,
        force
          ? ['worktree', 'remove', '--force', real]
          : ['worktree', 'remove', real],
      );
    } catch (err) {
      await this.git(cwd, ['worktree', 'prune']);

      if (
        (await this.listWorktrees(cwd)).some(
          w => w.path === real || w.path === path,
        )
      )
        throw err;
    }
  }

  /** Every checkout of the repository: the main one and its worktrees. */
  async listWorktrees(
    cwd: string,
  ): Promise<{path: string; branch: string | null}[]> {
    const out = await this.git(cwd, ['worktree', 'list', '--porcelain']);

    return Promise.all(
      out
        .split('\n\n')
        .filter(b => b.trim())
        .map(async block => {
          const lines = block.split('\n');
          const path =
            lines.find(l => l.startsWith('worktree '))?.slice(9) ?? '';

          const ref = lines.find(l => l.startsWith('branch '))?.slice(7);

          return {
            path: await this.host.realpath(path),
            branch: ref?.replace(/^refs\/heads\//, '') ?? null,
          };
        }),
    );
  }

  /**
   * Brings `ref` into the branch checked out in `cwd`. Returns the conflicting files, with the merge or rebase left
   * in progress for them to be resolved; empty when it went through.
   */
  async integrate(
    cwd: string,
    ref: string,
    strategy: Strategy,
  ): Promise<string[]> {
    // Git refuses to start over an unfinished merge, and the abort below would then throw away the user's resolution.
    const unfinished = await this.integrationInProgress(cwd);
    if (unfinished)
      throw new Error(unfinishedMessage(basename(cwd), unfinished));

    try {
      await this.git(
        cwd,
        strategy === 'rebase' ? ['rebase', ref] : ['merge', '--no-edit', ref],
      );

      return [];
    } catch (err) {
      const files = await this.unmergedFiles(cwd);

      if (files.length === 0) {
        await this.abortIntegration(cwd, strategy);
        throw err;
      }

      return files;
    }
  }

  async abortIntegration(cwd: string, strategy: Strategy): Promise<void> {
    await this.git(cwd, [
      strategy === 'rebase' ? 'rebase' : 'merge',
      '--abort',
    ]).catch(() => undefined);
  }

  /** The merge or rebase waiting to be finished in a checkout, if any. */
  async integrationInProgress(cwd: string): Promise<Strategy | null> {
    if (this.host === localGit) {
      const fast = readLocalIntegration(cwd);
      if (fast !== undefined) return fast;
    }

    try {
      // One git call for the three paths, then the checks side by side.
      const out = await this.git(cwd, [
        'rev-parse',
        '--git-path',
        'rebase-merge',
        '--git-path',
        'rebase-apply',
        '--git-path',
        'MERGE_HEAD',
      ]);

      const paths = out
        .split('\n')
        .map(p => p.trim())
        .filter(Boolean)
        .map(p => (isAbsolute(p) ? p : join(cwd, p)));

      if (paths.length !== 3) return null;
      const [rebaseMerge, rebaseApply, merge] = await Promise.all(
        paths.map(p => this.host.exists(p)),
      );

      if (rebaseMerge || rebaseApply) return 'rebase';

      return merge ? 'merge' : null;
    } catch {
      return null;
    }
  }

  /**
   * Any operation waiting to be finished in a checkout. Wider than `integrationInProgress`, which only names what the app
   * can finish itself: switching branches, stashing or merging loses the state of all of these. A bisect isn't one, as
   * its log survives them.
   */
  async operationInProgress(cwd: string): Promise<Operation | null> {
    // A rebase stopped on a conflict can have a CHERRY_PICK_HEAD too, so it comes first.
    const integration = await this.integrationInProgress(cwd);
    if (integration) return integration;
    const has = (ref: string) =>
      this.ok(cwd, ['rev-parse', '--quiet', '--verify', ref]);

    if (await has('CHERRY_PICK_HEAD')) return 'cherry-pick';

    return (await has('REVERT_HEAD')) ? 'revert' : null;
  }

  /**
   * Finishes a merge (commits it with git's message) or continues a rebase. A rebase can stop again on the next
   * commit's conflicts, which isn't a failure: they show up as conflicted files.
   */
  async continueIntegration(cwd: string, strategy: Strategy): Promise<void> {
    if (strategy === 'merge') {
      await this.git(cwd, ['commit', '--no-edit']);

      return;
    }

    try {
      // No editor to open: keep each commit's message as it is.
      await this.git(cwd, ['-c', 'core.editor=true', 'rebase', '--continue']);
    } catch (err) {
      if ((await this.unmergedFiles(cwd)).length === 0) throw err;
    }
  }

  /**
   * The conflicted files and which side deleted each, if one did. Porcelain's two letters are ours then theirs; in a
   * rebase "ours" is the branch being rebased onto, so from the user's side the two swap.
   */
  async conflictedFiles(
    cwd: string,
    strategy: Strategy | null,
  ): Promise<{path: string; deletedBy: 'mine' | 'theirs' | 'both' | null}[]> {
    const out = await this.git(cwd, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=no',
    ]).catch(() => '');

    const files: {
      path: string;
      deletedBy: 'mine' | 'theirs' | 'both' | null;
    }[] = [];

    const entries = out.split('\0');

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const code = entry.slice(0, 2);
      // Renames carry their old path as the next entry.
      if (code[0] === 'R' || code[0] === 'C') i++;
      if (!UNMERGED_CODES.has(code)) continue;
      const ours = code[0] === 'D';
      const theirs = code[1] === 'D';
      const [mine, other] =
        strategy === 'rebase' ? [theirs, ours] : [ours, theirs];

      files.push({
        path: entry.slice(3),
        deletedBy:
          mine && other ? 'both' : mine ? 'mine' : other ? 'theirs' : null,
      });
    }

    return files;
  }

  /** Resolves a conflicted file to one side's whole version, mine or theirs (see `conflictedFiles`), and stages it. */
  async resolveToSide(
    cwd: string,
    path: string,
    side: 'mine' | 'theirs',
    strategy: Strategy | null,
  ): Promise<void> {
    const flag =
      (side === 'mine') === (strategy !== 'rebase') ? '--ours' : '--theirs';

    if (await this.ok(cwd, [LITERAL, 'checkout', flag, '--', path]))
      await this.git(cwd, [LITERAL, 'add', '--', path]);
    // That side has no version of the file: it deleted it.
    else await this.git(cwd, [LITERAL, 'rm', '-q', '--', path]);
  }
}

/** `splitRemoteBranch` with the remotes already read. */
export function splitRemoteRef(
  remotes: string[],
  ref: string,
): {remote: string; branch: string} | null {
  // The longest match first, as a remote's own name may have a slash in it.
  const remote = [...remotes]
    .sort((a, b) => b.length - a.length)
    .find(r => ref.startsWith(`${r}/`));

  return remote ? {remote, branch: ref.slice(remote.length + 1)} : null;
}

/** Git on this computer's disk. */
export const localRepos = new Git(localGit);

// This computer's git as plain functions, for code that only ever works on local checkouts.
const l = localRepos;
export const git = l.git.bind(l);
export const isRepo = l.isRepo.bind(l);
export const hasUpstream = l.hasUpstream.bind(l);
export const repoRoot = l.repoRoot.bind(l);
export const currentBranch = l.currentBranch.bind(l);
export const defaultBranch = l.defaultBranch.bind(l);
export const listWorktrees = l.listWorktrees.bind(l);
