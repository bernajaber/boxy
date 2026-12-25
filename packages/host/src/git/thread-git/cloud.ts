import type {
  AgentStaging,
  BranchLog,
  BranchPr,
  FileDiff,
  GitState,
  SharedFile,
  StagedChange,
  UnstagedChange,
} from '@n8n-werk/protocol/host-api/types';
import type {CloudSandbox} from '@n8n-werk/sandbox';

import {CloudGit, type CloudLock} from '../../cloud/cloud-git';
import {mapLimit} from '../../map-limit';
import {asError, DIFF_CONCURRENCY, type ThreadGit} from './thread-git';

/**
 * A cloud thread's git, run in its box by {@link CloudGit}. Its changed files are taken as its own, so committing
 * ignores the shared-file choice; the lock keeps commits on the machine's shared checkouts from racing.
 */
export class CloudThreadGit implements ThreadGit {
  private readonly git: CloudGit;

  constructor(
    box: CloudSandbox,
    lock?: CloudLock,
    gitToken?: () => string | undefined,
  ) {
    this.git = new CloudGit(box, lock, gitToken);
  }

  state(paths: string[]): Promise<GitState> {
    return this.git.state(paths);
  }

  commit(paths: string[], message: string): Promise<GitState> {
    return this.git.commit(paths, message);
  }

  async shared(): Promise<SharedFile[]> {
    return [];
  }

  stage(paths: string[]): Promise<AgentStaging> {
    return this.git.stage(paths);
  }

  push(paths: string[]): Promise<GitState> {
    return this.git.push(paths);
  }

  async pull(): Promise<GitState> {
    throw new Error("Pulling isn't available for cloud threads yet.");
  }

  discard(paths: string[]): Promise<string[]> {
    return this.git.discard(paths);
  }

  branchLog(): Promise<BranchLog | null> {
    return this.git.branchLog();
  }

  branchPr(): Promise<BranchPr | null> {
    return this.git.branchPr();
  }

  async postPrReview(): Promise<never> {
    throw new Error(
      'Posting PR reviews is only supported for local checkouts.',
    );
  }

  async staged(): Promise<StagedChange[]> {
    return [];
  }

  async unstaged(): Promise<UnstagedChange[]> {
    return [];
  }

  async stagePaths(): Promise<void> {
    throw new Error("Staging isn't available in the cloud yet.");
  }

  async unstagePaths(): Promise<void> {
    throw new Error("Staging isn't available in the cloud yet.");
  }

  async commitStaged(): Promise<void> {
    throw new Error("Committing isn't available in the cloud yet.");
  }

  /** The whole change, whatever the stage: the box's index isn't shown apart yet. */
  async diff(path: string): Promise<FileDiff> {
    const stamps = await this.git.stamps([path]);

    return {...(await this.git.diff(path)), stamp: stamps[path]};
  }

  /** A few at a time: each runs git in the cloud box, and a thread can touch hundreds of files. */
  async diffs(paths: string[]): Promise<(FileDiff | {error: string})[]> {
    const stamps = await this.git.stamps(paths);

    return mapLimit(paths, DIFF_CONCURRENCY, path =>
      this.git
        .diff(path)
        .then(d => ({...d, stamp: stamps[path]}))
        .catch(asError),
    );
  }
}
