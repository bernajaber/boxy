import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {listProviders} from '@n8n-werk/core';
import {CloudSandbox, localBoxes} from '@n8n-werk/sandbox';

import {CloudGit} from '../src/cloud/cloud-git';
import {createHost} from '../src/create-host';
import {testEnv} from './host-env';

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRepo(dir: string): string {
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  execFileSync('git', ['init', '--bare', origin]);
  execFileSync('git', ['clone', origin, seed]);
  execFileSync('git', ['-C', seed, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'Test']);
  writeFileSync(join(seed, 'hello.txt'), 'hello cloud world\n');
  // 1x1 transparent PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );

  writeFileSync(join(seed, 'dot.png'), png);
  execFileSync('git', ['-C', seed, 'add', '.']);
  execFileSync('git', ['-C', seed, 'commit', '-m', 'init']);
  execFileSync('git', ['-C', seed, 'push', 'origin', 'HEAD:main']);
  execFileSync('git', [
    '-C',
    origin,
    'symbolic-ref',
    'HEAD',
    'refs/heads/main',
  ]);

  return origin;
}

test('cloud file handlers list, search, read text and images from the cloud sandbox', async () => {
  const dir = tempDir('loop-cloud-files-');
  const boxRoot = join(dir, 'boxes');
  const boxes = localBoxes(boxRoot);
  // Like Daytona's download, a text read drops the byte order mark.
  let reachable = true;
  const provider = {
    ...boxes,
    stat: async (id: string, abs: string) => {
      if (!reachable) throw new Error('The sandbox did not answer.');

      return boxes.stat(id, abs);
    },
    readFile: async (id: string, abs: string) =>
      new TextDecoder().decode(await boxes.readBytes(id, abs)),
  };

  const origin = makeRepo(dir);

  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: provider,
      cloudOnly: true,
      featureFlags: {cloud: true},
    },
  });

  try {
    host.context.settings.update({
      daytonaApiKey: 'test-key',
      gitToken: 'ghp_testtoken',
    });

    await host.handlers.createProject({
      name: 'demo',
      sources: [{kind: 'repo', url: `file://${origin}`}],
    });

    const projectId = host.context.store.activeProjectId!;
    const thread = host.context.store.createThread(
      projectId,
      'Cloud files',
      undefined,
      undefined,
      'cloud',
    );

    host.context.activate(projectId, thread.id);

    // Root listing returns the mounted repo name.
    const roots = await host.handlers.listDir('');
    assert.deepEqual(roots, [{name: 'origin', dir: true}]);

    // Listing inside the repo wakes the cloud sandbox and lists files.
    const entries = await host.handlers.listDir('origin');
    assert.ok(entries.some(e => e.name === 'hello.txt' && !e.dir));
    assert.ok(entries.some(e => e.name === 'dot.png' && !e.dir));

    // File search finds hello.txt.
    const foundFiles = await host.handlers.searchFiles('', 'hello');
    assert.ok(foundFiles.includes('origin/hello.txt'));

    // Code search finds the line in hello.txt.
    const matches = await host.handlers.searchCode('', 'cloud world');
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.path, 'origin/hello.txt');
    assert.equal(matches[0]!.line, 1);

    // Reading text and images both work on cloud.
    const textFile = await host.handlers.readFile('origin/hello.txt');
    assert.equal(textFile.type, 'text');
    assert.equal(textFile.text, 'hello cloud world\n');

    // A saved file keeps its byte order mark; one that isn't UTF-8 is refused, as its characters would be damaged.
    const file = join(provider.workdir, 'origin', 'old.txt');
    writeFileSync(file, '\uFEFFone\n');
    const marked = await host.handlers.readFile('origin/old.txt');
    assert.ok(marked.type === 'text');
    const saved = await host.handlers.saveFile(
      'origin/old.txt',
      marked.text.replace('one', 'two'),
      marked.text,
    );

    assert.equal(saved.saved, true);
    assert.equal(readFileSync(file, 'utf8'), '\uFEFFtwo\n');

    const latin1 = Buffer.from('café\n', 'latin1');
    writeFileSync(file, latin1);
    const shown = await host.handlers.readFile('origin/old.txt');
    assert.ok(shown.type === 'text');
    await assert.rejects(
      async () => host.handlers.saveFile('origin/old.txt', 'x', shown.text),
      /origin\/old\.txt isn't UTF-8/,
    );

    assert.deepEqual(readFileSync(file), latin1);

    // A file that can't be looked up isn't a missing one: creating it would write over what it holds.
    reachable = false;
    await assert.rejects(
      async () => host.handlers.findFile('origin/hello.txt'),
      /did not answer/,
    );

    await assert.rejects(
      async () => host.handlers.saveFile('origin/hello.txt', 'mine\n', null),
      /did not answer/,
    );

    reachable = true;
    assert.equal(
      readFileSync(join(provider.workdir, 'origin', 'hello.txt'), 'utf8'),
      'hello cloud world\n',
    );

    const imgFile = await host.handlers.readFile('origin/dot.png');
    assert.equal(imgFile.type, 'image');
    assert.ok(imgFile.url.startsWith('data:image/png;base64,'));
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('localBoxes streaming exec supports onChunk and AbortSignal for background jobs', async () => {
  const dir = tempDir('loop-cloud-stream-');
  const provider = localBoxes(dir);

  try {
    const id = await provider.create({labels: {}});
    const chunks: string[] = [];
    const ac = new AbortController();

    const started = performance.now();
    const res = await provider.exec(
      id,
      'echo first; sleep 0.1; echo second; sleep 10',
      {
        timeoutMs: 0,
        onChunk: c => {
          chunks.push(c);
          if (chunks.join('').includes('second')) ac.abort();
        },
        signal: ac.signal,
      },
    );

    assert.ok(chunks.join('').includes('first'));
    assert.ok(chunks.join('').includes('second'));
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 137);
    // A surviving sleep holds the pipes open even when the shell died immediately.
    assert.ok(
      performance.now() - started < 5_000,
      'abort closed the pipes promptly',
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('CloudGit supports branchLog and discard for tracked and untracked files', async () => {
  const dir = tempDir('loop-cloud-git-');
  const provider = localBoxes(dir);
  const origin = makeRepo(dir);

  try {
    const box = new CloudSandbox({
      provider,
      repos: [{name: 'repo', origin: async () => ({url: `file://${origin}`})}],
      labels: {},
    });

    await box.ready();
    const cg = new CloudGit(box);

    const log = await cg.branchLog();
    assert.ok(log, 'branchLog returns branch info');
    assert.equal(log.branch, 'main');
    assert.ok(log.commits.length >= 1, 'commits listed');

    await box.writeFile('hello.txt', 'changed\n');
    await box.writeFile('new-file.txt', 'fresh\n');

    const before = await cg.state(['hello.txt', 'new-file.txt']);
    assert.equal(before.uncommitted, 2);

    const skipped = await cg.discard(['hello.txt', 'new-file.txt']);
    assert.deepEqual(skipped, []);

    const after = await cg.state(['hello.txt', 'new-file.txt']);
    assert.equal(after.uncommitted, 0);
    assert.equal(await box.readFile('hello.txt'), 'hello cloud world\n');
    assert.equal(await box.stat('new-file.txt'), undefined);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('cloud-only host defaults to cloud placement, isolates imports/themes, and supports worktrees + bots', async () => {
  const dir = tempDir('loop-cloud-only-fixes-');
  const boxRoot = join(dir, 'boxes');
  const provider = localBoxes(boxRoot);
  const origin = makeRepo(dir);

  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: provider,
      cloudOnly: true,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  try {
    // Initial draft placement is cloud and stays cloud across cloudChanged().
    assert.equal(host.context.store.draftPlacement, 'cloud');
    host.context.cloudChanged();
    assert.equal(host.context.store.draftPlacement, 'cloud');

    // Local imports are disabled on cloud-only hosts.
    const scanned = await host.handlers.scanImports();
    assert.deepEqual(scanned, {
      apps: [],
      connections: [],
      projects: [],
      skills: [],
    });

    await assert.rejects(
      async () =>
        await host.handlers.runImport({
          connections: [],
          projects: [],
          skills: [],
        }),
      /not available on a cloud host/,
    );

    // Themes read from per-account dataDir instead of shared loopHome.
    const themes = await host.handlers.themes();
    assert.deepEqual(themes, []);

    host.context.settings.update({
      daytonaApiKey: 'test-key',
      gitToken: 'ghp_testtoken',
    });

    await host.handlers.createProject({
      name: 'demo',
      sources: [{kind: 'repo', url: `file://${origin}`}],
    });

    const projectId = host.context.store.activeProjectId!;
    // Worktree handlers default to cloud on cloud-only hosts even before p.cloud is populated.
    const created = await host.handlers.createWorktree(projectId, {
      branch: 'feat/cloud-wt',
    });

    assert.ok(created.worktreeId);
    const project = host.context.store.project(projectId)!;
    const wt = project.worktrees?.find(w => w.id === created.worktreeId);
    assert.equal(wt?.placement, 'cloud');

    // Cloud worktree branch sync updates the worktree's branch label when checked out externally.
    const m = host.context.cloud.git(projectId);
    await m.g.git(wt!.repos[0]!.path, ['checkout', '-b', 'feat/renamed']);
    await host.handlers.getWorktreeStatus(projectId);
    const updatedWt = host.context.store
      .project(projectId)!
      .worktrees?.find(w => w.id === created.worktreeId);

    assert.equal(updatedWt?.repos[0]?.branch, 'feat/renamed');

    // HostTerminals.closePlace emits placement: 'cloud'.
    const tabEvents: unknown[] = [];
    const unsub = host.events.subscribe((name, payload) => {
      if (name === 'tabsChanged') tabEvents.push(payload);
    });

    host.context.terminals.openTerminal(
      {projectId, worktreeId: created.worktreeId},
      {
        folder: {name: 'origin', path: wt!.repos[0]!.path},
        open: () => {
          throw new Error('not opened');
        },
        gitToken: () => host.context.cloud.gitToken,
      },
      'owner-1',
    );

    host.context.terminals.closePlace({
      projectId,
      worktreeId: created.worktreeId,
    });

    unsub();
    const closed = tabEvents.at(-1) as {placement?: string; tabs: unknown[]};
    assert.equal(closed.placement, 'cloud');
    assert.deepEqual(closed.tabs, []);

    // Bots resolve a local runtime in their bot scratch folder on cloud-only hosts.
    const credentialId = host.context.settings.addCredential(
      {
        name: 'Anthropic',
        providerId: 'anthropic',
        adapter: 'anthropic',
        apiKey: 'sk-ant-test',
      },
      listProviders(host.context.catalog),
    );

    host.context.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Claude Sonnet',
          modelId: 'claude-sonnet-4-5',
          contextWindow: 200_000,
          reasoning: [],
          credentialId,
        },
      ],
      host.context.catalog,
    );

    const bot = await host.handlers.saveBot(null, {
      name: 'Helper',
      job: 'Assist with tasks',
      mcpServers: [],
      policy: 'ask',
      routines: [],
    });

    const rt = host.context.runtime(bot.projectId, bot.threadId);
    assert.equal(rt.placement, 'local');
  } finally {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  }
});
