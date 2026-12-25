import {existsSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';

import {type Git, localRepos} from '../git/git';

/**
 * Whether deleting `dir` would lose work that git has nowhere else: uncommitted files, or commits on no branch, tag or
 * remote. Looks at `dir` and the folders directly in it, as a worktree has one checkout per repository. A checkout git
 * can't read counts as unsaved, so a failure never leads to a delete.
 */
export async function holdsUnsavedWork(
  dir: string,
  g: Git = localRepos,
): Promise<boolean> {
  if (!existsSync(dir)) return false;

  try {
    const children = await readdir(dir, {withFileTypes: true});
    const checkouts = [
      dir,
      ...children.filter(c => c.isDirectory()).map(c => join(dir, c.name)),
    ].filter(path => existsSync(join(path, '.git')));

    for (const path of checkouts) {
      if ((await g.changedFiles(path)).length > 0) return true;

      const unreachable = await g.git(path, [
        'rev-list',
        '--max-count=1',
        'HEAD',
        '--not',
        '--branches',
        '--tags',
        '--remotes',
      ]);

      if (unreachable.trim()) return true;
    }

    return false;
  } catch {
    return true;
  }
}
