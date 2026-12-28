import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, realpathSync, writeFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';

import {createHost} from '../src/create-host.ts';
import {
  ArchivePurger,
  releaseArchivedWorktrees,
} from '../src/threads/archive-purge.ts';
import {workspaceView} from '../src/views/workspace.ts';
import {testEnv} from './host-env.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const DAY = 24 * 60 * 60 * 1000;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A model that answers every message with "Done." */
const model = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{index: 0, delta, finish_reason}]})}\n\n`;

    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end(
      `${chunk({role: 'assistant', content: 'Done.'}, null)}${chunk({}, 'stop')}data: [DONE]\n\n`,
    );
  });
});

await new Promise<void>(done => model.listen(0, '127.0.0.1', done));
after(() => model.close());

/** A host with a workspace on a git repository, and the pass that runs in the background. */
async function setup() {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'archived-wt-')));
  const repo = join(root, 'app');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');

  const host = await createHost({
    env: testEnv(join(root, 'data')),
    loadCatalog: false,
  });

  const {handlers: h, context: ctx} = host;
  const {store, settings} = ctx;
  const {port} = model.address() as AddressInfo;

  const credentialId = settings.addCredential(
    {
      name: 'Fake',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'k',
    },
    listProviders(snapshotCatalog()),
  );

  const [modelId] = settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Fake',
        modelId: 'm',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    snapshotCatalog(),
  );

  settings.update({defaultModelId: modelId});
  await h.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: repo}],
  });
  const workspaceId = store.activeWorkspaceId!;

  const purger = new ArchivePurger(ctx, {removeWorktree: h.removeWorktree});

  return {
    h,
    ctx,
    store,
    repo,
    workspaceId,
    sweep: () => purger.runOnce(),
    worktrees: () => store.workspace(workspaceId)!.worktrees!.map(w => w.id),
    async worktree(branch: string) {
      const made = await h.createWorktree(workspaceId, {branch});
      const id = made.worktreeId!;
      const {path} = store
        .workspace(workspaceId)!
        .worktrees!.find(w => w.id === id)!.repos[0]!;

      return {id, path};
    },
    thread: (title: string, worktreeId?: string, archivedDaysAgo?: number) => {
      const {id} = store.createThread(workspaceId, title, modelId, worktreeId);
      if (archivedDaysAgo !== undefined)
        store.updateThread(id, {
          archivedAt: Date.now() - archivedDaysAgo * DAY,
        });

      return id;
    },
    /** Sends a message and waits for the turn, and for its files to be saved. */
    async say(id: string, text: string) {
      await h.messageThread(id, {text, attachments: []});
      const until = Date.now() + 30_000;
      while (ctx.threads.running(id) && Date.now() < until)
        await new Promise(done => setTimeout(done, 20));
      assert.equal(ctx.threads.lastTurnStatus(id), 'completed');
      await ctx.snapshots!.settle(id);
    },
    async [Symbol.asyncDispose]() {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    },
  };
}

test('an archived thread lets go of its worktree after 3 days, and reads, forks and goes on without it', async () => {
  await using t = await setup();
  const {h, ctx, store, repo} = t;
  const wt = await t.worktree('feat/login');
  const id = t.thread('Login', wt.id);
  await h.openThread(id);
  writeFileSync(join(wt.path, 'login.ts'), 'draft\n');
  await t.say(id, 'Build the login page');
  git(wt.path, 'add', '.');
  git(wt.path, 'commit', '-qm', 'login');
  await h.archiveThreads([id], true);
  // Archiving the open thread leaves a blank one open in its worktree.
  await h.newThread(t.workspaceId);

  store.saveWorkspaceGroup(t.workspaceId, {
    id: 'auth',
    name: 'Auth',
    description: '',
    worktreeIds: [],
    issueIds: [],
    linearProjectIds: [],
    notes: '',
  });

  store.moveWorktreesToGroup(t.workspaceId, 'auth', [wt.id]);

  store.updateThread(id, {archivedAt: Date.now() - 2 * DAY});
  await t.sweep();
  assert.deepEqual(t.worktrees(), [wt.id]);

  store.updateThread(id, {archivedAt: Date.now() - 4 * DAY});
  assert.deepEqual(await t.sweep(), {
    deletedThreads: [],
    removedWorktrees: [wt.id],
  });

  assert.deepEqual(t.worktrees(), []);
  assert.equal(existsSync(wt.path), false);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'feat/login'), 'login');

  const listed = () => workspaceView(ctx).threads.find(x => x.id === id)!;
  assert.ok(listed().archivedAt);
  assert.equal(listed().worktreeId, null);
  assert.equal(listed().formerBranch, 'feat/login');
  assert.equal(listed().workspaceGroupId, 'auth');

  await h.openThread(id);
  const session = await h.getSession();
  assert.equal(session.threadId, id);
  assert.equal(session.error, null);
  assert.match(JSON.stringify(session.events), /Build the login page.*Done\./s);

  await h.forkThread(id, 1);
  const fork = store.thread(store.activeThreadId!)!;
  assert.equal(fork.forkedFrom, id);
  await t.say(fork.id, 'Try another way');

  await h.archiveThreads([id], false);
  assert.equal(listed().formerBranch, undefined);
  // As git does by itself later: what no ref needs is gone.
  git(repo, 'reflog', 'expire', '--expire=now', '--all');
  git(repo, 'gc', '--quiet', '--prune=now');
  writeFileSync(join(repo, 'more.ts'), 'more\n');
  await t.say(id, 'Go on');
  assert.deepEqual(
    store
      .turnHistory(id)
      .read()
      .turns.map(x => x.turn),
    [1, 2],
  );
});

test('a merged branch stays when its worktree goes', async () => {
  await using t = await setup();
  const wt = await t.worktree('merged');
  t.thread('Old', wt.id, 4);
  t.store.setActive(t.workspaceId, null);
  await t.sweep();
  assert.deepEqual(t.worktrees(), []);
  assert.equal(git(t.repo, 'branch', '--list', 'merged'), 'merged');
});

test('a worktree stays while something still needs it', async () => {
  await using t = await setup();
  const {h, store, workspaceId} = t;

  const dirty = await t.worktree('dirty');
  t.thread('Old', dirty.id, 4);
  writeFileSync(join(dirty.path, 'new.txt'), 'only copy');

  const detached = await t.worktree('detached');
  t.thread('Old', detached.id, 4);
  git(detached.path, 'checkout', '-q', '--detach');
  git(detached.path, 'commit', '-q', '--allow-empty', '-m', 'on no branch');

  const shared = await t.worktree('shared');
  t.thread('Old', shared.id, 4);
  const live = t.thread('Live', shared.id);

  const recent = await t.worktree('recent');
  t.thread('Old', recent.id, 4);
  t.thread('Newer', recent.id, 1);

  const unused = await t.worktree('unused');

  const draft = await t.worktree('draft');
  t.thread('Old', draft.id, 4);

  // One the user added from disk only leaves the sidebar.
  const own = join(t.repo, '..', 'own');
  git(t.repo, 'worktree', 'add', '-q', '-b', 'own', own);
  const added = await h.importWorktrees(workspaceId, [own]);
  assert.deepEqual(added.warnings, []);
  const adopted = t.worktrees().at(-1)!;
  t.thread('Old', adopted, 4);

  // An agent's review goes with the thread it reviews.
  const reviewed = await t.worktree('reviewed');
  const source = t.thread('Old', reviewed.id, 4);
  store.createThread(workspaceId, 'Review', undefined, reviewed.id, 'local', {
    reviewOf: source,
  });

  store.setActive(workspaceId, null, draft.id);

  assert.deepEqual((await t.sweep()).removedWorktrees, [adopted, reviewed.id]);
  assert.deepEqual(
    t.worktrees().sort(),
    [dirty, detached, shared, recent, unused, draft].map(w => w.id).sort(),
  );

  assert.ok(existsSync(join(own, '.git')));

  assert.ok(existsSync(join(dirty.path, 'new.txt')));
  assert.equal(store.thread(live)!.worktreeId, shared.id);
});

test('a thread restored while its worktree is looked at keeps it', async () => {
  await using t = await setup();
  const wt = await t.worktree('feat');
  const id = t.thread('Old', wt.id, 4);
  t.store.setActive(t.workspaceId, null);
  // Runs until git has to be asked about the worktree.
  const pass = releaseArchivedWorktrees(t.ctx, {
    removeWorktree: t.h.removeWorktree,
  });

  await t.h.archiveThreads([id], false);
  assert.deepEqual(await pass, []);
  assert.deepEqual(t.worktrees(), [wt.id]);
  assert.equal(t.store.thread(id)!.worktreeId, wt.id);
});
