import type {
  BranchPr,
  LinearIssue,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {ArrowUpRightIcon, Link2OffIcon, ReplaceIcon} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {MoreIcon} from '@/components/icons';
import {Markdown} from '@/components/markdown';
import {PanelAction, PanelHeader} from '@/components/panel-header';
import {Badge} from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {PrStateIcon} from '@/features/sidebar/pr-mark';
import {cachedWorktreePrs} from '@/features/sidebar/use-worktree-status';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

import {IssueLinkDialog} from './issue-link-dialog';
import {StatusIcon} from './linear';
import {useProjectIssues} from './use-project-issues';

/**
 * The right panel's Issue tab: the open thread's linked Linear issue, read-only. Its menu changes or unlinks the link,
 * which is Loop's own; the issue in Linear stays as it is.
 */
export function IssuePanel({thread}: {thread: ThreadSummary}): ReactNode {
  const id = thread.issue?.id ?? null;
  const issues = useProjectIssues(
    thread.projectId,
    thread.placement,
    [thread],
    id !== null,
    // The project's read skips archived threads, so an archived one asks for its issue itself.
    thread.archivedAt ? id : null,
  );

  const [changing, setChanging] = useState(false);
  if (!id) return null;

  const issue = issues?.issues[id];
  // Read when shown, not watched: the sidebar keeps it fresh, and the panel draws again as the issue's data lands.
  const pr = thread.worktreeId
    ? cachedWorktreePrs(thread.projectId, thread.placement)[thread.worktreeId]
    : null;

  const unlink = () =>
    void host
      .setThreadIssue(thread.id, null)
      .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold text-ink">
              Issue
            </span>
            <span className="font-mono text-[11px] text-muted-soft">{id}</span>
          </span>
        }
        actions={
          <div className="flex items-center gap-0.5">
            {issue && (
              <a
                href={issue.url}
                target="_blank"
                rel="noreferrer"
                aria-label="Open in Linear"
                title="Open in Linear"
                className="flex size-6 items-center justify-center rounded-(--radius-control) text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
              >
                <ArrowUpRightIcon size={14} />
              </a>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <PanelAction
                    aria-label="Issue actions"
                    title="Issue actions"
                  />
                }
              >
                <MoreIcon size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                sideOffset={6}
                className="min-w-52"
              >
                <DropdownMenuItem onClick={() => setChanging(true)}>
                  <ReplaceIcon size={13} />
                  Change issue…
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={unlink}>
                  <Link2OffIcon size={13} />
                  Unlink
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3 pb-6">
        {issue ? (
          <IssueDetails issue={issue} pr={pr ?? null} />
        ) : (
          <p className="type-small text-muted-soft">
            {!issues
              ? 'Loading the issue…'
              : !issues.connected
                ? "Linear isn't connected, so the issue can't be read."
                : `${id} wasn't found in Linear.`}
          </p>
        )}
      </div>
      {changing && (
        <IssueLinkDialog
          threadId={thread.id}
          current={id}
          open
          onOpenChange={setChanging}
        />
      )}
    </div>
  );
}

function IssueDetails({
  issue,
  pr,
}: {
  issue: LinearIssue;
  pr: BranchPr | null;
}): ReactNode {
  const noPriority = !issue.priority || /^no priority$/i.test(issue.priority);

  return (
    <>
      <h2 className="type-body-strong text-ink">{issue.title}</h2>

      <div className="mt-3 grid grid-cols-[72px_1fr] gap-x-2 type-caption">
        <Field label="Status">
          <StatusIcon status={issue.status} size={13} />
          <span className="truncate">{issue.status.name}</span>
        </Field>
        <Field label="Assignee">
          {issue.assignee ? (
            <>
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-selected text-[8.5px] font-semibold text-ink">
                {initials(issue.assignee)}
              </span>
              <span className="truncate">{issue.assignee}</span>
            </>
          ) : (
            <span className="text-muted-ink">No assignee</span>
          )}
        </Field>
        {!noPriority && (
          <Field label="Priority">
            <span className="truncate">{issue.priority}</span>
          </Field>
        )}
        <Field label="Labels">
          {issue.labels.length ? (
            <span className="flex flex-wrap items-center gap-1">
              {issue.labels.map(l => (
                <Badge
                  key={l}
                  variant="outline"
                  className="h-5 rounded-(--radius-chip) border-hairline-soft px-2 text-[11px] font-normal text-muted-ink"
                >
                  {l}
                </Badge>
              ))}
            </span>
          ) : (
            <span className="text-muted-ink">None</span>
          )}
        </Field>
      </div>

      {pr && (
        <section className="mt-5">
          <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-soft">
            Pull request
          </h3>
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            title={`#${pr.number} · ${pr.title} · Open on GitHub`}
            className="-mx-2 flex h-7 items-center gap-2 rounded-(--radius-sm) px-2 text-[12px] hover:bg-floor-hover"
          >
            <PrStateIcon state={pr.state} />
            <span className="shrink-0 font-mono text-[11px] text-muted-soft">
              #{pr.number}
            </span>
            <span className="min-w-0 flex-1 truncate text-ink">{pr.title}</span>
          </a>
        </section>
      )}

      <section className="mt-5">
        <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-soft">
          Description
        </h3>
        {issue.description?.trim() ? (
          <div className="text-[12.5px] leading-[1.55] text-body [--text-h3-size:13px]">
            <Markdown text={issue.description} skipHtml />
          </div>
        ) : (
          <p className="type-small text-muted-soft">No description.</p>
        )}
      </section>
    </>
  );
}

/** One property line: a quiet label column and its value. */
function Field({label, children}: {label: string; children: ReactNode}) {
  return (
    <>
      <span className="flex h-6 items-center text-muted-soft">{label}</span>
      <span className="flex h-6 min-w-0 items-center gap-1.5 text-ink">
        {children}
      </span>
    </>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(w => w[0]!.toUpperCase())
    .join('');

/** Linear's "No priority" mark: three dashes. */
