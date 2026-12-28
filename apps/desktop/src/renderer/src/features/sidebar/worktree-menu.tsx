import type {
  BranchPr,
  BranchStatus,
  Placement,
  Workspace,
  ThreadSummary,
  ThreadTaskLink,
  Worktree,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {
  CloudIcon,
  CopyIcon,
  EyeOffIcon,
  FolderOpenIcon,
  FolderInputIcon,
  GitCompareIcon,
  GitMergeIcon,
  GlobeIcon,
  KeyRoundIcon,
  LaptopIcon,
  Link2OffIcon,
  LinkIcon,
} from 'lucide-react';
import {Fragment, type ReactNode} from 'react';

import {ComposeIcon, PencilIcon, PlusIcon, TrashIcon} from '@/components/icons';
import {SourceIcon} from '@/components/source-icons';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '@/components/ui/dropdown-menu';
import {menuMetaClass} from '@/components/ui/menu-styles';
import {defaultGroup, assignWorktree} from '@/features/workspace-groups/state';
import {host, local as localApi} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';

import type {PlaceAction} from './place-actions';
import {hasConflicts} from './place-format';
import type {Run} from './use-git-actions';

/**
 * A place's git actions as menu items. In a project's tree the row's icon, which opens them, gives way to the fold
 * chevron under the pointer, so the menu offers them too.
 */
function actionItems(actions: PlaceAction[] | undefined): ReactNode {
  if (!actions?.length) return null;

  return actions.map(a => (
    <DropdownMenuItem
      key={a.key}
      disabled={!!a.blocked}
      title={a.blocked}
      onClick={a.act}
    >
      <a.icon size={13} />
      {a.label}
      {a.hint && <span className={menuMetaClass}>{a.hint}</span>}
    </DropdownMenuItem>
  ));
}

/**
 * A worktree's menu: new thread, rename, its folder, resolving conflicts, removing it. Its git actions (merge from,
 * rebase, merge into) are in its row's actions picker, and here when `actions` is given.
 */
export function worktreeMenu({
  project,
  worktree,
  projectsOn,
  branch,
  busy,
  ws,
  run,
  own,
  merged,
  mergedPr,
  onSwap,
  placement,
  onRename,
  onHide,
  onRemove,
  openConflicts,
  issueId,
  taskLinks = [],
  onLinkIssue,
  onUnlinkIssue,
  onUnlinkTask,
  actions,
}: {
  actions?: PlaceAction[];
  project: Workspace;
  worktree: Worktree;
  projectsOn?: boolean;
  /** Its branches, as shown. */
  branch: string;
  busy: boolean;
  ws: BranchStatus | undefined;
  run: Run;
  own: ThreadSummary[];
  /** Its work is all in its base, so removing it is the likely next step and comes first. */
  merged: boolean;
  mergedPr?: BranchPr;
  onSwap?: () => void;
  /** The machine it's on. */
  placement: Placement;
  onRename: () => void;
  /** Hides the worktree from the sidebar without deleting its folder or threads. */
  onHide?: () => void;
  /**
   * Removes it behind the scenes, its row saying so. Never held back by other git work: the host removes it once that's
   * done.
   */
  onRemove: (force: boolean) => void;
  openConflicts?: () => void;
  issueId?: string | null;
  taskLinks?: ThreadTaskLink[];
  onLinkIssue?: () => void;
  onUnlinkIssue?: () => void;
  onUnlinkTask?: (link: ThreadTaskLink) => void;
}): ReactNode {
  const isLocal = Boolean(localApi());
  const usable = !busy && !worktree.problem;
  const current =
    project.groups?.find(g => g.worktreeIds.includes(worktree.id))?.id ??
    'default';

  const destinations = projectsOn
    ? [
        defaultGroup,
        ...(project.groups ?? []).filter(g => g.id !== 'default'),
      ].filter(g => g.id !== current)
    : [];

  // Bringing a Cloud worktree's work here: no push to origin, Cloud is left as it is.
  const move = placement === 'cloud' && isLocal && (
    <DropdownMenuItem
      disabled={!usable}
      onClick={() =>
        void run(() => host.openCloudWorktreeLocally(project.id, worktree.id), {
          activity: {
            at: worktree.id,
            text: 'Bringing commits here…',
            title: `Bringing ${worktree.name}'s commits to this computer`,
          },
        })
      }
    >
      <LaptopIcon size={13} />
      Bring commits to this computer
    </DropdownMenuItem>
  );

  const remove = (
    <DropdownMenuItem
      variant="destructive"
      onClick={() => {
        const dirty = ws?.dirty ?? 0;
        const threads =
          own.length === 1
            ? 'Its thread is archived'
            : `Its ${own.length} threads are archived`;

        // One added from disk only leaves the sidebar: its folder, branch and changes stay.
        if (worktree.adopted) {
          if (
            confirm(
              `Remove ${worktree.name} from Boxy?\n${own.length ? `${threads}. ` : ''}Its folder and the ${branch} branch stay on disk.`,
            )
          )
            onRemove(false);

          return;
        }

        if (
          !confirm(
            `Remove the ${worktree.name} worktree${placement === 'cloud' ? ' from Cloud' : ''}?\n${own.length ? `${threads}. ` : ''}The ${branch} branch is deleted too, unless it has unmerged work.`,
          )
        )
          return;
        const force = dirty > 0;
        if (
          force &&
          !confirm(
            `It has ${dirty} uncommitted ${dirty === 1 ? 'change' : 'changes'} that will be lost. Remove it anyway?`,
          )
        )
          return;
        onRemove(force);
      }}
    >
      <TrashIcon size={13} />
      {worktree.adopted ? 'Remove from Boxy…' : 'Remove worktree…'}
    </DropdownMenuItem>
  );

  return sections(
    <>
      <DropdownMenuItem
        onClick={() =>
          void host.newThread(project.id, worktree.id).catch(() => {})
        }
        disabled={!!worktree.problem}
      >
        <ComposeIcon size={13} />
        New thread
      </DropdownMenuItem>
      {onSwap && (
        <DropdownMenuItem disabled={!usable} onClick={onSwap}>
          <GitCompareIcon size={13} />
          Swap with {placement === 'cloud' ? 'Cloud' : 'Local'}…
        </DropdownMenuItem>
      )}
      {mergedPr && (
        <DropdownMenuItem
          render={<a href={mergedPr.url} target="_blank" rel="noreferrer" />}
        >
          <GitMergeIcon size={13} />
          Open merged PR #{mergedPr.number}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={onRename}>
        <PencilIcon size={13} />
        Rename
      </DropdownMenuItem>
      {destinations.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <FolderInputIcon size={13} />
            Move to project
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-72">
            {destinations.map(g => (
              <DropdownMenuItem
                key={g.id}
                onClick={() =>
                  void assignWorktree(project.id, g.id, worktree.id)
                    .then(() =>
                      showNotice({
                        tone: 'done',
                        title: 'Moved ' + worktree.name + ' to ' + g.name,
                      }),
                    )
                    .catch((err: unknown) =>
                      showNotice({tone: 'error', title: ipcErrorMessage(err)}),
                    )
                }
              >
                <span className="truncate">{g.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {branch && (
        <DropdownMenuItem
          onClick={() => void navigator.clipboard.writeText(branch)}
        >
          <CopyIcon size={13} />
          Copy branch name
        </DropdownMenuItem>
      )}
      {onLinkIssue && (
        <DropdownMenuItem onClick={onLinkIssue}>
          <LinkIcon size={13} />
          Link task…
        </DropdownMenuItem>
      )}
      {(() => {
        const total = (issueId ? 1 : 0) + taskLinks.length;

        if (total === 1 && issueId && onUnlinkIssue) {
          return (
            <DropdownMenuItem variant="destructive" onClick={onUnlinkIssue}>
              <Link2OffIcon size={13} />
              Unlink {issueId}
            </DropdownMenuItem>
          );
        }

        if (total === 1 && !issueId && taskLinks[0] && onUnlinkTask) {
          const only = taskLinks[0];

          return (
            <DropdownMenuItem
              variant="destructive"
              onClick={() => onUnlinkTask(only)}
            >
              <Link2OffIcon size={13} />
              <span className="max-w-44 truncate">
                Unlink {only.key ?? only.id}
              </span>
            </DropdownMenuItem>
          );
        }

        if (total > 1 && (onUnlinkIssue || onUnlinkTask)) {
          return (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Link2OffIcon size={13} />
                Unlink task
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-44">
                {issueId && onUnlinkIssue && (
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={onUnlinkIssue}
                  >
                    <SourceIcon
                      source="linear"
                      size={12}
                      className="shrink-0"
                    />
                    <span className="font-mono text-[11px]">{issueId}</span>
                  </DropdownMenuItem>
                )}
                {onUnlinkTask &&
                  taskLinks.map(link => (
                    <DropdownMenuItem
                      key={`${link.source}:${link.id}`}
                      variant="destructive"
                      onClick={() => onUnlinkTask(link)}
                    >
                      <SourceIcon
                        source={link.source}
                        size={12}
                        className="shrink-0"
                      />
                      <span className="max-w-40 truncate font-mono text-[11px]">
                        {link.key ?? link.id}
                      </span>
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        }

        return null;
      })()}
    </>,
    actionItems(actions),
    placement === 'local' && reveal(project.id, worktree.id),
    move,
    merged && (
      <>
        {onHide && (
          <DropdownMenuItem onClick={onHide}>
            <EyeOffIcon size={13} />
            Hide worktree
          </DropdownMenuItem>
        )}
        {remove}
      </>
    ),
    // Its git actions, when listed above, already offer it.
    !actions?.some(a => a.key === 'resolve') &&
      openConflicts &&
      ws &&
      hasConflicts(ws) && (
        <DropdownMenuItem onClick={openConflicts}>
          <GitMergeIcon size={13} />
          Resolve conflicts…
        </DropdownMenuItem>
      ),
    !merged && (
      <>
        {onHide && (
          <DropdownMenuItem onClick={onHide}>
            <EyeOffIcon size={13} />
            Hide worktree
          </DropdownMenuItem>
        )}
        {remove}
      </>
    ),
  );
}

/** A menu's groups, with one separator between each two that have something in them. */
function sections(...groups: ReactNode[]): ReactNode {
  return groups
    .filter(g => g !== null && g !== undefined && g !== false && g !== '')
    .map((g, i) => (
      <Fragment key={i}>
        {i > 0 && <DropdownMenuSeparator />}
        {g}
      </Fragment>
    ));
}

/**
 * A main checkout's menu (Local's, or Cloud's): new thread or worktree, its folder or Cloud's own items, then resolving
 * conflicts. Its git actions (pull, merge from, rebase, merge into) are in its branch picker.
 */
export function mainMenu({
  project,
  placement,
  status,
  folder,
  cloudItems,
  openConflicts,
  onNewThread,
  onNewWorktree,
  actions,
}: {
  actions?: PlaceAction[];
  project: Workspace;
  placement: Placement;
  status: WorktreeStatus | null;
  /** Local's folder, for its folder items. */
  folder: string | null;
  /** Cloud's own items, in place of Local's folder items. */
  cloudItems: ReactNode;
  openConflicts?: () => void;
  onNewThread: () => void;
  onNewWorktree?: () => void;
}): ReactNode {
  const pl = placement;

  return (
    <>
      {sections(
        <>
          <DropdownMenuItem onClick={onNewThread}>
            <ComposeIcon size={13} />
            New thread
          </DropdownMenuItem>
          {onNewWorktree && (
            <DropdownMenuItem onClick={onNewWorktree}>
              <PlusIcon size={13} />
              New worktree…
            </DropdownMenuItem>
          )}
          {status?.branch && (
            <DropdownMenuItem
              onClick={() =>
                void navigator.clipboard.writeText(status.branch ?? '')
              }
            >
              <CopyIcon size={13} />
              Copy branch name
            </DropdownMenuItem>
          )}
        </>,
        actionItems(actions),
        pl === 'local' && folder !== null && reveal(project.id, null),
      )}
      {pl === 'cloud' && cloudItems}
      {!actions?.some(a => a.key === 'resolve') &&
        openConflicts &&
        status &&
        hasConflicts(status.current) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={openConflicts}>
              <GitMergeIcon size={13} />
              Resolve conflicts…
            </DropdownMenuItem>
          </>
        )}
    </>
  );
}

/** Cloud's own menu items, where Local has Reveal in Finder. */
export function cloudMenuItems({
  project,
  busy,
  onOpenPreview,
  onEditSecrets,
  onOpenCloudSettings,
  onError,
}: {
  project: Workspace;
  busy: boolean;
  onOpenPreview: () => void;
  onEditSecrets: () => void;
  onOpenCloudSettings?: () => void;
  onError: (message: string) => void;
}): ReactNode {
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        // A server the agent started on the machine, reached through the provider's forwarded URL.
        onClick={onOpenPreview}
      >
        <GlobeIcon size={13} />
        Open preview…
      </DropdownMenuItem>
      {Boolean(localApi()) && (
        <DropdownMenuItem onClick={onEditSecrets}>
          <KeyRoundIcon size={13} />
          Secret files…
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        disabled={!onOpenCloudSettings}
        onClick={() => onOpenCloudSettings?.()}
      >
        <CloudIcon size={13} />
        Cloud settings
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        disabled={busy}
        onClick={() => {
          if (
            !window.confirm(
              `Reset ${project.name}'s Cloud?\nIts machine, Cloud's checkout and every cloud worktree are deleted, with any work not pushed or brought to this computer. Threads stay, and the next Cloud thread sets it up again.`,
            )
          )
            return;
          void host
            .resetCloud(project.id)
            .catch(err => onError(ipcErrorMessage(err)));
        }}
      >
        <TrashIcon size={13} />
        Reset cloud
      </DropdownMenuItem>
    </>
  );
}

/** A place's folder, shown in the file manager; nothing where the app can't reach the computer's files. */
function reveal(workspaceId: string, worktreeId: string | null): ReactNode {
  const local = localApi();
  if (!local) return null;
  const files = host.platform === 'darwin' ? 'Finder' : 'file manager';

  return (
    <DropdownMenuItem
      onClick={() =>
        void local
          .openPlace({workspaceId, worktreeId}, 'reveal')
          .catch(err => alert(ipcErrorMessage(err)))
      }
    >
      <FolderOpenIcon size={13} />
      Reveal in {files}
    </DropdownMenuItem>
  );
}
