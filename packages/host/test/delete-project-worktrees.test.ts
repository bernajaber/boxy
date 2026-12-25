import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {createHost} from '../src/create-host.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import type {StoredWorktree} from '../src/sources.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'protocol.file.allow=always',
      ...args,
    ],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
  ).trim();

/** A host with a workspace to delete, whose worktrees are of the repositories `app` and `lib`. */
async function setup(t: TestContext, {linkedData = false} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-delete-wts-')));
  const dataDir = join(root, 'data');

  if (linkedData) {
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), dataDir);
  } else mkdirSync(dataDir);

  const repo = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    git(path, 'init', '-q', '-b', 'main');
    writeFileSync(join(path, 'a.txt'), 'one');
    writeFileSync(join(path, '.gitignore'), '.env\n.claude/\n');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'init');

    return path;
  };

  const repos = {app: repo('app'), lib: repo('lib')};
  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: memoryStorage(),
  });

  t.after(async () => {
    await host.dispose();
    rmSync(root, {recursive: true, force: true});
  });

  const {store} = host.context;
  const project = store.createProject({name: 'Doomed', sources: []});
  const at = (id: string, name: keyof typeof repos = 'app') =>
    join(dataDir, 'worktrees', project.id, id, name);

  const add = (
    id: string,
    names: (keyof typeof repos)[] = ['app'],
    extra: Partial<StoredWorktree> = {},
  ) => {
    for (const name of names)
      git(repos[name], 'worktree', 'add', '-q', '-b', id, at(id, name));
    const worktree: StoredWorktree = {
      id,
      createdAt: 1,
      repos: names.map(name => ({
        repoRoot: repos[name],
        path: at(id, name),
        branch: id,
        baseBranch: 'main',
      })),
      ...extra,
    };

    store.addWorktree(project.id, worktree);

    return worktree;
  };

  /**
   * Runs a delete, and gives the folders the user is told were kept once its background work is over. That is only said
   * when there are some; without word of it, the assertions show what's wrong.
   */
  const keptBy = async (run: () => void) => {
    const told = new Promise<string[]>(resolve => {
      host.events.subscribe((name, payload) => {
        if (name === 'worktreesKept')
          resolve((payload as {paths: string[]}).paths);
      });

      setTimeout(() => resolve([]), 10_000).unref();
    });

    run();

    return told;
  };

  const deleteProject = () =>
    keptBy(() => host.handlers.deleteProject(project.id));

  return {repos, host, store, project, at, add, keptBy, deleteProject};
}

test('a deleted workspace takes its clean worktrees along, and leaves unsaved work and what is not its own', async t => {
  const {repos, store, project, at, add, deleteProject} = await setup(t);
  add('clean');
  writeFileSync(join(at('clean'), '.env'), 'ignored');

  add('dirty');
  writeFileSync(join(at('dirty'), 'new.txt'), 'only copy');
  add('detached');
  git(at('detached'), 'checkout', '-q', '--detach');
  git(at('detached'), 'commit', '-q', '--allow-empty', '-m', 'no branch');
  add('merging');
  git(at('merging'), 'commit', '-q', '--allow-empty', '-m', 'ahead');
  git(repos.app, 'commit', '-q', '--allow-empty', '-m', 'main moves on');
  git(at('merging'), 'merge', '-q', '--no-commit', '--no-ff', 'main');
  add('hidden');
  writeFileSync(join(at('hidden'), 'a.txt'), 'edited');
  git(at('hidden'), 'update-index', '--assume-unchanged', 'a.txt');
  add('nested');
  const agents = join(at('nested'), '.claude', 'worktrees', 'agent');
  git(at('nested'), 'worktree', 'add', '-q', '-b', 'agent', agents);
  writeFileSync(join(agents, 'new.txt'), 'only copy');
  add('locked');
  git(repos.app, 'worktree', 'lock', at('locked'));

  add('adopted', ['app'], {adopted: true});
  // Recorded twice, once as added from disk.
  store.addWorktree(project.id, {...add('twice'), id: 'again', adopted: true});
  const other = store.createProject({name: 'Stays', sources: []});
  store.addWorktree(other.id, {...add('shared'), id: 'shared-there'});

  const kept = await deleteProject();

  const stay = ['dirty', 'detached', 'merging', 'hidden', 'nested', 'locked'];
  for (const id of [...stay, 'adopted', 'twice', 'shared'])
    assert.ok(existsSync(join(at(id), 'a.txt')), `${id} stays`);
  assert.ok(existsSync(join(at('dirty'), 'new.txt')));
  assert.ok(existsSync(join(agents, 'new.txt')));
  assert.equal(existsSync(at('clean')), false);
  assert.doesNotMatch(git(repos.app, 'worktree', 'list'), /\[clean\]/);
  assert.deepEqual(
    kept,
    [...stay, 'twice', 'shared'].map(id => at(id)),
    'the user is told where they are',
  );
});

test('a worktree another workspace has as its own folder, or a folder in it, stays', async t => {
  const {store, at, add, deleteProject} = await setup(t);
  for (const id of ['whole', 'part', 'clean']) add(id);
  mkdirSync(join(at('part'), 'pkg'));
  for (const id of ['whole', 'part'])
    writeFileSync(join(at(id), '.env'), 'KEY=1');

  store.createProject({
    name: 'Stays',
    sources: [
      {kind: 'folder', path: at('whole')},
      {kind: 'folder', path: join(at('part'), 'pkg')},
    ],
  });

  const kept = await deleteProject();

  assert.equal(existsSync(at('clean')), false);
  assert.ok(existsSync(join(at('whole'), '.env')));
  assert.ok(existsSync(join(at('part'), '.env')));
  assert.deepEqual(kept, [at('whole'), at('part')]);
});

test('a worktree of several repositories goes as a whole, or stays as a whole', async t => {
  const {repos, at, add, deleteProject} = await setup(t);
  const sub = join(repos.lib, '..', 'sub');
  git(repos.lib, 'clone', '-q', repos.app, sub);
  git(repos.lib, 'submodule', 'add', '-q', sub, 'sub');
  git(repos.lib, 'commit', '-qm', 'submodule');

  add('clean', ['app', 'lib']);
  add('dirty', ['app', 'lib']);
  writeFileSync(join(at('dirty', 'lib'), 'new.txt'), 'only copy');
  add('submodule', ['app', 'lib']);
  git(at('submodule', 'lib'), 'submodule', 'update', '-q', '--init');
  add('deinit', ['app', 'lib']);
  git(at('deinit', 'lib'), 'submodule', 'update', '-q', '--init');
  git(at('deinit', 'lib'), 'submodule', 'deinit', '-q', '--all');
  add('locked', ['app', 'lib']);
  git(repos.lib, 'worktree', 'lock', at('locked', 'lib'));
  add('embedded', ['app', 'lib']);
  git(at('embedded', 'lib'), 'clone', '-q', repos.app, 'inner');
  git(at('embedded', 'lib'), 'add', 'inner');
  git(at('embedded', 'lib'), 'commit', '-qm', 'a repository in it');
  // One half was deleted by hand.
  add('half', ['app', 'lib']);
  rmSync(at('half', 'app'), {recursive: true});

  const kept = await deleteProject();
  const stay = ['dirty', 'submodule', 'deinit', 'locked', 'embedded'];

  assert.deepEqual(
    ['clean', 'half', ...stay].map(id => [
      id,
      existsSync(at(id, 'app')),
      existsSync(at(id, 'lib')),
    ]),
    [
      ['clean', false, false],
      ['half', false, false],
      ...stay.map(id => [id, true, true]),
    ],
  );

  assert.deepEqual(
    kept,
    stay.flatMap(id => [at(id, 'app'), at(id, 'lib')]),
  );
});

test('a half-deleted worktree goes too when the data folder is a link', async t => {
  const {at, add, deleteProject} = await setup(t, {linkedData: true});
  add('half', ['app', 'lib']);
  rmSync(at('half', 'app'), {recursive: true});
  add('dirty');
  writeFileSync(join(at('dirty'), 'new.txt'), 'only copy');

  assert.deepEqual(await deleteProject(), [realpathSync(at('dirty'))]);
  assert.equal(existsSync(at('half', 'lib')), false);
});

test('a deleted bot takes its clean worktrees along, and leaves unsaved work', async t => {
  const {host, repos, store, keptBy} = await setup(t);
  const {bots, env} = host.context;
  const bot = bots.save(null, {
    name: 'Mira',
    job: 'Chief of staff.',
    mcpServers: [],
    access: {},
    policy: 'ask',
    routines: [],
  });

  const at = (id: string) =>
    join(env.dataDir, 'worktrees', bot.projectId, id, 'app');

  for (const id of ['clean', 'dirty']) {
    git(repos.app, 'worktree', 'add', '-q', '-b', id, at(id));
    store.addWorktree(bot.projectId, {
      id,
      createdAt: 1,
      repos: [
        {repoRoot: repos.app, path: at(id), branch: id, baseBranch: 'main'},
      ],
    });
  }

  writeFileSync(join(at('dirty'), 'new.txt'), 'only copy');

  assert.deepEqual(await keptBy(() => bots.delete(bot.id)), [at('dirty')]);
  assert.equal(existsSync(at('clean')), false);
  assert.ok(existsSync(join(at('dirty'), 'new.txt')));
});

test('deleting a workspace waits for a worktree operation that is under way, and neither blocks the other', async t => {
  const {host, repos, project, add, at, deleteProject} = await setup(t);
  const {gitLocks} = host.context;
  add('clean');
  add('dirty');
  writeFileSync(join(at('dirty'), 'new.txt'), 'only copy');

  // It has the project's lock, and asks for the repository's once it knows which ones it needs.
  let resolved = () => {};

  const roots = new Promise<void>(resolve => (resolved = resolve));
  let there = false;

  const operation = gitLocks.exclusive(
    GitLocks.project(project.id, 'local'),
    async () => {
      await roots;

      return [GitLocks.repo(repos.app)];
    },
    async () => {
      there = existsSync(at('clean'));
    },
  );

  const deleted = deleteProject();
  resolved();
  await Promise.all([operation, deleted]);

  assert.ok(there, 'the operation still had its worktree');
  assert.equal(existsSync(at('clean')), false);
});
