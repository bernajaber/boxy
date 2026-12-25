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
