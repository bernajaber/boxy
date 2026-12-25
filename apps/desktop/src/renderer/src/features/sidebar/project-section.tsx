import type {Project} from '@n8n-werk/protocol/host-api/types';
import {ArchiveIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {
  ComposeIcon,
  MoreIcon,
  SettingsIcon,
  TrashIcon,
} from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {ModMenuItems, useModUiContext} from '@/features/mods';
import {archiveThreads} from '@/lib/archive';
import {DELETE_WORKSPACE_NOTE} from '@/lib/delete-workspace';
import {host} from '@/lib/host';

import {SidebarAction} from './sidebar-parts';

/** The project row's menu: everything you can do with it, including opening the edit page. */
export function ProjectMenu({
  project,
  threadIds,
  onEdit,
  onNewThread,
  extra,
}: {
  project: Project;
  /** The project's threads that aren't archived yet; omitted for git projects, whose threads live under their places. */
  threadIds?: string[];
  onEdit: () => void;
  /** Starts a new thread in a plain project; git projects start threads from their branch or worktree rows. */
  onNewThread?: () => void;
  /** Items after New thread: a project without git has the ones its folder row had. */
  extra?: ReactNode;
}) {
  const modMenus = useModUiContext().snapshot.workspaceMenus;
  const [source] = project.sources;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarAction
            title="Workspace actions"
            aria-label={`Actions for ${project.name}`}
          />
        }
      >
        <MoreIcon size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="min-w-48">
        {onNewThread && (
          <DropdownMenuItem onClick={onNewThread}>
            <ComposeIcon size={13} />
            New thread
          </DropdownMenuItem>
        )}
        {extra}
        <DropdownMenuItem onClick={onEdit}>
          <SettingsIcon size={13} />
          Workspace settings
        </DropdownMenuItem>
        {threadIds && (
          <DropdownMenuItem
            disabled={threadIds.length === 0}
            onClick={() => {
              const n = threadIds.length;
              const what = n === 1 ? 'its thread' : `all ${n} threads`;

              if (
                confirm(
                  `Archive ${what} in "${project.name}"? Running threads are stopped.`,
                )
              ) {
                void archiveThreads(threadIds);
              }
            }}
          >
            <ArchiveIcon size={13} />
            Archive all threads
          </DropdownMenuItem>
        )}
        {modMenus.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <ModMenuItems
              items={modMenus}
              kind="workspace-menu"
              context={{
                projectId: project.id,
                workspacePath:
                  source?.kind === 'folder' ? source.path : undefined,
              }}
              Item={DropdownMenuItem}
            />
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => {
            if (
              confirm(
                `Delete "${project.name}" and all of its threads? ${DELETE_WORKSPACE_NOTE}`,
              )
            ) {
              void host.deleteProject(project.id);
            }
          }}
        >
          <TrashIcon size={13} />
          Delete workspace
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
