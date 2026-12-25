import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {listProviders} from '@n8n-werk/core';

import {gitTimeoutMs} from '../src/git/git-host.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {createHost} from '../src/index.ts';
import {threadStarterHost} from '../src/threads/thread-starter.ts';
import {threadWorktreeHost} from '../src/worktrees/thread-move.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** Who commits in a repository of the test. */
const identify = (cwd: string) => {
  git(cwd, 'config', 'user.email', 't@t');
  git(cwd, 'config', 'user.name', 't');
};

const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', file);
};

/** A project whose origin has a commit it doesn't, and takes the connection but answers only once told to. */
async function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'silent-origin-')));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  const mate = join(dir, 'mate');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  identify(work);
  commit(work, 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'clone', '-q', origin, mate);
  identify(mate);
  commit(mate, 'newer');
  git(mate, 'push', '-q');
  git(mate, 'push', '-q', 'origin', 'HEAD:refs/pull/5/head');

  const asked = join(dir, 'asked');
  const answer = join(dir, 'answer');
  const remote = join(dir, 'silent-remote');
  writeFileSync(
    remote,
    [
      '#!/bin/sh',
      `touch '${asked}'`,
      `while test -d '${dir}' && ! test -e '${answer}'; do sleep 0.05; done`,
      'exec git-upload-pack "$@"',
      '',
    ].join('\n'),
    {mode: 0o755},
  );

  git(work, 'config', 'remote.origin.uploadpack', remote);

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  t.after(async () => {
    writeFileSync(answer, '');
    await host.dispose();
    // A snapshot of a finished turn may still be written.
    rmSync(dir, {recursive: true, force: true, maxRetries: 10});
  });

  const {handlers: h, context: ctx} = host;
  await h.createProject({name: 'App', sources: [{kind: 'folder', path: work}]});
  const projectId = ctx.store.activeProjectId!;
  // Opening the project looks at origin too.
  writeFileSync(answer, '');
  await h.checkDefaultBranch(projectId, 'local', true);
  git(work, 'update-ref', 'refs/remotes/origin/main', 'main');
  for (const file of [answer, asked]) rmSync(file, {force: true});

  return {
    h,
    ctx,
    projectId,
    /** The commit a worktree was cut from. */
    head: (id: string) =>
      git(
        ctx.store.project(projectId)!.worktrees!.find(w => w.id === id)!
          .repos[0]!.path,
        'log',
        '-1',
        '--format=%s',
      ),
    async asked() {
      const deadline = Date.now() + 10_000;

      while (!existsSync(asked)) {
        assert.ok(Date.now() < deadline, 'origin was asked');
        await wait(10);
      }
    },
    answer: () => writeFileSync(answer, ''),
    /** New connections are answered. */
    reconnect: () =>
      git(work, 'config', 'remote.origin.uploadpack', 'git-upload-pack'),
    silence: () => {
      for (const file of [answer, asked]) rmSync(file, {force: true});
      git(work, 'update-ref', 'refs/remotes/origin/main', 'main');
    },
  };
}

test('a new worktree is made from what was last fetched when origin does not answer, and says so', async t => {
  const s = await setup(t);
  const made = await s.h.createWorktree(s.projectId, {branch: 'feat'});

  assert.equal(s.head(made.worktreeId!), 'init');
  assert.match(made.warnings.join(), /origin didn't answer/);

  // Back online, the next one to ask doesn't wait for the connection that is still stuck.
  s.reconnect();
  await s.h.checkDefaultBranch(s.projectId, 'local', true);
  const next = await s.h.createWorktree(s.projectId, {branch: 'next'});
  assert.equal(s.head(next.worktreeId!), 'newer');
});

test('a silent origin asked when the project opens does not hold up a new worktree', async t => {
  const s = await setup(t);
  const opening = s.h.checkDefaultBranch(s.projectId, 'local', true);
  await s.asked();
  const made = await s.h.createWorktree(s.projectId, {branch: 'feat'});

  assert.equal(s.head(made.worktreeId!), 'init');
  s.answer();
  assert.ok((await opening).fetched);
});

test('no way of making a worktree holds up other git work in the project while origin is asked', async t => {
  const s = await setup(t);
  const {ctx, h, projectId} = s;
  const credentialId = ctx.settings.addCredential(
    {name: 'A', providerId: 'anthropic', adapter: 'anthropic', apiKey: 'k'},
    listProviders(ctx.catalog),
  );

  ctx.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'M',
        modelId: 'm',
        contextWindow: 200_000,
        reasoning: [],
        credentialId,
      },
    ],
    ctx.catalog,
  );

  ctx.runtime = (() => ({})) as never;

  ctx.startTurn = async () => {};

  await h.updateSettings({featureFlags: {board: true}});
  const thread = ctx.store.createThread(projectId, 'Main task').id;
  const mover = threadWorktreeHost(ctx, thread);
  const starter = threadStarterHost(ctx, thread);
  const move = await mover.plan({action: 'create', branch: 'moved'});
  assert.ok(move.action === 'create');
  const child = await starter.plan({
    title: 'Child',
    prompt: 'Do it',
    branch: 'child',
  });

  const ways: Record<string, () => Promise<unknown>> = {
    'New worktree': async () => h.createWorktree(projectId, {branch: 'new'}),
    'a pull request': async () => h.createWorktree(projectId, {pr: 5}),
    'the board': async () => h.sendToBoard({projectId, title: 'Ship it'}),
    'a thread of an agent': async () =>
      starter.start({domain: 'thread', ...child}),
    'an agent that moves': async () =>
      mover.apply({domain: 'worktree', ...move, carry: false}),
  };

  for (const [way, make] of Object.entries(ways)) {
    const before = ctx.store.project(projectId)!.worktrees?.length ?? 0;
    const making = make();
    await s.asked();
    assert.ok(!ctx.gitLocks.busy(GitLocks.project(projectId, 'local')), way);
    s.answer();
    await making;
    const {worktrees} = ctx.store.project(projectId)!;
    assert.equal(worktrees!.length, before + 1, way);
    assert.equal(s.head(worktrees!.at(-1)!.id), 'newer', way);
    s.silence();
  }
});

test('a fetch that never ends is stopped at some point, and a pull never is', () => {
  assert.ok(gitTimeoutMs(['fetch', '-q', 'origin', 'main']));
  assert.equal(gitTimeoutMs(['pull', '--rebase', '--autostash']), undefined);
});
