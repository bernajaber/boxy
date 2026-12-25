import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const START = 'one\ntwo\nthree\n';
const FIRST = 'ONE\ntwo\nthree\n';
const BOTH = 'ONE\ntwo\nTHREE\n';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'});

/** A model that makes one edit to a.txt with edit_file, then ends its turn. */
function editor(oldString: string, newString: string) {
  let edited = false;

  return new MockLanguageModelV4({
    doStream: async () => {
      const call = !edited;
      edited = true;

      return {
        stream: new ReadableStream({
          start(c) {
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: `edit-${newString}`,
                toolName: 'edit_file',
                input: JSON.stringify({
                  path: 'a.txt',
                  old_string: oldString,
                  new_string: newString,
                }),
              });
            c.enqueue({
              type: 'finish',
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 1, text: 1, reasoning: 0},
              },
              finishReason: {
                unified: call ? 'tool-calls' : 'stop',
                raw: 'test',
              },
            });

            c.close();
          },
        }),
      };
    },
  });
}

/**
 * A project on `folder` of a repository, and two threads whose agents edited different lines of its a.txt: the first
 * thread `one`, the second `three`.
 */
async function setup(t: TestContext, folder = '.') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'commit-race-')));
  const repo = join(base, 'repo');
  const app = join(repo, folder);
  mkdirSync(app, {recursive: true});
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'core.hooksPath', '.git/hooks');
  mkdirSync(join(repo, '.git', 'hooks'), {recursive: true});
  writeFileSync(join(app, 'a.txt'), START);
  for (const name of ['b.txt', 'gone.txt', 'old.txt'])
    writeFileSync(join(app, name), `${name}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  t.after(async () => {
    await host.dispose(0);
    rmSync(base, {recursive: true, force: true});
  });

  const {context} = host;
  const project = context.store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  const agent = async (oldString: string, newString: string) => {
    const {id} = context.store.createThread(project.id, newString);
    context.store.updateThread(id, {policy: 'auto'});
    context.runtime = () =>
      ({
        model: editor(oldString, newString),
        sandbox: new LocalSandbox({root: app, isolation: 'none'}),
        inputs: {image: true, pdf: false},
        label: 'fake',
      }) as never;

    await (await context.threads.session(id)).run('Edit a.txt');
    // The snapshot at the end of a turn runs git too, which would set off a test's hooks and filters.
    await context.snapshots?.flush([id]);

    return id;
  };

  const first = await agent('one', 'ONE');
  const second = await agent('three', 'THREE');
  assert.equal(readFileSync(join(app, 'a.txt'), 'utf8'), BOTH);

  return {
    host,
    repo,
    app,
    agent,
    first,
    second,
    show: (spec: string) => git(app, 'show', spec),
    script: (path: string, ...lines: string[]) =>
      writeFileSync(
        join(repo, '.git', path),
        ['#!/bin/sh', ...lines, ''].join('\n'),
        {mode: 0o755},
      ),
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function exists(file: string) {
  const deadline = Date.now() + 10_000;

  while (!existsSync(file)) {
    assert.ok(Date.now() < deadline, `Timed out: ${file}`);
    await wait(15);
  }
}

/** Runs `work` while the first thread's commit is held in its pre-commit hook, until `work` waits for the lock. */
async function duringFirstCommit<T>(s: Setup, work: () => Promise<T>) {
  const at = (name: string) => join(s.repo, '.git', name);
  s.script(
    'hooks/pre-commit',
    `test -e '${at('go')}' && exit 0`,
    `touch '${at('in-hook')}'`,
    `until test -e '${at('go')}'; do sleep 0.05; done`,
  );

  const committing = s.host.handlers.commitChanges(s.first, ['a.txt'], 'first');

  await exists(at('in-hook'));

  const locks = s.host.context.gitLocks;
  const run = locks.run.bind(locks);
  const waiting = new Promise<void>(resolve => {
    locks.run = (keys, locked) => {
      resolve();

      return run(keys, locked);
    };
  });

  const working = work();
  await Promise.race([waiting, working]);
  writeFileSync(at('go'), '');
  await committing;

  return working;
}

/**
 * Has a terminal run `command` once, in the middle of the app's own git work: when git reads a.txt's new content, which
 * is after the app planned what to commit and before it commits.
 */
function terminalMeanwhile(s: Setup, command: string) {
  const armed = join(s.repo, '.git', 'armed');
  s.script(
    'terminal',
    `if test -e '${armed}'; then`,
    `  rm '${armed}'`,
    `  (unset GIT_INDEX_FILE; cd '${s.repo}' && ${command}) >&2`,
    'fi',
    'cat',
  );

  git(s.repo, 'config', 'filter.terminal.clean', `'${s.repo}/.git/terminal'`);
  writeFileSync(
    join(s.repo, '.git', 'info', 'attributes'),
    'a.txt filter=terminal\n',
  );

  writeFileSync(armed, '');

  return () => assert.ok(!existsSync(armed), 'the terminal ran');
}

/** Stages the first thread's line of a.txt and a new file, for the terminal to commit. */
function stageFirst(s: Setup) {
  writeFileSync(join(s.app, 'a.txt'), FIRST);
  writeFileSync(join(s.app, 'terminal.txt'), 'new\n');
  git(s.app, 'add', 'a.txt', 'terminal.txt');
  writeFileSync(join(s.app, 'a.txt'), BOTH);
}

test("a commit that waits for another thread's keeps the lines that one committed", async t => {
  const s = await setup(t);

  await duringFirstCommit(s, async () =>
    s.host.handlers.commitChanges(s.second, ['a.txt'], 'second'),
  );

  assert.equal(s.show('HEAD^:a.txt'), FIRST);
  assert.equal(s.show('HEAD:a.txt'), BOTH);
  assert.equal(git(s.repo, 'status', '--porcelain'), '');
});

test("staging for the agent while another thread commits keeps that thread's lines", async t => {
  const s = await setup(t);

  const staging = await duringFirstCommit(s, async () =>
    s.host.handlers.stageForAgent(s.second, ['a.txt'], 'own'),
  );

  assert.deepEqual(staging, {staged: ['a.txt'], otherStaged: []});
  assert.equal(s.show('HEAD:a.txt'), FIRST);
  assert.equal(s.show(':a.txt'), BOTH);
});

test('a commit keeps what a terminal committed after it was planned', async t => {
  const s = await setup(t);
  stageFirst(s);
  const ran = terminalMeanwhile(s, 'git commit -qm terminal');

  await s.host.handlers.commitChanges(s.second, ['a.txt'], 'second');

  ran();
  assert.equal(git(s.repo, 'log', '--format=%s'), 'second\nterminal\ninit\n');
  assert.equal(s.show('HEAD^:a.txt'), FIRST);
  assert.equal(s.show('HEAD:a.txt'), BOTH);
  assert.equal(s.show('HEAD:terminal.txt'), 'new\n');
});

test('staging for the agent keeps what a terminal committed after it was planned', async t => {
  const s = await setup(t);
  stageFirst(s);
  const ran = terminalMeanwhile(s, 'git commit -qm terminal');

  const staging = await s.host.handlers.stageForAgent(
    s.second,
    ['a.txt'],
    'own',
    'include',
  );

  ran();
  assert.deepEqual(staging, {staged: ['a.txt'], otherStaged: []});
  assert.equal(s.show('HEAD:a.txt'), FIRST);
  assert.equal(s.show(':a.txt'), BOTH);
});

test("staging for the agent leaves nothing of the thread's staged when a terminal committed it meanwhile", async t => {
  const s = await setup(t);
  git(s.app, 'add', 'a.txt');
  await s.agent('two', 'TWO');
  writeFileSync(join(s.app, 'b.txt'), 'by hand\n');
  const ran = terminalMeanwhile(s, 'git commit -qm terminal && git add b.txt');

  await assert.rejects(
    async () =>
      s.host.handlers.stageForAgent(s.second, ['a.txt'], 'own', 'include'),
    /nothing to commit/,
  );

  ran();
  assert.equal(s.show('HEAD:a.txt'), BOTH);
  assert.equal(s.show(':a.txt'), BOTH);
  assert.equal(git(s.repo, 'status', '--porcelain'), ' M a.txt\nM  b.txt\n');
});

test('a commit is refused when a terminal commits while its hook runs, and works the next time', async t => {
  const s = await setup(t);
  stageFirst(s);
  const once = join(s.repo, '.git', 'once');
  s.script(
    'hooks/pre-commit',
    `test -e '${once}' && exit 0`,
    `touch '${once}'`,
    'unset GIT_INDEX_FILE',
    'git commit -qm terminal',
  );

  const commit = async () =>
    s.host.handlers.commitChanges(s.second, ['a.txt'], 'second');

  await assert.rejects(commit, /cannot lock ref 'HEAD'/);
  assert.equal(s.show('HEAD:a.txt'), FIRST);

  await commit();
  assert.equal(s.show('HEAD:a.txt'), BOTH);
  assert.equal(s.show('HEAD:terminal.txt'), 'new\n');
});

test('committing the staged files of a subfolder keeps what a terminal committed meanwhile', async t => {
  const s = await setup(t, 'app');
  writeFileSync(join(s.app, 'b.txt'), 'terminal\n');
  writeFileSync(join(s.app, 'old.txt'), 'staged\n');
  await s.host.handlers.stagePaths(s.second, ['old.txt']);
  const armed = join(s.repo, '.git', 'armed');
  // Runs when the app writes its copy of the index, before it commits it.
  s.script(
    'hooks/post-index-change',
    `test -e '${armed}' && test -n "$GIT_INDEX_FILE" || exit 0`,
    `rm '${armed}'`,
    'unset GIT_INDEX_FILE',
    `cd '${s.repo}' && git commit -qm terminal -- app/b.txt`,
  );

  writeFileSync(armed, '');

  await s.host.handlers.commitStaged(s.second, 'staged');

  assert.equal(git(s.repo, 'log', '--format=%s'), 'staged\nterminal\ninit\n');
  assert.equal(s.show('HEAD:./b.txt'), 'terminal\n');
  assert.equal(s.show('HEAD:./old.txt'), 'staged\n');
});

test("a thread's part of a shared file in a subfolder is committed and staged at its own path", async t => {
  // git prints the folder's place in the repository, and a name can start with a space.
  const s = await setup(t, ' app');
  writeFileSync(join(s.repo, 'a.txt'), 'top\n');
  git(s.repo, 'add', 'a.txt');
  git(s.repo, 'commit', '-qm', 'top');
  rmSync(join(s.app, 'gone.txt'));
  renameSync(join(s.app, 'old.txt'), join(s.app, 'renamed.txt'));
  writeFileSync(join(s.app, 'new.txt'), 'new\n');

  await s.host.handlers.commitChanges(
    s.first,
    ['a.txt', 'gone.txt', 'old.txt', 'renamed.txt', 'new.txt'],
    'first',
  );

  assert.equal(
    git(s.repo, 'show', '--name-status', '--format=', 'HEAD'),
    [
      'M\t app/a.txt',
      'D\t app/gone.txt',
      'A\t app/new.txt',
      'R100\t app/old.txt\t app/renamed.txt',
      '',
    ].join('\n'),
  );

  assert.equal(s.show('HEAD:./a.txt'), FIRST);

  assert.deepEqual(
    await s.host.handlers.stageForAgent(s.second, ['a.txt'], 'own'),
    {staged: ['a.txt'], otherStaged: []},
  );

  assert.equal(s.show(':./a.txt'), BOTH);
  assert.equal(git(s.repo, 'diff', '--cached', '--name-only'), ' app/a.txt\n');
});

test('a first commit with every file skipped says there is nothing to commit', async t => {
  const s = await setup(t);
  git(s.repo, 'checkout', '-q', '--orphan', 'fresh');
  git(s.repo, 'rm', '-rfq', '--cached', '.');

  await assert.rejects(
    async () =>
      s.host.handlers.commitChanges(s.second, ['a.txt'], 'none', 'skip'),
    /^Error: There is nothing to commit\.$/,
  );
});
