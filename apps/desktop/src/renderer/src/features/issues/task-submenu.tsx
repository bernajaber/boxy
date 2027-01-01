import type {ThreadTaskLink} from '@n8n-werk/protocol/host-api/types';
import {CircleCheckIcon, Link2OffIcon, LinkIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import {linkedTaskKey} from '@/features/issues/issue-link';

interface TaskSubmenuProps {
  onLink?: () => void;
  issueId?: string | null;
  onUnlinkIssue?: () => void;
  taskLinks?: ThreadTaskLink[];
  onUnlinkTask?: (link: ThreadTaskLink) => void;
}

/** Task-related actions (link and unlink) grouped under a single "Task" submenu. */
export function TaskSubmenu({
  onLink,
  issueId,
  onUnlinkIssue,
  taskLinks = [],
  onUnlinkTask,
}: TaskSubmenuProps): ReactNode {
  const canUnlinkIssue = Boolean(issueId && onUnlinkIssue);
  const unlinkableTasks = onUnlinkTask ? taskLinks : [];
  const unlinkCount = (canUnlinkIssue ? 1 : 0) + unlinkableTasks.length;

  if (!onLink && unlinkCount === 0) return null;

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <CircleCheckIcon size={13} />
        Task
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-44">
        {onLink && (
          <DropdownMenuItem onClick={onLink}>
            <LinkIcon size={13} />
            Link task…
          </DropdownMenuItem>
        )}
        {onLink && unlinkCount > 0 && <DropdownMenuSeparator />}
        {unlinkCount === 1 && issueId && onUnlinkIssue && (
          <DropdownMenuItem variant="destructive" onClick={onUnlinkIssue}>
            <Link2OffIcon size={13} />
            Unlink {issueId}
          </DropdownMenuItem>
        )}
        {unlinkCount === 1 &&
          !canUnlinkIssue &&
          unlinkableTasks[0] &&
          onUnlinkTask && (
            <DropdownMenuItem
              variant="destructive"
              onClick={() => onUnlinkTask(unlinkableTasks[0]!)}
            >
              <Link2OffIcon size={13} />
              <span className="max-w-44 truncate">
                Unlink {unlinkableTasks[0].key ?? unlinkableTasks[0].id}
              </span>
            </DropdownMenuItem>
          )}
        {unlinkCount > 1 && (
          <DropdownMenuGroup>
            <DropdownMenuLabel>Unlink</DropdownMenuLabel>
            {issueId && onUnlinkIssue && (
              <DropdownMenuItem variant="destructive" onClick={onUnlinkIssue}>
                <SourceIcon source="linear" size={12} className="shrink-0" />
                <span className="font-mono text-[11px]">{issueId}</span>
              </DropdownMenuItem>
            )}
            {onUnlinkTask &&
              unlinkableTasks.map(link => {
                const key = link.key ?? link.id;

                return (
                  <DropdownMenuItem
                    key={linkedTaskKey(link.source, link.id)}
                    variant="destructive"
                    onClick={() => onUnlinkTask(link)}
                  >
                    <SourceIcon
                      source={link.source}
                      size={12}
                      className="shrink-0"
                    />
                    <span className="max-w-40 truncate font-mono text-[11px]">
                      {key}
                    </span>
                  </DropdownMenuItem>
                );
              })}
          </DropdownMenuGroup>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
