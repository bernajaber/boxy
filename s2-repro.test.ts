// Baseline reproduction for S2. Run from packages/host:
// node --import tsx --import ./raw-loader.mjs --test <this file>
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {createHost} from '../../../../packages/host/src/create-host.ts';
import {MemoryBlobStore} from '../../../../packages/host/src/data/blob-store.ts';
import {openStorage} from '../../../../packages/host/src/data/pg/open-storage.ts';
import type {PgStorage} from '../../../../packages/host/src/data/pg/pg-storage.ts';
import {sweepOrphanedStorage} from '../../../../packages/host/src/threads/archive-purge.ts';
import {testEnv} from '../../../../packages/host/test/host-env.ts';
import {sharePostgresForFile} from '../../../../packages/host/test/shared-postgres.ts';

sharePostgresForFile();

const HOURS_2 = 2 * 60 * 60 * 1000;
const log = {history: [{role: 'user' as const, content: 'Hello'}], events: []};

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 's2-repro-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const blobs = new MemoryBlobStore();
  let dispose = async () => {};

  const boot = async () => {
    await dispose();
    const pg = (await openStorage(dataDir, true)).storage as PgStorage;
    const host = await createHost({
      env: {...testEnv(dataDir), ephemeral: true},
      loadCatalog: false,
      storage: {...pg, blobs},
    });
    dispose = async () => {
      dispose = async () => {};
      await host.dispose();
    };
    return {pg, ctx: host.context, store: host.context.store};
  };

  t.after(async () => {
    await dispose();
    rmSync(root, {recursive: true, force: true});
  });

  const old = (path: string) => {
    const at = new Date(Date.now() - HOURS_2);
    utimesSync(path, at, at);
  };

  return {root, dataDir, blobs, boot, old};
}

test('1. a thread whose record failed to save keeps its files, log and cloud copy', async t => {
  t.mock.method(console, 'error', () => {});
  const {dataDir, blobs, boot, old} = await setup(t);
  const first = await boot();
  const ws = first.store.createWorkspace({name: 'W', sources: []});
  await first.store.flush();
  // What Postgres does on a full disk, for thread records only.
  await first.pg.sql.exec(`
    create or replace function refuse_record() returns trigger language plpgsql as $$
    begin raise exception 'No space left on device' using errcode = '53100'; end $$;
    create or replace trigger refuse_record before insert or update on records
    for each row when (new.kind = 'threads') execute function refuse_record()`);
  const id = first.store.createThread(ws.id, 'Never saved').id;
  await first.store.flush();

  const {ctx, store, pg} = await boot();
  assert.equal(store.thread(id), undefined, 'setup: the record is missing');
  assert.equal(
    (await pg.tombstones!('threads')).some(x => x.id === id),
    false,
    'setup: no deletion record',
  );
  await pg.threadLog.write(id, log);
  await blobs.put(`threads/${id}/pic.png`, Buffer.from('x'));
  const dir = join(dataDir, 'threads', id);
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'notes.txt'), 'only copy');
  old(dir);

  await sweepOrphanedStorage(ctx);
  assert.deepEqual(
    {
      files: existsSync(dir),
      dbLog: (await pg.threadLog.ids()).includes(id),
      cloud: (await blobs.list(`threads/${id}`)).length,
    },
    {files: true, dbLog: true, cloud: 1},
  );
});

test('2. control: a deleted thread has a deletion record, and its leftovers are swept', async t => {
  const {dataDir, blobs, boot, old} = await setup(t);
  const {ctx, store, pg} = await boot();
  const ws = store.createWorkspace({name: 'W', sources: []});
  const id = store.createThread(ws.id, 'Deleted').id;
  await store.flush();
  await store.deleteThread(id);
  await store.flush();
  assert.ok((await pg.tombstones!('threads')).some(x => x.id === id));
  await pg.threadLog.write(id, log);
  await blobs.put(`threads/${id}/pic.png`, Buffer.from('x'));
  const dir = join(dataDir, 'threads', id);
  mkdirSync(dir, {recursive: true});
  old(dir);
  await sweepOrphanedStorage(ctx);
  assert.equal(existsSync(dir), false);
  assert.equal((await pg.threadLog.ids()).includes(id), false);
  assert.equal((await blobs.list(`threads/${id}`)).length, 0);
});

test('3. an orphaned worktree that holds only a git-ignored .env stays', async t => {
  const {root, dataDir, boot, old} = await setup(t);
  const {ctx} = await boot();
  const repo = join(root, 'app');
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {cwd});
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const dir = join(dataDir, 'worktrees', 'ws', 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'x', join(dir, 'app'));
  writeFileSync(join(dir, 'app', '.env'), 'KEY=only copy');
  old(dir);
  await sweepOrphanedStorage(ctx);
  assert.ok(existsSync(join(dir, 'app', '.env')), '.env was deleted');
});

test('4. a plain folder with a file and no git checkout stays', async t => {
  const {dataDir, boot, old} = await setup(t);
  const {ctx} = await boot();
  const dir = join(dataDir, 'worktrees', 'ws', 'wt');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'notes.txt'), 'only copy');
  old(dir);
  await sweepOrphanedStorage(ctx);
  assert.ok(existsSync(join(dir, 'notes.txt')), 'notes.txt was deleted');
});

test('5. a link in place of the worktree folder is left alone', async t => {
  const {root, dataDir, boot, old} = await setup(t);
  const {ctx} = await boot();
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'kept'), {recursive: true});
  old(outside);
  mkdirSync(join(dataDir, 'worktrees', 'ws'), {recursive: true});
  const link = join(dataDir, 'worktrees', 'ws', 'wt');
  symlinkSync(outside, link);
  await sweepOrphanedStorage(ctx);
  assert.ok(existsSync(join(outside, 'kept')), 'target was deleted');
  assert.ok(existsSync(link), 'link was deleted');
});

test('6. a link in place of the workspace folder is not followed', async t => {
  const {root, dataDir, boot, old} = await setup(t);
  const {ctx} = await boot();
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'mine'), {recursive: true});
  old(join(outside, 'mine'));
  mkdirSync(join(dataDir, 'worktrees'), {recursive: true});
  symlinkSync(outside, join(dataDir, 'worktrees', 'ws'));
  await sweepOrphanedStorage(ctx);
  assert.ok(existsSync(join(outside, 'mine')), 'a folder outside was deleted');
});

test('7. unreadable deletion records: nothing is deleted', async t => {
  const {dataDir, boot, old} = await setup(t);
  const {ctx} = await boot();
  ctx.storage.tombstones = async () => {
    throw new Error('offline');
  };
  const dir = join(dataDir, 'threads', randomUUID());
  mkdirSync(dir, {recursive: true});
  old(dir);
  await sweepOrphanedStorage(ctx);
  assert.ok(existsSync(dir), 'files were deleted');
});
