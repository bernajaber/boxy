import {type GitHost, localGit, tryGit} from '../git/git-host.ts';
import {pathspecs} from '../git/snapshot.ts';

/** Files bigger than this aren't carried in a turn's diff; the diff names them so a rebuild can say what's missing. */
export const DEFAULT_MAX_DIFF_FILE_BYTES = 1024 * 1024;

const ZERO = /^0+$/;
/** Paths given to one git command, so they fit on a command line. */
const PATHS_PER_COMMAND = 100;

/** A file a turn changed that its diff leaves out, because it's too big to carry. */
export interface NotCarried {
  path: string;
  /** The blob it had after the turn, so the file can be fetched from a repository that has it. */
  blob: string;
  bytes: number;
}

export interface TurnDiff {
  /** A `git apply`-able patch, binary files included; empty when nothing changed. */
  patch: string;
  /** Every file the turn changed, carried or not. */
  files: string[];
  notCarried: NotCarried[];
}

/**
 * What changed from one snapshot (or base commit) to the next, as a patch that can be applied elsewhere. It records
 * what the turn did to the files, however it did it: edits, formatters, codegen, installs or the user's own changes.
 */
export async function turnDiff({
  root,
  from,
  to,
  maxFileBytes = DEFAULT_MAX_DIFF_FILE_BYTES,
  exclude = [],
  host = localGit,
}: {
  /** The repository's top folder. */
  root: string;
  from: string;
  to: string;
  maxFileBytes?: number;
  exclude?: string[];
  host?: GitHost;
}): Promise<TurnDiff> {
  const specs = ['--', '.', ...pathspecs(exclude)];
  const raw = await host.git(root, [
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    from,
    to,
    ...specs,
  ]);

  const parts = raw.split('\0').filter(Boolean);
  const files: string[] = [];
  const present: string[] = [];
  const notCarried: NotCarried[] = [];

  for (let i = 0; i + 1 < parts.length; i += 2) {
    const blob = parts[i]!.split(' ')[3] ?? '';
    const path = parts[i + 1]!;
    files.push(path);
    // Not a deleted file: a folder in its place would be listed whole.
    if (!ZERO.test(blob)) present.push(path);
  }

  for (let i = 0; i < present.length; i += PATHS_PER_COMMAND) {
    const listed = await host.git(root, [
      '--literal-pathspecs',
      'ls-tree',
      '-l',
      '-z',
      '--full-tree',
      to,
      '--',
      ...present.slice(i, i + PATHS_PER_COMMAND),
    ]);

    for (const line of listed.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t');
      const [, , blob = '', size] = line.slice(0, tab).split(/ +/);
      // A submodule has "-" for its size.
      const bytes = Number(size);
      if (bytes > maxFileBytes)
        notCarried.push({path: line.slice(tab + 1), blob, bytes});
    }
  }

  if (files.length === notCarried.length) return {patch: '', files, notCarried};

  const patch = await host.git(root, [
    'diff',
    '--binary',
    '--full-index',
    '--no-renames',
    from,
    to,
    ...specs,
    ...notCarried.map(f => `:(exclude,literal)${f.path}`),
  ]);

  return {patch: patch ? `${patch}\n` : '', files, notCarried};
}

export interface RebuildResult {
  /** How many of the patches applied, in order; the rest were never tried. */
  applied: number;
  /** Files left with conflict markers by the patch that stopped the rebuild. */
  conflicts: string[];
  /** Why a patch couldn't be applied at all, if one couldn't. */
  failed: string | null;
  /** Whether the files came out exactly as the thread left them; null when there was nothing to check against. */
  verified: boolean | null;
}

/**
 * Rebuilds a thread's files in a new worktree at `target`: `base` checked out, detached, and each turn's patch applied
 * on top in order, leaving the result as uncommitted changes. A patch that doesn't apply cleanly is merged three-way;
 * if that leaves conflicts, the rebuild stops there with the markers in place for the user (or the agent) to resolve.
 */
export async function rebuildWorkspace({
  repoDir,
  target,
  base,
  patches,
  expectTree,
  exclude = [],
  host = localGit,
}: {
  /** Any checkout of the repository. */
  repoDir: string;
  target: string;
  base: string;
  patches: readonly string[];
  /** The tree of the thread's last snapshot, to check the result against. */
  expectTree?: string;
  exclude?: string[];
  host?: GitHost;
}): Promise<RebuildResult> {
  await host.git(repoDir, [
    'worktree',
    'add',
    '--quiet',
    '--detach',
    target,
    base,
  ]);

  const result: RebuildResult = {
    applied: 0,
    conflicts: [],
    failed: null,
    verified: null,
  };

  for (const patch of patches) {
    if (!patch.trim()) {
      result.applied++;
      continue;
    }

    const file = host.tempPath(target);

    try {
      await host.writeFile(file, patch);
      await host.git(target, ['apply', '--3way', '--whitespace=nowarn', file]);
      result.applied++;
    } catch (err) {
      const unmerged = await tryGit(host, target, [
        'diff',
        '--name-only',
        '--diff-filter=U',
      ]);

      result.conflicts = (unmerged ?? '').split('\n').filter(Boolean);
      if (result.conflicts.length === 0)
        result.failed = (err as Error).message
          .split('\n')
          .slice(-3)
          .join(' ')
          .trim();
      break;
    } finally {
      await host.remove(file);
    }
  }

  // The patches went through the index; the result is uncommitted changes, as the thread had them.
  await tryGit(host, target, ['reset', '--quiet']);

  if (expectTree && result.conflicts.length === 0 && !result.failed)
    result.verified =
      (await workingTree(target, base, exclude, host)) === expectTree;

  return result;
}

/** The tree a checkout's files make, untracked ones included, as a snapshot would record it. */
export async function workingTree(
  dir: string,
  base: string,
  exclude: string[] = [],
  host: GitHost = localGit,
): Promise<string> {
  const index = host.tempPath(dir);
  const env = {GIT_INDEX_FILE: index};

  try {
    await host.git(dir, ['read-tree', base], env);
    await host.git(
      dir,
      ['add', '--all', '--', '.', ...pathspecs(exclude)],
      env,
    );

    return await host.git(dir, ['write-tree'], env);
  } finally {
    await host.remove(index);
  }
}
