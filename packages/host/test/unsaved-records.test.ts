import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {openStorage} from '../src/data/pg/open-storage.ts';
import type {PgStorage} from '../src/data/pg/pg-storage.ts';
import {connectInMemory, createHost} from '../src/index.ts';
import {ArchivePurger} from '../src/threads/archive-purge.ts';
import {testEnv} from './host-env.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

/** A host on real Postgres and a real repository that can restart on its data. */
async function setup(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const root = mkdtempSync(join(tmpdir(), 'unsaved-records-'));
  const dataDir = join(root, 'data');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, {cwd: repo});
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('commit', '-q', '--allow-empty', '-m', 'initial');

  let stop = async () => {};

  const boot = async () => {
    await stop();
    const storage = (await openStorage(dataDir, true)).storage as PgStorage;
    const host = await createHost({
      env: {...testEnv(dataDir), ephemeral: true},
      loadCatalog: false,
      storage,
    });

    const app = connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    );

    stop = async () => {
      stop = async () => {};

      await host.dispose(1000);
    };

    /** Postgres refuses to change records for which `condition` holds, as it does on a full disk. */
    const refuse = (condition: string) =>
      storage.sql.exec(`
        create or replace function refuse_record() returns trigger language plpgsql as $$
        begin
          if ${condition} then raise exception 'No space left on device' using errcode = '53100'; end if;
          return coalesce(new, old);
        end $$;
        create or replace trigger refuse_record before insert or update or delete on records
        for each row execute function refuse_record()`);

    return {app, ctx: host.context, store: host.context.store, refuse, storage};
  };

  t.after(async () => {
    await stop();
    rmSync(root, {recursive: true, force: true});
  });

  const first = await boot();
  await first.app.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: repo}],
  });

  await first.store.flush();

  return {...first, boot, dataDir, projectId: first.store.activeProjectId!};
}

test('what the user did while Postgres refused writes is there after a restart', async t => {
  const {app, store, storage, refuse, boot, projectId} = await setup(t);
  const renamed = store.createThread(projectId, 'Before').id;
  const deleted = store.createThread(projectId, 'Deleted').id;
  await store.flush();

  await refuse('true');
  const {worktreeId} = await app.invoke('createWorktree', projectId, {
    placement: 'local',
    branch: 'feature',
    from: 'main',
  });

  assert.ok(worktreeId);
  await app.invoke('renameThread', renamed, 'After');
  const added = store.createThread(projectId, 'Added', undefined, worktreeId);
  await store.deleteThread(deleted);
  store.setActive(projectId, added.id);
  await store.flush();
  assert.deepEqual(
    (await storage.records.load('threads')).map(
      row => (row as {id: string}).id,
    ),
    [renamed, deleted],
  );

  await refuse('false');
  await store.flush();

  const after = await boot();
  assert.ok(after.store.projectRepo.worktree(projectId, worktreeId));
  assert.deepEqual(
    after.store.threads.map(thread => thread.title),
    ['After', 'Added'],
  );

  assert.equal(after.store.activeThreadId, added.id);
});

test('threads that Postgres always refuses do not keep a new worktree from being saved', async t => {
  const {app, store, refuse, boot, projectId} = await setup(t);
  await refuse("new.kind = 'projects' or new.data->>'title' like 'Refused%'");
  store.createThread(projectId, 'Refused 1');
  store.createThread(projectId, 'Refused 2');
  const {worktreeId} = await app.invoke('createWorktree', projectId, {
    placement: 'local',
    branch: 'feature',
    from: 'main',
  });

  await store.flush();
  await refuse("new.data->>'title' like 'Refused%'");
  await store.flush();

  const after = await boot();
  assert.ok(after.store.projectRepo.worktree(projectId, worktreeId!));
});

test('a host that is closed leaves its storage alone', async t => {
  const {store, refuse, boot, projectId} = await setup(t);
  await refuse('true');
  store.createThread(projectId, 'Never saved');
  await store.flush();
  await boot();

  const errors = t.mock.method(console, 'error', () => {});
  await store.flush();
  assert.equal(errors.mock.callCount(), 0);
});

test('cleanup deletes the conversation of a deleted thread, not of one whose record is missing', async t => {
  const {store, refuse, boot, projectId, dataDir} = await setup(t);
  const deleted = store.createThread(projectId, 'Deleted').id;
  await store.flush();
  await store.deleteThread(deleted);
  await refuse("new.kind = 'threads'");
  const unsaved = store.createThread(projectId, 'Never saved').id;
  await store.flush();

  const {ctx, storage} = await boot();
  assert.equal(ctx.store.thread(unsaved), undefined);
  // Left behind by a deletion that was cut short.
  const history = [{role: 'user' as const, content: 'Hello'}];

  for (const id of [deleted, unsaved]) {
    await storage.threadLog.write(id, {history, events: []});
    mkdirSync(join(dataDir, 'threads', id), {recursive: true});
  }

  t.mock.timers.enable({apis: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000});
  await new ArchivePurger(ctx, {removeWorktree: () => {}}).runOnce();
  assert.deepEqual(await storage.threadLog.ids(), [unsaved]);
  assert.equal(existsSync(join(dataDir, 'threads', deleted)), false);
  assert.ok(existsSync(join(dataDir, 'threads', unsaved)));
});
