import type {Project, WorkspaceGroup} from '@n8n-werk/protocol/host-api/types';
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';

import {assignWorktree, defaultGroup} from '@/features/workspace-groups/state';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {dismissNotice, showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {ProjectDrag, ProjectDropTarget, ThreadMoves} from './project-drag';

interface Drag {
  item: {id: string; name: string; thread?: boolean};
  from: string;
  x: number;
  y: number;
  pointer: number;
}

export function ProjectDropZone({
  project,
  threadGroups,
  onReveal,
  children,
}: {
  project: Project;
  /** The projects a thread outside a worktree can move between. */
  threadGroups: WorkspaceGroup[];
  onReveal: (id: string) => void;
  children: ReactNode;
}): ReactNode {
  const start = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const multiple = project.groups?.some(g => g.id !== 'default');

  const target = (e: ReactPointerEvent) => {
    const zone = root.current;
    const nav = zone?.closest('nav');
    if (!zone || !nav) return;
    const bounds = nav.getBoundingClientRect();
    if (
      e.clientX < bounds.left ||
      e.clientX >= bounds.right ||
      e.clientY < bounds.top ||
      e.clientY >= bounds.bottom
    )
      return;

    // Use the whole row band, including the sidebar gutters and gaps between children.
    for (const section of zone.querySelectorAll<HTMLElement>(
      ':scope > [data-project-group]',
    )) {
      const {top, bottom} = section.getBoundingClientRect();
      if (e.clientY >= top && e.clientY < bottom)
        return section.dataset.projectGroup;
    }
  };

  const begin = useCallback(
    (e: ReactPointerEvent, item: Drag['item'], from: string) => {
      if (e.button !== 0 || !e.isPrimary || e.pointerType === 'touch') return;
      start.current = {
        item,
        from,
        x: e.clientX,
        y: e.clientY,
        pointer: e.pointerId,
      };
    },
    [],
  );

  function reset() {
    start.current = null;
    setDrag(null);
    setOver(undefined);
  }

  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const initial = start.current;
    if (!initial || initial.pointer !== e.pointerId || !(e.buttons & 1)) return;

    if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
      if (Math.hypot(e.clientX - initial.x, e.clientY - initial.y) < 5) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus({preventScroll: true});
    }

    const nav = e.currentTarget.closest('nav');

    if (nav) {
      const bounds = nav.getBoundingClientRect();
      if (e.clientY < bounds.top + 28) nav.scrollTop -= 16;
      else if (e.clientY > bounds.bottom - 28) nav.scrollTop += 16;
    }

    setDrag({...initial, x: e.clientX, y: e.clientY});
    setOver(target(e));
  }

  const drop = useCallback(
    async (item: Drag['item'], from: string, id: string) => {
      const dest =
        id === 'default'
          ? defaultGroup
          : project.groups?.find(g => g.id === id);

      if (!dest || id === from) return;

      const assign = (groupId: string) =>
        item.thread
          ? host.moveThreadToGroup(project.id, groupId, item.id)
          : assignWorktree(project.id, groupId, item.id);

      try {
        await assign(id);
        onReveal(id);
        const notice = showNotice({
          id: 'project-move:' + item.id,
          tone: 'done',
          title: 'Moved to ' + dest.name,
          actions: [
            {
              label: 'Undo',
              onClick: () => {
                dismissNotice(notice);
                void assign(from)
                  .then(() => onReveal(from))
                  .catch(report);
              },
            },
          ],
        });
      } catch (error) {
        report(error);
      }
    },
    [project, onReveal],
  );

  const threadMoves = useMemo(
    () => (multiple ? {groups: threadGroups, move: drop} : null),
    [multiple, threadGroups, drop],
  );

  const destination =
    over === 'default'
      ? defaultGroup
      : project.groups?.find(g => g.id === over);

  return (
    <ProjectDrag.Provider value={multiple ? begin : null}>
      <ThreadMoves.Provider value={threadMoves}>
        <div
          role="group"
          ref={root}
          tabIndex={-1}
          // 4px into the list's padding each side, so a row's fill starts 4px from the sidebar's edges.
          className={cn(
            '-mx-1 outline-none',
            drag && 'cursor-grabbing select-none',
          )}
          onPointerMove={move}
          onPointerUp={e => {
            const initial = start.current;
            if (!initial || initial.pointer !== e.pointerId) return;

            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              const id = target(e);
              if (id) void drop(initial.item, initial.from, id);
            }

            reset();
          }}
          onLostPointerCapture={reset}
          onPointerCancel={reset}
          onPointerLeave={() => {
            if (!drag) start.current = null;
          }}
          onBlur={e => {
            // Pressing another row blurs the zone before its drag starts.
            if (drag && e.target === e.currentTarget) reset();
          }}
          onKeyDown={e => {
            if (e.key === 'Escape') reset();
          }}
        >
          <ProjectDropTarget.Provider
            value={drag && over !== drag.from ? over : undefined}
          >
            {children}
          </ProjectDropTarget.Provider>
          {drag &&
            createPortal(
              <div
                className="pointer-events-none fixed z-[100] rounded-md border border-hairline-soft bg-canvas px-2 py-1 type-small text-ink shadow-lg"
                style={{left: drag.x + 14, top: drag.y + 12}}
              >
                {destination && destination.id !== drag.from
                  ? 'Move to ' + destination.name
                  : drag.item.name}
              </div>,
              document.body,
            )}
        </div>
      </ThreadMoves.Provider>
    </ProjectDrag.Provider>
  );
}

function report(error: unknown) {
  showNotice({tone: 'error', title: ipcErrorMessage(error)});
}
