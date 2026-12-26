import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';

import {localRepos, tryLockDataDir} from '@n8n-werk/host/desktop';
import {APP_DATA_DIR} from '@n8n-werk/protocol/constants';
import type {FactoryResetWorktree} from '@n8n-werk/protocol/host-api/ipc';

/** Asks the next launch to wipe the data folder it's in. Removed last, so a wipe cut short starts again. */
const MARKER = 'factory-reset-pending';
/** What a reset removed, moved out of the way at once and deleted in the background: worktrees can be gigabytes. */
const TRASH = 'factory-reset-trash';

/** Stay where they are: this launch's own lock and Chromium's, reset bookkeeping, and user workspace/repo folders. */
const isKept = (name: string): boolean =>
  name === 'host.lock' ||
  name === MARKER ||
  name === TRASH ||
  name === 'repos' ||
  name === 'workspaces' ||
  name.startsWith('Singleton');

export function requestReset(dataDir: string): void {
  writeFileSync(join(dataDir, MARKER), '');
}

export function resetPending(dataDir: string): boolean {
  return existsSync(join(dataDir, MARKER));
}

function ls(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The checkouts in the data folder: `worktrees/<projectId>/<worktreeId>/<repo>`. */
function worktreePaths(dataDir: string): string[] {
  const root = join(dataDir, 'worktrees');

  return ls(root)
    .flatMap(project => ls(join(root, project)).map(id => join(project, id)))
    .flatMap(id => ls(join(root, id)).map(repo => join(root, id, repo)))
    .filter(path => existsSync(join(path, '.git')));
}

/** The worktrees a reset would delete work from: those with uncommitted changes, or that git can't read. */
export async function worktreesAtRisk(
  dataDir: string,
): Promise<FactoryResetWorktree[]> {
  const queue = worktreePaths(dataDir);
  const found: FactoryResetWorktree[] = [];

  const worker = async () => {
    for (let path = queue.pop(); path; path = queue.pop()) {
      try {
        const status = ['status', '--porcelain', '--branch'];
        const out = await localRepos.git(path, status);
        const [head = '', ...files] = out.trimEnd().split('\n');
        // What's unsaved inside a repository in there isn't known.
        const unknown =
          files.length === 0 && (await localRepos.hasNestedRepository(path));

        if (files.length === 0 && !unknown) continue;
        const branch = head
          .replace(/^## (No commits yet on )?/, '')
          .replace(/\.\.\..*$/, '');

        found.push({
          name: `${basename(path)}/${branch}`,
          files: unknown ? null : files.length,
        });
      } catch {
        found.push({name: basename(path), files: null});
      }
    }
  };

  await Promise.all(Array.from({length: 4}, worker));

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** Makes the user's repository forget a worktree that's going, so its branch can be checked out again. */
function unregisterWorktree(path: string): void {
  try {
    const dotGit = join(path, '.git');
    // A folder there is a repository of its own, not a worktree of the user's.
    if (!lstatSync(dotGit).isFile()) return;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match?.[1]) return;
    const admin = resolve(path, match[1].trim());
    if (basename(dirname(admin)) !== 'worktrees') return;
    const back = resolve(
      admin,
      readFileSync(join(admin, 'gitdir'), 'utf8').trim(),
    );

    // Only the entry that points back here; anything else belongs to another worktree.
    const norm = (p: string) => {
      const r = realpathSync.native(p);

      return process.platform === 'win32' ? r.toLowerCase() : r;
    };

    if (norm(back) !== norm(dotGit)) return;
    rmSync(admin, {recursive: true, force: true});
  } catch {
    // Its repository is gone or unreadable; `git worktree prune` there clears it later.
  }
}

/** Whether deleting `dir` would take `inside` with it. */
function contains(dir: string, inside: string): boolean {
  const rel = relative(resolve(dir), resolve(inside));

  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * The folders outside the data folder that a reset also deletes. The old names go too: left in place, they'd be moved
 * back in on the next launch. A test's or script's own data folder never reaches the user's real ones.
 */
export function resetFolders(opts: {
  dataDir: string;
  /** Electron's `appData`, when the app is on its standard data folder. */
  appData?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): string[] {
  const {dataDir, appData, env = process.env, home = homedir()} = opts;
  const set = env.N8N_WERK_HOME || env.N8N_LOOP_HOME || env.ROKURA_HOME;

  const homes = set ? [set] : appData ? [join(home, APP_DATA_DIR)] : [];

  const old = appData ? [join(appData, 'Boxy')] : [];

  return [...homes, ...old].filter(
    dir => !contains(dir, home) && !contains(dir, dataDir),
  );
}

/**
 * Empties the data folder and deletes `folders`, returning what couldn't be deleted. Call it at launch, holding the
 * data folder's lock and before anything reads from it: the database, the sign-ins and Chromium's files are closed then.
 */
export function wipe(dataDir: string, folders: string[]): string[] {
  const failed: string[] = [];
  const trash = join(dataDir, TRASH, String(Date.now()));
  mkdirSync(trash, {recursive: true});
  for (const path of worktreePaths(dataDir)) unregisterWorktree(path);

  const remove = (path: string, as: string) => {
    try {
      renameSync(path, join(trash, as));
    } catch {
      // On another disk, or a file in use on Windows.
      try {
        rmSync(path, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        });
      } catch {
        failed.push(path);
      }
    }
  };

  for (const name of readdirSync(dataDir))
    if (!isKept(name)) remove(join(dataDir, name), name);

  for (const [i, dir] of folders.entries()) {
    const stat = lstatSync(dir, {throwIfNoEntry: false});
    if (!stat) continue;

    // An old copy of the app may still be running on its own folder.
    if (stat.isDirectory() && existsSync(join(dir, 'host.lock'))) {
      const lock = tryLockDataDir(dir);

      if (!('release' in lock)) {
        failed.push(dir);
        continue;
      }

      lock.release();
    }

    remove(dir, `folder-${i}`);
  }

  rmSync(join(dataDir, MARKER), {force: true});

  return failed;
}

/** Deletes what a reset moved aside, or what's left of it when the app quit first. */
export async function emptyTrash(dataDir: string): Promise<void> {
  await rm(join(dataDir, TRASH), {
    recursive: true,
    force: true,
    maxRetries: 3,
  }).catch(() => {});
}
