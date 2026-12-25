import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {localBoxes} from '@n8n-werk/sandbox';

import {GitLocks} from '../src/git/git-locks.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function checkout(dir: string) {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  writeFileSync(join(work, '.gitignore'), '.env.local\n');
  writeFileSync(join(work, 'a.txt'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-u', 'origin', 'main');
  git(work, 'push', 'origin', 'main:feature');
  writeFileSync(join(work, '.env.local'), 'API_KEY=abc\nOTHER=2\n');
  writeFileSync(join(work, '.env.example'), 'API_KEY=\n');

  return {origin, work};
}

test('Cloud mirrors Local end to end: setup, branches, worktrees, secrets, moving work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-place-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const {handlers: h, context: ctx} = host;
  await h.createProject({name: 'App', sources: [{kind: 'folder', path: work}]});
  const projectId = ctx.store.activeProjectId!;

  // Secret candidates: the ignored .env.local, not the template.
  const candidates = await h.cloudSecretCandidates(projectId);
  assert.deepEqual(
    candidates.map(c => [c.path, c.count, c.ignored]),
    [['.env.local', 2, true]],
  );

  // Setup is marked done the way the setup thread's first turn would.
  ctx.store.updateCloud(projectId, {
    state: 'ready',
    secretFiles: ['.env.local'],
  });

  assert.equal(
    ctx.workspace().projects.find(p => p.id === projectId)?.cloud?.state,
    'ready',
  );

  // The machine gets the secret file, which never reaches git.
  const machine = ctx.cloud.machine(projectId);
  await machine.ready();
  const env = await machine.exec('cat .env.local; git status --porcelain');
  assert.match(env.output, /API_KEY=abc/);
  assert.doesNotMatch(env.output, /\.env\.local/);

  // Branch picker on Cloud lists and switches branches on the machine only.
  const branches = await h.listBranches(projectId, 'feat', 'cloud');
  assert.ok(
    JSON.stringify(branches).includes('feature'),
    JSON.stringify(branches),
  );

  await h.checkoutLocal(projectId, 'feature', 'cloud');
  assert.match(
    (await machine.exec('git rev-parse --abbrev-ref HEAD')).output,
    /feature/,
  );

  assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  await h.checkoutLocal(projectId, 'main', 'cloud');

  // A cloud worktree lives on the machine.
  const cw = await h.createWorktree(projectId, {
    branch: 'cloud-wt',
    placement: 'cloud',
  });

  const cwId = cw.worktreeId!;
  const stored = ctx.store
    .project(projectId)!
    .worktrees!.find(w => w.id === cwId)!;

  assert.equal(stored.placement, 'cloud');
  const status = await h.getWorktreeStatus(projectId, 'cloud');
  assert.ok(status.worktrees[cwId]);
  const local = await h.getWorktreeStatus(projectId, 'local');
  assert.equal(local.worktrees[cwId], undefined);

  // A local worktree with an unpushed commit and an uncommitted edit goes to the cloud intact.
  const lw = await h.createWorktree(projectId, {branch: 'fix'});
  const lwId = lw.worktreeId!;
  const lwPath = ctx.store
    .project(projectId)!
    .worktrees!.find(w => w.id === lwId)!.repos[0]!.path;

  git(lwPath, 'config', 'user.email', 't@t');
  git(lwPath, 'config', 'user.name', 't');
  writeFileSync(join(lwPath, 'a.txt'), 'two\n');
  git(lwPath, 'commit', '-am', 'local commit');
  writeFileSync(join(lwPath, 'b.txt'), 'draft\n');

  const sent = await h.sendWorktreeToCloud(projectId, lwId);
  assert.match(sent.message, /1 unpushed commit/);
  const sentWt = ctx.store
    .project(projectId)!
    .worktrees!.find(w => w.id === sent.worktreeId)!;

  const cloudPath = sentWt.repos[0]!.path;
  const g = ctx.cloud.git(projectId).g;
  assert.match(
    await g.git(cloudPath, ['log', '--oneline', '-3']),
    /local commit/,
  );

  assert.equal(await g.host.readFile(join(cloudPath, 'b.txt')), 'draft\n');

  // Work done in the cloud comes back to this computer as ordinary commits.
  await g.git(cloudPath, ['add', '-A']);
  await g.git(cloudPath, [
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-m',
    'cloud commit',
  ]);

  const before = git(lwPath, 'rev-parse', 'HEAD');
  const locks = ctx.gitLocks as unknown as {
    repo: GitLocks['repo'];
    users: Map<string, number>;
  };

  let bringing: ReturnType<typeof h.openCloudWorktreeLocally> | undefined;

  // They wait for other git work on the checkout they go to.
  await locks.repo(lwPath, async () => {
    bringing = h.openCloudWorktreeLocally(projectId, sent.worktreeId!);
    while (
      locks.users.get(GitLocks.repo(lwPath)) !== 2 &&
      git(lwPath, 'rev-parse', 'HEAD') === before
    )
      await delay(5);
    assert.equal(git(lwPath, 'rev-parse', 'HEAD'), before);
  });

  const back = await bringing!;
  assert.match(back.message, /Brought \d+ commit/);
  assert.match(git(lwPath, 'log', '--oneline', '-3'), /cloud commit/);

  // Reset removes the machine and the cloud worktrees, leaving Local alone.
  await h.resetCloud(projectId);
  assert.equal(boxes.boxes.size, 0);
  assert.ok(
    !ctx.store
      .project(projectId)!
      .worktrees!.some(w => w.placement === 'cloud'),
  );

  assert.ok(ctx.store.project(projectId)!.worktrees!.some(w => w.id === lwId));

  host.dispose();
});
