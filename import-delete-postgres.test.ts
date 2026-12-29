// Throwaway check, not production code: copy into packages/host/test/ to run.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {pgStorage} from '../src/data/pg/pg-storage.ts';
import {WorkspaceRecords} from '../src/stores/workspace/workspace-records.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';

for (const when of ['build', 'save', 'never'] as const)
  test(`postgres: project deleted during ${when}`, async () => {
    const sql = await openLocalPostgres();
    try {
      await migrate(sql);
      const home = mkdtempSync(path.join(tmpdir(), 'import-pg-'));
      const repo = path.join(home, 'shop');
      mkdirSync(repo);
      const storage = pgStorage(sql);
      const open = async () =>
        WorkspaceStore.open(null, path.join(home, 'data'), {
          records: await WorkspaceRecords.open(storage.workspace, 'host-1'),
          threadLog: storage.threadLog,
        });
      const store = await open();
      const project = store.createWorkspace({name: 'shop', sources: [{kind: 'folder', path: repo}]});
      const other = store.createWorkspace({name: 'other', sources: [{kind: 'folder', path: home}]});
      const kept = store.createThread(other.id, 'keep me');
      await store.saveThread(kept.id, {history: [{role: 'user', content: 'keep me'}], events: []});

      if (when === 'save') {
        const {files} = store as never as {files: {write: (...a: unknown[]) => Promise<void>}};
        const write = files.write.bind(files);
        files.write = async (...a) => {
          store.deleteWorkspace(project.id);
          await write(...a);
        };
      }
      let id = '';
      const outcome = await store
        .importThread(project.id, async dirs => {
          id = dirs.id;
          await new Promise(r => setTimeout(r, 20));
          if (when === 'build') store.deleteWorkspace(project.id);
          return {title: 'x', imported: {turns: 0}, data: {history: [{role: 'user', content: 'hi'}], events: []}} as never;
        })
        .then(() => 'imported', (e: Error) => e.message);
      await store.flush();
      const rows: Record<string, number> = {};
      for (const t of ['thread_messages', 'thread_events', 'thread_logs', 'thread_runs', 'thread_journal'])
        rows[t] = (await sql.query(`select 1 from ${t} where thread_id = $1`, [id])).length;
      const again = await open();
      const listed = again.threads.filter(t => t.id !== kept.id).length;
      console.log('RESULT', when, outcome, 'listed', listed, JSON.stringify(rows));
      assert.equal((await again.loadThread(kept.id)).history.length, 1);
      const total = Object.values(rows).reduce((a, b) => a + b, 0);
      if (when === 'never') assert.ok(listed === 1 && total > 0);
      else assert.deepEqual({listed, total}, {listed: 0, total: 0});
    } finally {
      await sql.close();
    }
  });
