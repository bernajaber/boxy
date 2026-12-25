import {randomUUID} from 'node:crypto';

import type {Batch, CollectionWrite, DataBackend} from './backend';
import {LOCAL_ACCOUNT, RevConflict} from './record';

/**
 * One record that changed: its kind, id, and the revision it's now at; `deleted` when it's gone. A change to an ordered
 * collection's order alone has id `*` and `reordered`.
 */
export interface Change {
  kind: string;
  id: string;
  rev: number;
  deleted?: true;
  reordered?: true;
}

const ORDER_ID = '*';

/**
 * Where a reader got to in a store's changes. The epoch names this run of the store: a cursor from another run (the
 * server restarted) can't be followed, and the reader loads afresh.
 */
export interface ChangeCursor {
  epoch: string;
  seq: number;
}

export interface ChangesSince {
  changes: Change[];
  cursor: ChangeCursor;
  /** The cursor was from another run or fell out of the kept changes: everything may have changed. */
  reset: boolean;
}

/** Optional hint naming specific mutated record IDs within one collection (no adds/deletes/reorders). */
export interface CommitHint {
  kind: string;
  ids: readonly string[];
}

/** How a collection's records are told apart and what they carry beyond their own fields. */
export interface CollectionSpec {
  kind: string;
  /** Account records carry `accountId`; host records (what only means something on this computer) don't. */
  scope: 'account' | 'host';
  /** Whether the order of its records is kept (projects are listed in the user's order). */
  ordered?: boolean;
  /** Fills in, in place, what a record saved by an older copy lacks; run on every record each time the kind is loaded. */
  upgrade?: (record: never) => void;
}

interface Row {
  id: string;
  rev?: number;
  savedAt?: number;
  accountId?: string;
}

/** How many changes are kept for readers that fell behind; one further back loads afresh. */
const KEPT_CHANGES = 2000;

/** How long failed writes wait before they're tried again: doubling from the first to the second. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** After this many records fail, the backend is taken to be down rather than to refuse them, until the next try. */
const RETRY_FAILURES = 2;

/** What failed writes left out of the backend for one kind. */
interface Unsaved {
  /** By id: the record, or null when it was deleted. */
  records: Map<string, Row | null>;
  order?: readonly string[];
}

/**
 * Keeps a set of collections in memory and saves what changed to a backend. Callers change records in place (or
 * replace the arrays) and call `commit`; it finds the records whose content changed, gives each the next revision and
 * the time, saves them in one batch, and logs a change for readers that follow along with `changesSince`.
 *
 * Record meta (`rev`, `savedAt`, `accountId`) is the store's: callers read it but never set it.
 */
export class DataStore {
  /** The records as they were last saved, by kind and id, as JSON without their meta. */
  private saved = new Map<string, Map<string, string>>();
  /** The last saved rev per record, used for optimistic concurrency (`expectedRev`) against multi-host backends. */
  private savedRevs = new Map<string, Map<string, number>>();
  /** Last observed backend collection version per kind, for `ensureFresh()`. */
  private versions = new Map<string, number>();
  private orders = new Map<string, string>();
  private log: Change[] = [];
  private seq = 0;
  readonly epoch: string;
  private listeners = new Set<(changes: readonly Change[]) => void>();
  private rows = new Map<string, Row[]>();
  /** Serialises backend writes so commits reach Postgres/files in the exact order they happened in memory. */
  private pendingWrite: Promise<void> = Promise.resolve();
  private batchDepth = 0;
  private batchDirty = false;
  private batchFullScan = false;
  private batchHints = new Map<string, Set<string>>();
  private rowIndex = new Map<
    string,
    {arr: Row[]; len: number; byId: Map<string, Row>}
  >();
  private loaded = false;
  /** Failed writes, by kind, until they go through or another host's newer write replaces them. */
  private unsaved = new Map<string, Unsaved>();
  /** The revision of each record the backend is known to have, by kind: what it last read or wrote there. */
  private stored = new Map<string, Map<string, number>>();
  private retryMs = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  private constructor(
    readonly backend: DataBackend,
    readonly specs: readonly CollectionSpec[],
    /** The account new account records belong to. */
    readonly accountId: string = LOCAL_ACCOUNT,
    epoch: string = randomUUID(),
  ) {
    this.epoch = epoch;
  }

  /** Opens a DataStore by loading every collection from `backend`. */
  static async open(
    backend: DataBackend,
    specs: readonly CollectionSpec[],
    accountId: string = LOCAL_ACCOUNT,
  ): Promise<DataStore> {
    const epoch = backend.nextEpoch ? await backend.nextEpoch() : randomUUID();
    const store = new DataStore(backend, specs, accountId, epoch);
    await Promise.all(specs.map(spec => store.reload(spec.kind)));
    store.loaded = true;

    return store;
  }

  /** The kind's records, in order; change them in place and `commit`. */
  records<T>(kind: string): T[] {
    const rows = this.rows.get(kind);
    if (!rows) throw new Error(`Unknown collection: ${kind}`);

    return rows as unknown as T[];
  }

  /** Replaces the kind's records, e.g. after filtering some out; commit to save. */
  replace(kind: string, records: readonly unknown[]): void {
    this.records(kind);
    this.rows.set(kind, [...records] as Row[]);
  }

  /** Throws RevConflict when the record isn't at `rev`, for writes that read it earlier. */
  expectRev(kind: string, id: string, rev: number): void {
    const row = this.records<Row>(kind).find(r => r.id === id);
    const actual = row ? (row.rev ?? 0) : null;
    if (actual !== rev) throw new RevConflict(kind, id, rev, actual);
  }

  /** Reads the kind again from the backend, as when another copy of the app saved; logs what differs. */
  async reload(kind: string): Promise<Change[]> {
    let written: Promise<void>;
    let rows: Row[];
    let version: number;

    this.retryUnsaved();

    // A commit made while the backend is read isn't in what comes back: read again once it's written, or it is lost.
    do {
      written = this.pendingWrite;
      await written;
      [rows, version] = await Promise.all([
        this.backend.load(kind) as Promise<Row[]>,
        this.backend.collectionVersion
          ? this.backend.collectionVersion(kind)
          : Promise.resolve(0),
      ]);
    } while (written !== this.pendingWrite);

    const upgrade = this.specs.find(s => s.kind === kind)?.upgrade;
    if (upgrade) for (const row of rows) upgrade(row as never);
    const stored = new Map(rows.map(r => [r.id, r.rev ?? 0]));
    rows = this.withUnsaved(kind, rows, stored);
    this.stored.set(kind, stored);

    const before = this.saved.get(kind) ?? new Map<string, string>();
    const after = new Map<string, string>();
    const revs = new Map<string, number>();
    const changes: Change[] = [];

    for (const row of rows) {
      const body = content(row);
      after.set(row.id, body);
      revs.set(row.id, row.rev ?? 0);
      if (before.get(row.id) !== body)
        changes.push({kind, id: row.id, rev: row.rev ?? 0});
    }

    for (const id of before.keys())
      if (!after.has(id)) changes.push({kind, id, rev: 0, deleted: true});
    this.rows.set(kind, rows);
    this.saved.set(kind, after);
    this.savedRevs.set(kind, revs);
    this.versions.set(kind, version);

    if (this.specs.find(s => s.kind === kind)?.ordered) {
      this.orders.set(kind, rows.map(r => r.id).join('\n'));
    }

    if (this.loaded) this.publish(changes);

    return changes;
  }

  /**
   * Reloads any collection whose backend version moved ahead since this store last read or wrote it. Cheap when
   * nothing changed: one version check per collection, no row reads.
   */
  async ensureFresh(kinds?: readonly string[]): Promise<Change[]> {
    if (!this.backend.collectionVersion) return [];
    await this.pendingWrite;
    const targets = kinds ?? this.specs.map(s => s.kind);
    const changes: Change[] = [];

    await Promise.all(
      targets.map(async kind => {
        const current = await this.backend.collectionVersion!(kind);
        if (current === (this.versions.get(kind) ?? 0)) return;
        changes.push(...(await this.reload(kind)));
      }),
    );

    return changes;
  }

  /**
   * Saves every record that changed since the last commit, in one batch. Returns the changes, which listeners and
   * `changesSince` also get. Backend persistence runs asynchronously on a serialised queue; call `flush()` when you
   * need to wait for durability.
   */
  commit(hint?: CommitHint): Change[] {
    if (this.batchDepth > 0) {
      this.batchDirty = true;

      if (!hint) {
        this.batchFullScan = true;
      } else if (!this.batchFullScan) {
        let set = this.batchHints.get(hint.kind);

        if (!set) {
          set = new Set();
          this.batchHints.set(hint.kind, set);
        }

        for (const id of hint.ids) set.add(id);
      }

      return [];
    }

    const hints = hint ? new Map([[hint.kind, new Set(hint.ids)]]) : undefined;

    return this.commitNow(undefined, hints);
  }

  /**
   * Runs `fn`, coalescing any `commit()` calls inside it into a single batch when the outermost `batch` exits.
   * When `after` returns a promise, backend persistence waits for it before writing so interactive reads (like opening
   * a thread) aren't queued behind metadata writes on the local database.
   */
  batch<T>(
    fn: () => T,
    opts?: {after?: () => Promise<unknown> | undefined},
  ): T {
    this.batchDepth++;

    try {
      return fn();
    } finally {
      this.batchDepth--;

      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        const hints = this.batchFullScan ? undefined : new Map(this.batchHints);
        this.batchFullScan = false;
        this.batchHints.clear();
        this.commitNow(opts?.after?.(), hints);
      }
    }
  }

  private commitNow(
    after?: Promise<unknown>,
    hints?: Map<string, Set<string>>,
  ): Change[] {
    const built = this.buildBatch(false, hints);
    if (!built) return [];
    const {batch, changes, kinds} = built;
    const wait = after
      ? this.pendingWrite.then(() => after.catch(() => undefined))
      : this.pendingWrite;

    const next = wait.then(() => this.persistBatch(batch, kinds));

    this.pendingWrite = next.catch(err => {
      console.error('DataStore write failed:', err);
      this.keepUnsaved(batch);
    });

    this.publish(changes);

    return changes;
  }

  /**
   * Like `commit()`, but checks each modified/deleted record's expected revision in the backend and rejects with
   * `RevConflict` if another host wrote a newer revision first (reloading the affected collections so memory stays
   * consistent with storage).
   */
  async commitStrict(): Promise<Change[]> {
    const built = this.buildBatch(true);
    if (!built) return [];
    const {batch, changes, kinds} = built;
    const run = this.pendingWrite.then(() => this.persistBatch(batch, kinds));
    // Keep the write queue healthy even if this strict write fails with RevConflict.
    this.pendingWrite = run.catch(() => undefined);

    try {
      await run;
    } catch (err) {
      if (err instanceof RevConflict) {
        await Promise.all(kinds.map(k => this.reload(k)));
      } else this.keepUnsaved(batch);

      throw err;
    }

    this.publish(changes);

    return changes;
  }

  private buildBatch(
    strict: boolean,
    hints?: Map<string, Set<string>>,
  ): {batch: Batch; changes: Change[]; kinds: string[]} | undefined {
    const batch: Record<string, CollectionWrite> = {};
    const changes: Change[] = [];
    const now = Date.now();

    for (const spec of this.specs) {
      if (hints) {
        const ids = hints.get(spec.kind);
        if (!ids || ids.size === 0) continue;
        const write = this.diffHint(spec, ids, now, changes, strict);
        if (write) batch[spec.kind] = write;
        continue;
      }

      const write = this.diff(spec, now, changes, strict);
      if (write) batch[spec.kind] = write;
    }

    const kinds = Object.keys(batch);
    if (changes.length === 0 && kinds.length === 0) return undefined;

    return {batch, changes, kinds};
  }

  private async persistBatch(
    batch: Batch,
    kinds: readonly string[],
  ): Promise<void> {
    await this.backend.write(batch);

    for (const [kind, write] of Object.entries(batch)) {
      const stored = this.stored.get(kind)!;
      const unsaved = this.unsaved.get(kind);

      // Rows are written whole, so this one holds what an earlier failed write of the same record did.
      for (const row of write.put as Row[]) {
        stored.set(row.id, row.rev ?? 0);
        unsaved?.records.delete(row.id);
      }

      for (const id of write.delete) {
        stored.delete(id);
        unsaved?.records.delete(id);
      }

      // Placed for good only once the backend has every record in it.
      if (unsaved && write.order)
        unsaved.order = unsaved.records.size > 0 ? write.order : undefined;
      if (unsaved?.records.size === 0 && !unsaved.order)
        this.unsaved.delete(kind);
    }

    if (this.backend.collectionVersion) {
      await Promise.all(
        kinds.map(async kind => {
          this.versions.set(kind, await this.backend.collectionVersion!(kind));
        }),
        // It's written: not knowing the version only means `ensureFresh` reads it again.
      ).catch(() => undefined);
    }
  }

  /** Holds on to a failed batch and schedules another try. */
  private keepUnsaved(batch: Batch): void {
    for (const [kind, write] of Object.entries(batch)) {
      const unsaved: Unsaved = this.unsaved.get(kind) ?? {records: new Map()};
      this.unsaved.set(kind, unsaved);
      for (const row of write.put as Row[]) unsaved.records.set(row.id, row);
      for (const id of write.delete) unsaved.records.set(id, null);
      if (write.order) unsaved.order = write.order;
    }

    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer || this.unsaved.size === 0) return;

    this.retryTimer = setTimeout(() => this.retryUnsaved(), this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  /** Queues another try for what failed writes left out, behind the writes already waiting. */
  private retryUnsaved(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.stopped || this.unsaved.size === 0) return;
    this.pendingWrite = this.pendingWrite.then(() => this.writeUnsaved());
  }

  /**
   * Writes what failed one record at a time, so one the backend always refuses doesn't hold up the others. A record
   * another host changed since is dropped: theirs is newer.
   */
  private async writeUnsaved(): Promise<void> {
    const outdated = new Set<string>();
    let failures = 0;

    for (const [kind, unsaved] of this.unsaved) {
      for (const [id, row] of Array.from(unsaved.records)) {
        if (this.stopped || failures === RETRY_FAILURES) break;
        const rev = this.stored.get(kind)!.get(id);

        const write: CollectionWrite = {
          put: row ? [row] : [],
          delete: row ? [] : [id],
          ...(rev !== undefined && {expectedRev: {[id]: rev}}),
        };

        try {
          await this.persistBatch({[kind]: write}, [kind]);
        } catch (err) {
          unsaved.records.delete(id);

          if (err instanceof RevConflict) outdated.add(kind);
          else {
            // Behind the others, so the next try doesn't stop at the same ones.
            unsaved.records.set(id, row);
            failures++;
            console.error(`DataStore couldn't save ${kind} ${id}:`, err);
          }
        }
      }

      // Last, as it places only records the backend has.
      if (unsaved.records.size === 0 && unsaved.order && !this.stopped) {
        await this.persistBatch(
          {[kind]: {put: [], delete: [], order: unsaved.order}},
          [kind],
        ).catch(err =>
          console.error(`DataStore couldn't save the order of ${kind}:`, err),
        );
      }

      if (unsaved.records.size === 0 && !unsaved.order)
        this.unsaved.delete(kind);
    }

    if (this.unsaved.size === 0) this.retryMs = RETRY_MIN_MS;
    else this.scheduleRetry();

    // Not awaited: a reload waits for the queue this runs in.
    for (const kind of outdated)
      void this.reload(kind).catch(err =>
        console.error(`DataStore reload of ${kind} failed:`, err),
      );
  }

  /** The rows just read with what isn't saved yet put back, except where another host has written a record since. */
  private withUnsaved(
    kind: string,
    rows: Row[],
    read: ReadonlyMap<string, number>,
  ): Row[] {
    const unsaved = this.unsaved.get(kind);
    if (!unsaved) return rows;
    const byId = new Map(rows.map(r => [r.id, r]));

    for (const [id, row] of unsaved.records) {
      if (read.get(id) !== this.stored.get(kind)!.get(id))
        unsaved.records.delete(id);
      else if (row) byId.set(id, structuredClone(row));
      else byId.delete(id);
    }

    if (!unsaved.order) return [...byId.values()];
    const place = new Map(unsaved.order.map((id, i) => [id, i]));

    return [...byId.values()].sort(
      (a, b) =>
        (place.get(a.id) ?? place.size) - (place.get(b.id) ?? place.size),
    );
  }

  /** Stops retrying failed writes, before the backend closes. */
  stopRetrying(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
    // One more try for what failed, e.g. now that there's space on the disk again.
    this.retryUnsaved();
    await this.pendingWrite;
    await this.backend.flush();
  }

  get cursor(): ChangeCursor {
    return {epoch: this.epoch, seq: this.seq};
  }

  /** The changes after `cursor`, latest revision per record; a reset when it can't be followed. */
  changesSince(cursor: ChangeCursor | null): ChangesSince {
    const oldest = this.seq - this.log.length;
    if (!cursor || cursor.epoch !== this.epoch || cursor.seq < oldest)
      return {changes: [], cursor: this.cursor, reset: true};
    const latest = new Map<string, Change>();

    for (const change of this.log.slice(cursor.seq - oldest))
      latest.set(`${change.kind}\n${change.id}`, change);

    return {changes: [...latest.values()], cursor: this.cursor, reset: false};
  }

  onChange(listener: (changes: readonly Change[]) => void): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  private rowById(kind: string, rows: Row[]): Map<string, Row> {
    const cached = this.rowIndex.get(kind);
    if (cached && cached.arr === rows && cached.len === rows.length)
      return cached.byId;
    const byId = new Map<string, Row>();

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      byId.set(r.id, r);
    }

    this.rowIndex.set(kind, {arr: rows, len: rows.length, byId});

    return byId;
  }

  private diffHint(
    spec: CollectionSpec,
    ids: ReadonlySet<string>,
    now: number,
    changes: Change[],
    strict: boolean,
  ): CollectionWrite | undefined {
    const rows = this.records<Row>(spec.kind);
    const saved = this.saved.get(spec.kind)!;

    // Fall back to full diff if collection size changed (adds/deletes happened outside the hint).
    if (rows.length !== saved.size) {
      return this.diff(spec, now, changes, strict);
    }

    const savedRev = this.savedRevs.get(spec.kind) ?? new Map<string, number>();
    const byId = this.rowById(spec.kind, rows);

    // Validate all hint IDs exist before mutating saved/savedRev/rev so a fallback to full diff
    // cannot miss earlier rows that were already marked as saved.
    for (const id of ids) {
      if (!byId.has(id)) return this.diff(spec, now, changes, strict);
    }

    const put: Row[] = [];
    const expectedRev: Record<string, number> = {};

    for (const id of ids) {
      const row = byId.get(id)!;
      if (spec.scope === 'account' && !row.accountId)
        row.accountId = this.accountId;
      const body = content(row);
      if (saved.get(id) === body) continue;
      if (strict && saved.has(id)) expectedRev[id] = savedRev.get(id) ?? 0;
      row.rev = (row.rev ?? 0) + 1;
      row.savedAt = now;
      saved.set(id, body);
      savedRev.set(id, row.rev);
      put.push(row);
      changes.push({kind: spec.kind, id, rev: row.rev});
    }

    if (put.length === 0) return;

    return {
      put: put.map(r => structuredClone(r)),
      delete: [],
      ...(strict && Object.keys(expectedRev).length > 0 && {expectedRev}),
    };
  }

  private diff(
    spec: CollectionSpec,
    now: number,
    changes: Change[],
    strict: boolean,
  ): CollectionWrite | undefined {
    const rows = this.records<Row>(spec.kind);
    const saved = this.saved.get(spec.kind)!;
    const savedRev = this.savedRevs.get(spec.kind) ?? new Map<string, number>();
    const next = new Map<string, string>();
    const nextRevs = new Map<string, number>();
    const put: Row[] = [];
    const expectedRev: Record<string, number> = {};

    for (const row of rows) {
      if (spec.scope === 'account' && !row.accountId)
        row.accountId = this.accountId;
      const body = content(row);
      next.set(row.id, body);

      if (saved.get(row.id) === body) {
        nextRevs.set(row.id, savedRev.get(row.id) ?? row.rev ?? 0);
        continue;
      }

      if (strict && saved.has(row.id))
        expectedRev[row.id] = savedRev.get(row.id) ?? 0;
      row.rev = (row.rev ?? 0) + 1;
      row.savedAt = now;
      nextRevs.set(row.id, row.rev);
      put.push(row);
      changes.push({kind: spec.kind, id: row.id, rev: row.rev});
    }

    const deleted = [...saved.keys()].filter(id => !next.has(id));

    for (const id of deleted) {
      if (strict) expectedRev[id] = savedRev.get(id) ?? 0;
      changes.push({kind: spec.kind, id, rev: 0, deleted: true});
    }

    const order = spec.ordered ? rows.map(r => r.id).join('\n') : undefined;
    const reordered = Boolean(
      spec.ordered && order !== this.orders.get(spec.kind),
    );

    // Added and removed records already say the order changed.
    if (reordered && put.length === 0 && deleted.length === 0)
      changes.push({kind: spec.kind, id: ORDER_ID, rev: 0, reordered: true});
    this.saved.set(spec.kind, next);
    this.savedRevs.set(spec.kind, nextRevs);
    if (order !== undefined) this.orders.set(spec.kind, order);
    if (put.length === 0 && deleted.length === 0 && !reordered) return;

    return {
      put: put.map(r => structuredClone(r)),
      delete: deleted,
      ...(strict && Object.keys(expectedRev).length > 0 && {expectedRev}),
      ...(reordered && {order: rows.map(r => r.id)}),
    };
  }

  private publish(changes: readonly Change[]): void {
    if (changes.length === 0) return;
    this.log.push(...changes);
    this.seq += changes.length;
    if (this.log.length > KEPT_CHANGES)
      this.log.splice(0, this.log.length - KEPT_CHANGES);
    for (const listener of this.listeners) listener(changes);
  }
}

/** A record's content as JSON, without the store's meta, to tell whether it changed. */
function content(row: Row): string {
  const {rev: _r, savedAt: _s, ...rest} = row;

  return JSON.stringify(rest);
}
