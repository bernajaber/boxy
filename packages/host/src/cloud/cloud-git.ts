import {posix} from 'node:path';

import type {
  AgentStaging,
  BranchLog,
  BranchPr,
  FileDiff,
  GitState,
} from '@n8n-werk/protocol/host-api/types';
import type {CloudSandbox} from '@n8n-werk/sandbox';

import {branchPrFromGitHub, prMatchesCheckout} from '../git/branch-pr';
import {Git} from '../git/git';
import {GitLocks} from '../git/git-locks';
import {LOG_FORMAT, parseLog} from '../git/parse';
import {canonicalRemote} from '../git/repo-identity';
import {porcelainNames, textNumstat} from '../git/thread-commit';

const LOG_LIMIT = 50;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/** The host's git locks and the project whose cloud machine the box is on. */
export interface CloudLock {
  locks: Pick<GitLocks, 'run'>;
  projectId: string;
}

/**
 * The changes bar's git work for a cloud thread, run in its box. A cloud thread's changed files are taken as its own;
 * but the project's cloud threads share the machine's checkouts, so with a `lock`, commits, staging and pushes wait for
 * each other and for worktree operations on the same folders.
 */
export class CloudGit {
  constructor(
    private readonly box: CloudSandbox,
    private readonly lock?: CloudLock,
    private readonly gitToken?: () => string | undefined,
  ) {}

  /** Runs work holding the box's repository folders. */
  private held<T>(work: () => Promise<T>): Promise<T> {
    if (!this.lock) return work();
    const {locks, projectId} = this.lock;

    return locks.run(
      this.box.mounts.map(m => GitLocks.cloudRepo(projectId, m.path)),
      work,
    );
  }

  /** Where a path the agent wrote is: its repository's folder in the box and the path inside it. */
  private locate(path: string): {root: string; rel: string} | null {
    let abs: string;

    try {
      abs = posix.isAbsolute(path) ? path : this.box.resolve(path);
    } catch {
      return null;
    }

    const mount = this.box.mounts.find(
      m => abs === m.path || abs.startsWith(`${m.path}/`),
    );

    return mount
      ? {root: mount.path, rel: posix.relative(mount.path, abs)}
      : null;
  }

  /** The paths grouped by repository. */
  private byRoot(
    paths: readonly string[],
  ): Map<string, {path: string; rel: string}[]> {
    const groups = new Map<string, {path: string; rel: string}[]>();

    for (const path of paths) {
      const at = this.locate(path);
      if (!at) continue;
      const list = groups.get(at.root) ?? [];
      list.push({path, rel: at.rel});
      groups.set(at.root, list);
    }

    return groups;
  }

  private git(root: string, args: readonly string[]): Promise<string> {
    return this.box.git.git(root, args);
  }

  async state(paths: readonly string[]): Promise<GitState> {
    const uncommittedPaths: string[] = [];

    for (const [root, files] of this.byRoot(paths)) {
      // Raw: a trimmed status loses the first entry's leading space. -z, as on Local: names come unquoted, and a rename
      // lists both its names.
      const out = await this.box.git
        .gitRaw(root, [
          'status',
          '--porcelain',
          '-z',
          '--untracked-files=all',
          '--',
          ...files.map(f => f.rel),
        ])
        .catch(() => '');

      const changed = new Set(porcelainNames(out));

      for (const f of files)
        if (changed.has(f.rel)) uncommittedPaths.push(f.path);
    }

    const stamps = await this.stamps(uncommittedPaths);
    let unpushed = 0;
    let hasRemote = false;

    for (const m of this.box.mounts) {
      const remote = await this.git(m.path, ['remote']).catch(() => '');
      if (remote.trim()) hasRemote = true;
      unpushed += await this.unpushed(m.path);
    }

    return {
      uncommitted: uncommittedPaths.length,
      uncommittedPaths,
      stamps,
      unpushed,
      canPush: unpushed > 0 && hasRemote,
      hasRemote,
    };
  }

  /** What each file's diff is made from: its repository's HEAD, and the file's checksum. */
  private async stamps(
    paths: readonly string[],
  ): Promise<Record<string, string>> {
    const stamps: Record<string, string> = {};

    for (const [root, files] of this.byRoot(paths)) {
      const abs = files.map(f => posix.join(root, f.rel));
      const [head, sums] = await Promise.all([
        this.git(root, ['rev-parse', 'HEAD']).catch(() => ''),
        // "checksum size path" a line; a deleted file has none.
        this.box.run('cksum', abs, {cwd: root}).then(
          r => r.stdout,
          () => '',
        ),
      ]);

      const sumOf = new Map(
        sums.split('\n').flatMap(line => {
          const m = /^(\d+ \d+) (.+)$/.exec(line);

          return m ? [[m[2]!, m[1]!] as const] : [];
        }),
      );

      files.forEach((f, i) => {
        stamps[f.path] = `${head}:${sumOf.get(abs[i]!) ?? ''}`;
      });
    }

    return stamps;
  }

  /** The thread's commits its upstream lacks, or, without one, that no remote branch has. */
  private async unpushedRange(root: string): Promise<string[]> {
    return (await this.git(root, ['rev-parse', '@{u}']).catch(() => ''))
      ? ['@{u}..HEAD']
      : ['HEAD', '--not', '--remotes'];
  }

  /** Commits on the thread's branch the remote doesn't have. */
  private async unpushed(root: string): Promise<number> {
    const range = await this.unpushedRange(root);

    return (
      Number(
        await this.git(root, ['rev-list', '--count', ...range]).catch(
          () => '0',
        ),
      ) || 0
    );
  }

  async commit(paths: readonly string[], message: string): Promise<GitState> {
    await this.held(() => this.commitHeld(paths, message));

    return this.state(paths);
  }

  private async existingRels(
    root: string,
    rels: readonly string[],
  ): Promise<string[]> {
    if (rels.length === 0) return [];
    const out = await this.box.git
      .gitRaw(root, [
        'status',
        '--porcelain',
        '-z',
        '--untracked-files=all',
        '--',
        ...rels,
      ])
      .catch(() => '');

    const changed = new Set(porcelainNames(out));

    return rels.filter(rel => changed.has(rel));
  }

  private async commitHeld(
    paths: readonly string[],
    message: string,
  ): Promise<void> {
    let committed = false;

    for (const [root, files] of this.byRoot(paths)) {
      const rels = await this.existingRels(
        root,
        files.map(f => f.rel),
      );

      if (rels.length === 0) continue;
      await this.git(root, ['add', '-A', '--', ...rels]);
      const staged = await this.git(root, [
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--',
        ...rels,
      ]);

      if (!staged.replaceAll('\0', '').trim()) continue;
      await this.git(root, ['commit', '-m', message, '--', ...rels]);
      committed = true;
    }

    if (!committed) throw new Error('There is nothing to commit.');
  }

  /** Stages the thread's files so the agent can write the commit itself. */
  stage(paths: readonly string[]): Promise<AgentStaging> {
    return this.held(() => this.stageHeld(paths));
  }

  private async stageHeld(paths: readonly string[]): Promise<AgentStaging> {
    const staged: string[] = [];
    const otherStaged: string[] = [];

    for (const [root, files] of this.byRoot(paths)) {
      const rels = await this.existingRels(
        root,
        files.map(f => f.rel),
      );

      if (rels.length > 0) await this.git(root, ['add', '-A', '--', ...rels]);
      const allStaged = (
        await this.box.git.gitRaw(root, [
          'diff',
          '--cached',
          '--name-only',
          '-z',
        ])
      )
        .split('\0')
        .filter(Boolean);

      const names = new Set(allStaged);
      const mine = new Set(files.map(f => f.rel));

      for (const f of files) if (names.has(f.rel)) staged.push(f.path);
      for (const name of allStaged) if (!mine.has(name)) otherStaged.push(name);
    }

    if (staged.length === 0) throw new Error('There is nothing to commit.');

    return {staged, otherStaged};
  }

  /** Pushes the thread's branch in every repository that has commits to push. */
  async push(paths: readonly string[]): Promise<GitState> {
    await this.held(async () => {
      for (const m of this.box.mounts) {
        if ((await this.unpushed(m.path)) === 0) continue;
        await this.git(m.path, ['push', '-u', 'origin', 'HEAD']);
      }
    });

    return this.state(paths);
  }

  async diff(path: string): Promise<FileDiff> {
    const at = this.locate(path);
    if (!at) throw new Error(`${path} is outside the thread's repositories.`);
    const abs = posix.join(at.root, at.rel);
    const info = await this.box.stat(abs);
    if (info && info.size > MAX_DIFF_BYTES)
      throw new Error(
        `${path} is too large to diff (${Math.round(info.size / 1024)} KB).`,
      );

    const modified = info ? await this.box.readAbsolute(abs) : '';
    if (modified.includes('\0')) throw new Error(`${path} is a binary file.`);

    const original = await this.git(at.root, ['show', `HEAD:${at.rel}`]).catch(
      () => '',
    );

    if (original.includes('\0')) throw new Error(`${path} is a binary file.`);

    return {original, modified, ...(await textNumstat(original, modified))};
  }

  /** Puts changed files back to HEAD and removes newly created ones. */
  async discard(paths: readonly string[]): Promise<string[]> {
    const skipped: string[] = [];
    const byRoot = this.byRoot(paths);
    const located = new Set(
      [...byRoot.values()].flatMap(list => list.map(f => f.path)),
    );

    for (const p of paths) if (!located.has(p)) skipped.push(p);

    await this.held(async () => {
      for (const [root, files] of byRoot) {
        const out = await this.box.git
          .gitRaw(root, [
            'status',
            '--porcelain',
            '-z',
            '--untracked-files=all',
            '--',
            ...files.map(f => f.rel),
          ])
          .catch(() => '');

        const changed = new Set(porcelainNames(out));
        const rels = files.map(f => f.rel).filter(rel => changed.has(rel));
        if (rels.length === 0) continue;

        const tracked = (
          await this.box.git
            .gitRaw(root, [
              'ls-tree',
              '-r',
              '-z',
              '--name-only',
              'HEAD',
              '--',
              ...rels,
            ])
            .catch(() => '')
        )
          .split('\0')
          .filter(Boolean);

        const known = new Set(tracked);
        const fresh = rels.filter(rel => !known.has(rel));
        if (tracked.length)
          await this.git(root, ['checkout', 'HEAD', '--', ...tracked]);
        if (fresh.length === 0) continue;
        await this.git(root, [
          'rm',
          '--cached',
          '-q',
          '--ignore-unmatch',
          '--',
          ...fresh,
        ]);

        const abs = fresh.map(rel => posix.join(root, rel));
        const quoted = abs
          .map(p => `'${p.replaceAll("'", "'\\''")}'`)
          .join(' ');

        await this.box.exec(`rm -f -- ${quoted}`, {timeoutMs: 15_000});
      }
    });

    return skipped;
  }

  /** The branch checked out in the first repository, its standing against the default branch, and its latest commits. */
  async branchLog(): Promise<BranchLog | null> {
    const g = new Git(this.box.git);

    for (const m of this.box.mounts) {
      if (!(await g.isRepo(m.path))) continue;
      const [branch, local] = await Promise.all([
        g.currentBranch(m.path),
        g.defaultBranch(m.path),
      ]);

      const remote = local && `origin/${local}`;
      const base =
        remote && (await g.remoteBranchExists(m.path, remote)) ? remote : local;

      const shown = (range: string[]) =>
        this.git(m.path, ['rev-list', `-n${LOG_LIMIT}`, ...range]).then(
          list => new Set(list.split('\n')),
          () => new Set<string>(),
        );

      const [{ahead, behind}, tips, out, onlyHere, unpushedHere] =
        await Promise.all([
          base ? g.aheadBehind(m.path, base, 'HEAD') : {ahead: 0, behind: 0},
          this.git(m.path, [
            'rev-parse',
            'HEAD',
            ...(base ? [base] : []),
          ]).catch(() => ''),
          this.git(m.path, ['log', `-n${LOG_LIMIT}`, LOG_FORMAT]).catch(
            () => '',
          ),
          base ? shown([`${base}..HEAD`]) : new Set<string>(),
          this.unpushedRange(m.path).then(shown),
        ]);

      const [head, baseTip] = tips.split('\n');
      const commits = parseLog(out).map(c => {
        const refs = [
          c.hash === head && branch,
          c.hash === baseTip && base !== branch && base,
        ];

        return {
          ...c,
          refs: refs.filter(r => typeof r === 'string'),
          onBase: base !== null && !onlyHere.has(c.hash),
          pushed: !unpushedHere.has(c.hash),
        };
      });

      return {
        branch,
        head: head || null,
        base,
        defaultBranch: local,
        ahead,
        behind,
        upstream: null,
        lines: {additions: 0, deletions: 0},
        files: [],
        commits,
      };
    }

    return null;
  }

  /** The pull request opened from the first repository's branch, via GitHub's API using the account's token. */
  async branchPr(): Promise<BranchPr | null> {
    const token = this.gitToken?.();
    if (!token) return null;
    const g = new Git(this.box.git);

    for (const m of this.box.mounts) {
      if (!(await g.isRepo(m.path))) continue;
      const [branch, base, remoteUrl, head] = await Promise.all([
        g.currentBranch(m.path),
        g.defaultBranch(m.path),
        this.git(m.path, ['remote', 'get-url', 'origin']).catch(() => ''),
        g.headInfo(m.path),
      ]);

      if (!branch || branch === base || !remoteUrl.trim()) return null;
      const canonical = canonicalRemote(remoteUrl);
      if (!canonical.startsWith('github.com/')) return null;
      const slug = canonical.slice('github.com/'.length);
      const pr = await branchPrFromGitHub(slug, branch, token);

      return pr &&
        prMatchesCheckout(pr, {
          headSha: head?.sha,
          headCommitAt: head?.commitAt,
        })
        ? pr
        : null;
    }

    return null;
  }
}
