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
import path from 'node:path';
import {after, test} from 'node:test';

import {LocalSandbox} from '../src/index.ts';
import {seatbeltAvailable} from '../src/seatbelt.ts';

// Real commands under the real sandbox. Temp folders are always writable, so nothing here may be in one.
const scratch = realpathSync(
  mkdtempSync(path.join(import.meta.dirname, '../node_modules/.sandbox-')),
);

const home = path.join(scratch, 'home');
mkdirSync(home);
process.env.HOME = home;
// Without this, git run in a broken test repository would go on to use the one this file is in.
process.env.GIT_CEILING_DIRECTORIES = scratch;
after(() => rmSync(scratch, {recursive: true, force: true}));

const mac = {skip: !seatbeltAvailable()};

function folder(name: string): string {
  return mkdtempSync(path.join(scratch, `${name}-`));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
  );
}

function repository(): string {
  const repo = folder('repo');
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');

  return repo;
}

function worktree(): {repo: string; root: string; record: string} {
  const repo = repository();
  const root = path.join(folder('wt'), 'feature');
  git(repo, 'worktree', 'add', '-q', root);

  return {repo, root, record: path.join(repo, '.git/worktrees/feature')};
}

/** Runs `command` in the sandbox of a thread that works in `root`. */
async function run(root: string, command: string) {
  return new LocalSandbox({root, isolation: 'seatbelt'}).exec(command);
}

async function blocked(root: string, file: string) {
  await run(root, `echo x > '${file}'`);
  assert.ok(!existsSync(file), `wrote ${file}`);
}

test(
  'a .git file gives no write access to the folder it names',
  mac,
  async () => {
    const root = folder('app');
    const outside = folder('outside');
    await blocked(root, path.join(outside, 'control'));

    for (const target of ['/', outside]) {
      writeFileSync(path.join(root, '.git'), `gitdir: ${target}\n`);
      await blocked(root, path.join(outside, 'file'));
    }
  },
);

test(
  'a worktree can commit, and its commondir gives no more access',
  mac,
  async () => {
    const {root, record} = worktree();
    const outside = folder('outside');

    const commit = await run(
      root,
      'echo a > a && git add a && git -c user.name=t -c user.email=t@t commit -qm a',
    );

    assert.equal(commit.exitCode, 0, commit.output);
    assert.equal(git(root, 'log', '-1', '--format=%s').trim(), 'a');

    writeFileSync(path.join(record, 'commondir'), `${outside}\n`);
    await blocked(root, path.join(outside, 'file'));
  },
);

test(
  'a cache folder made as a link gives no access to where it points',
  mac,
  async () => {
    const root = folder('app');
    const outside = folder('outside');
    await run(root, `ln -s '${outside}' "$HOME/.uv"`);
    await blocked(root, path.join(outside, 'file'));
    rmSync(path.join(home, '.uv'), {force: true});
  },
);
