import {join, sep} from 'node:path';

import type {AppContext} from '../app-context';
import {type Git, localRepos} from '../git/git';
import {GitLocks} from '../git/git-locks';
import type {StoredWorktree} from '../sources';
import {strandedCommit} from './worktrees';

/**
 * Whether deleting a worktree's checkout loses no work: nothing uncommitted, no commit that's on no branch, tag or
 * remote, and no merge or rebase to finish. Ignored files don't count, as when a worktree is closed. One that's locked,
 * has another repository in it or that git can't read isn't clean either; one whose folder is gone is.
 */
async function isCleanCheckout(path: string, g: Git): Promise<boolean> {
  if (!(await g.exists(path))) return true;

  try {
    if ((await g.changedFiles(path)).length > 0) return false;
    if (await g.integrationInProgress(path)) return false;
    if (await strandedCommit(path, g)) return false;

    // Files git was told not to look at, so their edits aren't in its status: `h` assume-unchanged, `S` skip-worktree.
    // A sparse checkout marks every file it leaves out with `S`.
    const sparse = await g
      .git(path, ['config', '--bool', 'core.sparseCheckout'])
      .then(
        out => out.trim() === 'true',
        () => false,
      );

    const files = await g.git(path, ['ls-files', '-v']);
    if ((sparse ? /^[a-z] /m : /^[a-zS] /m).test(files)) return false;

    // Git refuses to remove these without force: a locked worktree, and one that has or had a submodule checked out,
    // whose own commits are deleted with it. It lists a submodule that isn't checked out with a `-`.
    const [locked, modules] = (
      await g.git(path, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'locked',
        '--git-path',
        'modules',
      ])
    )
      .trim()
      .split('\n');

    if ((await g.exists(locked!)) || (await g.exists(modules!))) return false;
    if (/^[^-]/m.test(await g.git(path, ['submodule', 'status']))) return false;

    // Worktrees made in an ignored folder of this one, which its status doesn't show.
    for (const other of await g.listWorktrees(path))
      if (other.path.startsWith(path + sep) && (await g.exists(other.path)))
        return false;

    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the app may delete a worktree on this computer by itself: every checkout in it is clean, and no other
 * worktree (of its project's, `own`, or another project's) and no project's own folder is in there.
 */
export async function canDelete(
  ctx: AppContext,
  projectId: string,
  own: readonly StoredWorktree[],
  wt: StoredWorktree,
  g: Git = localRepos,
): Promise<boolean> {
  // Made on another computer that shares the project: its folders aren't here to look at.
  if (wt.repos.some(repo => !repo.path)) return false;

  const real = (path: string) => g.host.realpath(path);
  const paths = await Promise.all(wt.repos.map(repo => real(repo.path)));
  const clean = await Promise.all(paths.map(path => isCleanCheckout(path, g)));
  if (clean.includes(false)) return false;

  // Read last: another project can have taken it over in the meantime.
  const {projects} = ctx.store;
  const worktrees = [
    ...own.filter(other => other.id !== wt.id),
    ...projects.flatMap(p => (p.id === projectId ? [] : (p.worktrees ?? []))),
  ];

  const sources = projects
    .flatMap(p => p.sources)
    .flatMap(s => (s.kind === 'folder' ? [s.path] : []));

  const used = await Promise.all(
    [
      ...worktrees.flatMap(other => other.repos.map(repo => repo.path)),
      ...sources,
    ]
      .filter(Boolean)
      .map(real),
  );

  return !used.some(folder =>
    paths.some(path => folder === path || folder.startsWith(path + sep)),
  );
}

/**
 * Deletes a deleted project's worktrees from the data folder, after other git work on them, and tells the user which
 * ones it kept. One added from disk isn't Boxy's to delete. Git does the delete, without force, so it checks for changes
 * once more itself.
 */
export async function removeProjectWorktrees(
  ctx: AppContext,
  projectId: string,
  worktrees: readonly StoredWorktree[],
  g: Git = localRepos,
): Promise<void> {
  const root = join(ctx.env.dataDir, 'worktrees');
  // A folder that's gone keeps the path it was saved with, whatever links are in it.
  const roots = [root, await g.host.realpath(root)];
  const kept: string[] = [];

  for (const wt of worktrees) {
    if (wt.adopted || (wt.placement ?? 'local') !== 'local') continue;

    const paths = await Promise.all(
      wt.repos.map(repo => g.host.realpath(repo.path)),
    );

    if (!paths.every(path => roots.some(r => path.startsWith(r + sep))))
      continue;

    await ctx.gitLocks.exclusive(
      GitLocks.project(projectId, 'local'),
      async () =>
        [...wt.repos.map(repo => repo.repoRoot), ...paths].map(GitLocks.repo),
      async () => {
        const remove = await canDelete(ctx, projectId, worktrees, wt, g);

        for (const [i, repo] of wt.repos.entries()) {
          const path = paths[i]!;
          if (!(await g.exists(path))) continue;

          if (remove)
            await g
              .git(repo.repoRoot, ['worktree', 'remove', path])
              .catch(err => console.warn(`Couldn't remove ${path}:`, err));
          if (await g.exists(path)) kept.push(path);
        }
      },
      true,
    );
  }

  if (kept.length) ctx.events.push('worktreesKept', {paths: kept});
}
