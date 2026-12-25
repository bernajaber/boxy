import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import type {Batch, DataBackend} from '../../data/backend';
import {
  waitForPath,
  writeFileAtomic,
  writeFileAtomicAsync,
} from '../durable-file';
import {fileVersion} from '../file-version';
import {
  mapWorktreePaths,
  resolveStoredDataPath,
  toPortable,
} from '../portable-paths';
import {
  migrateWorkspace,
  type StoredWorkspaceFile,
  threadFromDisk,
  threadToDisk,
  WORKSPACE_VERSION,
} from './migrations';
import type {Selection, StoredWorkspace, ThreadMeta} from './types';

/** The selection's one record. */
export const SELECTION_ID = 'selection';
export type SelectionRecord = Selection & {id: typeof SELECTION_ID};

/**
 * workspace.json as a backend: projects, thread metadata and what's open, in one file. It keeps the file's contents,
 * applies each write to them and rewrites the file, in the same format older copies of the app read.
 */
export class WorkspaceFile implements DataBackend {
  readonly path: string;
  private stored: StoredWorkspaceFile = {
    version: WORKSPACE_VERSION,
    workspaces: [],
    threads: [],
    activeWorkspaceId: null,
    activeThreadId: null,
  };

  /** The version of the file this copy last read or wrote. */
  private version = 0;

  constructor(
    /** The host's data folder. */
    readonly dataDir: string,
  ) {
    this.path = join(dataDir, 'workspace.json');
    if (this.exists) this.read();
  }

  get exists(): boolean {
    return existsSync(this.path);
  }

  /** Whether another running copy of the app saved since this one last read or wrote; reads it in when it did. */
  changedOnDisk(): boolean {
    if (fileVersion(this.path) === this.version) return false;

    return this.read();
  }

  async load(kind: string): Promise<unknown[]> {
    await waitForPath(this.path);
    this.changedOnDisk();
    const s = this.stored;
    if (kind === 'workspaces' || kind === 'projects')
      return structuredClone(s.workspaces);
    if (kind === 'threads') return s.threads.map(t => threadFromDisk({...t}));
    if (kind !== 'selection') throw new Error(`Not in workspace.json: ${kind}`);

    const selection: SelectionRecord = {
      id: SELECTION_ID,
      activeWorkspaceId: s.activeWorkspaceId,
      activeThreadId: s.activeThreadId,
      ...(s.draftWorktreeId !== undefined && {
        draftWorktreeId: s.draftWorktreeId,
      }),
      ...(s.draftPlacement !== undefined && {draftPlacement: s.draftPlacement}),
      ...(s.draftGroupId && {draftGroupId: s.draftGroupId}),
      ...(s.draftParentId !== undefined && {draftParentId: s.draftParentId}),
      ...(s.overview !== undefined && {overview: s.overview}),
      ...(s.board !== undefined && {board: s.board}),
    };

    return [selection];
  }

  async write(batch: Batch): Promise<void> {
    // Pick up changes another running copy wrote before applying our batch so we don't overwrite them.
    this.changedOnDisk();
    const before = this.stored;
    const s = {...before};
    this.stored = s;
    const workspaces = batch.workspaces ?? batch.projects;
    if (workspaces)
      s.workspaces = apply(s.workspaces, workspaces, p => p as StoredWorkspace);
    const threads = batch.threads;

    if (threads)
      s.threads = apply(s.threads, threads, t => threadToDisk(t as ThreadMeta));
    const selection = batch.selection?.put[0] as SelectionRecord | undefined;

    if (selection) {
      const {id: _, ...rest} = selection;
      delete s.draftWorktreeId;
      delete s.draftPlacement;
      delete s.draftParentId;
      delete s.draftGroupId;
      delete s.overview;
      delete s.board;
      Object.assign(s, rest);
    }

    try {
      await this.saveAsync();
    } catch (err) {
      // What isn't on disk mustn't be read back as if it were.
      if (this.stored === s) this.stored = before;
      throw err;
    }
  }

  async flush(): Promise<void> {
    await waitForPath(this.path);
  }

  /** Writes the file as it stands, e.g. once a migration ran. */
  save(): void {
    const portable = mapWorktreePaths(this.stored, p =>
      toPortable(p, this.dataDir),
    );

    // Not indented: it's rewritten whenever a turn starts or ends, and with hundreds of threads indenting doubles the
    // time and size. It still reads as JSON.
    writeFileAtomic(this.path, JSON.stringify(portable));
    this.version = fileVersion(this.path);
  }

  private async saveAsync(): Promise<void> {
    const portable = mapWorktreePaths(this.stored, p =>
      toPortable(p, this.dataDir),
    );

    await writeFileAtomicAsync(this.path, JSON.stringify(portable));
    this.version = fileVersion(this.path);
  }

  /** Reads the file, migrating what an older copy wrote; false when it can't be read. */
  private read(): boolean {
    this.version = fileVersion(this.path);
    let parsed: Partial<StoredWorkspaceFile> & {
      projects?: StoredWorkspace[];
      activeProjectId?: string | null;
    };

    try {
      parsed = mapWorktreePaths(
        JSON.parse(
          readFileSync(this.path, 'utf8'),
        ) as Partial<StoredWorkspaceFile> & {
          projects?: StoredWorkspace[];
          activeProjectId?: string | null;
        },
        p => resolveStoredDataPath(p, this.dataDir),
      );
    } catch {
      return false;
    }

    let stored: StoredWorkspaceFile & {
      projects?: StoredWorkspace[];
      activeProjectId?: string | null;
    } = {
      version: 1,
      workspaces: [],
      threads: [],
      activeWorkspaceId: null,
      activeThreadId: null,
      ...parsed,
    };

    const old = stored.version < WORKSPACE_VERSION;

    if (old) {
      stored = mapWorktreePaths(migrateWorkspace(stored), p =>
        resolveStoredDataPath(p, this.dataDir),
      );
    }

    this.stored = stored;
    if (old) this.save();

    return true;
  }
}

/** The rows after a write: deletions dropped, puts replaced or added, in the write's order when it gives one. */
function apply<T extends {id: string}>(
  rows: readonly T[],
  write: Batch[string],
  toDisk: (row: unknown) => T,
): T[] {
  const deleted = new Set(write.delete);
  const byId = new Map(
    rows.filter(r => !deleted.has(r.id)).map(r => [r.id, r]),
  );

  for (const row of write.put) byId.set((row as T).id, toDisk(row));
  if (!write.order) return [...byId.values()];

  const ordered: T[] = [];
  const seen = new Set<string>();

  for (const id of write.order) {
    const row = byId.get(id);

    if (row && !seen.has(id)) {
      ordered.push(row);
      seen.add(id);
    }
  }

  // Keep rows created concurrently by another writer that weren't in this writer's order or delete list.
  for (const [id, row] of byId) {
    if (!seen.has(id)) ordered.push(row);
  }

  return ordered;
}
