import {existsSync, realpathSync} from 'node:fs';
import {dirname, join} from 'node:path';

/**
 * The host's one lock over git work, so a worktree operation (create, merge, swap, remove) and a commit, stage or
 * discard never run on the same checkout at once. Keys are a project's (one worktree operation per project and
 * machine) and repository folders', on this computer or on the project's cloud machine, which its cloud threads share. Work holds all its keys together: it waits until every one is free, and later work
 * on any of them waits for it, in the order asked. Git commands the agents run themselves aren't covered.
 */
export class GitLocks {
  /** Each key's last holder: settles when it lets go. */
  private readonly tails = new Map<string, Promise<void>>();
  /** How many holders and waiters each key has. */
  private readonly users = new Map<string, number>();
  private changes = 0;

  /**
   * Goes up whenever locked git work starts or finishes, so a read can tell whether a change the host made could have
   * happened since it began.
   */
  get version(): number {
    return this.changes;
  }

  /** Whether any git work holds or waits for a lock. */
  anyBusy(): boolean {
    return this.users.size > 0;
  }

  /** The key a project's worktree operations on a machine hold. */
  static project(projectId: string, placement: 'local' | 'cloud'): string {
    return placement === 'local' ? projectId : `${projectId}:cloud`;
  }

  /**
   * The key for a repository folder: the real path of the checkout it's in, so two spellings of one folder, and two
   * folders of one checkout, which share its HEAD and index, share a lock.
   */
  static repo(root: string): string {
    let real: string;

    try {
      real = realpathSync(root);
    } catch {
      return `repo:${root}`;
    }

    for (let dir = real; dir !== dirname(dir); dir = dirname(dir))
      if (existsSync(join(dir, '.git'))) return `repo:${dir}`;

    return `repo:${real}`;
  }

  /** The key for a repository folder on a project's cloud machine: paths there aren't this computer's. */
  static cloudRepo(projectId: string, root: string): string {
    return `cloud:${projectId}:${root}`;
  }

  /** Whether work holds or waits for the key. */
  busy(key: string): boolean {
    return (this.users.get(key) ?? 0) > 0;
  }

  /** Runs the work once every key is free, holding them all until it settles. */
  run<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)];
    const before = unique.map(k => this.tails.get(k) ?? Promise.resolve());
    let release!: () => void;
    const done = new Promise<void>(r => (release = r));

    // Taken all at once, before anything is awaited: no other work can slip in between two of the keys.
    for (const key of unique) {
      this.tails.set(key, done);
      this.users.set(key, (this.users.get(key) ?? 0) + 1);
    }

    const result = Promise.all(before).then(() => {
      this.changes++;

      return work();
    });

    void result
      .catch(() => undefined)
      .then(() => {
        for (const key of unique) {
          const left = (this.users.get(key) ?? 1) - 1;
          if (left > 0) this.users.set(key, left);
          else this.users.delete(key);
          if (this.tails.get(key) === done) this.tails.delete(key);
        }

        this.changes++;
        release();
      });

    return result;
  }

  /** Git work on one repository folder, after any other on it. */
  repo<T>(root: string, work: () => Promise<T>): Promise<T> {
    return this.run([GitLocks.repo(root)], work);
  }

  /**
   * A worktree operation: refused while another runs on the same project and machine (or, with `wait`, run after it),
   * then held over the project and the keys of every repository folder it may touch (resolved by `repos`, while the
   * project is already marked busy), so commits there wait for it and it waits for ones already under way.
   */
  async exclusive<T>(
    projectKey: string,
    repos: () => Promise<readonly string[]>,
    work: () => Promise<T>,
    wait = false,
  ): Promise<T> {
    if (!wait && this.busy(projectKey))
      throw new Error(
        'Another worktree operation on this project is still running.',
      );

    return this.run([projectKey], async () => this.run(await repos(), work));
  }
}
