import {join, resolve, sep} from 'node:path';

import type {AppContext} from '../app-context';
import {type Git, localRepos} from '../git/git';
import {GitLocks} from '../git/git-locks';
import type {StoredWorktree} from '../sources';

/**
 * Whether deleting a worktree's checkout loses no work: nothing uncommitted, no commit that's on no branch, tag or
 * remote, and no merge or rebase to finish. Ignored files don't count, as when a worktree is closed. One git can't read
 * isn't clean.
 */
export async function isCleanWorktree(
  path: string,
  g: Git = localRepos,
): Promise<boolean> {
  try {
    if ((await g.changedFiles(path)).length > 0) return false;
    if (await g.integrationInProgress(path)) return false;

    const unreachable = await g.git(path, [
      'rev-list',
      '--max-count=1',
      'HEAD',
      '--not',
      '--branches',
      '--tags',
      '--remotes',
    ]);

    if (unreachable.trim()) return false;

    // Files git was told not to look at, so their edits aren't in its status: `h` assume-unchanged, `S` skip-worktree.
    // A sparse checkout marks every file it leaves out with `S`.
    const sparse = await g
      .git(path, ['config', '--bool', 'core.sparseCheckout'])
      .then(
        out => out.trim() === 'true',
        () => false,
      );

    const files = await g.git(path, ['ls-files', '-v']);

    return !(sparse ? /^[a-z] /m : /^[a-zS] /m).test(files);
  } catch {
    return false;
  }
}

/**
 * Deletes a deleted project's worktrees from the data folder, after other git work on them. Stays: one added from disk,
 * which isn't n8n Werk's to delete, one another project works in, and one with work in any of its repositories. Git does
 * the delete, without force, so it checks for changes once more itself and refuses submodules.
 */
export async function removeProjectWorktrees(
  ctx: AppContext,
  projectId: string,
  worktrees: readonly StoredWorktree[],
  g: Git = localRepos,
): Promise<void> {
  const real = (path: string) =>
    g.host.realpath(path).catch(() => resolve(path));

  const root = await real(join(ctx.env.dataDir, 'worktrees'));
  const local = worktrees.filter(wt => (wt.placement ?? 'local') === 'local');

  const pathsOf = (list: readonly StoredWorktree[]) =>
    Promise.all(list.flatMap(wt => wt.repos.map(repo => real(repo.path))));

  const adopted = await pathsOf(local.filter(wt => wt.adopted));

  for (const wt of local) {
    if (wt.adopted) continue;

    const paths = await pathsOf([wt]);
    if (!paths.every(path => path.startsWith(root + sep))) continue;

    await ctx.gitLocks.run(
      [
        GitLocks.project(projectId, 'local'),
        ...wt.repos.map(repo => GitLocks.repo(repo.repoRoot)),
        ...paths.map(GitLocks.repo),
      ],
      async () => {
        const clean = await Promise.all(paths.map(p => isCleanWorktree(p, g)));

        // Read last: another project can have taken it over since the delete.
        const inUse = await pathsOf(
          ctx.store.projects.flatMap(p => p.worktrees ?? []),
        );

        if (
          clean.includes(false) ||
          paths.some(path => adopted.includes(path) || inUse.includes(path))
        ) {
          console.warn(
            `Kept a deleted project's worktree: ${paths.join(', ')}`,
          );

          return;
        }

        for (const [i, repo] of wt.repos.entries())
          await g
            .git(repo.repoRoot, ['worktree', 'remove', paths[i]!])
            .catch(err => console.warn(`Kept ${paths[i]}:`, err));
      },
    );
  }
}
