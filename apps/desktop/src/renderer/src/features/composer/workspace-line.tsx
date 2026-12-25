import type {
  Placement,
  Project,
  WorktreeResult,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {
  ChevronDownIcon,
  CloudIcon,
  GitBranchIcon,
  GitForkIcon,
  LaptopIcon,
} from 'lucide-react';
import {type ReactNode, useCallback, useEffect, useState} from 'react';

import {CostTag} from '@/components/cost-tag';
import {TerminalIcon} from '@/components/icons';
import {PlaceMenu} from '@/components/place-menu';
import {Button} from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {SourceIcon, sourceDetail} from '@/features/projects';
import {
  BranchPicker,
  FETCH_FAILED,
  GitNotice,
  mainActions,
  type Notice,
  type PlaceAction,
  PlaceActionsPicker,
  worktreeActions,
} from '@/features/sidebar';
import {subscriptionCostNote} from '@/lib/cost';
import {host} from '@/lib/host';
import {ipcErrorMessage, isGitFailure} from '@/lib/ipc-error';
import {parseWslUncDisplay} from '@/lib/paths';
import {shortcutHint} from '@/lib/shortcuts';

import {pickFreshWorktree, useFreshWorktree} from './fresh-worktree';

/**
 * The quiet line under the composer: the folders the thread works in and the branch, on the left, and the thread's
 * cost and a button that opens a terminal there, on the right. Shown under a new thread's composer and the docked one alike.
 */
export function WorkspaceLine({
  project,
  worktreeId,
  placement = 'local',
  placements,
  inProject = false,
  onPlacement,
  onPlace,
  onNewWorktree,
  onGoToWorktree,
  onOpenTerminal,
  cost,
  planCost,
  onShowCost,
  indicator,
  sourceNames,
}: {
  project: Project;
  /** Names to show instead of a source's own, by source id: a bot's folder is named by its id on disk. */
  sourceNames?: ReadonlyMap<string, string>;
  /** The worktree the thread works in, or null for Local. */
  worktreeId: string | null;
  placement?: Placement;
  /** Where the thread could run instead; given only while it can still change, i.e. before it starts. */
  placements?: Placement[];
  /** The blank thread was started in a project with no worktree: it stays in the main checkout, so none is made for it. */
  inProject?: boolean;
  onPlacement?: (placement: Placement) => void;
  /** Switches where a new thread starts (a worktree id, or null for the main checkout); omitted once the thread has started. */
  onPlace?: (worktreeId: string | null) => void;
  /** Opens the new worktree dialog from the place or branch picker; absent when the project can't make one now. */
  onNewWorktree?: () => void;
  /** Goes to a worktree by id when picking a branch already held by one in the active-thread branch picker. */
  onGoToWorktree?: (worktreeId: string) => void;
  onOpenTerminal?: () => void;
  /** What the thread has cost so far in USD; hidden when absent. */
  cost?: number;
  /** Of `cost`, what plan calls would have cost at API rates; they aren't charged. */
  planCost?: number;
  /** Opens the cost breakdown, from the thread cost. */
  onShowCost?: () => void;
  /** Something short the app says of itself, drawn before the cost: the mode of Vim-style navigation. */
  indicator?: ReactNode;
}) {
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const cloud = placement === 'cloud';
  const freshPicked = useFreshWorktree(project.id, placement);

  const loadStatus = useCallback(() => {
    return host
      .getWorktreeStatus(project.id, placement)
      .then(s => setStatus(s))
      .catch(() => setStatus(null));
  }, [project.id, placement]);

  // The project's branch/worktree status can change outside the app (a terminal, another thread), so it's read again
  // when the window comes back into focus. Before Cloud has a machine, the host answers with the branch it will check out.
  useEffect(() => {
    let live = true;
    const load = () =>
      host
        .getWorktreeStatus(project.id, placement)
        .then(s => live && setStatus(s))
        .catch(() => live && setStatus(null));

    void load();
    window.addEventListener('focus', load);

    return () => {
      live = false;
      window.removeEventListener('focus', load);
    };
  }, [project.id, placement]);

  const currentBranch = status?.git ? status.branch : null;
  const localDirty = status?.git ? status.current.dirty : 0;
  const worktrees = project.worktrees.filter(w => w.placement === placement);
  const worktree = worktreeId
    ? project.worktrees.find(w => w.id === worktreeId)
    : undefined;

  const branch = worktree
    ? [...new Set(worktree.repos.map(r => r.branch))].join(', ')
    : worktreeId
      ? null
      : currentBranch;

  // The branch a worktree was made from, which it's measured and merged against.
  const base = worktree
    ? [
        ...new Set(
          worktree.repos.flatMap(r => (r.baseBranch ? [r.baseBranch] : [])),
        ),
      ].join(', ') || null
    : null;

  const isGit = Boolean(status?.git);
  const canSwitch = !!onPlacement && (placements?.length ?? 0) > 1;
  const canPickPlace =
    !!onPlace && (worktrees.length > 0 || isGit || !!onNewWorktree);

  const canPickBranch = !canPickPlace && !worktree && !!currentBranch;
  const localName = placement === 'cloud' ? 'Cloud' : 'Local';
  const mainLabel = currentBranch ?? localName;

  const askAgentHere = async (text: string) => {
    setNotice(null);

    try {
      await host.newThread(project.id, undefined, placement);
      await host.sendMessage({text, attachments: []});
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement});
    }
  };

  const switchBranch = async (target: string, create?: boolean) => {
    setBusy(true);
    let problem: string | null = null;

    try {
      const result = await host.checkoutLocal(
        project.id,
        target,
        placement,
        undefined,
        create,
      );

      setNotice({result, worktreeId: null, inLocal: false, placement});
    } catch (err) {
      if (isGitFailure(err)) problem = ipcErrorMessage(err);
      else setNotice({error: ipcErrorMessage(err), placement});
    } finally {
      await loadStatus();
      setBusy(false);
    }

    if (problem === null) return;
    await askAgentHere(
      [
        `Switching ${localName} to \`${target}\` (\`git checkout ${create ? '-b ' : ''}${target}\`) failed:`,
        '```',
        problem,
        '```',
        `Work out why, then lay out the ways to get ${localName} onto \`${target}\` (e.g. stash the changes, commit them, or bring them along and resolve the clash) and ask which I want before doing anything that could lose work. Then do it.`,
      ].join('\n'),
    );
  };

  const pullBranch = async (target: string) => {
    setBusy(true);
    let problem: string | null = null;

    try {
      const result = await host.pullCurrent(project.id, placement);
      if (result.gitFailed) problem = result.warnings.join('\n\n');
      else setNotice({result, worktreeId: null, inLocal: true, placement});
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement});
    } finally {
      await loadStatus();
      setBusy(false);
    }

    if (problem === null) return;
    await askAgentHere(
      [
        `Pulling \`${target}\` in ${localName} (\`git pull --rebase --autostash\`) failed:`,
        '```',
        problem,
        '```',
        'Work out why and get the branch up to date with its remote. If it needs a merge or rebase, or anything that could drop local or remote commits, explain the options and ask before doing it.',
      ].join('\n'),
    );
  };

  const runAction = async (
    fn: () => Promise<WorktreeResult>,
    options: {
      worktreeId?: string | null;
      inLocal?: boolean;
      again?: Notice['again'];
      placement?: Placement;
    },
  ) => {
    setBusy(true);

    try {
      const result = await fn();
      setNotice({
        result,
        worktreeId: options.worktreeId ?? null,
        inLocal: options.inLocal ?? false,
        again: options.again,
        placement: options.placement ?? placement,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err)});
    } finally {
      await loadStatus();
      setBusy(false);
    }
  };

  const pullWorktree = async (wtId: string, target: string) => {
    setBusy(true);

    try {
      await host.pullChanges(
        {projectId: project.id, worktreeId: wtId, placement},
        [],
      );

      setNotice({
        result: {
          message: `Pulled ${target}.`,
          blocked: null,
          warnings: [],
          conflicts: [],
          worktreeId: wtId,
        },
        worktreeId: wtId,
        placement,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), worktreeId: wtId, placement});
    } finally {
      await loadStatus();
      setBusy(false);
    }
  };

  const pushPlace = async (wtId: string | null, target: string) => {
    setBusy(true);

    try {
      await host.pushChanges(
        {projectId: project.id, worktreeId: wtId, placement},
        [],
      );

      setNotice({
        result: {
          message: `Pushed ${target}.`,
          blocked: null,
          warnings: [],
          conflicts: [],
          worktreeId: wtId,
        },
        worktreeId: wtId,
        placement,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), worktreeId: wtId, placement});
    } finally {
      await loadStatus();
      setBusy(false);
    }
  };

  const fetchAll = async () => {
    setBusy(true);

    try {
      const ok = await host.fetchBranches(project.id, placement);
      setNotice({
        ...(ok
          ? {
              result: {
                message: 'Fetched all remotes.',
                blocked: null,
                warnings: [],
                conflicts: [],
                worktreeId: null,
              },
            }
          : {error: FETCH_FAILED}),
        placement,
      });
    } catch (err) {
      setNotice({error: ipcErrorMessage(err), placement});
    } finally {
      await loadStatus();
      setBusy(false);
    }
  };

  const defaultBranch = status?.defaultBranch ?? null;
  const localBase =
    currentBranch && defaultBranch && currentBranch !== defaultBranch
      ? defaultBranch
      : null;

  // A blank thread can start in a new worktree of its own in any git workspace, even when the sidebar is collapsed.
  const freshOffered = !!onPlace && isGit && !inProject;
  const fresh = freshOffered
    ? {
        on: freshPicked.on,
        base: defaultBranch,
        first: freshPicked.byDefault,
        onPick: (on: boolean) => pickFreshWorktree(project.id, placement, on),
      }
    : undefined;

  const freshNow = !!fresh?.on && !worktreeId;

  const stuckWorktree = (w: Project['worktrees'][number]) =>
    !!defaultBranch &&
    currentBranch !== defaultBranch &&
    !w.problem &&
    w.repos.some(r => r.branch === defaultBranch);

  const branchActions: PlaceAction[] = currentBranch
    ? mainActions({
        project,
        placement,
        status: status?.current,
        branch: currentBranch,
        base: localBase,
        busy,
        run: (fn, opts) => runAction(fn, opts),
        mergeBlocked: worktrees.some(stuckWorktree),
        onPull: target => void pullBranch(target),
        onPush: target => void pushPlace(null, target),
        onFetch: () => void fetchAll(),
      })
    : [];

  const wtActions: PlaceAction[] =
    worktree && branch
      ? worktreeActions({
          project,
          worktree,
          branch,
          base,
          defaultBranch,
          busy,
          ws: status?.worktrees[worktree.id],
          run: (fn, opts) => runAction(fn, opts),
          blocked: stuckWorktree(worktree),
          placement,
          onPull: target => void pullWorktree(worktree.id, target),
          onPush: target => void pushPlace(worktree.id, target),
          onFetch: () => void fetchAll(),
        })
      : [];

  const branchContent = freshNow ? (
    <>
      <GitForkIcon size={11} className="shrink-0" />
      <span className="shrink-0">New worktree</span>
      {defaultBranch && (
        <span className="inline-flex min-w-0 shrink items-center gap-[5px] text-muted-soft">
          <span className="shrink-0">from</span>
          <GitBranchIcon size={11} className="shrink-0" />
          <span className="min-w-0 max-w-[96px] truncate">{defaultBranch}</span>
        </span>
      )}
    </>
  ) : (
    <>
      {/* A worktree's icon, as on its row in the sidebar. */}
      {worktree ? (
        <GitForkIcon size={11} className="shrink-0" />
      ) : (
        <GitBranchIcon size={11} className="shrink-0" />
      )}
      <span className="min-w-0 max-w-[180px] truncate">{branch}</span>
      {worktree
        ? base && (
            <span className="inline-flex min-w-0 shrink items-center gap-[5px] text-muted-soft">
              <span className="shrink-0">from</span>
              <GitBranchIcon size={11} className="shrink-0" />
              <span className="min-w-0 max-w-[96px] truncate">{base}</span>
            </span>
          )
        : null}
      {!cloud &&
        (() => {
          const wslDistro = project.sources
            .map(s =>
              s.kind === 'folder'
                ? parseWslUncDisplay(s.path)?.distro
                : undefined,
            )
            .find(Boolean);

          if (wslDistro) {
            return (
              <span className="shrink-0 text-muted-soft">
                (WSL · {wslDistro})
              </span>
            );
          }

          return !worktree ? (
            <span className="shrink-0 text-muted-soft">(Local)</span>
          ) : null;
        })()}
    </>
  );

  const branchTriggerClass =
    '-my-0.5 inline-flex min-w-0 max-w-full cursor-pointer items-center gap-[5px] rounded-md px-1 py-0.5 text-left outline-none hover:bg-floor-hover hover:text-ink data-popup-open:bg-selected data-popup-open:text-ink';

  const branchControl = branch ? (
    canPickPlace ? (
      <PlaceMenu
        project={project}
        worktreeId={worktreeId}
        placement={placement}
        mainLabel={mainLabel}
        onPlace={onPlace}
        onNewWorktree={onNewWorktree}
        fresh={fresh}
        align="start"
        side="top"
        triggerClassName={branchTriggerClass}
      >
        {branchContent}
        <ChevronDownIcon size={11} className="shrink-0" />
      </PlaceMenu>
    ) : canPickBranch ? (
      <BranchPicker
        projectId={project.id}
        placement={placement}
        current={currentBranch}
        dirty={localDirty}
        disabled={busy}
        side="top"
        triggerTitle={null}
        triggerClassName={branchTriggerClass}
        trigger={
          <>
            {branchContent}
            <ChevronDownIcon size={11} className="shrink-0" />
          </>
        }
        onSwitch={(target, create) => void switchBranch(target, create)}
        onWorktree={target =>
          void host
            .createWorktree(project.id, {
              existing: target,
              placement,
            })
            .catch(err => setNotice({error: ipcErrorMessage(err), placement}))
        }
        onGoTo={name => {
          const w = worktrees.find(x => x.name === name);
          if (!w) return;
          if (onGoToWorktree) onGoToWorktree(w.id);
          else
            void host
              .newThread(project.id, w.id, placement)
              .catch(err =>
                setNotice({error: ipcErrorMessage(err), placement}),
              );
        }}
        onAgent={text => void askAgentHere(text)}
        onNewWorktree={() => {
          if (onNewWorktree) onNewWorktree();
          else
            void host
              .createWorktree(project.id, {placement})
              .catch(err =>
                setNotice({error: ipcErrorMessage(err), placement}),
              );
        }}
        actions={branchActions}
      />
    ) : worktree && wtActions.length > 0 ? (
      <PlaceActionsPicker
        name={worktree.name}
        actions={wtActions}
        side="top"
        triggerTitle={null}
        triggerClassName={branchTriggerClass}
        trigger={
          <>
            {branchContent}
            <ChevronDownIcon size={11} className="shrink-0" />
          </>
        }
      />
    ) : (
      <span className="inline-flex min-w-0 max-w-full items-center gap-[5px]">
        {branchContent}
      </span>
    )
  ) : null;

  return (
    <div className="flex items-center gap-3 pr-1 pl-3 text-[12px] text-muted-soft max-md:gap-2 max-md:px-1">
      <p className="flex min-w-0 flex-1 flex-nowrap items-center gap-3 overflow-hidden max-md:gap-2.5 max-md:overflow-x-auto max-md:whitespace-nowrap max-md:[scrollbar-width:none]">
        {project.sources.map(a => (
          <span
            key={a.id}
            className="inline-flex shrink-0 items-center gap-[5px] whitespace-nowrap"
            title={a.problem ?? sourceDetail(a)}
          >
            <SourceIcon kind={a.kind} size={11} />
            {sourceNames?.get(a.id) ?? a.name}
          </span>
        ))}
        {branchControl && (
          <Tooltip>
            <TooltipTrigger
              render={<span className="inline-flex min-w-0 max-w-full" />}
            >
              {branchControl}
            </TooltipTrigger>
            <TooltipContent
              side="top"
              align="start"
              className="max-w-sm flex-col items-start gap-1.5 px-3 py-2 font-normal"
            >
              {freshNow ? (
                <span className="text-[11.5px] leading-4 text-muted-ink">
                  Starts in a new worktree
                  {defaultBranch ? ` from ${defaultBranch}` : ''}, its branch
                  named from your first message.
                </span>
              ) : (
                <>
                  <div className="flex w-full items-start gap-2.5">
                    <span className="w-11 shrink-0 text-[11px] leading-4 text-muted-soft">
                      Branch
                    </span>
                    <span className="inline-flex min-w-0 items-start gap-1.5 font-mono text-[11.5px] leading-4 break-all text-ink">
                      {worktree ? (
                        <GitForkIcon
                          size={11}
                          className="mt-0.5 shrink-0 text-muted-soft"
                        />
                      ) : (
                        <GitBranchIcon
                          size={11}
                          className="mt-0.5 shrink-0 text-muted-soft"
                        />
                      )}
                      <span>{branch}</span>
                    </span>
                  </div>
                  {base && (
                    <div className="flex w-full items-start gap-2.5">
                      <span className="w-11 shrink-0 text-[11px] leading-4 text-muted-soft">
                        Base
                      </span>
                      <span className="inline-flex min-w-0 items-start gap-1.5 font-mono text-[11.5px] leading-4 break-all text-muted-ink">
                        <GitBranchIcon
                          size={11}
                          className="mt-0.5 shrink-0 text-muted-soft"
                        />
                        <span>{base}</span>
                      </span>
                    </div>
                  )}
                  {!worktree && !cloud && (
                    <div className="flex w-full items-center gap-2.5">
                      <span className="w-11 shrink-0 text-[11px] leading-4 text-muted-soft">
                        Where
                      </span>
                      <span className="text-[11.5px] leading-4 text-muted-ink">
                        Local checkout
                      </span>
                    </div>
                  )}
                </>
              )}
            </TooltipContent>
          </Tooltip>
        )}
        {(cloud || canSwitch) && <PlacementSwitch placement={placement} />}
      </p>
      {indicator}
      {cost !== undefined &&
        (() => {
          const subNote = planCost
            ? subscriptionCostNote(cost, planCost)
            : null;

          return (
            <CostTag
              usd={cost}
              subscription={Boolean(subNote)}
              className="shrink-0 text-muted-soft"
              onClick={onShowCost}
            >
              {subNote
                ? `Thread cost so far. ${subNote}`
                : 'Thread cost so far'}
            </CostTag>
          );
        })()}
      {onOpenTerminal && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                // Pulled in vertically so the bigger button doesn't make the line taller.
                className="-my-1.5 shrink-0 rounded-full text-muted-soft hover:text-ink"
                aria-label="Open terminal"
                onClick={onOpenTerminal}
              >
                <TerminalIcon size={16} />
              </Button>
            }
          />
          <TooltipContent side="top" align="end" sideOffset={6}>
            <span>
              {branch
                ? `Open terminal on ${worktree ? `${worktree.name}, ` : ''}${branch}`
                : 'Open terminal'}
            </span>
            <TooltipShortcut>{shortcutHint('toggle-terminal')}</TooltipShortcut>
          </TooltipContent>
        </Tooltip>
      )}
      {notice && (
        <GitNotice
          notice={notice}
          onDismiss={gone => setNotice(n => (n === gone ? null : n))}
          onFix={
            notice.result?.blocked && notice.again
              ? () => {
                  const blocked = notice.result?.blocked;
                  const again = notice.again;
                  if (!blocked || !again) return;
                  void runAction(() => again.run(blocked), {
                    worktreeId: notice.worktreeId,
                    inLocal: notice.inLocal,
                    again,
                    placement: notice.placement,
                  });
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** Shows where the thread runs. Moving a thread to a cloud sandbox is coming soon, so a blank thread can't switch yet. */
function PlacementSwitch({placement}: {placement: Placement}) {
  const cloud = placement === 'cloud';
  const Icon = cloud ? CloudIcon : LaptopIcon;
  const label = cloud ? 'Cloud sandbox' : 'This computer';
  const content = (
    <>
      <Icon size={11} />
      {label}
    </>
  );

  if (cloud)
    return (
      <span
        className="inline-flex items-center gap-[5px]"
        title="Runs in its own cloud sandbox"
      >
        {content}
      </span>
    );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex cursor-not-allowed items-center gap-[5px] opacity-60" />
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipContent>Cloud sandboxes are coming soon</TooltipContent>
    </Tooltip>
  );
}
