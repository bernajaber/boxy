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
    isPostgresCommand('"C:\\Program Files\\n8n Werk\\postgres.exe" -D C:\\pg'),
    true,
  );
});

test('commandMatchesDataDir matches exact -D/--pgdata argument and rejects prefix collisions', () => {
  assert.equal(
    commandMatchesDataDir(
      '"C:\\Program Files\\n8n Werk\\postgres.exe" -D "C:\\data\\pg" -p 5432',
      'C:\\data\\pg',
      'C:\\data\\pg',
    ),
    true,
  );

  assert.equal(
    commandMatchesDataDir(
      '"C:\\Program Files\\n8n Werk\\postgres.exe" -D "C:\\data\\pg-backup" -p 5432',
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
      '/Applications/n8n Werk.app/postgres -D /tmp/My Database - backup -p 5432',
      '/tmp/My Database',
      '/tmp/My Database',
    ),
    'unknown',
  );

  // Kernel-verified liveCwd distinguishes spaces + dashes unambiguously on macOS.
  assert.equal(
    classifyPostgresDataDir(
      '/Applications/n8n Werk.app/postgres -D /tmp/My Database -p 5432',
      '/tmp/My Database',
      '/tmp/My Database',
      '/tmp/My Database',
    ),
    'match',
  );

  assert.equal(
    classifyPostgresDataDir(
      '/Applications/n8n Werk.app/postgres -D /tmp/My Database - backup -p 5432',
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
      '/Users/alice/Library/Application Support/n8n Werk/pg',
      '/Users/alice/Library/Application Support/n8n Werk/pg',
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
