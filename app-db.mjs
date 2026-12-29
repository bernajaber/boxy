// Looks into the running test app's Postgres. Usage: node app-db.mjs <dataDir> refuse | show <threadId>
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';

const pg = createRequire(resolve('packages/host/package.json'))('pg');
const [dataDir, mode, id] = process.argv.slice(2);
if (!dataDir.includes('loop-verify')) throw new Error('Not the test app data');
const port = readFileSync(join(dataDir, 'embedded-pg/postmaster.pid'), 'utf8').split('\n')[3].trim();
const user = /const user = '([^']+)'/.exec(readFileSync('apps/desktop/scripts/dev.mjs', 'utf8'))?.[1] ?? 'postgres';
const client = new pg.Client(`postgres://${user}:loop-local-pg@127.0.0.1:${port}/postgres`);
await client.connect();
const schema = (await client.query("select table_schema s from information_schema.tables where table_name='records' and table_schema like 'loop_%'")).rows[0].s;
await client.query(`set search_path to ${schema}`);

if (mode === 'refuse') {
  await client.query(`
    create or replace function refuse_record() returns trigger language plpgsql as $$
    begin raise exception 'No space left on device' using errcode = '53100'; end $$;
    create or replace trigger refuse_record before insert or update on records
    for each row when (new.kind = 'threads') execute function refuse_record()`);
  console.log('ok');
} else if (mode === 'deleted') {
  // The deletion record the app writes when the user deletes a thread (pg-records.ts)
  await client.query("insert into sync_tombstones (kind, id, deleted_at) values ('threads', $1, $2)", [id, Date.now()]);
  console.log('ok');
} else if (mode === 'restore') {
  // Puts back the record the database refused, as the app held it in memory
  const record = JSON.parse(readFileSync(process.argv[5], 'utf8'));
  await client.query('drop trigger refuse_record on records');
  await client.query("insert into records (account_id, kind, id, rev, pos, data) select account_id, 'threads', $1, $2, 0, $3 from records where kind = 'workspaces' limit 1", [id, record.rev ?? null, JSON.stringify(record)]);
  console.log('ok');
} else {
  const n = async (sql, args = [id]) => (await client.query(sql, args)).rows[0].n;
  console.log(
    JSON.stringify({
      thread: id,
      records: await n("select count(*)::int n from records where kind='threads' and id=$1"),
      deletionRecords: await n("select count(*)::int n from sync_tombstones where kind='threads' and id=$1"),
      conversationRows: await n('select count(*)::int n from thread_logs where thread_id=$1'),
      messages: await n('select count(*)::int n from thread_messages where thread_id=$1'),
    }),
  );
}
await client.end();
