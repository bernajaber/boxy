import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import {join, resolve} from 'node:path';

import {parseWslUncPath} from '../wsl/wsl';

/**
 * Answers worked out from a local repository's refs (its branches, remotes and checkouts), kept until those change.
 * Listing branches sorts them by commit date, which reads a commit per ref: in a repository with thousands of remote
 * branches that is most of the cost, and it is the same answer until a ref moves. Whether one moved is told from the
 * files git keeps them in, which takes a fraction of a millisecond to check.
 */

/** How long an answer is kept even when nothing looks changed: a backstop for file systems with coarse timestamps. */
const MAX_AGE_MS = 30_000;
const MAX_CACHE_ENTRIES = 2_000;

/** Internal snapshot ref namespaces that don't affect branches, remotes or checkouts. */
const IGNORED_REF_DIRS = new Set(['rokura', 'rokura-turns']);

const cache = new Map<string, {stamp: string; at: number; value: unknown}>();

/** The checkout's own git folder and the one its repository shares (the same unless it's a linked worktree). */
/**
 * Fast-path local branch read directly from `.git/HEAD` (0 subprocesses). Returns `undefined` when HEAD cannot be
 * read directly (e.g. reftable, subdirectory, or unreadable), signalling callers to fall back to `git symbolic-ref`.
 */
export function readLocalBranch(cwd: string): string | null | undefined {
  try {
    const dirs = gitDirs(cwd);
    if (!dirs || existsSync(join(dirs.common, 'reftable'))) return undefined;
    const headPath = join(dirs.own, 'HEAD');
    // Symlinked HEAD (rare legacy symbolic ref) falls back to git symbolic-ref.
    if (lstatSync(headPath).isSymbolicLink()) return undefined;
    const head = readFileSync(headPath, 'utf8').trim();

    if (head.startsWith('ref: refs/heads/')) {
      return head.slice('ref: refs/heads/'.length) || null;
    }

    if (/^[0-9a-f]{40,64}$/i.test(head)) return null;

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fast-path local merge/rebase check directly from `.git/` (0 subprocesses). Returns `undefined` when the repo's
 * gitdir cannot be located or read from `cwd`, signalling callers to fall back to `git rev-parse --git-path`.
 */
export function readLocalIntegration(
  cwd: string,
): 'merge' | 'rebase' | null | undefined {
  try {
    const dirs = gitDirs(cwd);
    if (!dirs || !existsSync(join(dirs.own, 'HEAD'))) return undefined;

    if (
      existsSync(join(dirs.own, 'rebase-merge')) ||
      existsSync(join(dirs.own, 'rebase-apply'))
    ) {
      return 'rebase';
    }

    return existsSync(join(dirs.own, 'MERGE_HEAD')) ? 'merge' : null;
  } catch {
    return undefined;
  }
}

/** The checkout's own git folder and the one its repository shares (the same unless it's a linked worktree). */
function gitDirs(root: string): {own: string; common: string} | null {
  // Never do synchronous host-side FS reads over WSL 9P UNC shares (and WSL linked worktrees hold Linux gitdir paths).
  if (parseWslUncPath(root)) return null;
  const dotGit = join(root, '.git');
  const st = statSync(dotGit, {throwIfNoEntry: false});
  if (!st) return null;
  let own = dotGit;

  if (!st.isDirectory()) {
    const to = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (!to) return null;
    own = resolve(root, to.trim());
    if (!existsSync(own)) return null;
  }

  const commondir = join(own, 'commondir');
  const common = existsSync(commondir)
    ? resolve(own, readFileSync(commondir, 'utf8').trim())
    : own;

  if (!existsSync(common)) return null;

  return {own, common};
}

/** A file's identity and last change: it differs once git rewrites it, which it does by renaming a new file over it. */
export function fileStamp(path: string): string {
  const s = statSync(path, {bigint: true, throwIfNoEntry: false});

  return s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : '-';
}

/** Every loose ref under `dir`, and the folders they're in (creating or deleting one changes its folder's stamp). */
function treeStamp(dir: string, out: string[], isRefsRoot = false): void {
  out.push(`${dir}=${fileStamp(dir)}`);
  let entries;

  try {
    entries = readdirSync(dir, {withFileTypes: true});
  } catch {
    return;
  }

  for (const e of entries) {
    if (isRefsRoot && e.isDirectory() && IGNORED_REF_DIRS.has(e.name)) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) treeStamp(path, out);
    else out.push(`${path}=${fileStamp(path)}`);
  }
}

/**
 * What the refs of the repository checked out at `root` look like on disk: its HEADs, loose and packed refs, its
 * linked worktrees (their HEADs and where they are) and its config (for the remotes). Null when they can't be read this
 * way, such as with the reftable format, and then nothing is cached.
 */
function commonPartStamp(common: string): string {
  const out = [
    fileStamp(join(common, 'HEAD')),
    fileStamp(join(common, 'packed-refs')),
    fileStamp(join(common, 'config')),
  ];

  treeStamp(join(common, 'refs'), out, true);
  const worktrees = join(common, 'worktrees');
  out.push(fileStamp(worktrees));

  for (const id of existsSync(worktrees) ? readdirSync(worktrees) : []) {
    out.push(
      id,
      fileStamp(join(worktrees, id, 'HEAD')),
      fileStamp(join(worktrees, id, 'gitdir')),
    );
  }

  return out.join('\n');
}

function refStampWithCommon(
  root: string,
  commonCache?: Map<string, string>,
): string | null {
  try {
    const dirs = gitDirs(root);
    if (!dirs) return null;
    const {own, common} = dirs;
    if (existsSync(join(common, 'reftable'))) return null;

    let commonStamp = commonCache?.get(common);

    if (commonStamp === undefined) {
      commonStamp = commonPartStamp(common);
      commonCache?.set(common, commonStamp);
    }

    return [
      own,
      common,
      fileStamp(join(own, 'HEAD')),
      fileStamp(join(own, 'config.worktree')),
      commonStamp,
    ].join('\n');
  } catch {
    return null;
  }
}

export function refStamp(root: string): string | null {
  return refStampWithCommon(root);
}

// Coalesce back-to-back byRefs(root, ...) calls within the same event-loop turn (e.g. Promise.all across 12 worktrees
// sharing the same common .git/refs dir) without making direct refStamp() calls stale across synchronous git operations.
const byRefsStampMemo = new Map<string, string | null>();
const byRefsCommonMemo = new Map<string, string>();
let byRefsClearScheduled = false;

function cachedRefStamp(root: string): string | null {
  if (byRefsStampMemo.has(root)) return byRefsStampMemo.get(root) ?? null;
  const stamp = refStampWithCommon(root, byRefsCommonMemo);
  byRefsStampMemo.set(root, stamp);

  if (!byRefsClearScheduled) {
    byRefsClearScheduled = true;
    queueMicrotask(() => {
      byRefsStampMemo.clear();
      byRefsCommonMemo.clear();
      byRefsClearScheduled = false;
    });
  }

  return stamp;
}

/**
 * `read`'s answer for the repository at `root`, kept under `what` while its refs stay as they are. The refs are looked
 * at before `read` runs, so a change made while it runs makes the next call read again. Callers mustn't change what
 * they get back: later callers get the same value.
 */

export function byRefs<T>(
  root: string,
  what: string,
  read: () => Promise<T>,
): Promise<T> {
  const stamp = cachedRefStamp(root);
  if (stamp === null) return read();
  const key = `${what}\0${root}`;
  const hit = cache.get(key);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < MAX_AGE_MS)
    return hit.value as Promise<T>;

  const value = read();
  const entry = {stamp, at: Date.now(), value};

  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

  cache.set(key, entry);
  // A failure isn't kept: the next call tries again.
  value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });

  return value;
}
