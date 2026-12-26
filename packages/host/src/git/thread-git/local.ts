import {existsSync, readFileSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import {join, relative} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {
  PostPrReviewInput,
  SharedChoice,
} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AgentStaging,
  BranchLog,
  BranchPr,
  ChangeStage,
  DiffScope,
  FileDiff,
  GitState,
  PostPrReviewResult,
  SharedFile,
  StagedChange,
  UnstagedChange,
} from '@n8n-werk/protocol/host-api/types';

import {locateFile} from '../../locate-file';
import {mapLimit} from '../../map-limit';
import {branchPr, postPullRequestReview, prMatchesCheckout} from '../branch-pr';
import {
  currentBranch,
  defaultBranch as rawDefaultBranch,
  git,
  hasUpstream,
  isRepo as rawIsRepo,
  localRepos,
  unfinishedMessage,
  LITERAL,
} from '../git';
import {GitLocks} from '../git-locks';
import {
  type LineCounts,
  LOG_FORMAT,
  lineCounts,
  parseLog,
  parseNumstat,
} from '../parse';
import {byRefs} from '../ref-cache';
import {
  branchFiles,
  branchLines,
  byRepository,
  commitFiles,
  commitStagedIn,
  discardFiles,
  discardUnstaged,
  folderPrefix,
  forkAndHead,
  forkAndHeadBatch,
  headAndIndex,
  headId,
  headTexts,
  indexedFiles,
  mergeBase,
  type OtherThread,
  otherStaged,
  othersOnly,
  ownFileText,
  ownFileTextResolved,
  type ResolvedOwnContext,
  resolveOwnContext,
  plan,
  porcelainNames,
  sharedFiles,
  stage,
  stageFiles,
  stagedVersions,
  textNumstat,
  unstageFiles,
  workingFiles,
} from '../thread-commit';
import {asError, DIFF_CONCURRENCY, type ThreadGit} from './thread-git';

export interface Folder {
  name: string;
  path: string;
}

/** What a local thread's git needs to know about the thread, read when it's needed. A checkout no thread works in yet is one with no events. */
export interface LocalThread {
  /** The project folders the thread works in. */
  folders: Folder[];
  /** The thread's events so far, to tell its edits from other threads'. */
  events: () => readonly CoreEvent[] | Promise<readonly CoreEvent[]>;
  /** The other threads working in the same checkout. */
  others: () => OtherThread[] | Promise<OtherThread[]>;
  /** Serializes git work that writes to a repository. */
  locks: Pick<GitLocks, 'repo' | 'run'>;
}

/**
 * A local thread's git, in a checkout other threads may be working in too: their changes to the same files are told
 * apart where they can be, and left alone where they can't.
 */
export class LocalThreadGit implements ThreadGit {
  constructor(private readonly thread: LocalThread) {}

  private get folders(): Folder[] {
    return this.thread.folders;
  }

  /**
   * Where the thread's files stand in git. A file whose changes are all another thread's now, after this thread's part
   * of it was committed, isn't the thread's to commit any more, so it isn't listed.
   */
  async state(paths: string[]): Promise<GitState> {
    const state = await gitState(this.folders, paths);
    const theirs = await othersOnly(
      this.folders,
      state.uncommittedPaths,
      await this.thread.events(),
      this.thread.others,
    );

    if (theirs.size === 0) return state;

    return {
      ...state,
      uncommitted: state.uncommitted - theirs.size,
      uncommittedPaths: state.uncommittedPaths.filter(p => !theirs.has(p)),
    };
  }

  async commit(
    paths: string[],
    message: string,
    choice: SharedChoice,
  ): Promise<GitState> {
    let committed = false;

    for (const [root, files] of plan(this.folders, paths, [], 'all')) {
      if (!(await isRepo(root))) continue;
      const own = files.map(f => f.path);
      if (
        await this.thread.locks.repo(root, () =>
          this.commitIn(root, own, message, choice),
        )
      )
        committed = true;
    }

    if (!committed) throw new Error('There is nothing to commit.');

    return this.state(paths);
  }

  async shared(paths: string[]): Promise<SharedFile[]> {
    return (await this.sharedDetail(paths)).map(
      ({path, threads, separable}) => ({path, threads, separable}),
    );
  }

  async stage(
    paths: string[],
    choice: SharedChoice,
    others: 'include' | 'unstage' | undefined,
  ): Promise<AgentStaging> {
    const roots: string[] = [];
    for (const root of plan(this.folders, paths, [], 'all').keys())
      if (await isRepo(root)) roots.push(root);

    // Every repository is held for all of it, so what's asked about is what gets staged.
    return this.thread.locks.run(roots.map(GitLocks.repo), () =>
      this.stageIn(roots, paths, choice, others),
    );
  }

  async push(paths: string[]): Promise<GitState> {
    let first = true;

    for (const f of this.folders) {
      if (!(await isRepo(f.path))) continue;
      // The first repository's branch is the one the panel shows, as in `branchLog`.
      const shown = first;
      first = false;

      if (await tracksOwnName(f.path)) {
        if ((await unpushed(f.path)) > 0) await git(f.path, ['push']);
      } else {
        // A branch cut from origin/main tracks main: a plain push would fail, or send it to main, so it gets its own.
        // The shown branch is published even when its commits are all on the remote already, as on a new branch off
        // main; another repository's only when it has commits to push.
        const publish = shown && !!(await currentBranch(f.path));
        if (!publish && (await unpushed(f.path)) === 0) continue;
        const remote = (await git(f.path, ['remote'])).split('\n')[0]?.trim();
        if (!remote) throw new Error(`${f.name} has no remote to push to.`);
        await git(f.path, ['push', '-u', remote, 'HEAD']);
      }
    }

    return this.state(paths);
  }

  pull(paths: string[]): Promise<GitState> {
    return this.thread.locks.run(
      this.folders.map(f => GitLocks.repo(f.path)),
      () => this.pullIn(paths),
    );
  }

  /** Pulls in repositories whose locks are held. */
  private async pullIn(paths: string[]): Promise<GitState> {
    for (const f of this.folders) {
      if (!(await isRepo(f.path)) || !(await hasUpstream(f.path))) continue;

      // The user's own merge or rebase, maybe with conflicts resolved by hand: aborting it below would lose that work.
      const unfinished = await localRepos.operationInProgress(f.path);
      if (unfinished) throw new Error(unfinishedMessage(f.name, unfinished));
      const ahead = await git(f.path, ['rev-list', '--count', '@{u}..HEAD']);

      if (Number(ahead.trim()) === 0) {
        await git(f.path, ['pull', '--ff-only']);
        continue;
      }

      // Unpushed commits can't be fast-forwarded. The user's own git settings decide how to combine them; without
      // any, replay them on top of the remote's. Either way, a conflict leaves everything as it was.
      const branch = (await git(f.path, ['branch', '--show-current'])).trim();
      const keys = await git(f.path, [
        'config',
        '--name-only',
        '--get-regexp',
        '^(pull|branch)\\.',
      ]).then(
        out => out.split('\n'),
        (): string[] => [], // None set.
      );

      const configured = [
        'pull.rebase',
        'pull.ff',
        `branch.${branch}.rebase`,
      ].some(k => keys.includes(k));

      try {
        await git(f.path, [
          'pull',
          '--no-edit',
          ...(configured ? [] : ['--rebase']),
        ]);
      } catch (err) {
        // Nothing was in progress before, so one now is this pull's. None started, e.g. uncommitted changes or
        // pull.ff=only: git's own message says why.
        const started = await localRepos.integrationInProgress(f.path);
        if (!started) throw err;
        await localRepos.abortIntegration(f.path, started);
        throw new Error(
          `Your commits in ${f.name} conflict with the remote's. Nothing was changed; pull in a terminal to resolve it.`,
        );
      }
    }

    return this.state(paths);
  }

  async discard(paths: string[], stage?: 'unstaged'): Promise<string[]> {
    // Discarding a file other threads changed too would lose their work.
    const skipped = (await this.sharedDetail(paths)).map(s => s.path);
    const rest = paths.filter(p => !skipped.includes(p));

    for (const [root, files] of plan(this.folders, rest, [], 'all')) {
      // Outside git there is nothing to go back to.
      if (!(await isRepo(root))) {
        skipped.push(...files.map(f => f.path));
        continue;
      }

      const changed = await changedFiles(root);
      const rels = files.map(f => f.rel).filter(rel => changed?.has(rel));
      if (rels.length)
        await this.thread.locks.repo(root, () =>
          (stage === 'unstaged' ? discardUnstaged : discardFiles)(root, rels),
        );
    }

    return skipped;
  }

  async branchLog(base?: string, prTarget?: string): Promise<BranchLog | null> {
    // shortcut: only the first repository's branch; a thread over several repositories shows one.
    for (const f of this.folders)
      if (await isRepo(f.path))
        return branchLog(
          f.path,
          base,
          this.folders.length > 1 ? `${f.name}/` : '',
          prTarget,
        );

    return null;
  }

  async branchPr(): Promise<BranchPr | null> {
    for (const f of this.folders) {
      if (!(await isRepo(f.path))) continue;
      const [branch, base, head] = await Promise.all([
        currentBranch(f.path),
        defaultBranch(f.path),
        localRepos.headInfo(f.path),
      ]);

      // The default branch is what pull requests go into, not where one comes from.
      if (!branch || branch === base) return null;
      const pr = await branchPr(f.path, branch);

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

  async postPrReview(input: PostPrReviewInput): Promise<PostPrReviewResult> {
    for (const f of this.folders) {
      if (await isRepo(f.path)) {
        return postPullRequestReview(f.path, input);
      }
    }

    throw new Error('No git repository found for this thread.');
  }

  staged(paths: string[]): Promise<StagedChange[]> {
    return this.repoFiles(paths, indexedFiles);
  }

  unstaged(paths: string[]): Promise<UnstagedChange[]> {
    return this.repoFiles(paths, workingFiles);
  }

  async stagePaths(paths: string[]): Promise<void> {
    for (const [root, rels] of this.byRoot(paths))
      await this.thread.locks.repo(root, () =>
        stage(
          root,
          rels.map(rel => ({path: rel, rel, content: null})),
        ),
      );
  }

  async unstagePaths(paths: string[]): Promise<void> {
    for (const [root, rels] of this.byRoot(paths))
      await this.thread.locks.repo(root, () => unstageFiles(root, rels));
  }

  async commitStaged(message: string): Promise<void> {
    let committed = false;

    for (const f of this.folders) {
      if (!(await isRepo(f.path))) continue;
      await this.thread.locks.repo(f.path, async () => {
        if ((await indexedFiles(f.path)).length === 0) return;
        await commitStagedIn(f.path, message);
        committed = true;
      });
    }

    if (!committed) throw new Error('Nothing is staged to commit.');
  }

  async diff(
    path: string,
    stage?: ChangeStage,
    base?: string,
  ): Promise<FileDiff> {
    if (stage) return this.stageDiff(path, stage, base);

    return this.fileDiff(
      path,
      this.thread.others,
      await atHead(this.folders, [path]),
    );
  }

  async diffs(
    paths: string[],
    scope?: DiffScope,
  ): Promise<(FileDiff | {error: string})[]> {
    if (scope?.stage === 'branch') {
      if (!scope.base) {
        return paths.map(() => ({error: 'A branch diff needs a base.'}));
      }

      const located = paths.map(path => ({
        path,
        file: locateFile(this.folders, path),
      }));

      const valid = located.flatMap(x => (x.file ? [x.file] : []));
      const batched = await forkAndHeadBatch(valid, scope.base, scope.head);

      return located.map(({path, file}) => {
        if (!file) return {error: `${path} is outside the project's folders.`};

        return (
          batched.get(file.absolute) ?? {
            error: `Couldn't read branch diff for ${path}.`,
          }
        );
      });
    }

    const head = await atHead(this.folders, paths);
    let ownCtx: Promise<ResolvedOwnContext | null> | undefined;
    const lazyOwnCtx = () =>
      (ownCtx ??= Promise.resolve(this.thread.others()).then(
        async otherList => {
          if (otherList.length === 0) return null;
          const events = await this.thread.events();

          return resolveOwnContext(this.folders, events, otherList);
        },
      ));

    // A few at a time: a file other threads edited too runs git on its own to count its lines.
    return mapLimit(paths, DIFF_CONCURRENCY, async path => {
      // A turn of the event loop per file: git has answered already, so nothing else would let the host, which
      // shares Electron's main process, answer anyone else during thousands of files.
      await nextTurn();

      return this.fileDiff(path, () => [], head, lazyOwnCtx).catch(asError);
    });
  }

  /**
   * The checkout's staged change to a file (HEAD to the index), the rest of it (the index to disk), or what the branch
   * committed to it since it left `base`, as git shows them.
   */
  private async stageDiff(
    path: string,
    stage: ChangeStage,
    base?: string,
    head?: string,
  ): Promise<FileDiff> {
    const file = locateFile(this.folders, path);
    if (!file) throw new Error(`${path} is outside the project's folders.`);
    let original: string;
    let modified: string;
    let stamp: string;

    if (stage === 'branch') {
      if (!base) throw new Error('A branch diff needs a base.');
      [original, modified, stamp] = await forkAndHead(
        file.root,
        file.absolute,
        base,
        head ?? (await headSha(file.root)),
      );
    } else {
      // Read before the texts, as `atHead` does. With nothing staged, what isn't is the whole diff, and has its stamp.
      const at = await headSha(file.root);
      const versions = await stagedVersions(file.root, file.absolute);
      stamp =
        stage === 'staged'
          ? `${at}:${versions}`
          : (await diffStamp(at, file.absolute)) + versions;

      const [head, index] = await headAndIndex(file.root, file.absolute);
      const onDisk = () =>
        existsSync(file.absolute) ? readFileSync(file.absolute, 'utf8') : '';

      [original, modified] =
        stage === 'staged' ? [head, index] : [index, onDisk()];
    }

    return {
      original,
      modified,
      ...(await textNumstat(original, modified)),
      stamp,
    };
  }

  /** The files each folder's repository should stage or unstage, relative to the folder. */
  private byRoot(paths: string[]): Map<string, string[]> {
    const byRoot = new Map<string, string[]>();

    for (const p of paths) {
      const file = locateFile(this.folders, p);
      if (!file) continue;
      const rel = relative(file.root, file.absolute).split('\\').join('/');
      byRoot.set(file.root, [...(byRoot.get(file.root) ?? []), rel]);
    }

    return byRoot;
  }

  /** What `list` finds in each repository, named the way the thread names its own files (`paths`). */
  private async repoFiles<T extends {rel: string}>(
    paths: string[],
    list: (root: string) => Promise<T[]>,
  ): Promise<(Omit<T, 'rel'> & {path: string; stamp: string})[]> {
    const folders = this.folders;
    const named = new Map(
      paths.flatMap(p => {
        const file = locateFile(folders, p);

        return file ? [[file.absolute, p] as const] : [];
      }),
    );

    const out: (Omit<T, 'rel'> & {path: string; stamp: string})[] = [];

    for (const f of folders) {
      if (!(await isRepo(f.path))) continue;
      const head = await headSha(f.path);

      for (const {rel, ...file} of await list(f.path)) {
        const absolute = join(f.path, rel);
        const prefix = folders.length > 1 ? `${f.name}/` : '';
        out.push({
          path: named.get(absolute) ?? prefix + rel,
          ...file,
          stamp: await diffStamp(head, absolute),
        });
      }
    }

    return out;
  }

  /**
   * Commits the thread's files in one repository. They are planned with its lock held, as part of a shared file is made
   * from HEAD, and again when an agent or a terminal, which don't take the lock, moved HEAD meanwhile.
   */
  private async commitIn(
    root: string,
    paths: string[],
    message: string,
    choice: SharedChoice,
  ): Promise<boolean> {
    for (;;) {
      const base = await headId(root);
      const shared = await this.sharedDetail(paths);
      const files = plan(this.folders, paths, shared, choice).get(root);
      if (!files) return false;
      const committed = await commitFiles(root, files, message, base);
      if (committed !== null) return committed;
    }
  }

  /** Stages the thread's files for the agent in repositories whose locks are held, planned as `commitIn` does. */
  private async stageIn(
    roots: string[],
    paths: string[],
    choice: SharedChoice,
    others: 'include' | 'unstage' | undefined,
  ): Promise<AgentStaging> {
    const heads = () => Promise.all(roots.map(headId));

    for (;;) {
      const bases = await heads();
      const byRoot = plan(
        this.folders,
        paths,
        await this.sharedDetail(paths),
        choice,
      );

      const repos = await byRepository(
        [...byRoot].filter(([root]) => roots.includes(root)),
      );

      // Ask before anything is staged, so going back leaves the index as it was.
      if (!others) {
        const extra = (
          await Promise.all(
            [...repos].map(([root, files]) => otherStaged(root, files)),
          )
        ).flat();

        if (extra.length) return {staged: [], otherStaged: [...new Set(extra)]};
      }

      const staged: string[] = [];
      for (const [root, files] of repos)
        staged.push(...(await stageFiles(root, files, others)));

      const now = await heads();

      if (now.every((id, i) => id === bases[i])) {
        if (staged.length === 0) throw new Error('There is nothing to commit.');

        return {staged, otherStaged: []};
      }

      for (const [root, files] of repos)
        await unstageFiles(
          root,
          files.map(f => f.rel),
        );
    }
  }

  /** The thread's files that other threads working in the same checkout changed too. */
  private async sharedDetail(paths: string[]) {
    const [events, others] = await Promise.all([
      this.thread.events(),
      this.thread.others(),
    ]);

    return sharedFiles(this.folders, paths, events, others);
  }

  /** A file's diff against HEAD; when other threads changed it too, only this thread's part, if it can be told apart. */
  private async fileDiff(
    path: string,
    others: () => OtherThread[] | Promise<OtherThread[]>,
    head: AtHead,
    getOwnCtx?: () => Promise<ResolvedOwnContext | null>,
  ): Promise<FileDiff> {
    const file = locateFile(this.folders, path);
    if (!file) throw new Error(`${path} is outside the project's folders.`);
    const stamp = await diffStamp(
      head.shas.get(file.root) ?? '',
      file.absolute,
    );

    const modified = existsSync(file.absolute)
      ? readFileSync(file.absolute, 'utf8')
      : '';

    // "" when git doesn't know the file.
    const original = head.texts.get(file.absolute) ?? '';

    if (modified !== '') {
      let own: string | null = null;

      if (getOwnCtx) {
        const ctx = await getOwnCtx();
        if (ctx) own = ownFileTextResolved(file.absolute, original, ctx);
      } else {
        const otherList = await others();

        if (otherList.length > 0) {
          const events = await this.thread.events();
          own = ownFileText(
            this.folders,
            file.absolute,
            original,
            events,
            otherList,
          );
        }
      }

      if (own !== null && own !== modified) {
        return {
          original,
          modified: own,
          ...(await textNumstat(original, own)),
          othersExcluded: true,
          stamp,
        };
      }
    }

    return {
      original,
      modified,
      ...lineCounts(original, modified, head.counts.get(file.absolute)),
      stamp,
    };
  }
}

const isRepo = (root: string) => byRefs(root, 'isRepo', () => rawIsRepo(root));

const defaultBranch = (root: string) =>
  byRefs(root, 'defaultBranch', () => rawDefaultBranch(root));

/** The commit checked out; empty before the first one. */
const headSha = (root: string) =>
  byRefs(root, 'head', () =>
    git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(
      out => out.trim(),
      () => '',
    ),
  );

/** What an uncommitted diff is made from: HEAD, and the file as it was last written. */
const diffStamp = (head: string, absolute: string): Promise<string> =>
  stat(absolute, {bigint: true}).then(
    s => `${head}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
    () => `${head}:-`, // Deleted, or can't be read.
  );

/** How many commits the log shows. */
const LOG_LIMIT = 50;

/**
 * The branch `branch` was created from, as its reflog first recorded it ("branch: Created from <ref>"), as the remote
 * has it: `origin/<ref>` when that exists, else the ref itself when it's already a remote one. Undefined when the reflog
 * is gone (cloned, pruned, made elsewhere), the start point was a commit or a detached HEAD, or it was the branch itself.
 */
async function reflogBase(
  root: string,
  branch: string,
): Promise<string | undefined> {
  try {
    // %gd with --date=unix is the reflog event's time ("<ref>@{<seconds>}"); %cd would be the commit's date.
    const format = '--format=%gd%x09%H%x09%gs';

    const entry = (l: string) => {
      const [sel = '', sha = '', subject = ''] = l.split('\t');

      return {time: Number(sel.match(/@\{(\d+)\}$/)?.[1]), sha, subject};
    };

    const out = await git(root, [
      'reflog',
      'show',
      '--date=unix',
      format,
      `refs/heads/${branch}`,
    ]);

    const first = out.split('\n').filter(Boolean).pop();
    const created = first ? entry(first) : undefined;
    let from = created?.subject
      .match(/^branch: Created from (.+)$/)?.[1]
      ?.trim();

    // `git checkout -b` and `git switch -c` record "Created from HEAD": the branch checked out then is in HEAD's reflog.
    if (from === 'HEAD' && created) {
      // HEAD's reflog outlives a deleted branch, and records every later switch back to this one. Only a checkout at the
      // creation entry's own commit and time, and only if it's the only one, is the move that created the branch.
      const moves = await git(root, [
        'reflog',
        'show',
        '--date=unix',
        format,
        'HEAD',
      ]);

      const prefix = 'checkout: moving from ';
      const suffix = ` to ${branch}`;

      const matches = moves
        .split('\n')
        .filter(Boolean)
        .map(entry)
        .filter(
          m =>
            m.subject.startsWith(prefix) &&
            m.subject.endsWith(suffix) &&
            m.sha === created.sha &&
            Math.abs(m.time - created.time) <= 1,
        )
        .map(m =>
          m.subject.slice(prefix.length, m.subject.length - suffix.length),
        );

      from = matches.length === 1 ? matches[0] : undefined;
    }

    if (!from || from === 'HEAD' || from === branch) return undefined;

    const remote = from.startsWith('origin/') ? from : `origin/${from}`;
    if (remote === `origin/${branch}`) return undefined;

    return (await localRepos.remoteBranchExists(root, remote))
      ? remote
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The branch checked out in `root`, against a base, and its latest commits. The base is, in order: `baseOverride`, the
 * branch the caller says the checked-out branch's open pull request targets (`prTarget`; the host never asks GitHub),
 * the branch it was created from (its reflog) unless it has since moved onto the default one, then the default branch,
 * in each case as the remote has it when it can.
 */
async function branchLog(
  root: string,
  baseOverride: string | undefined,
  /** Put before each file's path, naming the folder when the thread has several. */
  prefix: string,
  prTarget?: string,
): Promise<BranchLog> {
  // Everything except `branchLines` depends only on git refs, not working-tree edits. Caching it by ref stamp skips
  // ~11 git spawns whenever a build or edit touches files without moving HEAD or any branch.
  const refPart = await byRefs(
    root,
    // The target isn't a git ref, so it's not part of the ref stamp: it is in the key instead.
    `branchLog:${baseOverride ?? ''}:${prTarget ?? ''}`,
    async () => {
      const [branch, defaultB] = await Promise.all([
        currentBranch(root),
        defaultBranch(root),
      ]);

      const remote = defaultB && `origin/${defaultB}`;
      const autoBase =
        remote && (await localRepos.remoteBranchExists(root, remote))
          ? remote
          : defaultB;

      // A picked base can be gone, e.g. deleted on the remote once merged: the comparison is then automatic again.
      const picked =
        baseOverride !== undefined &&
        (await git(root, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${baseOverride}^{commit}`,
        ]).then(
          () => true,
          () => false,
        ))
          ? baseOverride
          : undefined;

      const prRemote = !picked && prTarget && `origin/${prTarget}`;

      // A pull request's target that this checkout doesn't have (not fetched yet) is passed over.
      const prRef =
        prRemote && (await localRepos.remoteBranchExists(root, prRemote))
          ? prRemote
          : undefined;

      // A branch cut from another one (stacked) compares against its parent, as VS Code's git extension does.
      const cutFrom =
        !picked && !prRef && branch && branch !== defaultB
          ? await reflogBase(root, branch)
          : undefined;

      // Once the parent is merged and the branch rebased onto the default one, the parent's old ref would count every
      // commit merged since as this branch's: the default branch is then the closer base. On a tie the parent stays.
      const parent =
        cutFrom &&
        !(
          autoBase &&
          (await localRepos.aheadBehind(root, autoBase, 'HEAD')).ahead <
            (await localRepos.aheadBehind(root, cutFrom, 'HEAD')).ahead
        )
          ? cutFrom
          : undefined;

      const base = picked ?? prRef ?? parent ?? autoBase;
      const fork = base ? await mergeBase(root, base) : '';

      // Each tip on its own: a saved base that no longer resolves would fail a joint rev-parse, losing HEAD with it.
      const tip = (ref: string) =>
        git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
          out => out.trim(),
          () => '',
        );

      // Labels only the branch and the base: `%D` would read every ref, and tools add thousands (1.5s on a large repo).
      // Before the first commit there's nothing to log.
      const [
        {ahead, behind},
        head,
        baseTip,
        out,
        hasUp,
        upstreamCounts,
        files,
        onlyHere,
        unpushedHere,
      ] = await Promise.all([
        base
          ? localRepos.aheadBehind(root, base, 'HEAD')
          : {ahead: 0, behind: 0},
        tip('HEAD'),
        base ? tip(base) : '',
        git(root, ['log', `-n${LOG_LIMIT}`, LOG_FORMAT]).catch(() => ''),
        hasUpstream(root),
        localRepos.aheadBehind(root, '@{u}', 'HEAD').catch(() => null),
        base ? branchFiles(root, base, fork) : [],
        base ? shownCommits(root, [`${base}..HEAD`]) : new Set<string>(),
        unpushedRange(root).then(range => shownCommits(root, range)),
      ]);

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
        defaultBranch: defaultB,
        ahead,
        behind,
        upstream: hasUp ? upstreamCounts : null,
        fork,
        files,
        commits,
      };
    },
  );

  const lines = refPart.base
    ? await branchLines(root, refPart.base, refPart.fork)
    : null;

  return {
    branch: refPart.branch,
    head: refPart.head,
    base: refPart.base,
    defaultBranch: refPart.defaultBranch,
    ahead: refPart.ahead,
    behind: refPart.behind,
    upstream: refPart.upstream,
    lines,
    files: refPart.files.map(({rel, ...f}) => ({path: prefix + rel, ...f})),
    commits: refPart.commits,
  };
}

/** Whether the current branch tracks a remote branch of the same name. */
async function tracksOwnName(root: string): Promise<boolean> {
  const branch = await currentBranch(root);
  if (!branch || !(await hasUpstream(root))) return false;
  const merge = await git(root, ['config', '--get', `branch.${branch}.merge`]);

  return merge.trim() === `refs/heads/${branch}`;
}

/** HEAD's commits its upstream lacks, or, without one, that no remote branch has. */
const unpushedRange = async (root: string) =>
  (await hasUpstream(root)) ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'];

/** The commits in a range of HEAD's that the log may show: as many of the newest as it does. */
const shownCommits = (root: string, range: string[]): Promise<Set<string>> =>
  git(root, ['rev-list', `-n${LOG_LIMIT}`, ...range]).then(
    out => new Set(out.split('\n')),
    () => new Set(), // Before the branch's first commit.
  );

/** How many commits are left to push. */
async function unpushed(root: string): Promise<number> {
  try {
    const range = await unpushedRange(root);

    return (
      Number((await git(root, ['rev-list', '--count', ...range])).trim()) || 0
    );
  } catch {
    return 0; // No commits yet.
  }
}

async function gitState(folders: Folder[], paths: string[]): Promise<GitState> {
  const located = paths.map(path => ({path, file: locateFile(folders, path)}));
  const roots = [
    ...new Set(located.flatMap(l => (l.file ? [l.file.root] : []))),
  ];

  const repos = new Map<string, boolean>();
  // One `git status` per folder, not per file: a thread can touch hundreds of files.
  const dirty = new Map<string, Set<string> | null>();

  await Promise.all(
    roots.map(async root => {
      repos.set(root, await isRepo(root));
      if (repos.get(root)) dirty.set(root, await changedFiles(root));
    }),
  );

  const uncommittedPaths = located
    .filter(({file}) => {
      if (!file) return false;
      // Outside git there is no commit to compare with, so the change stays listed.
      if (!repos.get(file.root)) return true;
      const changed = dirty.get(file.root);
      // When status failed, keep the file listed rather than hide a change.
      if (!changed) return true;

      return changed.has(
        relative(file.root, file.absolute).split('\\').join('/'),
      );
    })
    .map(l => l.path);

  const heads = await headShas(roots);
  const stamps: Record<string, string> = {};
  let uncommitted = 0;

  for (const p of uncommittedPaths) {
    const file = locateFile(folders, p);
    if (!file) continue;
    stamps[p] = await diffStamp(heads.get(file.root)!, file.absolute);
    if (repos.get(file.root)) uncommitted++;
  }

  let ahead = 0;
  let canPush = false;
  let hasRemote = false;

  for (const f of folders) {
    if (!(await isRepo(f.path))) continue;
    const remote = Boolean(
      (await git(f.path, ['remote']).catch(() => '')).trim(),
    );

    hasRemote ||= remote;
    const n = await unpushed(f.path);
    if (n === 0) continue;
    ahead += n;
    if (remote) canPush = true;
  }

  return {
    uncommitted,
    uncommittedPaths,
    stamps,
    unpushed: ahead,
    canPush,
    hasRemote,
  };
}

const headShas = async (roots: string[]) =>
  new Map(
    await Promise.all(
      roots.map(async root => [root, await headSha(root)] as const),
    ),
  );

/**
 * Files with uncommitted changes under a folder, relative to it, untracked ones included; null when git fails. Renames
 * list both names.
 */
async function changedFiles(root: string): Promise<Set<string> | null> {
  try {
    const prefix = await folderPrefix(root);
    // At the repository's top no pathspec is needed, and git uses its untracked cache only without one (see
    // Git.statusAll); below the top, status walks just that folder anyway.
    const out = await git(root, [
      ...(await localRepos.statusAll(root)),
      '--porcelain',
      '-z',
      ...(prefix ? ['--', '.'] : []),
    ]);

    const files = new Set<string>();

    for (const name of porcelainNames(out))
      if (name.startsWith(prefix)) files.add(name.slice(prefix.length));

    return files;
  } catch {
    return null;
  }
}

/** Files' text at HEAD and the lines changed since, by absolute path. */
interface AtHead {
  texts: Map<string, string>;
  counts: Map<string, LineCounts>;
  /** Each folder's HEAD, read before the rest: were it to move meanwhile, the stamp says the diff is an older one. */
  shas: Map<string, string>;
}

/** Up to this many files, `git diff` names them; past it, it takes the whole folder, keeping the command line short. */
const NUMSTAT_NAMED = 100;

/**
 * The files' text at HEAD and their changed lines, with two git processes per folder: starting one blocks the host,
 * which shares Electron's main process, for a few milliseconds.
 */
async function atHead(folders: Folder[], paths: string[]): Promise<AtHead> {
  const files = paths.flatMap(path => locateFile(folders, path) ?? []);
  const roots = [...new Set(files.map(f => f.root))];
  const shas = await headShas(roots);
  const [texts, counts] = await Promise.all([
    headTexts(files),
    Promise.all(
      roots.map(root =>
        numstat(
          root,
          files
            .filter(f => f.root === root)
            .map(f => relative(root, f.absolute).split('\\').join('/')),
        ),
      ),
    ),
  ]);

  return {texts, counts: new Map(counts.flatMap(c => [...c])), shas};
}

/** Lines added and removed since HEAD in those of the files that changed, by absolute path; none outside git. */
async function numstat(
  root: string,
  rels: string[],
): Promise<Map<string, LineCounts>> {
  // Named when few: a reload of two files stays quick in a folder with thousands of other changes.
  const out = await git(root, [
    LITERAL,
    'diff',
    '--numstat',
    '--no-renames',
    '--relative',
    '-z',
    'HEAD',
    '--',
    ...(rels.length <= NUMSTAT_NAMED ? rels : ['.']),
  ]).catch(() => '');

  return new Map(
    [...parseNumstat(out)].map(([rel, counts]) => [join(root, rel), counts]),
  );
}
