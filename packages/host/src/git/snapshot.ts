import {join} from 'node:path/posix';

import {type GitHost, localGit, tryGit} from './git-host.ts';
import {keepKnownFiles} from './scratch-index.ts';

/** Files that commonly hold secrets: never put in a snapshot, even when git doesn't ignore them. */
export const SECRET_EXCLUDES = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.netrc',
];

/** Snapshots bigger than this (uncommitted files only) are skipped rather than bloating the repository. */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;

export const snapshotRef = (threadId: string): string => {
  if (!/^[\w-]{1,100}$/.test(threadId)) throw new Error('Invalid thread id.');

  return `refs/rokura/${threadId}`;
};

/** Where the snapshot taken at the end of one turn is kept, so the turns in between can be diffed and squashed. */
export const turnRef = (threadId: string, turn: number): string => {
  snapshotRef(threadId);

  return `refs/rokura-turns/${threadId}/${turn}`;
};

export interface SnapshotOptions {
  /** A folder inside the repository the thread works in. */
  dir: string;
  threadId: string;
  maxBytes?: number;
  /** Extra glob patterns to leave out, on top of `.gitignore` and `SECRET_EXCLUDES`. */
  exclude?: string[];
  /** Also keep this snapshot as the given turn's, on `turnRef`. */
  turn?: number;
  host?: GitHost;
}

export type SnapshotResult =
  | {
      status: 'saved' | 'unchanged';
      ref: string;
      commit: string;
      base: string;
      tree: string;
      root: string;
    }
  | {status: 'skipped'; reason: string};

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Boxy',
  GIT_AUTHOR_EMAIL: 'snapshots@n8n-werk.invalid',
  GIT_COMMITTER_NAME: 'Boxy',
  GIT_COMMITTER_EMAIL: 'snapshots@n8n-werk.invalid',
};

export const pathspecs = (exclude: string[]) =>
  [...SECRET_EXCLUDES, ...exclude].map(p => `:(exclude,glob)**/${p}`);

/**
 * Saves the working tree of a thread's checkout, uncommitted and untracked files included, as a commit on
 * `refs/rokura/<thread>` whose parent is HEAD. The branch, the index and the files are left alone: it works on a
 * temporary index. `.gitignore`d files and likely secrets are left out.
 */
export async function snapshotThread({
  dir,
  threadId,
  maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES,
  exclude = [],
  turn,
  host = localGit,
}: SnapshotOptions): Promise<SnapshotResult> {
  const ref = snapshotRef(threadId);
  const git = (cwd: string, args: string[], env?: Record<string, string>) =>
    host.git(cwd, args, env);

  const root = await tryGit(host, dir, ['rev-parse', '--show-toplevel']);
  if (!root) return {status: 'skipped', reason: 'Not a git repository.'};
  const base = await tryGit(host, root, [
    'rev-parse',
    '--verify',
    'HEAD^{commit}',
  ]);

  if (!base)
    return {status: 'skipped', reason: 'The repository has no commits yet.'};

  const changed = (
    await git(root, [
      'ls-files',
      '-z',
      '--modified',
      '--others',
      '--exclude-standard',
      '--',
      '.',
      ...pathspecs(exclude),
    ])
  )
    .split('\0')
    .filter(Boolean);

  let bytes = 0;

  // A deletion, or a file gone since it was listed, has nothing to store.
  for (const file of new Set(changed))
    bytes += (await host.size(join(root, file))) ?? 0;

  if (bytes > maxBytes)
    return {
      status: 'skipped',
      reason: `Uncommitted files take ${Math.ceil(bytes / 1024 / 1024)} MB, over the ${Math.floor(maxBytes / 1024 / 1024)} MB limit.`,
    };

  const tmp = host.tempPath();
  const index = {GIT_INDEX_FILE: tmp};

  try {
    await git(root, ['read-tree', base], index);
    // The real index is only within reach on this computer.
    if (host === localGit) await keepKnownFiles(tmp, root, base);
    await git(root, ['add', '--all', '--', '.', ...pathspecs(exclude)], index);

    const tree = await git(root, ['write-tree'], index);

    const previous = await tryGit(host, root, [
      'rev-parse',
      '--verify',
      `${ref}^{commit}`,
    ]);

    if (previous) {
      const [prevTree, prevBase] = (
        await git(root, ['rev-parse', `${previous}^{tree}`, `${previous}^1`])
      ).split('\n');

      if (prevTree === tree && prevBase === base) {
        if (turn !== undefined)
          await git(root, ['update-ref', turnRef(threadId, turn), previous]);

        return {status: 'unchanged', ref, commit: previous, base, tree, root};
      }
    }

    const commit = await git(
      root,
      [
        'commit-tree',
        tree,
        '-p',
        base,
        '-m',
        `Boxy snapshot of thread ${threadId}`,
      ],
      IDENTITY,
    );

    await git(root, ['update-ref', ref, commit]);
    if (turn !== undefined)
      await git(root, ['update-ref', turnRef(threadId, turn), commit]);

    return {status: 'saved', ref, commit, base, tree, root};
  } finally {
    await host.remove(tmp);
  }
}

/** The turns a thread has snapshots of in a repository, oldest first, with each one's commit. */
export async function listTurnSnapshots(
  dir: string,
  threadId: string,
  host: GitHost = localGit,
): Promise<{turn: number; commit: string}[]> {
  const prefix = turnRef(threadId, 0).replace(/0$/, '');
  const out = await tryGit(host, dir, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    prefix,
  ]);

  return (out ?? '')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [name, commit] = line.split(' ') as [string, string];

      return {turn: Number(name.slice(prefix.length)), commit};
    })
    .filter(t => Number.isInteger(t.turn))
    .sort((a, b) => a.turn - b.turn);
}

/** Forgets the snapshots of the given turns. */
export async function dropTurnSnapshots(
  dir: string,
  threadId: string,
  turns: readonly number[],
  host: GitHost = localGit,
): Promise<void> {
  for (const turn of turns)
    await tryGit(host, dir, ['update-ref', '-d', turnRef(threadId, turn)]);
}

/** Pushes a thread's snapshot ref to a remote, replacing what's there. */
export async function pushSnapshot(
  dir: string,
  threadId: string,
  remote = 'origin',
  host: GitHost = localGit,
): Promise<void> {
  const ref = snapshotRef(threadId);
  await host.git(dir, ['push', '--quiet', remote, `+${ref}:${ref}`]);
}

/** Fetches a thread's snapshot ref from a remote. Returns false when the remote has none. */
export async function fetchSnapshot(
  dir: string,
  threadId: string,
  remote = 'origin',
  host: GitHost = localGit,
): Promise<boolean> {
  const ref = snapshotRef(threadId);

  return (
    (await tryGit(host, dir, [
      'fetch',
      '--quiet',
      remote,
      `+${ref}:${ref}`,
    ])) !== null
  );
}

/** Whether the repository has the thread's latest snapshot. */
export async function hasSnapshot(
  dir: string,
  threadId: string,
  host: GitHost = localGit,
): Promise<boolean> {
  return (
    (await tryGit(host, dir, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${snapshotRef(threadId)}^{commit}`,
    ])) !== null
  );
}

/**
 * Checks a snapshot out into a new worktree at `target`: HEAD at the commit the snapshot was taken on, and the
 * snapshot's files as uncommitted changes, as the thread left them.
 */
export async function restoreSnapshot(
  dir: string,
  threadId: string,
  target: string,
  host: GitHost = localGit,
): Promise<{base: string}> {
  const ref = snapshotRef(threadId);
  const commit = await host.git(dir, [
    'rev-parse',
    '--verify',
    `${ref}^{commit}`,
  ]);

  const base = await host.git(dir, ['rev-parse', `${commit}^1`]);
  await host.git(dir, [
    'worktree',
    'add',
    '--quiet',
    '--detach',
    target,
    commit,
  ]);

  await host.git(target, ['reset', '--quiet', '--mixed', base]);

  return {base};
}

/** Deletes a thread's snapshot ref, e.g. when the thread is deleted. */
export async function dropSnapshot(
  dir: string,
  threadId: string,
  host: GitHost = localGit,
): Promise<void> {
  await tryGit(host, dir, ['update-ref', '-d', snapshotRef(threadId)]);
  const turns = await listTurnSnapshots(dir, threadId, host);
  await dropTurnSnapshots(
    dir,
    threadId,
    turns.map(t => t.turn),
    host,
  );
}
