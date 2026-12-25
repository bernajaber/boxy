import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';

import {hostId} from '../../host-id';
import {copyStorage, type CopyCount} from '../copy-storage';
import {fileStorage, FileDocuments} from '../file-storage';
import {BindingBackend} from '../host-bindings';
import type {Storage} from '../storage';
import {migrateDeferring} from './deferred-migrations';
import {localPgUrl, openLocalPostgres} from './local-pg';
import {migrate} from './migrations';
import {importLegacyScratchpadJson} from './pg-scratchpad-storage';
import {type PgStorage, pgStorage} from './pg-storage';
import type {Sql} from './sql';

/** The database's folder, inside the data folder. */
export const DATABASE_DIR = 'database';
/**
 * Present while the database holds the live copy of the data, i.e. from the moment files were copied in until it
 * was explicitly copied back out. It's a file rather than a row so finding out costs no database start.
 */
const IN_USE = 'in-use';
/** Folder where older builds moved `pg` when legacy flat files triggered a re-import. */
const SET_ASIDE = 'pg-set-aside';
/** Where the stale re-imported `pg` is moved if `pg-set-aside` is restored over it. */
const REPLACED = 'pg-replaced';
/** Marker written once `pg-set-aside` has been checked so later starts skip inspecting it. */
const SET_ASIDE_CHECKED = 'pg-set-aside-checked';

/** Where the data folder's live data is: in the files, or in the database. */
export type DataState = 'files' | 'database';

/**
 * Documents also kept as files while the database is on, because main reads them before any host starts: the feature
 * flags in settings.json decide whether to start the server and the database at all.
 */
const MIRRORED = ['settings.json'];

export interface OpenedStorage {
  storage: Storage;
  /** Where the data is: `database` or `files`. */
  backend: 'database' | 'files';
  /** What was copied while opening, when the flag changed since the last start. */
  copied?: {
    direction: 'files → database' | 'database → files';
    count: CopyCount;
    ms: number;
  };
}

/** Whether the data folder's database holds the newest data, which has to be copied back before files are used. */
export function databaseInUse(dataDir: string): boolean {
  return dataState(dataDir) === 'database';
}

/** Where the data folder's live data is (`DataState`). Once the database takes over, it always wins. */
export function dataState(dataDir: string): DataState {
  return existsSync(join(dataDir, DATABASE_DIR, IN_USE)) ? 'database' : 'files';
}

/**
 * Opens the data folder's database, creating it and bringing its schema up to date as needed. With `defer`, the slow
 * steps of that are left for the storage's `finishUpgrade`.
 */
export async function openDatabase(
  dataDir: string,
  {defer = false}: {defer?: boolean} = {},
): Promise<PgStorage> {
  const dir = join(dataDir, DATABASE_DIR);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const pgDir = join(dir, 'pg');
  const sharedLocalPg = Boolean(localPgUrl());
  const opened = await openLocalPostgres(pgDir);
  let sql: Sql = opened;
  let finishUpgrade: (() => Promise<void>) | undefined;

  try {
    if (defer) {
      ({sql, finish: finishUpgrade} = await migrateDeferring(opened));
    } else await migrate(sql);

    await importLegacyScratchpadJson(new FileDocuments(dataDir), sql);
  } catch (err) {
    await sql.close().catch(() => {});
    throw err;
  }

  const storage = pgStorage(sql, {
    workspace: records =>
      new BindingBackend(
        records,
        hostId(dataDir),
        undefined,
        undefined,
        dataDir,
      ),
    mirror: {names: MIRRORED, to: new FileDocuments(dataDir)},
    canFullVacuum: !sharedLocalPg,
  });

  return finishUpgrade ? {...storage, finishUpgrade} : storage;
}

/**
 * The storage for this start, with the `database` flag as given. Turning it on copies the files into the database
 * and leaves them as they were; turning it off copies the database back into the files. Either copy runs again after a
 * crash part way, since the in-use mark only changes once it's done. Once the database is in use, stale or touched
 * files never override it. With `defer`, a database already in use may come back with a `finishUpgrade` to call.
 */
export async function openStorage(
  dataDir: string,
  database: boolean,
  {defer = false}: {defer?: boolean} = {},
): Promise<OpenedStorage> {
  const mark = join(dataDir, DATABASE_DIR, IN_USE);
  const inUse = dataState(dataDir) === 'database';
  const files = fileStorage(dataDir);

  if (!database) {
    if (!inUse) return {storage: files, backend: 'files'};
    const db = await openDatabase(dataDir);
    const started = performance.now();

    try {
      const count = await copyStorage(db, files);
      rmSync(mark, {force: true});

      return {
        storage: files,
        backend: 'files',
        copied: {
          direction: 'database → files',
          count,
          ms: performance.now() - started,
        },
      };
    } finally {
      await db.close();
    }
  }

  if (inUse) await maybeRecoverSetAside(dataDir);

  // Copying files in truncates every table, so nothing may be building on them.
  const db = await openDatabase(dataDir, {defer: defer && inUse});
  if (inUse) return {storage: db, backend: 'database'};
  const started = performance.now();

  try {
    // What the database had is older than the files: they were the data since it was last turned off.
    // Run inside a transaction on `tx`, using a temporary `pgStorage(tx, ...)` so copy writes don't deadlock on
    // the outer connection.
    const count = await db.sql.transaction(async tx => {
      await clearDatabase(db, tx);
      const txDb = pgStorage(tx, {
        workspace: records =>
          new BindingBackend(
            records,
            hostId(dataDir),
            undefined,
            undefined,
            dataDir,
          ),
        mirror: {names: MIRRORED, to: new FileDocuments(dataDir)},
      });

      const copied = await copyStorage(files, txDb);
      db.documents.forget();
      db.threadLog.forget();

      return copied;
    });

    writeFileSync(mark, `${new Date().toISOString()}\n`, {mode: 0o600});

    return {
      storage: db,
      backend: 'database',
      copied: {
        direction: 'files → database',
        count,
        ms: performance.now() - started,
      },
    };
  } catch (err) {
    await db.close();
    throw err;
  }
}

function readInUseAtMs(dataDir: string): number | null {
  try {
    const text = readFileSync(
      join(dataDir, DATABASE_DIR, IN_USE),
      'utf8',
    ).trim();

    try {
      const parsed = JSON.parse(text) as {at?: unknown};

      if (typeof parsed?.at === 'string') {
        const ms = Date.parse(parsed.at);

        return Number.isFinite(ms) ? ms : null;
      }
    } catch {
      // Plain ISO timestamp format.
    }

    const ms = Date.parse(text);

    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function looksLikePgCluster(pgDir: string): boolean {
  try {
    const version = readFileSync(join(pgDir, 'PG_VERSION'), 'utf8').trim();

    return /^\d+(\.\d+)?$/.test(version);
  } catch {
    return false;
  }
}

interface ThreadRow {
  id: string;
  projectId?: string;
  updatedAt?: number;
}

interface ProjectRow {
  id: string;
}

function updatedAtMs(row: ThreadRow): number {
  return typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)
    ? row.updatedAt
    : 0;
}

async function openClusterStorage(
  pgDir: string,
  dataDir: string,
): Promise<{sql: Sql; db: PgStorage}> {
  const sql = await openLocalPostgres(pgDir);

  try {
    await migrate(sql);
  } catch (err) {
    await sql.close().catch(() => {});
    throw err;
  }

  return {
    sql,
    db: pgStorage(sql, {
      workspace: records =>
        new BindingBackend(
          records,
          hostId(dataDir),
          undefined,
          undefined,
          dataDir,
        ),
    }),
  };
}

interface PostInUsePayload {
  thread: ThreadRow;
  log: Awaited<ReturnType<PgStorage['threadLog']['read']>> | null;
  journal: Awaited<ReturnType<PgStorage['threadLog']['journal']>>;
}

async function readCurrentPgSnapshot(
  pgDir: string,
  dataDir: string,
  inUseAtMs: number | null,
): Promise<{
  preInUseLatest: number;
  postInUse: PostInUsePayload[];
  projectsById: Map<string, ProjectRow>;
}> {
  const {sql, db} = await openClusterStorage(pgDir, dataDir);

  try {
    const currentThreads = (await db.workspace.load('threads')) as ThreadRow[];
    const preInUseLatest = currentThreads.reduce((max, t) => {
      const ms = updatedAtMs(t);
      if (inUseAtMs !== null && ms > inUseAtMs) return max;

      return Math.max(max, ms);
    }, 0);

    const postThreads =
      inUseAtMs === null
        ? []
        : currentThreads.filter(t => updatedAtMs(t) > inUseAtMs);

    if (postThreads.length === 0) {
      return {preInUseLatest, postInUse: [], projectsById: new Map()};
    }

    const projects = (await db.workspace.load('projects')) as ProjectRow[];
    const projectsById = new Map(projects.map(p => [p.id, p]));
    const postInUse: PostInUsePayload[] = [];

    for (const thread of postThreads) {
      const hasLog = (await db.threadLog.version(thread.id)) !== 0;
      postInUse.push({
        thread,
        log: hasLog ? await db.threadLog.read(thread.id) : null,
        journal: await db.threadLog.journal(thread.id),
      });
    }

    return {preInUseLatest, postInUse, projectsById};
  } finally {
    await sql.close().catch(() => {});
  }
}

async function inspectAndMergeSetAside(
  setAsideDir: string,
  dataDir: string,
  snapshot: {
    preInUseLatest: number;
    postInUse: PostInUsePayload[];
    projectsById: Map<string, ProjectRow>;
  },
): Promise<{shouldRestore: boolean; merged: number}> {
  const {sql, db} = await openClusterStorage(setAsideDir, dataDir);

  try {
    const asideThreads = (await db.workspace.load('threads')) as ThreadRow[];
    const asideLatest = asideThreads.reduce(
      (max, t) => Math.max(max, updatedAtMs(t)),
      0,
    );

    if (asideLatest <= snapshot.preInUseLatest) {
      return {shouldRestore: false, merged: 0};
    }

    const asideById = new Map(asideThreads.map(t => [t.id, t]));
    const toMerge = snapshot.postInUse.filter(({thread}) => {
      const existing = asideById.get(thread.id);

      return !existing || updatedAtMs(thread) > updatedAtMs(existing);
    });

    if (toMerge.length === 0) {
      return {shouldRestore: true, merged: 0};
    }

    await sql.transaction(async tx => {
      const txDb = pgStorage(tx, {
        workspace: records =>
          new BindingBackend(
            records,
            hostId(dataDir),
            undefined,
            undefined,
            dataDir,
          ),
      });

      const asideProjects = (await txDb.workspace.load(
        'projects',
      )) as ProjectRow[];

      const asideProjectIds = new Set(asideProjects.map(p => p.id));
      const addedProjects: ProjectRow[] = [];

      for (const {thread} of toMerge) {
        if (!thread.projectId || asideProjectIds.has(thread.projectId))
          continue;
        const project = snapshot.projectsById.get(thread.projectId);
        if (!project) continue;
        asideProjectIds.add(project.id);
        addedProjects.push(project);
      }

      const mergedOrder = asideThreads.map(t => t.id);

      for (const {thread} of toMerge) {
        if (!asideById.has(thread.id)) mergedOrder.push(thread.id);
      }

      await txDb.workspace.write({
        ...(addedProjects.length > 0
          ? {
              projects: {
                put: addedProjects,
                delete: [],
                order: [
                  ...asideProjects.map(p => p.id),
                  ...addedProjects.map(p => p.id),
                ],
              },
            }
          : {}),
        threads: {
          put: toMerge.map(p => p.thread),
          delete: [],
          order: mergedOrder,
        },
      });

      for (const {thread, log, journal} of toMerge) {
        if (log) await txDb.threadLog.write(thread.id, log);
        await txDb.threadLog.clearJournal(thread.id);
        for (const entry of journal)
          await txDb.threadLog.appendJournal(thread.id, entry);
      }
    });

    return {shouldRestore: true, merged: toMerge.length};
  } finally {
    await sql.close().catch(() => {});
  }
}

/**
 * One-time recovery for users whose database was moved to `pg-set-aside` by the removed `files-newer` pathway.
 * Opens `pg` and `pg-set-aside` sequentially (never two Postgres clusters at once). If `pg-set-aside` is strictly
 * newer than `pg`'s pre-`in-use` threads, any threads created or updated in `pg` after `in-use` are merged into
 * `pg-set-aside` before swapping it back into `pg` (keeping the old `pg` as `pg-replaced`). Any error leaves
 * `pg` untouched.
 */
async function maybeRecoverSetAside(dataDir: string): Promise<void> {
  if (localPgUrl()) return;

  const dir = join(dataDir, DATABASE_DIR);
  const pgDir = join(dir, 'pg');
  const setAsideDir = join(dir, SET_ASIDE);
  const checkedMark = join(dir, SET_ASIDE_CHECKED);

  if (!existsSync(setAsideDir) || existsSync(checkedMark)) {
    return;
  }

  try {
    if (!existsSync(pgDir)) {
      if (looksLikePgCluster(setAsideDir)) {
        renameSync(setAsideDir, pgDir);
        writeFileSync(
          checkedMark,
          `restored:missing-pg ${new Date().toISOString()}\n`,
          {mode: 0o600},
        );

        console.error('Restored database from pg-set-aside (pg was missing).');
      } else {
        writeFileSync(
          checkedMark,
          `skipped:unreadable ${new Date().toISOString()}\n`,
          {mode: 0o600},
        );
      }

      return;
    }

    if (!looksLikePgCluster(pgDir) || !looksLikePgCluster(setAsideDir)) {
      writeFileSync(
        checkedMark,
        `skipped:unreadable ${new Date().toISOString()}\n`,
        {mode: 0o600},
      );

      return;
    }

    const inUseAtMs = readInUseAtMs(dataDir);
    const snapshot = await readCurrentPgSnapshot(pgDir, dataDir, inUseAtMs);
    const {shouldRestore, merged} = await inspectAndMergeSetAside(
      setAsideDir,
      dataDir,
      snapshot,
    );

    if (!shouldRestore) {
      writeFileSync(
        checkedMark,
        `skipped:pg-newer ${new Date().toISOString()}\n`,
        {mode: 0o600},
      );

      return;
    }

    const replacedDir = join(dir, REPLACED);
    rmSync(replacedDir, {recursive: true, force: true});
    renameSync(pgDir, replacedDir);
    renameSync(setAsideDir, pgDir);

    const status = merged > 0 ? `restored:merged=${merged}` : 'restored';
    writeFileSync(checkedMark, `${status} ${new Date().toISOString()}\n`, {
      mode: 0o600,
    });

    console.error(`Restored newer database from pg-set-aside (${status}).`);
  } catch (err) {
    console.error('Skipped pg-set-aside recovery:', err);
  }
}

async function clearDatabase(db: PgStorage, sql = db.sql): Promise<void> {
  await sql.exec(
    'truncate records, documents, log_entries, thread_logs, thread_messages, thread_events, thread_journal, memories, memory_proposals, scratchpad_pads, scratchpad_entries',
  );

  await sql.query(
    `delete from meta where account_id = $1 and key = 'memories_table_migrated'`,
    [db.accountId],
  );

  db.documents.forget();
  db.threadLog.forget();
}
