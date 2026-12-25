import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  assertSupportedCluster,
  classifyPostgresDataDir,
  clearStalePid,
  commandMatchesDataDir,
  embeddedPostgresPackageName,
  ensureBinaryExecutable,
  isPostgresCommand,
  startEmbeddedPostgres,
} from '../src/data/pg/local-pg.ts';
import {
  isSysvShmExhaustedError,
  parseIpcsOutput,
  parsePostmasterShm,
  selectOrphanedPostgresShmSegments,
} from '../src/data/pg/sysv-shm.ts';

test('isPostgresCommand handles NUL-delimited Linux /proc cmdline argv[0]', () => {
  assert.equal(
    isPostgresCommand(
      ['/usr/lib/postgresql/17/bin/postgres', '-D', '/tmp/pg'].join('\0'),
    ),
    true,
  );

  assert.equal(
    isPostgresCommand(['/usr/bin/python3', '-c', 'postgres'].join('\0')),
    false,
  );

  assert.equal(
    isPostgresCommand('"C:\\Program Files\\Boxy\\postgres.exe" -D C:\\pg'),
    true,
  );
});

test('commandMatchesDataDir matches exact -D/--pgdata argument and rejects prefix collisions', () => {
  assert.equal(
    commandMatchesDataDir(
      '"C:\\Program Files\\Boxy\\postgres.exe" -D "C:\\data\\pg" -p 5432',
      'C:\\data\\pg',
      'C:\\data\\pg',
    ),
    true,
  );

  assert.equal(
    commandMatchesDataDir(
      '"C:\\Program Files\\Boxy\\postgres.exe" -D "C:\\data\\pg-backup" -p 5432',
      'C:\\data\\pg',
      'C:\\data\\pg',
    ),
    false,
  );

  assert.equal(
    commandMatchesDataDir(
      ['postgres', '--pgdata=/tmp/pg-data', '-p', '5432'].join('\0'),
      '/tmp/pg-data',
      '/tmp/pg-data',
    ),
    true,
  );

  // Unquoted POSIX ps output without exact boundaries or liveCwd returns unknown (preserves lock).
  assert.equal(
    classifyPostgresDataDir(
      '/Applications/Boxy.app/postgres -D /tmp/My Database - backup -p 5432',
      '/tmp/My Database',
      '/tmp/My Database',
    ),
    'unknown',
  );

  // Kernel-verified liveCwd distinguishes spaces + dashes unambiguously on macOS.
  assert.equal(
    classifyPostgresDataDir(
      '/Applications/Boxy.app/postgres -D /tmp/My Database -p 5432',
      '/tmp/My Database',
      '/tmp/My Database',
      '/tmp/My Database',
    ),
    'match',
  );

  assert.equal(
    classifyPostgresDataDir(
      '/Applications/Boxy.app/postgres -D /tmp/My Database - backup -p 5432',
      '/tmp/My Database',
      '/tmp/My Database',
      '/tmp/My Database - backup',
    ),
    'other',
  );

  // Linux /proc/<pid>/cmdline NUL-delimited argv preserves exact boundaries.
  assert.equal(
    classifyPostgresDataDir(
      [
        '/usr/bin/postgres',
        '-D',
        '/tmp/My Database - backup',
        '-p',
        '5432',
      ].join('\0'),
      '/tmp/My Database',
      '/tmp/My Database',
    ),
    'other',
  );

  assert.equal(
    classifyPostgresDataDir(
      '/usr/bin/postgres',
      '/Users/alice/Library/Application Support/Boxy/pg',
      '/Users/alice/Library/Application Support/Boxy/pg',
    ),
    'unknown',
  );
});

test('assertSupportedCluster refuses an old PGlite (Postgres 18) folder with upgrade steps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-old-'));

  try {
    writeFileSync(join(dir, 'PG_VERSION'), '18\n');
    assert.throws(() => assertSupportedCluster(dir), /0\.1\.56 to 0\.1\.78/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('assertSupportedCluster accepts a Postgres 17 folder and an empty one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-ok-'));

  try {
    assertSupportedCluster(dir);
    writeFileSync(join(dir, 'PG_VERSION'), '17\n');
    assertSupportedCluster(dir);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('clearStalePid removes postmaster.pid for a dead process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-dead-'));

  try {
    const pidFile = join(dir, 'postmaster.pid');
    writeFileSync(pidFile, `999999\n${dir}\n`);

    await clearStalePid(dir);
    assert.equal(existsSync(pidFile), false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('clearStalePid removes postmaster.pid for a recycled non-postgres PID without killing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-recycled-'));

  try {
    const pidFile = join(dir, 'postmaster.pid');
    writeFileSync(pidFile, `${process.pid}\n${dir}\n`);

    await clearStalePid(dir);
    assert.equal(existsSync(pidFile), false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('clearStalePid removes a cloned postmaster.pid without stopping the original cluster', async () => {
  const originalDir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-orig-'));
  const clonedDir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-clone-'));
  let cluster: Awaited<ReturnType<typeof startEmbeddedPostgres>> | undefined;

  try {
    cluster = await startEmbeddedPostgres({databaseDir: originalDir});
    const origPidFile = join(originalDir, 'postmaster.pid');
    const origPid = Number(
      readFileSync(origPidFile, 'utf8').split(/\r?\n/, 1)[0]?.trim(),
    );

    // Simulate an APFS clone of a running data folder.
    copyFileSync(origPidFile, join(clonedDir, 'postmaster.pid'));

    await clearStalePid(clonedDir);
    assert.equal(existsSync(join(clonedDir, 'postmaster.pid')), false);

    // Original Postgres must still be alive.
    assert.doesNotThrow(() => process.kill(origPid, 0));
  } finally {
    await cluster?.stop().catch(() => {});
    rmSync(originalDir, {recursive: true, force: true});
    rmSync(clonedDir, {recursive: true, force: true});
  }
});

test('startEmbeddedPostgres stops an orphaned postgres holding the same databaseDir and starts cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-orphan-'));
  mkdirSync(dir, {recursive: true});
  let second: Awaited<ReturnType<typeof startEmbeddedPostgres>> | undefined;

  try {
    // Start a cluster and intentionally drop its handle without calling stop(), simulating a killed server process.
    await startEmbeddedPostgres({databaseDir: dir});
    const orphanPid = Number(
      readFileSync(join(dir, 'postmaster.pid'), 'utf8')
        .split(/\r?\n/, 1)[0]
        ?.trim(),
    );

    assert.ok(Number.isInteger(orphanPid) && orphanPid > 0);
    assert.doesNotThrow(() => process.kill(orphanPid, 0));

    const logs: string[] = [];
    second = await startEmbeddedPostgres({
      databaseDir: dir,
      onLog: line => logs.push(line),
    });

    assert.ok(
      logs.some(l =>
        l.includes(`stopping orphaned postgres (pid ${orphanPid})`),
      ),
      `expected log about stopping orphaned postgres, got: ${JSON.stringify(logs)}`,
    );

    const newPid = Number(
      readFileSync(join(dir, 'postmaster.pid'), 'utf8')
        .split(/\r?\n/, 1)[0]
        ?.trim(),
    );

    assert.notEqual(newPid, orphanPid);
  } finally {
    await second?.stop().catch(() => {});
    rmSync(dir, {recursive: true, force: true});
  }
});

test('classifyPostgresDataDir matches unquoted Windows drive command lines', () => {
  assert.equal(
    classifyPostgresDataDir(
      'C:\\data\\pg\\bin\\postgres.exe -D C:\\data\\pg\\db',
      'C:\\data\\pg\\db',
      'C:\\data\\pg\\db',
    ),
    'match',
  );

  assert.equal(
    classifyPostgresDataDir(
      'C:\\data\\pg\\bin\\postgres.exe -D C:\\other\\db',
      'C:\\data\\pg\\db',
      'C:\\data\\pg\\db',
    ),
    'other',
  );
});

test('embeddedPostgresPackageName resolves platform packages and rejects unsupported pairs', () => {
  assert.equal(
    embeddedPostgresPackageName('win32', 'x64'),
    '@embedded-postgres/windows-x64',
  );

  assert.equal(
    embeddedPostgresPackageName('darwin', 'arm64'),
    '@embedded-postgres/darwin-arm64',
  );

  assert.equal(
    embeddedPostgresPackageName('linux', 'x64'),
    '@embedded-postgres/linux-x64',
  );

  assert.throws(
    () => embeddedPostgresPackageName('win32', 'arm64'),
    /Unsupported platform\/arch/,
  );
});

test('ensureBinaryExecutable is a no-op on win32 and never mutates read-only files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-win-bin-'));
  const fakeExe = join(dir, 'initdb.exe');

  try {
    writeFileSync(fakeExe, 'stub');
    chmodSync(fakeExe, 0o444);

    // Must not call chmod on win32 (would throw EPERM under C:\Program Files).
    await ensureBinaryExecutable(fakeExe, 'win32');
    assert.equal(statSync(fakeExe).mode & 0o777, 0o444);
  } finally {
    chmodSync(fakeExe, 0o644);
    rmSync(dir, {recursive: true, force: true});
  }
});

test('ensureBinaryExecutable skips chmod when already X_OK and adds +x when missing on POSIX', async () => {
  if (process.platform === 'win32') return;

  const dir = mkdtempSync(join(tmpdir(), 'n8n-loop-pg-posix-bin-'));
  const alreadyExec = join(dir, 'already-exec');
  const needsExec = join(dir, 'needs-exec');

  try {
    // Owner-executable only (0o500): already X_OK for current user, so must not chmod to 0o555.
    writeFileSync(alreadyExec, '#!/bin/sh\n');
    chmodSync(alreadyExec, 0o500);
    await ensureBinaryExecutable(alreadyExec, 'darwin');
    assert.equal(statSync(alreadyExec).mode & 0o777, 0o500);

    // Non-executable (0o644): must add execute bits.
    writeFileSync(needsExec, '#!/bin/sh\n');
    chmodSync(needsExec, 0o644);
    await ensureBinaryExecutable(needsExec, 'darwin');
    assert.equal((statSync(needsExec).mode & 0o111) !== 0, true);
  } finally {
    chmodSync(alreadyExec, 0o644);
    rmSync(dir, {recursive: true, force: true});
  }
});

test('parsePostmasterShm extracts key and shmid (including shmid 0) from postmaster.pid line 7', () => {
  const sample = [
    '43885',
    '/tmp/embedded-pg',
    '1798112611',
    '55481',
    '/tmp',
    '127.0.0.1',
    '  241362930 191496203',
    'ready   ',
  ].join('\n');

  assert.deepEqual(parsePostmasterShm(sample), {
    pid: 43885,
    key: 241362930,
    shmid: 191496203,
  });

  const zeroIdSample = [
    '43885',
    '/tmp/embedded-pg',
    '1798112611',
    '55481',
    '/tmp',
    '127.0.0.1',
    '241362930 0',
    'ready   ',
  ].join('\n');

  assert.deepEqual(parsePostmasterShm(zeroIdSample), {
    pid: 43885,
    key: 241362930,
    shmid: 0,
  });

  assert.equal(parsePostmasterShm('43885\n/tmp/embedded-pg\n'), null);
  assert.equal(parsePostmasterShm('1\n2\n3\n4\n5\n6\nnot-a-shm\n'), null);
});

test('isSysvShmExhaustedError matches Postgres SHMMNI / ENOSPC failures only', () => {
  assert.equal(
    isSysvShmExhaustedError(
      'FATAL:  could not create shared memory segment: No space left on device\nDETAIL:  Failed system call was shmget(key=257615653, size=56, 03600).',
    ),
    true,
  );

  assert.equal(
    isSysvShmExhaustedError(
      'Failed system call was shmget(key=123, size=56, 03600): ENOSPC',
    ),
    true,
  );

  assert.equal(
    isSysvShmExhaustedError('could not write file: No space left on device'),
    false,
  );

  assert.equal(
    isSysvShmExhaustedError(
      'FATAL: could not bind IPv4 address: Address already in use',
    ),
    false,
  );
});

test('parseIpcsOutput and selectOrphanedPostgresShmSegments handle macOS ipcs -ma safely', () => {
  const macIpcs = [
    'IPC status from <running system> as of Sun Dec 27 11:12:36 CET 2026',
    'T     ID     KEY        MODE       OWNER    GROUP  CREATOR   CGROUP NATTCH  SEGSZ  CPID  LPID   ATIME    DTIME    CTIME',
    'Shared Memory:',
    // Orphaned 56-byte Postgres segment owned by alice with dead cpid/lpid -> SHOULD select
    'm 297140224 0x0de16617 --rw-------   alice    staff   alice    staff      0     56  76472  76472 19:27:27 19:34:16 19:27:27',
    // Live Postgres segment (nattch=6) -> must NOT select
    'm 191496203 0x0e62e7f2 --rw-------   alice    staff   alice    staff      6     56  43885  43885 12:43:31 11:12:35 12:43:31',
    // Brand-new segment before shmat (dtime=no-entry) -> must NOT select
    'm 191496204 0x0e62e7f3 --rw-------   alice    staff   alice    staff      0     56  43886  43886 no-entry no-entry 11:12:35',
    // Different owner -> must NOT select
    'm 191496205 0x0e62e7f4 --rw-------     bob    staff     bob    staff      0     56  43887  43887 12:43:31 12:44:00 12:43:31',
    // Non-Postgres size (4096) -> must NOT select
    'm 191496206 0x0e62e7f5 --rw-------   alice    staff   alice    staff      0   4096  43888  43888 12:43:31 12:44:00 12:43:31',
    // Already marked for deletion -> must NOT select
    'm 191496207 0x0e62e7f6 D-rw-------   alice    staff   alice    staff      0     56  43889  43889 12:43:31 12:44:00 12:43:31',
    // Detached 56-byte segment whose creator PID is STILL ALIVE -> must NOT select
    'm 191496208 0x0e62e7f7 --rw-------   alice    staff   alice    staff      0     56  99999  76472 12:43:31 12:44:00 12:43:31',
  ].join('\n');

  const parsed = parseIpcsOutput(macIpcs, 'darwin');
  assert.equal(parsed.length, 7);
  assert.equal(parsed[0]?.key, 0x0de16617);

  const orphans = selectOrphanedPostgresShmSegments(parsed, 'alice', 'darwin', {
    isPidAlive: pid => pid === 99999,
  });

  assert.deepEqual(
    orphans.map(s => s.id),
    [297140224],
  );
});

test('parseIpcsOutput and selectOrphanedPostgresShmSegments handle Linux /proc/sysvipc/shm safely', () => {
  const procShm = [
    '       key      shmid perms                  size  cpid  lpid nattch   uid   gid  cuid  cgid      atime      dtime      ctime                   rss                  swap',
    // shmid=0, detached (dtime > 0), dead cpid/lpid -> SHOULD select
    '   5432001          0   600                    56 10001 10001      0  1000  1000  1000  1000 1700000000 1700000010 1700000000                     0                     0',
    // nattch=4 -> must NOT select
    '   5432002      32769   600                    56 10002 10002      4  1000  1000  1000  1000 1700000000 1700000010 1700000000                     0                     0',
    // marked dest (1600) -> must NOT select
    '   5432003      32770  1600                    56 10003 10003      0  1000  1000  1000  1000 1700000000 1700000010 1700000000                     0                     0',
    // different uid (2000) -> must NOT select
    '   5432004      32771   600                    56 10004 10004      0  2000  2000  2000  2000 1700000000 1700000010 1700000000                     0                     0',
    // never detached (dtime=0, racing with fresh shmget) -> must NOT select
    '   5432005      32772   600                    56 10005     0      0  1000  1000  1000  1000          0          0 1700000000                     0                     0',
    // live cpid (99999) -> must NOT select
    '   5432006      32773   600                    56 99999 10006      0  1000  1000  1000  1000 1700000000 1700000010 1700000000                     0                     0',
    // 32-bit PGShmemHeader (40 bytes), detached, dead cpid -> SHOULD select
    '   5432007      32774   600                    40 10007 10007      0  1000  1000  1000  1000 1700000000 1700000010 1700000000                     0                     0',
  ].join('\n');

  const parsed = parseIpcsOutput(procShm, 'linux');
  assert.equal(parsed.length, 7);

  const orphans = selectOrphanedPostgresShmSegments(parsed, 'alice', 'linux', {
    currentUid: 1000,
    isPidAlive: pid => pid === 99999,
  });

  assert.deepEqual(
    orphans.map(s => s.id),
    [0, 32774],
  );
});
