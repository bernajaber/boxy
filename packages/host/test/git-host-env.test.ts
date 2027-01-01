import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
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
import {realHost} from './real-host.ts';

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

function availableUtf8Locale(): string {
  for (const candidate of ['pt_BR.UTF-8', 'en_US.UTF-8', 'C.UTF-8', 'UTF-8']) {
    try {
      const charmap = execFileSync('locale', ['charmap'], {
        encoding: 'utf8',
        env: {...process.env, LC_ALL: candidate},
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();

      if (charmap === 'UTF-8') return candidate;
    } catch {
      // Try next candidate.
    }
  }

  return 'C.UTF-8';
}

test(
  'host git keeps English messages under non-English locales while preserving UTF-8 LC_CTYPE',
  {
    skip: process.platform === 'win32' && 'POSIX locale semantics test',
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-git-locale-'));
    const utf8Locale = availableUtf8Locale();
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
      process.env.LC_ALL = utf8Locale;
      delete process.env.LC_CTYPE;
      delete process.env.LC_MESSAGES;

      await assert.rejects(
        localGit.gitRaw(dir, ['rev-list', '--count', 'nonexistent..HEAD']),
        /unknown revision|bad revision|ambiguous argument/i,
      );

      const repo = new Git(localGit);
      assert.equal(await repo.revListCount(dir, 'nonexistent..HEAD'), null);

      // Record only the four locale variables and a real LC_CTYPE-sensitive check (`locale charmap`) so unrelated
      // inherited environment variables or credentials can never appear in test output on failure.
      const dumped = join(dir, 'locale-env.txt');
      const hook = join(dir, 'dump-locale.sh');
      writeFileSync(
        hook,
        [
          '#!/bin/sh',
          `printf 'LC_MESSAGES=%s\\nLANGUAGE=%s\\nLC_CTYPE=%s\\nLC_ALL_SET=%s\\nCHARMAP=%s\\n' \\`,
          '  "$LC_MESSAGES" "$LANGUAGE" "$LC_CTYPE" "${LC_ALL+yes}" "$(locale charmap)" \\',
          `  > ${JSON.stringify(dumped)}`,
          'exit 0',
        ].join('\n') + '\n',
      );

      chmodSync(hook, 0o755);
      git('config', 'diff.external', hook);
      writeFileSync(join(dir, 'café-ação.txt'), 'atualizado\n');
      await localGit.git(dir, ['diff']);

      const seen = readFileSync(dumped, 'utf8');
      assert.match(seen, /^LC_MESSAGES=C$/m);
      assert.match(seen, /^LANGUAGE=C$/m);
      assert.equal(seen.includes(`LC_CTYPE=${utf8Locale}\n`), true, seen);
      assert.match(seen, /^LC_ALL_SET=$/m);
      assert.match(seen, /^CHARMAP=UTF-8$/m);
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

test(
  'host git forces English on a genuinely translating pt_BR git installation',
  {
    skip: process.platform === 'win32' && 'POSIX locale semantics test',
  },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-git-ptbr-'));
    const utf8Locale = availableUtf8Locale();
    const prevLanguage = process.env.LANGUAGE;
    const prevLcAll = process.env.LC_ALL;

    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});

      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      writeFileSync(join(dir, 'a.txt'), 'one\n');
      git('add', '.');
      git('commit', '-qm', 'init');

      process.env.LANGUAGE = 'pt_BR';
      process.env.LC_ALL = utf8Locale;

      let rawStderr = '';

      try {
        execFileSync(
          'git',
          ['-C', dir, 'rev-list', '--count', 'nonexistent..HEAD'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
      } catch (err) {
        rawStderr = String((err as {stderr?: string}).stderr ?? '');
      }

      if (!/argumento ambíguo|revisão desconhecida/i.test(rawStderr)) {
        if (process.env.BOXY_REQUIRE_PT_BR === '1') {
          assert.fail(
            `BOXY_REQUIRE_PT_BR=1 but unwrapped git did not emit Portuguese diagnostic: ${rawStderr}`,
          );
        }

        t.skip('host git does not include pt_BR translations');

        return;
      }

      assert.match(rawStderr, /argumento ambíguo|revisão desconhecida/i);

      await assert.rejects(
        localGit.gitRaw(dir, ['rev-list', '--count', 'nonexistent..HEAD']),
        /unknown revision|bad revision|ambiguous argument/i,
      );
    } finally {
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
      if (prevLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLcAll;
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test(
  'fake-model host session attaches DENIED_HINT on localized blocked git branch -m and omits it on ordinary failures',
  {
    skip:
      !(process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) &&
      'requires macOS Seatbelt sandbox',
  },
  async t => {
    const s = await realHost(t, {isolation: 'seatbelt'});
    const utf8Locale = availableUtf8Locale();

    const git = (...args: string[]) =>
      execFileSync('git', ['-C', s.folder, ...args], {stdio: 'ignore'});

    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    writeFileSync(join(s.folder, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    git('branch', 'one');

    const prevLanguage = process.env.LANGUAGE;
    const prevLcAll = process.env.LC_ALL;
    process.env.LANGUAGE = 'pt_BR';
    process.env.LC_ALL = utf8Locale;

    try {
      let rawStderr = '';

      try {
        execFileSync(
          'git',
          ['-C', s.folder, 'rev-list', '--count', 'nonexistent..HEAD'],
          {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
        );
      } catch (err) {
        rawStderr = String((err as {stderr?: string}).stderr ?? '');
      }

      if (!/argumento ambíguo|revisão desconhecida/i.test(rawStderr)) {
        if (process.env.BOXY_REQUIRE_PT_BR === '1') {
          assert.fail(
            `BOXY_REQUIRE_PT_BR=1 but host git did not emit Portuguese diagnostic: ${rawStderr}`,
          );
        }

        t.skip('host git does not include pt_BR translations');

        return;
      }

      const threadId = s.ctx.store.createThread(
        s.project.id,
        'Locale hint',
        s.modelId,
      ).id;

      s.ctx.store.updateThread(threadId, {policy: 'auto'});

      const toolOutputs: string[] = [];
      s.ctx.events.subscribe((name, payload) => {
        if (name !== 'event') return;
        const ev = payload as {
          type?: string;
          sessionId?: string;
          output?: string;
        };

        if (
          ev.sessionId === threadId &&
          ev.type === 'tool.finished' &&
          typeof ev.output === 'string'
        ) {
          toolOutputs.push(ev.output);
        }
      });

      const runOne = async (command: string, label: string) => {
        const before = toolOutputs.length;
        s.model.call = {
          toolName: 'run_script',
          input: {
            title: label,
            code: `return await sh(${JSON.stringify(command)});`,
          },
        };

        await s.ctx.startTurn(threadId, {text: label, attachments: []});
        await s.until(() => toolOutputs.length > before && s.quiet(threadId));

        return toolOutputs[before]!;
      };

      const deniedOutput = await runOne(
        'git branch -m one two',
        'rename branch',
      );

      assert.match(
        deniedOutput,
        /não foi possível bloquear o arquivo de configuração\s+\.git\/config/i,
      );

      assert.match(deniedOutput, /The sandbox may have blocked this:/);

      const unknownRefOutput = await runOne('git log none', 'bad revision');
      assert.match(unknownRefOutput, /"exitCode":128/);
      assert.match(unknownRefOutput, /argumento ambíguo|revisão desconhecida/i);
      assert.doesNotMatch(
        unknownRefOutput,
        /The sandbox may have blocked this:/,
      );

      writeFileSync(join(s.folder, '.git', 'config'), '[core\n');
      const malformedOutput = await runOne('git status', 'malformed config');
      assert.match(malformedOutput, /"exitCode":128/);
      assert.match(malformedOutput, /\.git\/config/i);
      assert.doesNotMatch(
        malformedOutput,
        /The sandbox may have blocked this:/,
      );
    } finally {
      if (prevLanguage === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = prevLanguage;
      if (prevLcAll === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = prevLcAll;
    }
  },
);
