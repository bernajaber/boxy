import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {listProviders} from '@n8n-werk/core';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const START = 'one\ntwo\nthree\nfour\nfive\n';
const MINE = 'one\ntwo\nthree\nfour\nfive (mine)\n';
const BOTH = 'one (agent)\ntwo\nthree\nfour\nfive (mine)\n';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** Who commits in a repository of the test. */
const identify = (cwd: string) => {
  git(cwd, 'config', 'user.email', 't@t');
  git(cwd, 'config', 'user.name', 't');
};

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', file);
};

async function until(done: () => boolean, what: string) {
  const deadline = Date.now() + 20_000;

  while (!done()) {
    assert.ok(Date.now() < deadline, `Timed out: ${what}`);
    await wait(10);
  }
}

/** An agent that changes the first line of a.txt when it's first asked something, then ends its turn. */
const agent = () =>
  new MockLanguageModelV4({
    doStream: async ({prompt}) => {
      const call = !prompt.some(m => m.role === 'tool');

      return {
        stream: new ReadableStream({
          start(c) {
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: `edit-${prompt.length}`,
                toolName: 'edit_file',
                input: JSON.stringify({
                  path: 'a.txt',
                  old_string: 'one\n',
                  new_string: 'one (agent)\n',
                }),
              });
            else {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'Done.'});
              c.enqueue({type: 'text-end', id: 't'});
            }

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

/**
 * A host with a project whose origin moved on after the worktree `feat` was made, a thread in Local and one in `feat`,
 * and the user's uncommitted edit of a.txt in both.
 */
async function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-and-turn-')));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  const mate = join(dir, 'mate');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  identify(work);
  commit(work, 'a.txt', START);
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const gates: (() => void)[] = [];

  t.after(async () => {
    // A failed test leaves git waiting in them.
    for (const open of gates) open();
    await host.dispose();
    // A snapshot of a finished turn may still be written.
    rmSync(dir, {recursive: true, force: true, maxRetries: 10});
  });

  const {handlers: h, context: ctx} = host;
  await h.createProject({name: 'App', sources: [{kind: 'folder', path: work}]});
  const projectId = ctx.store.activeProjectId!;
  const made = await h.createWorktree(projectId, {branch: 'feat'});
  const feat = made.worktreeId!;
  const path = ctx.store.project(projectId)!.worktrees![0]!.repos[0]!.path;

  git(dir, 'clone', '-q', origin, mate);
  identify(mate);
  commit(mate, 'b.txt', 'from origin\n');
  git(mate, 'push', '-q');
  for (const at of [work, path]) writeFileSync(join(at, 'a.txt'), MINE);

  ctx.runtime = ((project: string, threadId: string | null) => ({
    model: agent(),
    sandbox: new LocalSandbox({
      root:
        (threadId && ctx.store.worktreeOf(project, threadId)?.repos[0]?.path) ||
        work,
      isolation: 'none',
    }),
    inputs: {image: true, pdf: false},
    label: 'fake',
  })) as never;

  const thread = (title: string, worktreeId?: string) => {
    const {id} = ctx.store.createThread(
      projectId,
      title,
      undefined,
      worktreeId,
    );

    ctx.store.updateThread(id, {policy: 'auto'});

    return id;
  };

  const inLocal = thread('in Local');
  const inFeat = thread('in feat', feat);
  const finished = new Map<string, number>();

  ctx.events.subscribe((name, payload) => {
    const event = payload as {type?: string; sessionId?: string};
    if (name === 'event' && event.type === 'turn.finished')
      finished.set(event.sessionId!, (finished.get(event.sessionId!) ?? 0) + 1);
  });

  const turns = (id: string) => finished.get(id) ?? 0;

  return {
    dir,
    work,
    path,
    host,
    h,
    ctx,
    projectId,
    feat,
    inLocal,
    inFeat,
    thread,
    turns,
    text: (at: string) => readFileSync(join(at, 'a.txt'), 'utf8'),
    /** Sends as the composer does. */
    async send(threadId: string) {
      await h.openThread(threadId);
      await h.sendMessage({text: 'Edit a.txt', attachments: []});
    },
    /** Once the message is waiting, or its turn is over. */
    settled: (id: string) =>
      until(
        () => turns(id) > 0 || ctx.queue.list(id).length > 0,
        'the message waits or its turn ends',
      ),
    /** A script git runs, such as a hook, that waits in the middle of git's work until it's let through. */
    gate(file: string, then = '') {
      const at = (name: string) =>
        join(dir, `${name}-${file.split('/').pop()}`);

      mkdirSync(join(file, '..'), {recursive: true});
      writeFileSync(
        file,
        [
          '#!/bin/sh',
          `touch '${at('reached')}'`,
          `while test -d '${dir}' && ! test -e '${at('open')}'; do sleep 0.05; done`,
          then,
          '',
        ].join('\n'),
        {mode: 0o755},
      );

      const open = () => writeFileSync(at('open'), '');
      gates.push(open);

      return {
        reached: () =>
          until(() => existsSync(at('reached')), `git ran ${file}`),
        open,
      };
    },
    hook(name: string) {
      return this.gate(join(work, '.git', 'hooks', name));
    },
  };
}

test('a message sent while Update from base runs starts its turn after it, and no edit is lost', async t => {
  const s = await setup(t);
  const hook = s.hook('post-merge');
  const update = s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  // The user's edit is in the stash now, and comes back once the hook is done.
  await hook.reached();
  await s.send(s.inFeat);
  await s.settled(s.inFeat);
  hook.open();

  assert.equal((await update).message, 'Brought the base branch in.');
  await until(() => s.turns(s.inFeat) === 1, 'the turn ends');
  assert.equal(s.text(s.path), BOTH);
  assert.equal(git(s.path, 'stash', 'list'), '');
});

test("a message sent while Local is pulled starts its turn after it, and the user's edit stays in the files", async t => {
  const s = await setup(t);
  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  await s.send(s.inLocal);
  await s.settled(s.inLocal);
  hook.open();

  assert.equal((await pull).message, 'Pulled the latest changes.');
  await until(() => s.turns(s.inLocal) === 1, 'the turn ends');
  assert.equal(s.text(s.work), BOTH);
  assert.equal(git(s.work, 'stash', 'list'), '');
});

test('messages sent while their worktree is removed go out where their threads are moved to', async t => {
  const s = await setup(t);
  // Runs when git deletes the branch, right after it deleted the folder.
  const hook = s.hook('reference-transaction');
  const removal = s.h.removeWorktree(s.projectId, s.feat, {
    threads: 'local',
    force: true,
  });

  await hook.reached();
  assert.ok(!existsSync(s.path));
  await s.send(s.inFeat);
  await s.settled(s.inFeat);
  // One started there meanwhile is moved too.
  const late = s.thread('late', s.feat);
  await s.send(late);
  await s.settled(late);
  hook.open();
  await removal;

  for (const id of [s.inFeat, late])
    await until(() => s.turns(id) === 1, 'the turn ends');
  assert.equal(s.text(s.work), BOTH);
  assert.ok(!existsSync(s.path), 'the agent did not bring the folder back');
});

test('an automatic pull, switching branches, swapping and finishing a merge hold messages where they change files', async t => {
  const s = await setup(t);
  for (const at of [s.work, s.path]) git(at, 'checkout', '-q', 'a.txt');

  const holding = async (
    hookName: string,
    change: () => Promise<unknown>,
    held: string[],
    free: string[],
  ) => {
    const hook = s.hook(hookName);
    const running = change();
    await hook.reached();
    for (const id of held) assert.ok(s.ctx.gitQueue.covers(id), hookName);
    for (const id of free) assert.ok(!s.ctx.gitQueue.covers(id), hookName);
    hook.open();
    await running;
    for (const id of held) assert.ok(!s.ctx.gitQueue.covers(id), 'let go');
    rmSync(join(s.work, '.git', 'hooks', hookName));
    for (const name of ['reached', 'open'])
      rmSync(join(s.dir, `${name}-${hookName}`));
  };

  await s.h.updateSettings({autoPullDefaultBranch: true});
  await holding(
    'post-merge',
    async () => s.h.checkDefaultBranch(s.projectId, 'local', true),
    [s.inLocal],
    [s.inFeat],
  );

  await holding(
    'post-checkout',
    async () =>
      s.h.checkoutLocal(s.projectId, 'side', 'local', undefined, true),
    [s.inLocal],
    [s.inFeat],
  );

  await holding(
    'post-checkout',
    async () => s.h.swapWithLocal(s.projectId, s.feat),
    [s.inLocal, s.inFeat],
    [],
  );

  // The swap moved each thread along with its branch, so `inFeat` is in Local now.
  git(s.work, 'fetch', '-q');
  git(s.work, 'merge', '-q', '--no-ff', '--no-commit', 'origin/main');
  await holding(
    'commit-msg',
    async () => s.h.finishConflicts({projectId: s.projectId, worktreeId: null}),
    [s.inFeat],
    [s.inLocal],
  );
});

test('a git change asked for while a turn is starting waits for the turn', async t => {
  const s = await setup(t);
  const lease = s.ctx.store.acquireThreadLease.bind(s.ctx.store);
  let start!: () => void;
  const started = new Promise<void>(resolve => (start = resolve));

  s.ctx.store.acquireThreadLease = async (...args) => {
    await started;

    return lease(...args);
  };

  await s.h.openThread(s.inFeat);
  const sending = s.h.sendMessage({text: 'Edit a.txt', attachments: []});
  await until(() => s.ctx.isStartingTurn(s.inFeat), 'the turn is starting');

  await assert.rejects(
    async () =>
      s.h.removeWorktree(s.projectId, s.feat, {threads: 'local', force: true}),
    /"in feat" is still working/,
  );

  const update = await s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  assert.equal(update.queued?.busy, 1, 'the update waits for it');
  start();
  await sending;
  await until(() => s.ctx.gitQueue.list().length === 0, 'the update runs');
  assert.equal(s.turns(s.inFeat), 1);
  assert.equal(s.text(s.path), BOTH);
  assert.ok(existsSync(join(s.path, 'b.txt')));
});

test('a git change that waits for a turn that then cannot start runs all the same', async t => {
  const s = await setup(t);
  let refuse!: () => void;
  const refused = new Promise<void>(resolve => (refuse = resolve));

  s.ctx.store.acquireThreadLease = async () => {
    await refused;

    return false;
  };

  await s.h.openThread(s.inFeat);
  const sending = s.h.sendMessage({text: 'Edit a.txt', attachments: []});
  await until(() => s.ctx.isStartingTurn(s.inFeat), 'the turn is starting');
  await s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  refuse();
  await assert.rejects(async () => sending, /running on another device/);
  await until(() => s.ctx.gitQueue.list().length === 0, 'the update runs');
  assert.ok(existsSync(join(s.path, 'b.txt')));
});

test('messages still go out while git waits for the remote', async t => {
  const s = await setup(t);
  const remote = join(s.dir, 'slow-remote');
  const slow = s.gate(remote, 'exec git-upload-pack "$@"');
  git(s.work, 'config', 'remote.origin.uploadpack', remote);

  for (const [thread, at, change] of [
    [s.inLocal, s.work, () => s.h.pullCurrent(s.projectId)],
    [
      s.inFeat,
      s.path,
      () =>
        s.h.syncWorktree(s.projectId, s.feat, {
          strategy: 'merge',
          commit: false,
        }),
    ],
  ] as const) {
    rmSync(join(s.dir, 'open-slow-remote'), {force: true});
    rmSync(join(s.dir, 'reached-slow-remote'), {force: true});
    const running = change();
    await slow.reached();
    await s.send(thread);
    await until(() => s.turns(thread) === 1, 'the turn ends');
    assert.equal(s.text(at), BOTH);
    slow.open();
    await running;
    assert.equal(s.text(at), BOTH);
    assert.ok(existsSync(join(at, 'b.txt')));
  }
});

test('a pull does not send what a stopped turn left waiting', async t => {
  const s = await setup(t);
  const message = {text: 'Edit a.txt', attachments: []};
  s.ctx.queue.add(s.inLocal, message, {hold: true});
  // The next one comes later than the ones before the pull.
  await until(() => Date.now() > s.ctx.queue.list(s.inLocal)[0]!.queuedAt!, '');

  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  hook.open();
  await pull;

  assert.equal(s.ctx.queue.list(s.inLocal).length, 1);
  assert.ok(!s.ctx.isStartingTurn(s.inLocal));
  assert.equal(s.turns(s.inLocal), 0);
});

test('a schedule waits for the git change in its thread', async t => {
  const s = await setup(t);
  await s.h.saveThreadRoutine(s.inLocal, {
    prompt: 'Edit a.txt',
    schedule: {kind: 'daily', time: '09:00'},
  });

  const [routine] = await s.h.listThreadRoutines(s.inLocal);
  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  await assert.rejects(
    async () => s.h.runThreadRoutine(s.inLocal, routine!.id),
    /This thread is busy/,
  );

  hook.open();
  await pull;
  await s.h.runThreadRoutine(s.inLocal, routine!.id);
  await until(() => s.turns(s.inLocal) === 1, 'the turn ends');
  assert.equal(s.text(s.work), BOTH);
});

test('a thread out of room gets what the user sent during a pull, and not what a bot did', async t => {
  const s = await setup(t);
  s.ctx.threads.lastTurnStatus = () => 'context-full';
  const message = {text: 'Edit a.txt', attachments: []};
  const written = s.thread('written');
  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  s.ctx.queue.addBotMessage(s.inLocal, message);
  // "Condense & continue" sends this.
  await s.h.messageThread(written, {
    ...message,
    intent: {kind: 'resume', after: 'context-full'},
  });

  // A bot's trigger comes after it, and waits for room.
  s.ctx.queue.add(written, message, {hold: true});
  hook.open();
  await pull;

  await until(() => s.turns(written) === 1, 'the turn ends');
  assert.equal(s.ctx.queue.list(s.inLocal).length, 1);
  assert.equal(s.turns(s.inLocal), 0);
});

test('an update asked for while Local switches branches runs after the switch', async t => {
  const s = await setup(t);
  const outcome = new Promise<{error: string | null}>(resolve => {
    s.ctx.events.subscribe((name, payload) => {
      if (name === 'gitJobFinished') resolve(payload as {error: string | null});
    });
  });

  const hook = s.hook('post-checkout');
  const switching = s.h.checkoutLocal(
    s.projectId,
    'side',
    'local',
    undefined,
    true,
  );

  await hook.reached();
  const update = await s.h.syncCurrent(s.projectId, {
    strategy: 'merge',
    commit: false,
  });

  assert.ok(update.queued);
  hook.open();
  await switching;
  assert.equal((await outcome).error, null);
});

test('an update that waited in line keeps other git changes out while it asks the remote', async t => {
  const s = await setup(t);
  const lease = s.ctx.store.acquireThreadLease.bind(s.ctx.store);
  let start!: () => void;
  const started = new Promise<void>(resolve => (start = resolve));

  s.ctx.store.acquireThreadLease = async (...args) => {
    await started;

    return lease(...args);
  };

  const sending = s.send(s.inFeat);
  await until(() => s.ctx.isStartingTurn(s.inFeat), 'the turn is starting');
  await s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  const remote = join(s.dir, 'slow-remote');
  const slow = s.gate(remote, 'exec git-upload-pack "$@"');
  git(s.work, 'config', 'remote.origin.uploadpack', remote);
  start();
  await sending;
  await slow.reached();
  await assert.rejects(
    async () => s.h.swapWithLocal(s.projectId, s.feat),
    /Another worktree operation on this project is still running/,
  );

  slow.open();
  await until(() => s.ctx.gitQueue.list().length === 0, 'the update runs');
  assert.ok(existsSync(join(s.path, 'b.txt')));
});

test('a message that waited for two git changes goes out after both', async t => {
  const s = await setup(t);
  const hook = s.hook('post-merge');
  const update = s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  await hook.reached();
  await s.send(s.inFeat);
  // It moves the thread to Local, and waits for the update first.
  await until(() => Date.now() > s.ctx.queue.list(s.inFeat)[0]!.queuedAt!, '');
  const removal = s.h.removeWorktree(s.projectId, s.feat, {
    threads: 'local',
    force: true,
  });

  hook.open();
  await update;
  await removal;
  await until(() => s.turns(s.inFeat) === 1, 'the turn ends');
  assert.equal(s.text(s.work), BOTH);
});

test('a message that waited for a change in line goes out after one that came in between', async t => {
  const s = await setup(t);
  let working = true;
  const status = s.ctx.threads.status.bind(s.ctx.threads);
  const other = s.thread('other', s.feat);
  s.ctx.threads.status = id =>
    id === other && working ? 'running' : status(id);

  await s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  await s.send(s.inFeat);
  const hook = s.hook('post-merge');
  working = false;
  s.ctx.gitQueue.check();
  await hook.reached();
  const removal = s.h.removeWorktree(s.projectId, s.feat, {
    threads: 'local',
    force: true,
  });

  hook.open();
  await removal;
  await until(() => s.turns(s.inFeat) === 1, 'the turn ends');
});

test('what a bot sends or resumes during a pull does not send what a stopped turn left waiting', async t => {
  const s = await setup(t);
  const message = {text: 'Edit a.txt', attachments: []};
  const resumed = s.thread('resumed');

  for (const id of [s.inLocal, resumed]) {
    s.ctx.queue.add(id, message, {hold: true});
    s.ctx.queue.setBotQueuePaused(id, false);
  }

  s.ctx.queue.addBotMessage(resumed, message);
  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  s.ctx.queue.addBotMessage(s.inLocal, message);
  s.ctx.queue.setBotQueuePaused(resumed, false);
  hook.open();
  await pull;

  for (const id of [s.inLocal, resumed]) {
    assert.equal(s.ctx.queue.list(id).length, 2);
    assert.ok(!s.ctx.isStartingTurn(id));
  }
});

test('a change that waited in line leaves alone what waits for room or for the user', async t => {
  const s = await setup(t);
  const other = s.thread('other');
  let working = true;
  const status = s.ctx.threads.status.bind(s.ctx.threads);
  s.ctx.threads.status = id =>
    id === other && working ? 'running' : status(id);

  s.ctx.threads.lastTurnStatus = () => 'context-full';

  // As a bot's trigger does.
  s.ctx.queue.add(
    s.inLocal,
    {text: 'Edit a.txt', attachments: []},
    {hold: true},
  );

  assert.ok((await s.h.pullCurrent(s.projectId)).queued);
  working = false;
  s.ctx.gitQueue.check();
  await until(() => s.ctx.gitQueue.list().length === 0, 'the pull runs');
  assert.ok(existsSync(join(s.work, 'b.txt')));
  assert.equal(s.ctx.queue.list(s.inLocal).length, 1);
  assert.ok(!s.ctx.isStartingTurn(s.inLocal));
});

test('messages that waited for a change in line go out one after the other', async t => {
  const s = await setup(t);
  let working = true;
  const status = s.ctx.threads.status.bind(s.ctx.threads);
  const other = s.thread('other', s.feat);
  s.ctx.threads.status = id =>
    id === other && working ? 'running' : status(id);

  await s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  await s.send(s.inFeat);
  await s.send(s.inFeat);
  assert.equal(s.ctx.queue.list(s.inFeat).length, 2);
  working = false;
  s.ctx.gitQueue.check();
  await until(() => s.turns(s.inFeat) === 2, 'both turns end');
});

test('an update asks the remote once, at once or after waiting in line', async t => {
  const s = await setup(t);
  const [remote, asked] = [join(s.dir, 'remote'), join(s.dir, 'asked')];
  writeFileSync(
    remote,
    `#!/bin/sh\necho asked >> '${asked}'\nexec git-upload-pack "$@"\n`,
    {mode: 0o755},
  );

  git(s.work, 'config', 'remote.origin.uploadpack', remote);
  const update = async () =>
    s.h.syncWorktree(s.projectId, s.feat, {strategy: 'merge', commit: false});

  await update();
  assert.equal(readFileSync(asked, 'utf8'), 'asked\n');

  let working = true;
  const status = s.ctx.threads.status.bind(s.ctx.threads);
  s.ctx.threads.status = id =>
    id === s.inFeat && working ? 'running' : status(id);

  assert.ok((await update()).queued);
  working = false;
  s.ctx.gitQueue.check();
  await until(() => s.ctx.gitQueue.list().length === 0, 'the update runs');
  assert.equal(readFileSync(asked, 'utf8'), 'asked\nasked\n');
});

test('an update whose worktree is removed while origin is asked says that it is gone', async t => {
  const s = await setup(t);
  const remote = join(s.dir, 'slow-remote');
  const slow = s.gate(remote, 'exec git-upload-pack "$@"');
  git(s.work, 'config', 'remote.origin.uploadpack', remote);
  const update = s.h.syncWorktree(s.projectId, s.feat, {
    strategy: 'merge',
    commit: false,
  });

  await slow.reached();
  await s.h.removeWorktree(s.projectId, s.feat, {
    threads: 'local',
    force: true,
  });

  slow.open();
  await assert.rejects(async () => update, /Worktree not found/);
});

test('a pull leaves alone what waits in other places, and what waits for room in a full thread', async t => {
  const s = await setup(t);
  const full = s.thread('full');
  const status = s.ctx.threads.lastTurnStatus.bind(s.ctx.threads);
  s.ctx.threads.lastTurnStatus = id =>
    id === full ? 'context-full' : status(id);

  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  // Left waiting by a stopped turn of a thread that was started meanwhile, in another place.
  const elsewhere = s.thread('elsewhere', s.feat);
  const message = {text: 'Edit a.txt', attachments: []};
  s.ctx.queue.add(elsewhere, message, {hold: true});
  // As a bot's trigger does.
  s.ctx.queue.add(full, message, {hold: true});
  assert.ok(s.ctx.gitQueue.covers(full));
  hook.open();
  await pull;

  for (const id of [elsewhere, full]) {
    assert.equal(s.ctx.queue.list(id).length, 1);
    assert.ok(!s.ctx.isStartingTurn(id));
  }
});

test('a routine of a bot waits for the git change in its folders', async t => {
  const s = await setup(t);
  const bot = await s.h.saveBot(null, {
    name: 'Helper',
    job: 'Help',
    mcpServers: [],
    folders: [s.work],
    policy: 'auto',
    routines: [
      {
        prompt: 'Edit a.txt',
        schedule: {kind: 'daily', time: '09:00'},
        enabled: true,
      },
    ],
  });

  const {projectId} = s.ctx.store.thread(bot.threadId)!;
  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(projectId);
  await hook.reached();
  await assert.rejects(
    async () => s.h.runBotRoutine(bot.id, bot.routines[0]!.id),
    /Helper is busy/,
  );

  hook.open();
  await pull;
});

test('an agent review starts after the git change in its place, unless it was stopped', async t => {
  const s = await setup(t);
  const {settings, catalog} = s.ctx;
  const credentialId = settings.addCredential(
    {name: 'A', providerId: 'anthropic', adapter: 'anthropic', apiKey: 'k'},
    listProviders(catalog),
  );

  settings.addModels(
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
    catalog,
  );

  const hook = s.hook('post-merge');
  const pull = s.h.pullCurrent(s.projectId);
  await hook.reached();
  const review = await s.h.startAgentReview(s.inLocal, ['a.txt'], 'now');
  assert.equal(s.ctx.queue.list(review.reviewThreadId).length, 1);
  const other = s.thread('other');
  const stopped = await s.h.startAgentReview(other, ['a.txt'], 'now');
  await s.h.stopAgentReview(other);
  assert.equal(s.ctx.queue.list(stopped.reviewThreadId).length, 0);
  hook.open();
  await pull;
  await until(() => s.turns(review.reviewThreadId) === 1, 'the review ends');
});
