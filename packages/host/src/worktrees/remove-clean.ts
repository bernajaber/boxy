import {type Git, localRepos} from '../git/git';

/**
 * Deletes a worktree's checkout only when that loses no work: nothing uncommitted, no commit that's on no branch, tag or
 * remote, and no merge or rebase to finish. Git does the delete, without force, so it checks once more itself and
 * refuses submodules and folders that aren't a worktree. Ignored files go, as when a worktree is closed. Returns whether
 * it was deleted; anything git can't read is kept.
 */
export async function removeCleanWorktree(
  repoRoot: string,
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
    await g.git(repoRoot, ['worktree', 'remove', path]);

    return true;
  } catch {
    return false;
  }
}
