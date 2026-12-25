import type {GitState, LineCount} from '@n8n-werk/protocol/host-api/types';

import {multiEditStrings} from '../transcript/edit-input';
import type {Item} from '../transcript/transcript-reducer';

interface Hunk {
  removed: string[];
  added: string[];
}

export interface FileChange {
  path: string;
  /** True when the thread wrote the whole file at some point (it may be new). */
  written: boolean;
  hunks: Hunk[];
  additions: number;
  deletions: number;
}

const lines = (s: string) => (s === '' ? [] : s.replace(/\n$/, '').split('\n'));

/** Whether `fileChanges` reads the item: the rest of the transcript can change without changing its result. */
export function touchesFiles(item: Item): boolean {
  if (item.kind !== 'tool') return false;
  if (item.fileEdits?.length) return true;

  return (
    item.status === 'ok' &&
    (item.tool === 'edit_file' ||
      item.tool === 'multi_edit' ||
      item.tool === 'write_file')
  );
}

/** Each call's hunks, worked out once: splitting a long write into lines on every change of the thread adds up. */
const hunksOfItem = new WeakMap<Item, Hunk[] | null>();

function hunksOf(item: Item, input: Record<string, unknown>): Hunk[] | null {
  const known = hunksOfItem.get(item);
  if (known !== undefined) return known;
  const hunks = splitHunks(item, input);
  hunksOfItem.set(item, hunks);

  return hunks;
}

/**
 * The same for each edit a call reported itself (a script's, a subagent's): its item is made anew with every later
 * event of the call, while the edits it lists stay the same objects.
 */
const hunkOfEdit = new WeakMap<object, Hunk>();

function splitHunks(item: Item, input: Record<string, unknown>): Hunk[] | null {
  if (item.kind !== 'tool') return null;

  if (item.tool === 'edit_file') {
    if (
      typeof input.old_string !== 'string' ||
      typeof input.new_string !== 'string'
    )
      return null;

    return [{removed: lines(input.old_string), added: lines(input.new_string)}];
  }

  if (item.tool === 'multi_edit') {
    const hunks = multiEditStrings(input).map(edit => ({
      removed: lines(edit.oldString),
      added: lines(edit.newString),
    }));

    return hunks.length ? hunks : null;
  }

  return typeof input.content === 'string'
    ? [{removed: [], added: lines(input.content)}]
    : null;
}

/** Every file the thread's successful file-editing calls (including inside `run_script`) touched, in first-touched order. */
export function fileChanges(items: Item[]): FileChange[] {
  const byPath = new Map<string, FileChange>();

  const getChange = (path: string): FileChange => {
    let change = byPath.get(path);

    if (!change) {
      change = {
        path,
        written: false,
        hunks: [],
        additions: 0,
        deletions: 0,
      };

      byPath.set(path, change);
    }

    return change;
  };

  for (const item of items) {
    if (item.kind !== 'tool' || !touchesFiles(item)) continue;

    if (item.fileEdits?.length) {
      for (const edit of item.fileEdits) {
        const change = getChange(edit.path);

        if (edit.kind === 'write') {
          change.written = true;
          change.hunks = [{removed: [], added: []}];
          change.additions = edit.lines;
          change.deletions = 0;
        } else {
          let hunk = hunkOfEdit.get(edit);

          if (!hunk) {
            hunk = {
              removed: lines(edit.oldString),
              added: lines(edit.newString),
            };

            hunkOfEdit.set(edit, hunk);
          }

          change.hunks.push(hunk);
          change.additions += hunk.added.length;
          change.deletions += hunk.removed.length;
        }
      }

      continue;
    }

    const input = item.input as Record<string, unknown> | null;
    if (!input || typeof input.path !== 'string') continue;
    const hunks = hunksOf(item, input);
    if (!hunks) continue;

    const change = getChange(input.path);

    // A full write replaces whatever came before it, so earlier hunks no longer describe the file.
    if (item.tool === 'write_file') {
      change.written = true;
      change.hunks = [];
      change.additions = 0;
      change.deletions = 0;
    }

    for (const hunk of hunks) {
      change.hunks.push(hunk);
      change.additions += hunk.added.length;
      change.deletions += hunk.removed.length;
    }
  }

  return [...byPath.values()];
}

/** True when any segment of a workspace-relative path starts with `.` (e.g. `.n8n-loop/foo` or `.env`). */
export function isDotfilePath(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some(part => part.startsWith('.') && part !== '.' && part !== '..');
}

/** What tells a listed file's diff changed, however the file was edited: git's answer for the thread's, then the others'. */
export function diffStamps(
  state: GitState | null,
  files: {path: string; stamp: string}[],
): Map<string, string> {
  return new Map([
    ...files.map(f => [f.path, f.stamp] as const),
    ...Object.entries(state?.stamps ?? {}),
  ]);
}

/** The thread's changes, then the checkout's other uncommitted files, each listed once, as "View all" shows them. */
export function withOtherFiles(
  changes: FileChange[],
  files: {path: string; lines: LineCount | null}[],
): FileChange[] {
  const all = [...changes];
  const listed = new Set(changes.map(c => c.path));

  for (const f of files) {
    if (listed.has(f.path)) continue;
    listed.add(f.path);
    all.push({
      path: f.path,
      written: false,
      hunks: [],
      additions: f.lines?.additions ?? 0,
      deletions: f.lines?.deletions ?? 0,
    });
  }

  return all;
}
