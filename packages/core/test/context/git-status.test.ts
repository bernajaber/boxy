import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {Session} from '../../src/index.ts';
import {buildContext} from '../../src/intelligence/context/context-block.ts';
import {
  collapseUntrackedDirs,
  formatGitStatusSnapshot,
  parsePorcelainZ,
  scanGitStatus,
} from '../../src/intelligence/context/git-status.ts';
import {workspaceWatch} from '../../src/intelligence/context/workspace-watch.ts';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

test('parsePorcelainZ and collapseUntrackedDirs collapse untracked-only directories like git status normal', () => {
  const raw =
    [
      '## main...origin/main',
      ' M src/tracked.ts',
      'R  src/new-name.ts',
      'src/old-name.ts',
      '?? src/untracked-in-tracked-dir.ts',
      '?? src/fresh-sub/a.ts',
      '?? src/fresh-sub/b.ts',
      '?? new-dir/deep/one.txt',
      '?? new-dir/deep/two.txt',
      '?? top-level.txt',
    ].join('\0') + '\0';

  const parsed = parsePorcelainZ(raw);
  assert.equal(parsed.branch, '## main...origin/main');

  const collapsed = collapseUntrackedDirs(parsed.entries);
  assert.deepEqual(collapsed, [
    ' M src/tracked.ts',
    'R  src/old-name.ts -> src/new-name.ts',
    '?? src/untracked-in-tracked-dir.ts',
    '?? src/fresh-sub/',
    '?? new-dir/',
    '?? top-level.txt',
  ]);

  const snapshot = formatGitStatusSnapshot({toplevel: '/repo', ...parsed}, 40);

  assert.ok(snapshot.startsWith('Branch: main...origin/main\n'));
  assert.ok(snapshot.includes('?? new-dir/'));
  assert.ok(!snapshot.includes('new-dir/deep/one.txt'));
});

test(
  'git status runs nothing that a repository inside the folder names',
  {skip: process.platform === 'win32'},
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'loop-git-nested-'));
    const program = path.join(mkdtempSync(path.join(tmpdir(), 'out-')), 'run');
    writeFileSync(program, '#!/bin/sh\ntouch "$0.ran"\n', {mode: 0o755});
    const sub = path.join(dir, 'sub');
    git(dir, 'init');
    git(dir, 'init', 'sub');
    git(sub, 'commit', '--allow-empty', '-m', 'one');
    git(dir, 'add', 'sub');
    // Its own say on being looked into, which wins over a setting.
    writeFileSync(
      path.join(dir, '.gitmodules'),
      '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n',
    );

    git(dir, 'add', '.gitmodules');
    git(dir, 'commit', '-m', 'sub');
    git(sub, 'commit', '--allow-empty', '-m', 'two');
    git(sub, 'config', 'core.fsmonitor', program);

    const scan = await scanGitStatus(new LocalSandbox({root: dir}), dir);
    assert.deepEqual(scan?.entries, [{code: ' M', file: 'sub'}]);
    assert.ok(!existsSync(`${program}.ran`));
  },
);

test(
  'a folder that only looks like a bare repository has no git status',
  {skip: process.platform === 'win32'},
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'loop-git-bare-'));
    const program = path.join(mkdtempSync(path.join(tmpdir(), 'out-')), 'run');
    writeFileSync(program, '#!/bin/sh\ntouch "$0.ran"\n', {mode: 0o755});
    const inDir = `--git-dir=${dir}`;
    git(dir, inDir, 'init');
    git(dir, inDir, 'config', 'core.bare', 'false');
    git(dir, inDir, 'config', 'core.worktree', dir);
    git(dir, inDir, 'config', 'core.fsmonitor', program);

    const sandbox = new LocalSandbox({root: dir, isolation: 'none'});
    assert.equal(await scanGitStatus(sandbox, dir), undefined);
    assert.ok(!existsSync(`${program}.ran`));
  },
);

test('concurrent scanGitStatus calls share one in-flight git status invocation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-git-share-'));
  git(dir, 'init', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-m', 'init');
  mkdirSync(path.join(dir, 'untracked-folder'));
  writeFileSync(path.join(dir, 'untracked-folder', 'x.txt'), 'x\n');
  writeFileSync(path.join(dir, 'untracked-folder', 'y.txt'), 'y\n');

  const baseSandbox = new LocalSandbox({root: dir, isolation: 'none'});
  let statusCalls = 0;

  const countingSandbox: LocalSandbox = Object.create(baseSandbox, {
    run: {
      value: async (
        cmd: string,
        args: string[],
        opts: Parameters<LocalSandbox['run']>[2],
      ) => {
        if (cmd === 'git' && args.includes('status')) statusCalls++;

        return baseSandbox.run(cmd, args, opts);
      },
    },
  });

  const watch = workspaceWatch(countingSandbox);

  const [scanA, contextSections] = await Promise.all([
    watch.source.check({moment: 'turn'}),
    buildContext({sandbox: countingSandbox, policy: 'auto'}, {snapshots: true}),
  ]);

  assert.equal(scanA, undefined);
  assert.equal(
    statusCalls,
    1,
    'workspaceWatch and buildContext should share a single in-flight git status scan',
  );

  const gitSection = contextSections.find(s => s.title === 'Git status');
  assert.ok(gitSection);
  assert.ok(gitSection.body.includes('?? untracked-folder/'));
  assert.ok(!gitSection.body.includes('untracked-folder/x.txt'));
});

test('session turn 1 runs collectNotes and buildContext in parallel and shares git status', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-turn1-par-'));
  git(dir, 'init', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-m', 'init');

  const baseSandbox = new LocalSandbox({root: dir, isolation: 'none'});
  let statusCalls = 0;

  const countingSandbox: LocalSandbox = Object.create(baseSandbox, {
    run: {
      value: async (
        cmd: string,
        args: string[],
        opts: Parameters<LocalSandbox['run']>[2],
      ) => {
        if (cmd === 'git' && args.includes('status')) statusCalls++;

        return baseSandbox.run(cmd, args, opts);
      },
    },
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  const chunks: LanguageModelV4StreamPart[] = [
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: 'ok'},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ];

  const model = new MockLanguageModelV4({
    doStream: [{stream: simulateReadableStream({chunks})}],
  });

  const session = new Session({
    model,
    policy: 'auto',
    sandbox: countingSandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});

  assert.equal(
    statusCalls,
    1,
    'turn 1 should only invoke git status once across workspaceWatch and buildContext',
  );

  // Subsequent scan after the first completed starts a fresh scan (not stale-cached).
  const second = await scanGitStatus(countingSandbox, dir);
  assert.ok(second);
  assert.equal(statusCalls, 2);
});

test('the git status shown to the model names a new file in a folder with unchanged committed files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-git-tracked-'));

  const put = (...file: string[]) => {
    mkdirSync(path.join(dir, ...file.slice(0, -1)), {recursive: true});
    writeFileSync(path.join(dir, ...file), 'x\n');
  };

  const shown = async (root: string) => {
    const sandbox = new LocalSandbox({root, isolation: 'none'});
    const context = await buildContext(
      {sandbox, policy: 'auto'},
      {snapshots: true},
    );

    return JSON.stringify(context).match(/\?\? [^\\"]+/g);
  };

  git(dir, 'init', '-b', 'main');
  put('src', 'a.ts');
  put('pkg', 'src', 'a.ts');
  put('src', 'new', 'c.ts');
  // Before the first commit nothing is tracked.
  assert.deepEqual(await shown(dir), ['?? pkg/', '?? src/']);

  git(dir, 'add', 'src/a.ts', 'pkg');
  git(dir, 'commit', '-m', 'init');
  put('src', 'b.ts');
  put('pkg', 'src', 'b.ts');
  put('pkg', 'src', 'new', 'c.ts');

  assert.deepEqual(await shown(dir), [
    '?? pkg/src/b.ts',
    '?? pkg/src/new/',
    '?? src/b.ts',
    '?? src/new/',
  ]);

  assert.deepEqual(await shown(path.join(dir, 'pkg')), [
    '?? pkg/src/b.ts',
    '?? pkg/src/new/',
  ]);
});
