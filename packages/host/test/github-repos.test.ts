import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';

import {
  cloneGitHubRepo,
  createWorkspaceFolder,
  type ExecRunner,
  listGitHubRepos,
  parseGitHubReposJson,
  repoNameFromUrl,
  resolveChildDir,
  sanitizeFolderName,
} from '../src/git/github-repos';

const dirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'werk-gh-repos-'));
  dirs.push(dir);

  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, {recursive: true, force: true});
  }
});

describe('sanitizeFolderName', () => {
  it('turns names into clean single folder segments', () => {
    assert.equal(sanitizeFolderName('Q1 Launch'), 'Q1-Launch');
    assert.equal(
      sanitizeFolderName('  my / nested \\ folder  '),
      'my-nested-folder',
    );

    assert.equal(sanitizeFolderName('...'), '');
    assert.equal(sanitizeFolderName('..'), '');
    assert.equal(sanitizeFolderName('   '), '');
    assert.equal(sanitizeFolderName('n8n-cloud.v2'), 'n8n-cloud.v2');
  });
});

describe('repoNameFromUrl', () => {
  it('extracts repo names from HTTPS and SSH URLs', () => {
    assert.equal(repoNameFromUrl('https://github.com/n8n-io/n8n.git'), 'n8n');
    assert.equal(repoNameFromUrl('https://github.com/n8n-io/n8n/'), 'n8n');
    assert.equal(
      repoNameFromUrl('git@github.com:n8n-io/n8n-cloud.git'),
      'n8n-cloud',
    );

    assert.equal(
      repoNameFromUrl('ssh://git@github.com/org/my-repo.git'),
      'my-repo',
    );
  });
});

describe('parseGitHubReposJson', () => {
  it('parses valid repos and skips malformed entries', () => {
    const raw = JSON.stringify([
      {
        full_name: 'n8n-io/n8n',
        name: 'n8n',
        owner: {login: 'n8n-io'},
        clone_url: 'https://github.com/n8n-io/n8n.git',
        private: false,
        pushed_at: '2026-12-24T10:00:00Z',
      },
      {bad: true},
      {
        full_name: 'n8n-io/private-app',
        name: 'private-app',
        html_url: 'https://github.com/n8n-io/private-app',
        private: true,
        updated_at: '2026-12-23T08:00:00Z',
      },
    ]);

    const repos = parseGitHubReposJson(raw);
    assert.equal(repos.length, 2);
    assert.deepEqual(repos[0], {
      fullName: 'n8n-io/n8n',
      owner: 'n8n-io',
      name: 'n8n',
      url: 'https://github.com/n8n-io/n8n.git',
      isPrivate: false,
      updatedAt: '2026-12-24T10:00:00Z',
    });

    assert.equal(repos[1]?.owner, 'n8n-io');
    assert.equal(repos[1]?.url, 'https://github.com/n8n-io/private-app.git');
    assert.equal(repos[1]?.isPrivate, true);
  });
});

describe('listGitHubRepos', () => {
  it('returns connected repos and App data default paths', async () => {
    const dataDir = makeTmpDir();
    const exec: ExecRunner = async () => ({
      stdout: JSON.stringify([
        {
          full_name: 'n8n-io/werk',
          name: 'werk',
          owner: {login: 'n8n-io'},
          clone_url: 'https://github.com/n8n-io/werk.git',
          private: true,
          pushed_at: '2026-12-24T11:00:00Z',
        },
      ]),
      stderr: '',
    });

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'connected');
    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0]?.fullName, 'n8n-io/werk');
    assert.equal(result.defaultCloneDir, path.join(dataDir, 'repos'));
    assert.equal(result.defaultWorkspaceDir, path.join(dataDir, 'workspaces'));
  });

  it('classifies missing gh binary as missing', async () => {
    const dataDir = makeTmpDir();

    const exec: ExecRunner = async () => {
      const err = new Error('spawn gh ENOENT') as Error & {code: string};
      err.code = 'ENOENT';
      throw err;
    };

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'missing');
    assert.deepEqual(result.repos, []);
  });

  it('classifies unauthenticated gh as unauthenticated', async () => {
    const dataDir = makeTmpDir();

    const exec: ExecRunner = async () => {
      const err = new Error('exit 4') as Error & {code: number; stderr: string};
      err.code = 4;
      err.stderr =
        'You are not logged into any GitHub hosts. Run gh auth login.';

      throw err;
    };

    const result = await listGitHubRepos(dataDir, exec);
    assert.equal(result.status, 'unauthenticated');
    assert.deepEqual(result.repos, []);
  });
});

describe('createWorkspaceFolder', () => {
  it('creates a folder in App data by default', () => {
    const dataDir = makeTmpDir();
    const created = createWorkspaceFolder(dataDir, {name: 'Q1 Launch'});
    assert.equal(created, path.join(dataDir, 'workspaces', 'Q1-Launch'));
    assert.equal(existsSync(created), true);
  });

  it('creates a folder in a custom parent directory', () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const created = createWorkspaceFolder(dataDir, {
      name: 'notes',
      parentDir: customParent,
    });

    assert.equal(created, path.join(customParent, 'notes'));
    assert.equal(existsSync(created), true);
  });

  it('rejects empty/invalid folder names', () => {
    const dataDir = makeTmpDir();
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: '...'}),
      /valid folder name/i,
    );
  });

  it('rejects when a file or directory already exists at the target path', () => {
    const dataDir = makeTmpDir();
    const parent = makeTmpDir();
    writeFileSync(path.join(parent, 'taken'), 'hello');
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: 'taken', parentDir: parent}),
      /already exists/i,
    );

    createWorkspaceFolder(dataDir, {name: 'notes', parentDir: parent});
    assert.throws(
      () => createWorkspaceFolder(dataDir, {name: 'notes', parentDir: parent}),
      /already exists/i,
    );
  });

  it('allows filesystem root as a parent directory', () => {
    assert.equal(resolveChildDir('/', 'repo'), '/repo');
  });
});

describe('cloneGitHubRepo', () => {
  it('clones into App data by default using -- separator', async () => {
    const dataDir = makeTmpDir();
    const calls: {cmd: string; args: readonly string[]}[] = [];

    const exec: ExecRunner = async (cmd, args) => {
      calls.push({cmd, args});

      return {stdout: '', stderr: ''};
    };

    const target = await cloneGitHubRepo(
      dataDir,
      {url: 'https://github.com/n8n-io/n8n.git'},
      exec,
    );

    assert.equal(target, path.join(dataDir, 'repos', 'n8n'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cmd, 'git');
    assert.deepEqual(calls[0]?.args, [
      'clone',
      '--',
      'https://github.com/n8n-io/n8n.git',
      target,
    ]);
  });

  it('rejects invalid URLs and option-injection strings', async () => {
    const dataDir = makeTmpDir();
    const exec: ExecRunner = async () => ({stdout: '', stderr: ''});

    await assert.rejects(
      () => cloneGitHubRepo(dataDir, {url: '--upload-pack=evil'}, exec),
      /valid Git repository URL/i,
    );

    await assert.rejects(
      () => cloneGitHubRepo(dataDir, {url: 'file:///etc/passwd'}, exec),
      /valid Git repository URL/i,
    );
  });

  it('uses gh repo clone when githubRepo is supplied so configured protocol is respected', async () => {
    const dataDir = makeTmpDir();
    const calls: {cmd: string; args: readonly string[]}[] = [];

    const exec: ExecRunner = async (cmd, args) => {
      calls.push({cmd, args});

      return {stdout: '', stderr: ''};
    };

    const target = await cloneGitHubRepo(
      dataDir,
      {
        url: 'https://github.com/n8n-io/n8n-private.git',
        githubRepo: 'n8n-io/n8n-private',
      },
      exec,
    );

    assert.equal(target, path.join(dataDir, 'repos', 'n8n-private'));
    assert.equal(calls[0]?.cmd, 'gh');
    assert.deepEqual(calls[0]?.args, [
      'repo',
      'clone',
      'n8n-io/n8n-private',
      target,
    ]);
  });

  it('leaves an existing empty destination directory intact if clone fails', async () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const existing = createWorkspaceFolder(dataDir, {
      name: 'n8n',
      parentDir: customParent,
    });

    await assert.rejects(
      () =>
        cloneGitHubRepo(
          dataDir,
          {url: 'https://github.com/n8n-io/n8n.git', parentDir: customParent},
          async () => {
            throw new Error('git not found');
          },
        ),
      /git not found/i,
    );

    assert.equal(existsSync(existing), true);
  });

  it('refuses to overwrite a non-empty existing directory', async () => {
    const dataDir = makeTmpDir();
    const customParent = makeTmpDir();
    const existing = createWorkspaceFolder(dataDir, {
      name: 'n8n',
      parentDir: customParent,
    });

    writeFileSync(path.join(existing, 'README.md'), 'hi');

    await assert.rejects(
      () =>
        cloneGitHubRepo(
          dataDir,
          {url: 'https://github.com/n8n-io/n8n.git', parentDir: customParent},
          async () => ({stdout: '', stderr: ''}),
        ),
      /already exists/i,
    );
  });
});
