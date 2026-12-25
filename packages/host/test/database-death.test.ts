import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {startEmbeddedPostgres} from '../src/data/pg/local-pg.ts';
import {ServerSql} from '../src/data/pg/server-sql.ts';

test('a connection lost inside a transaction fails that transaction, not the process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-pg-lost-'));
  const cluster = await startEmbeddedPostgres({databaseDir: dir});
  const sql = new ServerSql(cluster.url);
  const admin = new ServerSql(cluster.url);

  try {
    await assert.rejects(
      sql.transaction(async tx => {
        const [row] = await tx.query<{pid: number}>(
          'select pg_backend_pid() as pid',
        );

        await admin.query('select pg_terminate_backend($1, 5000)', [row!.pid]);
        await tx.query('select 1');
      }),
    );

    assert.deepEqual(await sql.query('select 1 as one'), [{one: 1}]);
  } finally {
    await sql.close();
    await admin.close();
    await cluster.stop();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a cluster that cannot start says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-pg-broken-'));

  try {
    const cluster = await startEmbeddedPostgres({databaseDir: dir});
    await cluster.stop();
    rmSync(join(dir, 'global', 'pg_control'));
    await assert.rejects(
      startEmbeddedPostgres({databaseDir: dir}),
      /could not find the database system.*pg_control/s,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
