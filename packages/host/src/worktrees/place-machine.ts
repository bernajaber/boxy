import {existsSync} from 'node:fs';
import {appendFile, readFile} from 'node:fs/promises';
import {basename, join, posix, resolve} from 'node:path';

import {
  type Placement,
  type WorktreeRepo,
  worktreeCopyPatterns,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {gitRoots} from '../git/branch-sync';
import {type Git, localRepos} from '../git/git';
import {logger} from '../log';
import type {StoredProject} from '../stores/workspace-store';
import {parseWslUncPath, toWslUncPath} from '../wsl/wsl';
import type {WorktreeDir} from './worktrees';

const log = logger('worktrees');

/** The machine a place's checkouts are on: git there, its main checkouts, and where its worktrees go. */
export interface PlaceMachine {
  placement: Placement;
  g: Git;
  /** The repositories' main checkouts: Local's, or Cloud's on the project's machine. */
  roots: () => Promise<string[]>;
  /** Where a new worktree's checkouts go, on the branch it's made on: as the project's location setting says. */
  placeFor: (worktreeId: string, branch: string) => WorktreeDir;
  /** Patterns of ignored files new worktrees copy from the main checkout: the account-wide ones, as the project says. */
  copy: readonly string[];
  /** What the main checkout is called: Local or Cloud. */
  label: string;
}

/** The machine for a placement in a project. Cloud's needs the project's Cloud set up. */
export function placeMachine(
  ctx: Pick<AppContext, 'env' | 'cloud' | 'settings'>,
  p: StoredProject,
  placement: Placement = 'local',
): PlaceMachine {
  const copy = worktreeCopyPatterns(ctx.settings.worktreeCopy, p.worktreeCopy);

  if (placement === 'local') {
    return {
      placement,
      g: localRepos,
      roots: () => gitRoots(p),
      placeFor: (id, branch) => localPlace(ctx.env.dataDir, p, id, branch),
      copy,
      label: 'Local',
    };
  }

  if (!p.cloud && !ctx.env.cloudOnly)
    throw new Error("This project's Cloud isn't set up yet.");
  const c = ctx.cloud.git(p.id);

  return {
    placement,
    g: c.g,
    roots: async () => {
      const checks = await Promise.all(
        c.roots.map(async r =>
          (await c.g.host.exists(posix.join(r, '.git'))) ? r : null,
        ),
      );

      return checks.filter((r): r is string => r !== null);
    },
    // The machine is n8n Werk's own, so its worktrees always go where the rest of its checkouts are.
    placeFor: id => posix.join(c.worktreesDir, id),
    copy,
    label: 'Cloud',
  };
}

/**
 * Where a new worktree on this computer goes. The app's data folder by default (`<data>/worktrees/<project>/<id>`, one
 * subfolder per repository); in each repository's `.worktrees` folder, or in a folder the user picked, under a folder
 * named for the branch.
 */
function uniqueRepoName(base: string, used: Set<string>): string {
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base}-${i}`;
  used.add(n);

  return n;
}

function localPlace(
  dataDir: string,
  p: StoredProject,
  id: string,
  branch: string,
): WorktreeDir {
  const at = p.worktreeLocation;
  const leaf = branchFolder(branch);
  const used = new Set<string>();

  return async root => {
    // Keep WSL 2 worktrees on WSL 2's native ext4 filesystem rather than crossing into Windows AppData.
    const wsl = parseWslUncPath(root);

    if (wsl) {
      if (!at || at.kind === 'repo') {
        await excludeWorktrees(root);

        return freePath(
          toWslUncPath(
            wsl.distro,
            posix.join(wsl.linuxPath, '.worktrees', leaf),
          ),
        );
      }

      const destWsl = parseWslUncPath(at.path);

      if (
        !destWsl ||
        destWsl.distro.toLowerCase() !== wsl.distro.toLowerCase()
      ) {
        throw new Error(
          `Custom worktree folder "${at.path}" must be inside the same WSL 2 distribution (${wsl.distro}) as "${root}".`,
        );
      }

      return freePath(
        toWslUncPath(
          destWsl.distro,
          posix.join(
            destWsl.linuxPath,
            uniqueRepoName(posix.basename(wsl.linuxPath), used),
            leaf,
          ),
        ),
      );
    }

    if (!at) {
      return join(
        dataDir,
        'worktrees',
        p.id,
        id,
        uniqueRepoName(basename(root), used),
      );
    }

    if (at.kind === 'repo') {
      await excludeWorktrees(root);

      return freePath(join(root, '.worktrees', leaf));
    }

    return freePath(join(at.path, uniqueRepoName(basename(root), used), leaf));
  };
}

/** A branch as one folder name: `feat/x` becomes `feat-x`; n8n Werk's own `rokura/` prefix is left off. */
function branchFolder(branch: string): string {
  const name = branch
    .replace(/^(?:loop|rokura)\//, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '');

  return name || 'worktree';
}

/** `path`, or `path-2`, `path-3`… when something is there already. */
function freePath(path: string): string {
  let free = path;
  for (let n = 2; existsSync(free); n++) free = `${path}-${n}`;

  return free;
}

/**
 * Keeps worktrees made inside a repository out of its own `git status`: adds `/.worktrees/` to its `info/exclude`,
 * which only this clone reads, so nothing needs committing.
 */
async function excludeWorktrees(root: string): Promise<void> {
  try {
    const common = resolve(
      root,
      (await localRepos.git(root, ['rev-parse', '--git-common-dir'])).trim(),
    );

    const file = join(common, 'info', 'exclude');
    const now = await readFile(file, 'utf8').catch(() => '');
    if (now.split('\n').some(l => l.trim() === '/.worktrees/')) return;
    await appendFile(
      file,
      `${now && !now.endsWith('\n') ? '\n' : ''}/.worktrees/\n`,
    );
  } catch (err) {
    log.warn(`Couldn't exclude .worktrees in ${root}`, err);
  }
}

export async function requireRoots(m: PlaceMachine): Promise<string[]> {
  const roots = await m.roots();
  if (roots.length === 0)
    throw new Error("None of this project's folders is a git repository.");

  return roots;
}

/** A main checkout's repos on their current branch, based on the default branch unless they are on it. */
export async function currentRepos(
  roots: string[],
  g: Git,
): Promise<WorktreeRepo[]> {
  const read = await Promise.all(
    roots.map(root =>
      Promise.all([g.currentBranch(root), g.defaultBranch(root)]),
    ),
  );

  return roots.flatMap((root, i) => {
    const [branch, base] = read[i]!;
    if (!branch) return [];

    return [
      {
        repoRoot: root,
        path: root,
        branch,
        baseBranch: base && base !== branch ? base : null,
      },
    ];
  });
}
