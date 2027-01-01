import {existsSync, type FSWatcher, watch} from 'node:fs';
import {join, resolve} from 'node:path';

import {git} from '../git/git';
import {LOG_FORMAT, parseLog} from '../git/parse';
import {mapLimit} from '../map-limit';
import type {CommittedInfo} from './loop-source';

/** How long to wait after a ref change for git lockfiles and multi-step writes to settle. */
const COMMIT_WATCH_DEBOUNCE_MS = 150;

/** Max repositories given native `fs.watch` handles (~2 handles each, staying within OS inotify/FD limits). */
const MAX_NATIVE_WATCHED_REPOS = 64;

/** How often overflow repositories beyond `MAX_NATIVE_WATCHED_REPOS` are polled for new commits. */
const OVERFLOW_POLL_INTERVAL_MS = 30_000;

/** Max commit SHAs remembered per repo to avoid duplicate triggers. */
const MAX_SEEN = 5000;

/** Reflog subjects that represent a newly created commit (not a pull, reset, rebase or branch creation). */
const COMMIT_REFLOG =
  /^(?:commit(?: \([^)]+\))?:|cherry-pick:|merge .+: Merge made\b)/;

interface WatchedProjectFolder {
  workspaceId: string;
  folderPath: string;
}

export interface GitCommitWatcherDeps {
  /** Local non-bot project folders to watch for commits. */
  listRepos(): readonly WatchedProjectFolder[];
  /** Whether any bot currently has an enabled `git.committed` trigger. */
  active?: () => boolean;
  onCommit(info: CommittedInfo): void;
  debounceMs?: number;
  /** Max repositories using native `fs.watch`; extra repos fall back to periodic polling. */
  maxNativeWatchedRepos?: number;
  /** Poll interval in ms for overflow repositories beyond `maxNativeWatchedRepos`. */
  pollIntervalMs?: number;
}

/** Resolves a folder to its repository's shared git common dir, or null outside git. */
async function gitCommonDir(cwd: string): Promise<string | null> {
  try {
    const out = (await git(cwd, ['rev-parse', '--git-common-dir'])).trim();

    return out ? resolve(cwd, out) : null;
  } catch {
    return null;
  }
}

/** Current local branches and their commit SHAs. */
async function listBranchTips(cwd: string): Promise<Map<string, string>> {
  const out = await git(cwd, [
    'for-each-ref',
    '--format=%(refname:short)%09%(objectname)',
    'refs/heads',
  ]);

  const tips = new Map<string, string>();

  for (const line of out.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab > 0) tips.set(line.slice(0, tab), line.slice(tab + 1));
  }

  return tips;
}

/**
 * Finds newly created commit SHAs on `branch` between `oldSha` and `newSha`, oldest first. Uses the branch's reflog
 * when available so pulls, resets, rebases and branch creations don't fire as commits; falls back to `rev-list` when
 * reflogs are disabled.
 */
async function findNewCommits(
  cwd: string,
  branch: string,
  oldSha: string | undefined,
  newSha: string,
  seen: ReadonlySet<string>,
): Promise<string[]> {
  const reflog = await git(cwd, [
    'log',
    '-g',
    '-n',
    '20',
    '--format=%H%x1f%gs',
    `refs/heads/${branch}`,
  ]).catch(() => '');

  if (reflog.trim()) {
    const commits: string[] = [];

    for (const line of reflog.split('\n')) {
      if (!line) continue;
      const sep = line.indexOf('\x1f');
      if (sep < 0) continue;
      const sha = line.slice(0, sep);
      const subject = line.slice(sep + 1);
      if (sha === oldSha || seen.has(sha)) break;
      if (COMMIT_REFLOG.test(subject)) commits.push(sha);
    }

    return commits.reverse();
  }

  if (!oldSha) return seen.has(newSha) ? [] : [newSha];

  const list = await git(cwd, [
    'rev-list',
    '--reverse',
    '--max-count=10',
    `${oldSha}..${newSha}`,
  ]).catch(() => '');

  return list
    .split('\n')
    .map(s => s.trim())
    .filter(sha => sha && !seen.has(sha));
}

class RepoCommitWatch {
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;
  private scanning = false;
  private dirty = false;
  private closed = false;
  private initialized = false;
  private startPromise: Promise<void> | undefined;
  private branches = new Map<string, string>();
  private readonly seen = new Set<string>();

  constructor(
    readonly commonDir: string,
    private repo: WatchedProjectFolder,
    private readonly debounceMs: number,
    private readonly onCommit: (info: CommittedInfo) => void,
    private nativeWatched: boolean,
  ) {}

  get native(): boolean {
    return this.nativeWatched;
  }

  updateRepo(repo: WatchedProjectFolder): void {
    this.repo = repo;
  }

  enableNativeWatch(): void {
    if (this.closed || this.nativeWatched) return;
    this.nativeWatched = true;
    if (this.initialized) this.attachWatchers();
  }

  start(): Promise<void> {
    return (this.startPromise ??= this.init());
  }

  private async init(): Promise<void> {
    try {
      this.branches = await listBranchTips(this.repo.folderPath);
    } catch {
      return;
    }

    if (this.closed) return;
    this.initialized = true;
    for (const sha of this.branches.values()) this.remember(sha);
    if (this.nativeWatched) this.attachWatchers();
  }

  async poll(): Promise<void> {
    if (this.closed || !this.initialized) return;
    await this.scan();
  }

  private attachWatchers(): void {
    const refsHeads = join(this.commonDir, 'refs', 'heads');

    if (existsSync(refsHeads)) {
      this.watch(refsHeads, true, () => true);
    }

    this.watch(this.commonDir, false, name => !name || name === 'packed-refs');
  }

  stop(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }

  private remember(sha: string): void {
    if (this.seen.has(sha)) return;
    this.seen.add(sha);

    if (this.seen.size > MAX_SEEN) {
      const oldest = this.seen.values().next().value;
      if (oldest) this.seen.delete(oldest);
    }
  }

  private watch(
    dir: string,
    recursive: boolean,
    wanted: (name: string | null) => boolean,
  ): void {
    try {
      const w = watch(dir, {recursive}, (_event, name) => {
        if (wanted(name)) this.schedule();
      });

      w.on('error', () => w.close());
      this.watchers.push(w);
    } catch {
      // Directory gone or unwatchable; skip quietly.
    }
  }

  private schedule(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.scan();
    }, this.debounceMs);
  }

  private async scan(): Promise<void> {
    if (this.closed) return;

    if (this.scanning) {
      this.dirty = true;

      return;
    }

    this.scanning = true;

    try {
      const current = await listBranchTips(this.repo.folderPath);
      if (this.closed) return;

      for (const [branch, newSha] of current) {
        const oldSha = this.branches.get(branch);
        if (oldSha === newSha) continue;

        if (!this.seen.has(newSha)) {
          const commits = await findNewCommits(
            this.repo.folderPath,
            branch,
            oldSha,
            newSha,
            this.seen,
          );

          if (this.closed) return;

          for (const sha of commits) {
            if (this.seen.has(sha)) continue;
            this.remember(sha);
            await this.emitCommit(branch, sha);
          }
        }

        this.remember(newSha);
        this.branches.set(branch, newSha);
      }

      for (const branch of this.branches.keys()) {
        if (!current.has(branch)) this.branches.delete(branch);
      }
    } catch {
      // Transient git error (e.g. repo mid-operation or removed); next change retries.
    } finally {
      this.scanning = false;

      if (this.dirty && !this.closed) {
        this.dirty = false;
        this.schedule();
      }
    }
  }

  private async emitCommit(branch: string, sha: string): Promise<void> {
    try {
      const out = await git(this.repo.folderPath, [
        'log',
        '-n',
        '1',
        LOG_FORMAT,
        sha,
      ]);

      const [record] = parseLog(out);
      if (!record || this.closed) return;

      this.onCommit({
        workspaceId: this.repo.workspaceId,
        folderPath: this.repo.folderPath,
        branch,
        hash: record.hash,
        subject: record.subject,
        author: record.author,
      });
    } catch {
      // Commit unreadable; skip.
    }
  }
}

/** How recently a main-checkout thread must have been updated to attribute a commit when no turn is running. */
const RECENT_COMMIT_WINDOW_MS = 10_000;

export interface CommitAttributionContext {
  branch: string;
  worktrees: readonly {
    id: string;
    placement?: 'cloud';
    branches: readonly string[];
  }[];
  threads: readonly {
    id: string;
    worktreeId: string | null;
    placement: 'local' | 'cloud';
    archivedAt?: number;
    reviewOf?: string;
    updatedAt: number;
  }[];
  running: (threadId: string) => boolean;
  activeThreadId?: string | null;
  now?: number;
}

/**
 * Best-effort attribution of a local commit to the Loop thread that made it. Matches a local worktree's branch first,
 * otherwise attributes to a running or just-updated local main-checkout thread so external commits aren't misattributed.
 */
export function attributeCommitThread(
  ctx: CommitAttributionContext,
): string | undefined {
  const eligible = ctx.threads.filter(t => !t.archivedAt && !t.reviewOf);
  const newest = <T extends {updatedAt: number}>(list: readonly T[]) =>
    list.reduce<T | undefined>(
      (best, t) => (!best || t.updatedAt > best.updatedAt ? t : best),
      undefined,
    );

  const matchingWorktrees = new Set(
    ctx.worktrees
      .filter(w => w.placement !== 'cloud' && w.branches.includes(ctx.branch))
      .map(w => w.id),
  );

  if (matchingWorktrees.size > 0) {
    const wtThreads = eligible.filter(
      t => t.worktreeId !== null && matchingWorktrees.has(t.worktreeId),
    );

    const running = newest(wtThreads.filter(t => ctx.running(t.id)));
    if (running) return running.id;

    if (ctx.activeThreadId) {
      const active = wtThreads.find(t => t.id === ctx.activeThreadId);
      if (active) return active.id;
    }

    return newest(wtThreads)?.id;
  }

  const mainThreads = eligible.filter(
    t => t.worktreeId === null && t.placement === 'local',
  );

  const running = newest(mainThreads.filter(t => ctx.running(t.id)));
  if (running) return running.id;

  const now = ctx.now ?? Date.now();
  const recent = newest(
    mainThreads.filter(t => now - t.updatedAt <= RECENT_COMMIT_WINDOW_MS),
  );

  return recent?.id;
}

/**
 * Watches local project git repositories for new commits across all branches and worktrees, and reports each commit
 * to `onCommit`. Only watches while `active()` is true (at least one bot has an enabled `git.committed` trigger).
 */
export class GitCommitWatcher {
  private readonly repos = new Map<string, RepoCommitWatch>();
  private started = false;
  private lastKey: string | null = null;
  private generation = 0;
  private inflight: Promise<void> | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(private readonly deps: GitCommitWatcherDeps) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastKey = null;
    void this.refresh();
  }

  stop(): void {
    this.started = false;
    this.generation++;
    this.lastKey = null;
    this.inflight = undefined;
    this.stopPollTimer();
    for (const w of this.repos.values()) w.stop();
    this.repos.clear();
  }

  /** Reconciles watched repositories with current projects and active triggers. Cheap when nothing changed. */
  async refresh(): Promise<void> {
    if (!this.started) return;
    const isActive = this.deps.active ? this.deps.active() : true;

    if (!isActive) {
      if (this.lastKey === '') return;
      this.lastKey = '';
      this.generation++;
      this.inflight = undefined;
      this.stopPollTimer();
      for (const w of this.repos.values()) w.stop();
      this.repos.clear();

      return;
    }

    const list = this.deps.listRepos();
    const key = list.map(r => `${r.workspaceId}\t${r.folderPath}`).join('\n');

    if (key === this.lastKey) {
      await this.inflight;

      return;
    }

    this.lastKey = key;
    const gen = ++this.generation;
    const run = this.reconcile(list, gen).finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });

    this.inflight = run;
    await run;
  }

  private async reconcile(
    list: readonly WatchedProjectFolder[],
    gen: number,
  ): Promise<void> {
    const resolved = await mapLimit(list, 4, async repo => ({
      repo,
      commonDir: await gitCommonDir(repo.folderPath),
    }));

    if (!this.started || gen !== this.generation) return;

    const wanted = new Map<string, WatchedProjectFolder>();

    for (const {repo, commonDir} of resolved) {
      if (commonDir && !wanted.has(commonDir)) wanted.set(commonDir, repo);
    }

    for (const [commonDir, w] of this.repos) {
      const next = wanted.get(commonDir);

      if (!next) {
        w.stop();
        this.repos.delete(commonDir);
      } else {
        w.updateRepo(next);
      }
    }

    const maxNative = Math.max(
      0,
      this.deps.maxNativeWatchedRepos ?? MAX_NATIVE_WATCHED_REPOS,
    );

    let nativeCount = 0;

    for (const w of this.repos.values()) {
      if (w.native) nativeCount++;
    }

    // Promote overflow repos if previously native-watched repos were removed.
    for (const w of this.repos.values()) {
      if (nativeCount >= maxNative) break;

      if (!w.native) {
        w.enableNativeWatch();
        nativeCount++;
      }
    }

    const debounceMs = this.deps.debounceMs ?? COMMIT_WATCH_DEBOUNCE_MS;
    const toStart: RepoCommitWatch[] = [];

    for (const [commonDir, repo] of wanted) {
      const existing = this.repos.get(commonDir);

      if (existing) {
        toStart.push(existing);
        continue;
      }

      const useNative = nativeCount < maxNative;
      if (useNative) nativeCount++;
      const w = new RepoCommitWatch(
        commonDir,
        repo,
        debounceMs,
        this.deps.onCommit,
        useNative,
      );

      this.repos.set(commonDir, w);
      toStart.push(w);
    }

    await mapLimit(toStart, 4, w => w.start());

    if (!this.started || gen !== this.generation) return;

    let hasOverflow = false;

    for (const w of this.repos.values()) {
      if (!w.native) {
        hasOverflow = true;
        break;
      }
    }

    if (hasOverflow) this.ensurePollTimer();
    else this.stopPollTimer();
  }

  private ensurePollTimer(): void {
    if (this.pollTimer || !this.started) return;
    const intervalMs = this.deps.pollIntervalMs ?? OVERFLOW_POLL_INTERVAL_MS;
    this.pollTimer = setInterval(() => {
      void this.pollOverflow();
    }, intervalMs);

    this.pollTimer.unref?.();
  }

  private stopPollTimer(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async pollOverflow(): Promise<void> {
    if (!this.started || this.polling) return;
    const overflow: RepoCommitWatch[] = [];

    for (const w of this.repos.values()) {
      if (!w.native) overflow.push(w);
    }

    if (overflow.length === 0) {
      this.stopPollTimer();

      return;
    }

    this.polling = true;
    const gen = this.generation;

    try {
      await mapLimit(overflow, 4, async w => {
        if (!this.started || gen !== this.generation) return;
        await w.poll();
      });
    } finally {
      this.polling = false;
    }
  }
}
