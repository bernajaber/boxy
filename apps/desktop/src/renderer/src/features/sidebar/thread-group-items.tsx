import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {type ReactNode, useMemo} from 'react';

import {ChevronDownIcon, SpinnerIcon} from '@/components/icons';
import {useNewThreadDraftKeys} from '@/features/composer/kept-drafts';
import {parseNewThreadKey} from '@/lib/places';
import {cn} from '@/lib/utils';

import {DraftItem} from './draft-item';
import {ProjectThreadRow} from './project-thread-row';
import {type ThreadGroup, useThreadGroupExpanded} from './thread-groups';
import {NEED_DOT, sideNeed} from './thread-needs';

const SUB_GUIDE = 'ml-[15px] mt-0.5 mb-1 border-l border-hairline-soft pl-1';

function GroupNeedDot({threads}: {threads: ThreadSummary[]}): ReactNode {
  const need = sideNeed(threads);
  if (!need) return null;

  if (threads.some(t => t.status === 'waiting')) {
    return (
      <span
        className={cn('shrink-0', NEED_DOT.waiting)}
        title="A sub-thread needs approval"
      />
    );
  }

  if (threads.some(t => t.status === 'running')) {
    return <SpinnerIcon size={11} className="shrink-0 text-muted-ink" />;
  }

  return <span className={cn('shrink-0', need.dot)} title={need.label} />;
}

/** The place key a thread's drafts sit in: 'local', 'cloud' or its worktree's id. */
const placeOf = (t: ThreadSummary) => t.worktreeId ?? t.placement ?? 'local';

function ThreadGroupItem({
  project,
  group,
  activeThreadId,
  draftParentId,
  subDrafts,
  onOpenThread,
}: {
  project: Project;
  group: ThreadGroup;
  activeThreadId: string | null;
  /** The thread whose sub-thread draft is the page open now, if one is. */
  draftParentId: string | null;
  /** The threads with a sub-thread being drafted under them. */
  subDrafts: ReadonlySet<string>;
  onOpenThread?: () => void;
}): ReactNode {
  const {root, children} = group;
  const [expanded, toggle] = useThreadGroupExpanded(root.id);
  const members = [root, ...children];

  // Sub-threads being drafted under any thread of the group, listed with its sub-threads.
  const drafts = members.filter(
    t => subDrafts.has(t.id) || t.id === draftParentId,
  );

  const hasActiveChild =
    (activeThreadId !== null && children.some(c => c.id === activeThreadId)) ||
    (draftParentId !== null && members.some(t => t.id === draftParentId));

  const open = expanded || hasActiveChild;
  const count =
    children.length + drafts.filter(t => subDrafts.has(t.id)).length;

  if (count === 0 && !hasActiveChild) {
    return (
      <ProjectThreadRow
        project={project}
        thread={root}
        active={root.id === activeThreadId}
        onOpen={onOpenThread}
      />
    );
  }

  return (
    <ProjectThreadRow
      project={project}
      thread={root}
      active={root.id === activeThreadId}
      onOpen={onOpenThread}
      prefix={
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            toggle();
          }}
          aria-expanded={open}
          aria-label={open ? 'Collapse sub-threads' : 'Expand sub-threads'}
          // In a project's tree the count at the row's end is the fold, and titles keep one column.
          className="-ml-0.5 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:bg-hairline-soft hover:text-ink in-[.project-tree]:hidden"
        >
          <ChevronDownIcon
            size={10}
            className={cn(
              'transition-transform duration-150',
              !open && '-rotate-90',
            )}
          />
        </button>
      }
      trailing={
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-label={open ? 'Collapse sub-threads' : 'Expand sub-threads'}
          title={open ? 'Collapse sub-threads' : 'Expand sub-threads'}
          className="mr-0.5 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-xs) bg-floor-hover px-1.5 py-0.5 text-[10px] font-medium text-muted-ink hover:text-ink in-[.project-tree]:mr-1"
        >
          {!open && <GroupNeedDot threads={children} />}
          <span>{count}</span>
          <ChevronDownIcon
            size={10}
            aria-hidden
            className={cn(
              'hidden in-[.project-tree]:block',
              !open && '-rotate-90',
            )}
          />
        </button>
      }
    >
      {open && (
        <div data-sub-threads="" className={SUB_GUIDE}>
          <ul className="flex flex-col gap-px empty:hidden">
            {drafts.map(t => (
              <DraftItem
                key={`draft:${t.id}`}
                project={project}
                place={placeOf(t)}
                parentId={t.id}
                active={t.id === draftParentId}
                onOpen={onOpenThread}
              />
            ))}
            {children.map(child => (
              <ProjectThreadRow
                key={child.id}
                project={project}
                thread={child}
                active={child.id === activeThreadId}
                onOpen={onOpenThread}
              />
            ))}
          </ul>
        </div>
      )}
    </ProjectThreadRow>
  );
}

/**
 * Renders grouped thread rows (`<li>` items) for a single place: standalone threads and same-place
 * collapsible parent trees.
 */
export function ThreadGroupItems({
  project,
  groups,
  activeThreadId,
  draftParentId = null,
  onOpenThread,
}: {
  project: Project;
  groups: readonly ThreadGroup[];
  activeThreadId: string | null;
  /** The thread whose sub-thread draft is the page open now, if one is. */
  draftParentId?: string | null;
  onOpenThread?: () => void;
}): ReactNode {
  const draftKeys = useNewThreadDraftKeys();
  const subDrafts = useMemo(
    () =>
      new Set(
        draftKeys.flatMap(k => {
          const parsed = parseNewThreadKey(k);

          return parsed?.parentId && parsed.projectId === project.id
            ? [parsed.parentId]
            : [];
        }),
      ),
    [draftKeys, project.id],
  );

  return (
    <>
      {groups.map(group => (
        <ThreadGroupItem
          key={group.root.id}
          project={project}
          group={group}
          activeThreadId={activeThreadId}
          draftParentId={draftParentId}
          subDrafts={subDrafts}
          onOpenThread={onOpenThread}
        />
      ))}
    </>
  );
}
