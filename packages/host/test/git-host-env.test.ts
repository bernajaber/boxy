import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {localGit} from '../src/git/git-host.ts';
import {Git} from '../src/git/git.ts';

/**
 * A repo's own git config can run a program (here `diff.external`). It must not inherit Boxy's secrets: model API keys
 * or the local database URL. git runs on a Unix shell script, so this is a POSIX-only check.
 */
test(
  'a repo git hook does not inherit model keys or the database URL',
  {
    skip: process.platform === 'win32' && 'the hook is a Unix shell script',
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-git-env-'));
    const dumped = join(dir, 'hook-env.txt');
    const hook = join(dir, 'dump-env.sh');
    const pgKey = 'N8N_WERK_LOCAL_PG_URL';
    const apiKey = 'GITENVTEST_API_KEY';
    const pgSecret = 'postgres://postgres:TOPSECRET@127.0.0.1:5432/postgres';
    const apiSecret = 'sk-topsecret';

    const priorPg = process.env[pgKey];
    const priorApi = process.env[apiKey];

    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});

      git('init', '-q');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      writeFileSync(join(dir, 'f.txt'), 'one\n');
      git('add', 'f.txt');
      git('commit', '-qm', 'init');

      // A diff.external program that records the environment it was handed, then modify the file so `git diff` runs it.
      writeFileSync(
        hook,
        `#!/bin/sh\nenv > ${JSON.stringify(dumped)}\nexit 0\n`,
      );

      chmodSync(hook, 0o755);
      git('config', 'diff.external', hook);
      writeFileSync(join(dir, 'f.txt'), 'two\n');

      process.env[pgKey] = pgSecret;
      process.env[apiKey] = apiSecret;

      await localGit.git(dir, ['diff']);

      const seen = readFileSync(dumped, 'utf8');
      // The hook ran (so the assertions below are meaningful) ...
      assert.match(seen, /^PATH=/m);
      // ... but neither secret reached it.
      assert.equal(
        seen.includes(pgSecret),
        false,
        'the local database URL must not reach a repo git hook',
      );

      assert.equal(
        seen.includes(apiSecret),
        false,
        'a model API key must not reach a repo git hook',
      );
    } finally {
      if (priorPg === undefined) delete process.env[pgKey];
      else process.env[pgKey] = priorPg;
      if (priorApi === undefined) delete process.env[apiKey];
      else process.env[apiKey] = priorApi;
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test(
  'host git keeps English messages under non-English locales while preserving UTF-8 LC_CTYPE',
  {
    skip: process.platform === 'win32' && 'POSIX locale semantics test',
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-git-locale-'));
    const prevLanguage = process.env.LANGUAGE;
    const prevLcAll = process.env.LC_ALL;
    const prevLcCtype = process.env.LC_CTYPE;
    const prevLcMessages = process.env.LC_MESSAGES;

    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});

      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      writeFileSync(join(dir, 'café-ação.txt'), 'olá\n');
      git('add', '.');
      git('commit', '-qm', 'init');

      process.env.LANGUAGE = 'pt_BR';
      process.env.LC_ALL = 'pt_BR.UTF-8';
      delete process.env.LC_CTYPE;
      delete process.env.LC_MESSAGES;

      const repo = new Git(localGit);
      assert.equal(await repo.revListCount(dir, 'nonexistent..HEAD'), null);

      await assert.rejects(
        localGit.gitRaw(dir, ['rev-list', '--count', 'nonexistent..HEAD']),
        /unknown revision|ambiguous argument/i,
      );

      // UTF-8 LC_CTYPE must be preserved so accented filenames are handled without corruption.
      writeFileSync(join(dir, 'café-ação.txt'), 'atualizado\n');
      const status = await localGit.gitRaw(dir, [
        '-c',
        'core.quotepath=false',
        'status',
        '--porcelain',
      ]);

      assert.match(status, /café-ação\.txt/);

      // Verify the actual locale env passed to git hooks/subprocesses.
      const dumped = join(dir, 'locale-env.txt');
      const hook = join(dir, 'dump-locale.sh');
      writeFileSync(
        hook,
        `#!/bin/sh\nenv > ${JSON.stringify(dumped)}\nexit 0\n`,
      );

      chmodSync(hook, 0o755);
      git('config', 'diff.external', hook);
      await localGit.git(dir, ['diff']);

      const seen = readFileSync(dumped, 'utf8');
      assert.match(seen, /^LC_MESSAGES=C$/m);
      assert.match(seen, /^LANGUAGE=C$/m);
      assert.match(seen, /^LC_CTYPE=pt_BR\.UTF-8$/m);
      assert.doesNotMatch(seen, /^LC_ALL=/m);
    } finally {
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
      if (prevLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLcAll;
      if (prevLcCtype === undefined) delete process.env.LC_CTYPE;
      else process.env.LC_CTYPE = prevLcCtype;
      if (prevLcMessages === undefined) delete process.env.LC_MESSAGES;
      else process.env.LC_MESSAGES = prevLcMessages;
      rmSync(dir, {recursive: true, force: true});
    }
  },
);
