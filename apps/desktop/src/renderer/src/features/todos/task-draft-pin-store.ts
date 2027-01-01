import type {TodoItem, TodoSourceId} from '@n8n-werk/protocol/host-api/todos';
import {useSyncExternalStore} from 'react';

import {onResetDraft} from '@/features/composer/kept-drafts';

const pinnedByDraft = new Map<string, TodoItem>();
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

onResetDraft(key => {
  if (pinnedByDraft.delete(key)) emit();
});

export function setPinnedTask(draftKey: string, task: TodoItem): void {
  pinnedByDraft.set(draftKey, task);
  emit();
}

export function clearPinnedTask(draftKey: string): void {
  if (pinnedByDraft.delete(draftKey)) emit();
}

export function usePinnedTask(draftKey: string): TodoItem | null {
  return useSyncExternalStore(
    cb => {
      listeners.add(cb);

      return () => {
        listeners.delete(cb);
      };
    },
    () => pinnedByDraft.get(draftKey) ?? null,
    () => null,
  );
}

/** Builds the first message for a draft thread that has a pinned task. */
export function formatPinnedTaskMessage(
  task: TodoItem,
  userText: string,
): string {
  const parts: string[] = [
    `Work on this task: ${task.key ? `[${task.key}] ` : ''}${task.title}`,
    `Task ID: ${task.id}`,
  ];

  if (task.url) parts.push(`Source link: ${task.url}`);
  if (task.notes?.trim()) parts.push(`\nDetails:\n${task.notes.trim()}`);

  if (task.checklist.length > 0) {
    parts.push(
      `\nChecklist:\n${task.checklist
        .map(c => `- [${c.done ? 'x' : ' '}] ${c.text}`)
        .join('\n')}`,
    );
  }

  const extra = userText.trim();

  if (extra) {
    parts.push(`\nInstructions:\n${extra}`);
  }

  return parts.join('\n');
}

export interface ParsedPinnedTaskMessage {
  taskId: string;
  source: TodoSourceId;
  key?: string;
  title: string;
  url?: string;
  details?: string;
  checklist: {done: boolean; text: string}[];
  instructions: string;
  /** The formatted task prefix (everything before Instructions), used to preserve the pin on edit/rewind. */
  taskPrefix: string;
}

const KNOWN_SOURCES = new Set<TodoSourceId>([
  'local',
  'linear',
  'plain',
  'notion',
  'todoist',
  'github',
  'reminders',
  'gmail',
]);

function sourceFromTaskId(taskId: string): TodoSourceId {
  const prefix = taskId.split(':')[0] as TodoSourceId;

  return KNOWN_SOURCES.has(prefix) ? prefix : 'local';
}

/**
 * Parses a user message produced by `formatPinnedTaskMessage` back into its
 * pinned task metadata and optional user instructions.
 */
export function parsePinnedTaskMessage(
  text: string,
): ParsedPinnedTaskMessage | null {
  if (!text.startsWith('Work on this task: ')) return null;

  const lines = text.split('\n');
  const firstLine = lines[0] ?? '';
  const secondLine = lines[1] ?? '';

  if (!secondLine.startsWith('Task ID: ')) return null;

  const rawTitle = firstLine.slice('Work on this task: '.length).trim();
  const taskId = secondLine.slice('Task ID: '.length).trim();
  if (!rawTitle || !taskId) return null;

  let key: string | undefined;
  let title = rawTitle;
  const keyMatch = /^\[([^\]]+)\]\s+(.+)$/.exec(rawTitle);

  if (keyMatch) {
    key = keyMatch[1];
    title = keyMatch[2]!;
  }

  let idx = 2;
  let url: string | undefined;

  if (lines[idx]?.startsWith('Source link: ')) {
    url = lines[idx]!.slice('Source link: '.length).trim() || undefined;
    idx++;
  }

  // Prefix with '\n' so markers that start with '\n\n' match even right after the header lines.
  const rest = lines.length > idx ? `\n${lines.slice(idx).join('\n')}` : '';
  const instructionsMarker = '\n\nInstructions:\n';
  const instrPos = rest.indexOf(instructionsMarker);

  const bodyPart = instrPos >= 0 ? rest.slice(0, instrPos) : rest;
  const instructions =
    instrPos >= 0
      ? rest.slice(instrPos + instructionsMarker.length).trim()
      : '';

  const taskPrefix =
    instrPos >= 0 ? `${lines.slice(0, idx).join('\n')}${bodyPart}` : text;

  let details: string | undefined;
  const checklist: {done: boolean; text: string}[] = [];

  const checklistMarker = '\n\nChecklist:\n';
  const detailsMarker = '\n\nDetails:\n';
  const clPos = bodyPart.indexOf(checklistMarker);
  const detPos = bodyPart.indexOf(detailsMarker);

  if (detPos >= 0) {
    const detEnd = clPos > detPos ? clPos : bodyPart.length;
    details =
      bodyPart.slice(detPos + detailsMarker.length, detEnd).trim() || undefined;
  }

  if (clPos >= 0) {
    const clBody = bodyPart.slice(clPos + checklistMarker.length);

    for (const line of clBody.split('\n')) {
      const m = /^- \[([ xX])\] (.+)$/.exec(line);

      if (m) {
        checklist.push({done: m[1] !== ' ', text: m[2]!});
      }
    }
  }

  return {
    taskId,
    source: sourceFromTaskId(taskId),
    key,
    title,
    url,
    details,
    checklist,
    instructions,
    taskPrefix,
  };
}
