import type {
  GitJobOutcome,
  Placement,
  Project,
  ThreadSummary,
  WorktreeResult,
} from '@n8n-werk/protocol/host-api/types';
import {type Dispatch, type SetStateAction, useEffect, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage, isGitFailure} from '@/lib/ipc-error';
import {openPlace, resolveConflictsRequest, returnToPlace} from '@/lib/places';

import type {Activity} from './activity-line';
import {type Again, FETCH_FAILED, type Notice} from './git-notice';

/** How a git action runs: the row that says so while it does, and where its result's notice sends you. */
interface RunOptions {
  activity: Activity;
  /** The worktree the notice's conflicts are in, if any. */
  worktreeId?: string | null;
  /** The notice's conflicts are in the main checkout. */
  inLocal?: boolean;
  again?: Again;
  placement?: Placement;
}

/** Runs a git action: its place's row says so, its result shows as a notice, and git is read again after. */
export type Run = (
  fn: () => Promise<WorktreeResult>,
  options: RunOptions,
) => Promise<void>;

export interface GitActions {
  /** A git change (switch, merge, pull…) is running. Only the actions that would race it are disabled; threads and
   * the rest of the sidebar stay usable. */
  busy: boolean;
  /** The git change running, and the place whose row shows it. */
  activity: Activity | null;
  /** The last git result, shown as a notice. */
  notice: Notice | null;
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  run: Run;
  /** Reads a place's git state again (only that placement when given, so local git actions never wake cloud). */
  reload: (placement?: Placement) => Promise<unknown>;
  /** Goes to a worktree: its latest thread, or a new one there when it has none. */
  goTo: (worktreeId: string) => Promise<void>;
  /** Opens a thread where the conflicts are (a worktree, or a main checkout with null) and asks the agent to fix them. */
  askAgent: (
    worktreeId: string | null,
    placement: Placement,
    paths?: string[],
    operation?: 'merge' | 'rebase',
  ) => Promise<void>;
  /** Pulls a main checkout's branch; if git fails, hands the error to the agent in a new thread there. */
  pullLocal: (branch: string, placement: Placement) => Promise<void>;
  /** Pulls a worktree's branch from its remote. */
  pullWorktree: (
    worktreeId: string,
    branch: string,
    placement: Placement,
  ) => Promise<void>;
  /** Pushes (or publishes) a main checkout or worktree's branch to its remote. */
  pushPlace: (
    worktreeId: string | null,
    branch: string,
    placement: Placement,
  ) => Promise<void>;
  /** Fetches all remotes for the project on this machine. */
  fetchAll: (at: string, placement: Placement) => Promise<void>;
  /** Hands a git job in a main checkout to the agent, in a new thread there. */
  askAgentHere: (placement: Placement, text: string) => Promise<void>;
  /**
   * Checks a branch out in a main checkout; if git refuses (a clash with uncommitted work…), the agent takes over. A
   * refusal by the host (a thread is working there…) is only shown.
   */
  switchLocal: (
    placement: Placement,
    branch: string,
    repo?: string,
    create?: boolean,
  ) => Promise<void>;
}

const okResult = (
  message: string,
  worktreeId: string | null = null,
): WorktreeResult => ({
  message,
  blocked: null,
  warnings: [],
  conflicts: [],
  worktreeId,
});

/** The git actions a project's places offer, and the busy state and result notice they share. */
export function useGitActions(
  project: Project,
  /** The project's threads, for where to send the agent. */
  threads: ThreadSummary[],
  reloadLocal: () => Promise<void>,
  reloadCloud: () => Promise<void>,
): GitActions {
  const [activity, setActivity] = useState<Activity | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const reload = (target?: Placement) =>
    target === 'local'
      ? reloadLocal()
      : target === 'cloud'
        ? reloadCloud()
        : Promise.all([reloadLocal(), reloadCloud()]);

  const run: Run = async (
    fn,
    {
      activity: doing,
      worktreeId = null,
      inLocal = false,
      again,
      placement = 'local',
    },
  ) => {
    setActivity(doing);

    try {
      setNotice({result: await fn(), worktreeId, inLocal, again, placement});
    } catch (err) {
      setNotice({error: ipcErrorMessage(err)});
    } finally {
      await reload(placement);
      setActivity(null);
    }
  };

  // A queued git change ran: its result shows like any git action's, with the same ways through a block or conflicts.
  useEffect(
    () =>
      host.onGitJobFinished(({job, result, error}: GitJobOutcome) => {
        if (job.projectId !== project.id) return;
        const {worktreeId, placement} = job;
        const sync = (commit: boolean) =>
          worktreeId
            ? host.syncWorktree(project.id, worktreeId, {
                strategy: 'merge',
                commit,
              })
            : host.syncCurrent(
                project.id,
                {strategy: 'merge', commit},
                placement,
              );

        setNotice(
          error !== null || !result
            ? {error: error ?? 'The git change failed.'}
            : {
                result,
                worktreeId,
                inLocal: worktreeId === null || job.kind === 'merge',
                placement,
                ...(job.kind === 'update' && {
                  again: {verb: 'update', run: b => sync(b.commit)},
                }),
                ...(job.kind === 'merge' && {
                  again: {
                    verb: 'merge',
                    run: b =>
                      worktreeId
                        ? host.mergeWorktree(project.id, worktreeId, {
                            commit: b.commit,
                            switchMain: b.switchTo !== null,
                          })
                        : host.mergeCurrent(
                            project.id,
                            {commit: b.commit},
                            placement,
                          ),
                  },
                }),
              },
        );

        void reload();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload reads the latest status hooks
    [project.id],
  );

  const goTo = (worktreeId: string) =>
    returnToPlace(threads, {projectId: project.id, worktreeId});

  const askAgent = async (
    worktreeId: string | null,
    pl: Placement,
    paths: string[] = [],
    operation?: 'merge' | 'rebase',
  ) => {
    try {
      await openPlace(threads, {
        projectId: project.id,
        worktreeId,
        placement: pl,
      });

      const req = resolveConflictsRequest(paths, operation);
      await host.sendMessage({
        text: req.text,
        intent: req.intent,
        attachments: [],
      });

      setNotice(null);
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement: pl});
    }
  };

  const pullLocal = async (branch: string, pl: Placement) => {
    const main = pl === 'cloud' ? 'Cloud' : 'Local';
    setActivity({
      at: pl,
      text: `Pulling ${branch}…`,
      title: `Pulling ${branch} in ${main}`,
    });

    let problem: string | null = null;

    try {
      const result = await host.pullCurrent(project.id, pl);
      if (result.gitFailed) problem = result.warnings.join('\n\n');
      else setNotice({result, worktreeId: null, inLocal: true, placement: pl});
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement: pl});
    } finally {
      await reload();
      setActivity(null);
    }

    if (problem === null) return;
    setNotice(null);

    try {
      await host.newThread(project.id, undefined, pl);
      await host.sendMessage({
        text: [
          `Pulling \`${branch}\` in ${main} (\`git pull --rebase --autostash\`) failed:`,
          '```',
          problem,
          '```',
          'Work out why and get the branch up to date with its remote. If it needs a merge or rebase, or anything that could drop local or remote commits, explain the options and ask before doing it.',
        ].join('\n'),
        attachments: [],
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement: pl});
    }
  };

  const pullWorktree = async (
    worktreeId: string,
    branch: string,
    pl: Placement,
  ) => {
    setActivity({
      at: worktreeId,
      text: `Pulling ${branch}…`,
      title: `Pulling ${branch}`,
    });

    try {
      await host.pullChanges(
        {projectId: project.id, worktreeId, placement: pl},
        [],
      );

      setNotice({
        result: okResult(`Pulled ${branch}.`, worktreeId),
        worktreeId,
        placement: pl,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), worktreeId, placement: pl});
    } finally {
      await reload(pl);
      setActivity(null);
    }
  };

  const pushPlace = async (
    worktreeId: string | null,
    branch: string,
    pl: Placement,
  ) => {
    setActivity({
      at: worktreeId ?? pl,
      text: `Pushing ${branch}…`,
      title: `Pushing ${branch}`,
    });

    try {
      await host.pushChanges(
        {projectId: project.id, worktreeId, placement: pl},
        [],
      );

      setNotice({
        result: okResult(`Pushed ${branch}.`, worktreeId),
        worktreeId,
        placement: pl,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), worktreeId, placement: pl});
    } finally {
      await reload(pl);
      setActivity(null);
    }
  };

  const fetchAll = async (at: string, pl: Placement) => {
    setActivity({
      at,
      text: 'Fetching remotes…',
      title: 'Fetching all remotes',
    });

    try {
      const ok = await host.fetchBranches(project.id, pl);
      setNotice({
        ...(ok
          ? {result: okResult('Fetched all remotes.')}
          : {error: FETCH_FAILED}),
        placement: pl,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement: pl});
    } finally {
      await reload(pl);
      setActivity(null);
    }
  };

  const askAgentHere = async (pl: Placement, text: string) => {
    setNotice(null);

    try {
      await host.newThread(project.id, undefined, pl);
      await host.sendMessage({text, attachments: []});
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement: pl});
    }
  };

  const switchLocal = async (
    pl: Placement,
    branch: string,
    repo?: string,
    create?: boolean,
  ) => {
    const main = pl === 'cloud' ? 'Cloud' : 'Local';
    setActivity({
      at: pl,
      text: `Switching to ${branch}…`,
      title: `Switching ${main}${repo ? `'s ${repo}` : ''} to ${branch}`,
    });

    let problem: string | null = null;

    try {
      const result = await host.checkoutLocal(
        project.id,
        branch,
        pl,
        repo,
        create,
      );

      setNotice({result, worktreeId: null, inLocal: false, placement: pl});
    } catch (err) {
      if (isGitFailure(err)) problem = ipcErrorMessage(err);
      else setNotice({error: ipcErrorMessage(err), placement: pl});
    } finally {
      await reload();
      setActivity(null);
    }

    if (problem === null) return;
    await askAgentHere(
      pl,
      [
        `Switching ${main} to \`${branch}\` (\`git checkout ${create ? '-b ' : ''}${branch}\`) failed:`,
        '```',
        problem,
        '```',
        `Work out why, then lay out the ways to get ${main} onto \`${branch}\` (e.g. stash the changes, commit them, or bring them along and resolve the clash) and ask which I want before doing anything that could lose work. Then do it.`,
      ].join('\n'),
    );
  };

  return {
    busy: activity !== null,
    activity,
    notice,
    setNotice,
    run,
    reload,
    goTo,
    askAgent,
    pullLocal,
    pullWorktree,
    pushPlace,
    fetchAll,
    askAgentHere,
    switchLocal,
  };
}
