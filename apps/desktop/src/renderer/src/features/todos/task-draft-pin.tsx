import type {TodoItem, TodoSourceId} from '@n8n-werk/protocol/host-api/todos';
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleIcon,
  ExternalLinkIcon,
  PinIcon,
  XIcon,
} from 'lucide-react';
import {useState} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {cn} from '@/lib/utils';

const SOURCE_LABELS: Record<TodoSourceId, string> = {
  local: 'Boxy',
  linear: 'Linear',
  plain: 'Plain',
  notion: 'Notion',
  todoist: 'Todoist',
  github: 'GitHub',
  reminders: 'Reminders',
  gmail: 'Gmail',
};

function formatPlanLabel(plannedFor: string | null): string | null {
  if (!plannedFor) return null;
  if (plannedFor === 'today') return 'Today';
  if (plannedFor === 'tomorrow') return 'Tomorrow';

  return plannedFor;
}

function formatPriorityLabel(priority?: string | null): string | null {
  if (!priority) return null;
  const clean = priority.trim();
  if (!clean) return null;

  return `${clean.charAt(0).toUpperCase()}${clean.slice(1)} priority`;
}

/**
 * A task pinned inside the composer of a new draft thread, above the text box.
 * Shows the task's source, ID, title, metadata, and collapsible notes/checklist.
 */
export function TaskDraftPin({
  task,
  onRemove,
}: {
  task: TodoItem;
  onRemove: () => void;
}) {
  const hasDetails = Boolean(task.notes?.trim() || task.checklist.length > 0);
  const [expanded, setExpanded] = useState(false);

  const doneCount = task.checklist.filter(c => c.done).length;
  const totalCount = task.checklist.length;
  const metaParts = [
    SOURCE_LABELS[task.source] ?? task.source,
    task.remoteStatus?.label ?? null,
    formatPriorityLabel(task.priority),
    formatPlanLabel(task.plannedFor),
    totalCount > 0 ? `${doneCount}/${totalCount} steps` : null,
  ].filter(Boolean) as string[];

  const showKeyBadge = Boolean(task.key && task.key !== task.id);

  return (
    <div className="mb-1.5 flex flex-col gap-1.5 border-b border-hairline pb-2.5">
      {/* Leave room on the right for the composer's absolute focus-editor button. */}
      <div className="-mt-1 flex h-6 items-center gap-1.5 pr-7">
        <span className="inline-flex shrink-0 items-center gap-1 type-caption font-medium text-muted-ink">
          <PinIcon size={11} className="shrink-0 text-muted-soft" />
          <span>Pinned task</span>
        </span>
        {showKeyBadge && (
          <span className="shrink-0 rounded-[4px] border border-hairline-soft bg-surface-soft px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-medium text-ink">
            {task.key}
          </span>
        )}
        <span
          className="inline-flex min-w-0 max-w-[180px] items-center rounded-[4px] border border-hairline-soft bg-surface-soft/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-soft"
          title={`Task ID: ${task.id}`}
        >
          <span className="truncate">{task.id}</span>
        </span>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(v => !v)}
              className="inline-flex h-5 items-center gap-0.5 rounded-[5px] px-1.5 text-[11px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
            >
              <ChevronRightIcon
                size={11}
                className={cn(
                  'shrink-0 transition-transform duration-150',
                  expanded && 'rotate-90',
                )}
              />
              <span>{expanded ? 'Less' : 'Details'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onRemove}
            aria-label="Remove pinned task"
            title="Remove pinned task"
            className="inline-flex size-5 items-center justify-center rounded-[5px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <XIcon size={12} />
          </button>
        </div>
      </div>

      <div className="flex max-h-[180px] flex-col gap-1.5 overflow-y-auto rounded-[10px] border border-hairline-soft bg-surface-card/45 px-3 py-2">
        <div className="flex items-start gap-2">
          <SourceIcon
            source={task.source}
            size={13}
            className="mt-[2px] shrink-0"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[12.5px] leading-snug font-medium text-ink">
              {task.title}
            </p>
            {metaParts.length > 0 && (
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-soft">
                {metaParts.map((part, i) => (
                  <span key={part} className="inline-flex items-center gap-1.5">
                    {i > 0 && <span aria-hidden="true">·</span>}
                    <span>{part}</span>
                  </span>
                ))}
              </p>
            )}
          </div>
          {task.url && (
            <a
              href={task.url}
              target="_blank"
              rel="noreferrer"
              title="Open in source"
              className="mt-0.5 shrink-0 text-muted-soft transition-colors hover:text-ink"
            >
              <ExternalLinkIcon size={12} />
            </a>
          )}
        </div>

        {task.notes?.trim() && (
          <p
            className={cn(
              'text-[11.5px] leading-relaxed text-muted-ink',
              expanded ? 'whitespace-pre-wrap' : 'line-clamp-2',
            )}
          >
            {task.notes.trim()}
          </p>
        )}

        {expanded && task.checklist.length > 0 && (
          <ul className="mt-0.5 flex flex-col gap-1 border-t border-hairline-soft pt-1.5">
            {task.checklist.map(step => (
              <li
                key={step.id}
                className="flex items-start gap-1.5 text-[11.5px] leading-snug"
              >
                {step.done ? (
                  <CheckCircle2Icon
                    size={12}
                    className="mt-0.5 shrink-0 text-muted-soft"
                  />
                ) : (
                  <CircleIcon
                    size={12}
                    className="mt-0.5 shrink-0 text-muted-soft"
                  />
                )}
                <span
                  className={cn(
                    'min-w-0 flex-1',
                    step.done ? 'text-muted-soft line-through' : 'text-ink',
                  )}
                >
                  {step.text}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
