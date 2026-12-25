import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {Client} from 'pg';

import {startEmbeddedPostgres} from '../src/data/pg/local-pg.ts';

/**
 * The password builds before 0.1.97 baked into the source for the bundled superuser. A command that runs as the same
 * user (sandboxed or not) could read it from the shipped source and log in to the local database.
 */
const FORMER_CONSTANT = 'loop-local-pg';

/** Whether `user` can authenticate with `password` on the loopback listener. Closes its own connection either way. */
async function canLogInAs(
  port: number,
  user: string,
  password: string,
): Promise<boolean> {
  const client = new Client({
    host: '127.0.0.1',
    port,
    user,
    password,
    database: 'postgres',
    connectionTimeoutMillis: 5_000,
  });

  try {
    await client.connect();
    await client.end();

    return true;
  } catch {
    await client.end().catch(() => {});

    return false;
  }
}

const canLogIn = (port: number, password: string) =>
  canLogInAs(port, 'postgres', password);

function passwordOf(url: string): string {
  return decodeURIComponent(new URL(url).password);
}

// Windows keeps the former fixed password for now (single-user mode cannot run under its elevated token), so these
// rotation guarantees only hold on macOS and Linux.
const posixOnly = {
  skip:
    process.platform === 'win32' &&
    'Windows keeps the fixed local database password for now',
};

test(
  'the bundled superuser password is not the old hardcoded constant',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pg-pw-'));
    const cluster = await startEmbeddedPostgres({
      databaseDir: dir,
      persistent: false,
    });

    try {
      assert.equal(
        await canLogIn(cluster.port, FORMER_CONSTANT),
        false,
        'a process that only read the source constant must not be able to log in',
      );

      // The app, which holds this start's random password, still connects.
      assert.equal(await canLogIn(cluster.port, passwordOf(cluster.url)), true);
    } finally {
      await cluster.stop();
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test(
  'an existing cluster with the old password and reader login is secured at the next start without losing data',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pg-rot-'));

    try {
      const first = await startEmbeddedPostgres({databaseDir: dir});

      // Put the cluster into the shape an older build left on disk: the superuser on the fixed password, a
      // loop_memory_reader that can log in with a known password, and a row of data to protect.
      const seed = new Client({connectionString: first.url});
      await seed.connect();
      await seed.query('create table sentinel (x int)');
      await seed.query('insert into sentinel values (42)');
      await seed.query(
        "create role loop_memory_reader login password 'reader-known'",
      );

      await seed.query(`alter role postgres password '${FORMER_CONSTANT}'`);
      await seed.end();
      await first.stop();

      const second = await startEmbeddedPostgres({databaseDir: dir});

      try {
        assert.equal(
          await canLogIn(second.port, FORMER_CONSTANT),
          false,
          'the former fixed password must no longer work',
        );

        assert.equal(
          await canLogInAs(second.port, 'loop_memory_reader', 'reader-known'),
          false,
          'the reader role must not be left able to log in with a known password',
        );

        // The data the first start wrote is intact, and the app still connects.
        const read = new Client({connectionString: second.url});
        await read.connect();
        const {rows} = await read.query('select x from sentinel');
        await read.end();
        assert.deepEqual(rows, [{x: 42}]);
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test(
  'the password changes between consecutive starts, so a leaked one stops working',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pg-roll-'));

    try {
      const first = await startEmbeddedPostgres({databaseDir: dir});
      const firstPw = passwordOf(first.url);
      assert.equal(await canLogIn(first.port, firstPw), true);
      await first.stop();

      const second = await startEmbeddedPostgres({databaseDir: dir});

      try {
        assert.notEqual(
          passwordOf(second.url),
          firstPw,
          'the superuser password must change from one start to the next',
        );

        // Nothing but the restart changed the password, so the first start's password no longer working proves it
        // was rotated (not an artefact of the test editing it).
        assert.equal(
          await canLogIn(second.port, firstPw),
          false,
          "the previous start's password must no longer work",
        );

        assert.equal(await canLogIn(second.port, passwordOf(second.url)), true);
      } finally {
        await second.stop();
      }
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test(
  'Postgres does not hold the keys the app was started with',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-pg-env-'));
    process.env.PGENVTEST_API_KEY = 'not-a-real-key';
    const cluster = await startEmbeddedPostgres({databaseDir: dir});

    try {
      const [pid] = readFileSync(join(dir, 'postmaster.pid'), 'utf8').split(
        '\n',
      );

      // As any other process of the user can read it, a sandboxed command included.
      const held =
        process.platform === 'darwin'
          ? execFileSync('ps', ['-Eww', '-o', 'command=', '-p', pid!], {
              encoding: 'utf8',
            })
          : readFileSync(`/proc/${pid}/environ`, 'utf8');

      assert.match(held, /LC_MESSAGES=C/);
      assert.doesNotMatch(held, /not-a-real-key/);
    } finally {
      delete process.env.PGENVTEST_API_KEY;
      await cluster.stop();
      rmSync(dir, {recursive: true, force: true});
    }
  },
);
