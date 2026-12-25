import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  canonicalRemote,
  exportableRemote,
  normalizeRepoIdentity,
  refreshRepoIdentities,
} from '../src/git/repo-identity.ts';
import {fromPortable, toPortable} from '../src/stores/portable-paths.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';

const temp = (prefix: string) =>
  realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

test('remotes get one name however they were cloned, without credentials', () => {
  for (const url of [
    'git@github.com:acme/api.git',
    'https://user:tok3n@GitHub.com/acme/api',
    'ssh://git@github.com/acme/api.git',
    'https://github.com/acme/api.git/',
  ]) {
    assert.equal(canonicalRemote(url), 'github.com/acme/api', url);
  }

  assert.equal(canonicalRemote('/srv/repos/api'), '/srv/repos/api');
  assert.equal(canonicalRemote('file:///srv/api'), 'file:///srv/api');

  assert.equal(
    exportableRemote(
      'https://x-access-token:ghs_123@GitHub.com/n8n-io/n8n.git',
    ),
    'github.com/n8n-io/n8n',
  );

  assert.equal(
    exportableRemote('git@github.com:n8n-io/n8n.git'),
    'github.com/n8n-io/n8n',
  );

  // Raw Git remotes reject relative local paths even when a segment contains a dot.
  assert.equal(exportableRemote('backups.local/private.git'), null);
  assert.equal(exportableRemote('github.com/n8n-io/n8n.git'), null);
  assert.equal(exportableRemote('file:///Users/sam/n8n'), null);
  assert.equal(exportableRemote('/Users/sam/n8n'), null);
  assert.equal(exportableRemote('~/code/n8n'), null);
  assert.equal(exportableRemote('C:\\Users\\sam\\n8n'), null);
  assert.equal(exportableRemote(''), null);

  // Single-label SSH hosts export and round-trip through bundle identity normalization.
  assert.equal(
    exportableRemote('ssh://git@gitlab/team/repo.git'),
    'gitlab/team/repo',
  );

  assert.equal(normalizeRepoIdentity('gitlab/team/repo'), 'gitlab/team/repo');

  assert.equal(
    normalizeRepoIdentity('github.com/n8n-io/n8n.git'),
    'github.com/n8n-io/n8n',
  );

  assert.equal(normalizeRepoIdentity('file:///Users/sam/n8n'), null);
  assert.equal(normalizeRepoIdentity('/Users/sam/n8n'), null);
});

test('paths in the data folder are saved relative to it; others stay as they are', () => {
  const data = '/data/rokura';
  const inside = '/data/rokura/worktrees/p/w/api';
  assert.equal(toPortable(inside, data), '$data/worktrees/p/w/api');
  assert.equal(
    fromPortable('$data/worktrees/p/w/api', '/elsewhere'),
    '/elsewhere/worktrees/p/w/api',
  );

  assert.equal(toPortable('/Users/me/code/api', data), '/Users/me/code/api');
  assert.equal(fromPortable('/Users/me/code/api', data), '/Users/me/code/api');
});

test("a project's folders record which repository they are, and worktree paths move with the data folder", async () => {
  const data = temp('loop-data-');
  const repo = temp('loop-repo-');
  const run = (...args: string[]) =>
    execFileSync('git', args, {cwd: repo, stdio: 'ignore'});

  run('init', '-q', '-b', 'main');
  run(
    '-c',
    'user.email=a@b',
    '-c',
    'user.name=a',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );

  run('remote', 'add', 'origin', 'git@github.com:acme/api.git');

  const store = await WorkspaceStore.open(null, data);
  const project = store.createProject({
    name: 'api',
    sources: [{kind: 'folder', path: repo}],
  });

  await refreshRepoIdentities(store, project.id);
  assert.deepEqual(store.project(project.id)?.sources[0]?.repo, {
    remote: 'github.com/acme/api',
    defaultBranch: 'main',
  });

  // A worktree Rokura keeps in the data folder is saved relative to it…
  const wtPath = path.join(data, 'worktrees', project.id, 'w1', 'api');
  store.project(project.id)!.worktrees = [
    {
      id: 'w1',
      createdAt: 0,
      repos: [{repoRoot: repo, path: wtPath, branch: 'b', baseBranch: 'main'}],
    },
  ];

  store.moveProject(project.id, 0); // any change saves
  await store.flush();
  const saved = readFileSync(path.join(data, 'workspace.json'), 'utf8');
  assert.match(saved, /"\$data\/worktrees\//);
  assert.ok(!saved.includes(wtPath));

  // …and read back as a real path.
  const again = await WorkspaceStore.open(null, data);
  assert.equal(
    again.project(project.id)?.worktrees?.[0]?.repos[0]?.path,
    wtPath,
  );
});
