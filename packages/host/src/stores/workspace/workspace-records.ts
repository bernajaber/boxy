import type {DataBackend} from '../../data/backend';
import {type CommitHint, DataStore} from '../../data/data-store';
import {hostId} from '../../host-id';
import {WORKSPACE_VERSION} from './migrations';
import type {StoredProject, ThreadMeta, WorkspaceData} from './types';
import {
  SELECTION_ID,
  type SelectionRecord,
  WorkspaceFile,
} from './workspace-file';

/** Projects saved before Linear links existed have neither list, whichever backend kept them. */
function withLinearLinks(project: StoredProject): void {
  for (const group of project.groups ?? []) {
    group.issueIds ??= [];
    group.linearProjectIds ??= [];
  }
}

/** The workspace's collections: projects and threads follow the account, what's open stays on this host. */
export const WORKSPACE_COLLECTIONS = [
  {kind: 'projects', scope: 'account', ordered: true, upgrade: withLinearLinks},
  {kind: 'threads', scope: 'account'},
  {kind: 'selection', scope: 'host'},
] as const;

/**
 * Projects, thread metadata and what's open, as records in a DataStore. Every part of the workspace reads `data` and
 * changes it in place, then calls `save`, which saves only the records that changed.
 */
export class WorkspaceRecords {
  readonly store: DataStore;
  readonly data: WorkspaceData;

  /** Called after `refresh` or a retried save took in another copy's save, to check what's open still exists. */
  onReload: () => void = () => {};

  private constructor(
    readonly backend: DataBackend,
    /** This host, which owns the threads it makes. */
    readonly hostId: string,
    store: DataStore,
  ) {
    this.store = store;
    store.onRetryReload = () => this.onReload();
    this.data = this.view();
  }

  static async open(
    backend: DataBackend,
    /** This host, which owns the threads it makes. */
    hostId: string,
  ): Promise<WorkspaceRecords> {
    const store = await DataStore.open(backend, WORKSPACE_COLLECTIONS);

    return new WorkspaceRecords(backend, hostId, store);
  }

  /** The workspace kept in workspace.json in the data folder. */
  static async inFolder(dataDir: string): Promise<WorkspaceRecords> {
    return WorkspaceRecords.open(new WorkspaceFile(dataDir), hostId(dataDir));
  }

  /** Whether there was anything saved to start from. */
  get exists(): boolean {
    return this.backend instanceof WorkspaceFile
      ? this.backend.exists
      : this.store.records('projects').length > 0;
  }

  /**
   * Picks up what another running copy of the app saved to the same file, such as an older build. This copy keeps its
   * own open project and thread while they still exist.
   */
  refresh(): void {
    if (!(this.backend instanceof WorkspaceFile)) return;
    if (!this.backend.changedOnDisk()) return;
    void this.refreshAsync();
  }

  async refreshAsync(): Promise<void> {
    if (this.backend instanceof WorkspaceFile) {
      await this.store.flush();
      // Always re-read projects and threads from the file: an earlier write() may have merged disk changes into
      // backend.stored already (updating backend.version) without updating store's in-memory collections.
      this.backend.changedOnDisk();
      await this.store.reload('projects');
      await this.store.reload('threads');
      this.onReload();

      return;
    }

    const changes = await this.store.ensureFresh(['projects', 'threads']);
    if (changes.length > 0) this.onReload();
  }

  save(hint?: CommitHint): void {
    this.store.commit(hint);
  }

  batch<T>(
    fn: () => T,
    opts?: {after?: () => Promise<unknown> | undefined},
  ): T {
    return this.store.batch(fn, opts);
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  private get selection(): SelectionRecord {
    const rows = this.store.records<SelectionRecord>('selection');
    if (!rows[0])
      rows.push({
        id: SELECTION_ID,
        activeProjectId: null,
        activeThreadId: null,
      });

    return rows[0]!;
  }

  /** `data` reads and writes through to the store's records, so callers keep working on one object. */
  private view(): WorkspaceData {
    const store = this.store;
    const selection = () => this.selection;

    return {
      version: WORKSPACE_VERSION,
      get projects() {
        return store.records<StoredProject>('projects');
      },
      set projects(rows) {
        store.replace('projects', rows);
      },
      get threads() {
        return store.records<ThreadMeta>('threads');
      },
      set threads(rows) {
        store.replace('threads', rows);
      },
      get activeProjectId() {
        return selection().activeProjectId;
      },
      set activeProjectId(id) {
        selection().activeProjectId = id;
      },
      get activeThreadId() {
        return selection().activeThreadId;
      },
      set activeThreadId(id) {
        selection().activeThreadId = id;
      },
      get draftWorktreeId() {
        return selection().draftWorktreeId;
      },
      set draftWorktreeId(id) {
        if (id === undefined) delete selection().draftWorktreeId;
        else selection().draftWorktreeId = id;
      },
      get draftPlacement() {
        return selection().draftPlacement;
      },
      set draftPlacement(p) {
        if (p === undefined) delete selection().draftPlacement;
        else selection().draftPlacement = p;
      },
      get draftGroupId() {
        return selection().draftGroupId;
      },
      set draftGroupId(id) {
        if (id === undefined) delete selection().draftGroupId;
        else selection().draftGroupId = id;
      },
      get draftParentId() {
        return selection().draftParentId;
      },
      set draftParentId(id) {
        if (id === undefined) delete selection().draftParentId;
        else selection().draftParentId = id;
      },
      get overview() {
        return selection().overview;
      },
      set overview(on) {
        if (on === undefined) delete selection().overview;
        else selection().overview = on;
      },
      get board() {
        return selection().board;
      },
      set board(on) {
        if (on === undefined) delete selection().board;
        else selection().board = on;
      },
    };
  }
}
