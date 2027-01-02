import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/index.ts';
import {worktreeService} from '../src/worktrees/worktree-service.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

const commit = (cwd: string, file: string, text: string, msg = file) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', msg);
};

/** A host with one project on a git checkout that tracks a bare origin. */
async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-wts-')));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  commit(work, 'a.txt', 'one\n', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {handlers: h, context: ctx} = host;
  await h.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;

  async function worktree(branch: string) {
    const made = await h.createWorktree(workspaceId, {branch});
    const id = made.worktreeId!;
    const path = ctx.store
      .workspace(workspaceId)!
      .worktrees!.find(w => w.id === id)!.repos[0]!.path;

    return {id, path};
  }

  const thread = (title: string, worktreeId?: string) =>
    ctx.store.createThread(workspaceId, title, undefined, worktreeId).id;

  const stored = (id: string) =>
    ctx.store.workspace(workspaceId)!.worktrees?.find(w => w.id === id);

  return {
    dir,
    origin,
    work,
    host,
    h,
    ctx,
    workspaceId,
    worktree,
    thread,
    stored,
  };
}

test('renaming a worktree to its branch clears the name, so it follows the branch again', async () => {
  const {h, workspaceId, worktree, stored, host} = await setup();
  const {id} = await worktree('feat');

  await h.renameWorktree(workspaceId, id, 'Feature work');
  assert.equal(stored(id)!.name, 'Feature work');

  await h.renameWorktree(workspaceId, id, 'feat');
  assert.ok(
    !stored(id)!.name,
    'named after its branch means no name of its own',
  );

  await assert.rejects(
    async () => h.renameWorktree(workspaceId, 'missing', 'x'),
    /Worktree not found/,
  );

  host.dispose();
});

test('reordering worktrees updates their stored order while keeping unlisted worktrees in place', async () => {
  const {h, ctx, workspaceId, worktree, host} = await setup();
  const a = await worktree('alpha');
  const b = await worktree('beta');
  const c = await worktree('gamma');

  const ids = () => ctx.store.workspace(workspaceId)!.worktrees!.map(w => w.id);
  assert.deepEqual(ids(), [a.id, b.id, c.id]);

  await h.reorderWorktrees(workspaceId, [c.id, a.id, b.id]);
  assert.deepEqual(ids(), [c.id, a.id, b.id]);

  // Reordering a subset (e.g. active worktrees while another sits in Closed) preserves the unlisted slot.
  await h.reorderWorktrees(workspaceId, [b.id, c.id]);
  assert.deepEqual(ids(), [b.id, a.id, c.id]);

  host.dispose();
});

test('merging a worktree lands its branch on main, removes it and moves its threads to Local', async () => {
  const {h, ctx, workspaceId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const t = thread('in the worktree', id);
  commit(path, 'b.txt', 'feature\n');
  const preLandTip = git(work, 'rev-parse', 'refs/heads/feat');

  const result = await h.mergeWorktree(workspaceId, id, {
    commit: false,
    switchMain: false,
  });

  assert.match(result.message, /Merged into main\. Removed the worktree/);
  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'feature\n');
  assert.equal(stored(id), undefined);
  assert.ok(!existsSync(path));
  assert.equal(
    git(work, 'rev-parse', 'refs/heads/feat'),
    preLandTip,
    'Land must keep the local branch at its exact pre-Land tip',
  );

  assert.equal(ctx.store.thread(t)!.worktreeId, null);

  host.dispose();
});

test('a worktree made from another branch merges into that branch, not the default one', async () => {
  const {h, workspaceId, work, stored, host} = await setup();
  git(work, 'switch', '-q', '-c', 'stack');
  commit(work, 'base.txt', 'stack\n');
  // Explicitly cut from stack, so stack is its base.
  const created = await h.createWorktree(workspaceId, {
    branch: 'child',
    from: 'stack',
  });

  const id = created.worktreeId!;
  const path = stored(id)!.repos[0]!.path;
  commit(path, 'child.txt', 'child\n');
  git(work, 'switch', '-q', 'main');

  const blocked = await h.mergeWorktree(workspaceId, id, {
    commit: false,
    switchMain: false,
  });

  assert.equal(blocked.blocked?.switchTo, 'stack');

  const merged = await h.mergeWorktree(workspaceId, id, {
    commit: false,
    switchMain: true,
  });

  assert.match(merged.message, /Merged into stack/);
  assert.equal(git(work, 'branch', '--show-current'), 'stack');
  assert.equal(readFileSync(join(work, 'child.txt'), 'utf8'), 'child\n');
  assert.equal(git(work, 'log', '-1', '--format=%s', 'main'), 'init');

  host.dispose();
});

test('a worktree asked for while another is being removed is made once the removal is done', async () => {
  const {h, workspaceId, worktree, stored, host} = await setup();
  const {id: old, path} = await worktree('old');

  // Both asked for at once: the second waits its turn rather than being refused.
  const [removed, made] = await Promise.all([
    h.removeWorktree(workspaceId, old, {threads: 'archive', force: false}),
    h.createWorktree(workspaceId, {branch: 'new'}),
  ]);

  assert.match(removed.message, /Removed the worktree/);
  assert.equal(stored(old), undefined);
  assert.ok(!existsSync(path));
  assert.equal(stored(made.worktreeId!)!.repos[0]!.branch, 'new');

  // And the other way round, a removal asked for while one is being made.
  const [again, gone] = await Promise.all([
    h.createWorktree(workspaceId, {branch: 'newer'}),
    h.removeWorktree(workspaceId, made.worktreeId!, {
      threads: 'archive',
      force: false,
    }),
  ]);

  assert.equal(stored(made.worktreeId!), undefined);
  assert.match(gone.message, /Removed the worktree/);
  assert.equal(stored(again.worktreeId!)!.repos[0]!.branch, 'newer');

  host.dispose();
});

test('merging with uncommitted work is blocked until the user says to commit it', async () => {
  const {h, workspaceId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  writeFileSync(join(path, 'b.txt'), 'draft\n');

  const blocked = await h.mergeWorktree(workspaceId, id, {
    commit: false,
    switchMain: false,
  });

  assert.equal(blocked.blocked?.commit, true);
  assert.ok(!existsSync(join(work, 'b.txt')), 'nothing merged yet');

  const merged = await h.mergeWorktree(workspaceId, id, {
    commit: true,
    switchMain: false,
  });

  assert.match(merged.message, /Merged into main/);
  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'draft\n');

  host.dispose();
});

test('removing a worktree archives its threads or moves them to Local', async () => {
  const {h, ctx, workspaceId, worktree, thread, stored, host} = await setup();

  const one = await worktree('one');
  const kept = thread('kept', one.id);
  const moved = await h.removeWorktree(workspaceId, one.id, {
    threads: 'local',
    force: false,
  });

  assert.match(moved.message, /its threads moved to Local/);
  assert.equal(stored(one.id), undefined);
  assert.equal(ctx.store.thread(kept)!.worktreeId, null);
  assert.ok(!ctx.store.thread(kept)!.archivedAt);

  const two = await worktree('two');
  const archived = thread('archived', two.id);
  const gone = await h.removeWorktree(workspaceId, two.id, {
    threads: 'archive',
    force: false,
  });

  assert.match(gone.message, /archived its threads/);
  assert.ok(ctx.store.thread(archived)!.archivedAt);

  // Uncommitted work keeps a worktree unless the removal is forced.
  const three = await worktree('three');
  writeFileSync(join(three.path, 'c.txt'), 'draft\n');
  await assert.rejects(async () =>
    h.removeWorktree(workspaceId, three.id, {threads: 'local', force: false}),
  );

  assert.ok(stored(three.id));
  await h.removeWorktree(workspaceId, three.id, {
    threads: 'local',
    force: true,
  });

  assert.equal(stored(three.id), undefined);

  host.dispose();
});

test('swapping trades branches and threads between Local and a worktree', async () => {
  const {h, ctx, workspaceId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const inMain = thread('on main');
  const inWorktree = thread('on feat', id);

  const result = await h.swapWithLocal(workspaceId, id);

  assert.match(result.message, /Local is on feat now/);
  assert.equal(git(work, 'branch', '--show-current'), 'feat');
  assert.equal(git(path, 'branch', '--show-current'), 'main');
  assert.equal(stored(id)!.repos[0]!.branch, 'main');
  assert.equal(ctx.store.thread(inMain)!.worktreeId, id);
  assert.equal(ctx.store.thread(inWorktree)!.worktreeId, null);

  host.dispose();
});

test('syncing brings the base branch into a worktree, and Local can bring main into its branch', async () => {
  const {h, workspaceId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');

  const nothing = await h.syncWorktree(workspaceId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.equal(nothing.message, 'Already up to date.');

  commit(work, 'base.txt', 'base\n');
  git(work, 'push', '-q');
  const synced = await h.syncWorktree(workspaceId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.equal(synced.message, 'Brought the base branch in.');
  assert.equal(readFileSync(join(path, 'base.txt'), 'utf8'), 'base\n');

  // Local on a branch of its own takes main in the same way.
  git(work, 'checkout', '-q', '-b', 'side');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'later.txt', 'later\n');
  git(work, 'checkout', '-q', 'side');
  const current = await h.syncCurrent(workspaceId, {
    strategy: 'rebase',
    commit: false,
  });

  assert.equal(current.message, 'Brought the default branch in.');
  assert.ok(existsSync(join(work, 'later.txt')));

  host.dispose();
});

test('checkDefaultBranch fetches read-only by default and reports upstreamBehind and headCommitAt', async () => {
  const {dir, origin, h, workspaceId, work, host} = await setup();

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'r1.txt', 'one\n');
  commit(other, 'r2.txt', 'two\n');
  git(other, 'push', '-q');

  // Before fetch, Local does not know origin moved.
  assert.equal(
    (await h.getWorktreeStatus(workspaceId)).current.upstreamBehind,
    undefined,
  );

  const first = await h.checkDefaultBranch(workspaceId);
  assert.deepEqual(first, {fetched: true, pulled: false});
  assert.equal(
    existsSync(join(work, 'r1.txt')),
    false,
    'local checkout is untouched',
  );

  const status = await h.getWorktreeStatus(workspaceId);
  assert.equal(status.current.upstreamBehind, 2);
  assert.ok(
    typeof status.current.headCommitAt === 'number' &&
      status.current.headCommitAt > 0,
  );

  // Within the cooldown window, a repeat call is skipped unless forced.
  const throttled = await h.checkDefaultBranch(workspaceId);
  assert.deepEqual(throttled, {fetched: false, pulled: false});

  host.dispose();
});

test('checkDefaultBranch fast-forwards when autoPullDefaultBranch is on, clean and idle, and skips dirty or diverged checkouts', async () => {
  const {dir, origin, h, workspaceId, work, host} = await setup();
  await h.updateSettings({autoPullDefaultBranch: true});

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'clean.txt', 'from origin\n');
  git(other, 'push', '-q');

  // Clean and idle: fast-forwards local main.
  const synced = await h.checkDefaultBranch(workspaceId, 'local', true);
  assert.deepEqual(synced, {fetched: true, pulled: true});
  assert.equal(readFileSync(join(work, 'clean.txt'), 'utf8'), 'from origin\n');
  assert.equal(
    (await h.getWorktreeStatus(workspaceId)).current.upstreamBehind,
    undefined,
  );

  // Dirty working tree: fetches, but does not touch local main.
  commit(other, 'dirty-skip.txt', 'later\n');
  git(other, 'push', '-q');
  writeFileSync(join(work, 'wip.txt'), 'uncommitted\n');

  const whileDirty = await h.checkDefaultBranch(workspaceId, 'local', true);
  assert.deepEqual(whileDirty, {fetched: true, pulled: false});
  assert.equal(existsSync(join(work, 'dirty-skip.txt')), false);
  assert.equal(
    (await h.getWorktreeStatus(workspaceId)).current.upstreamBehind,
    1,
  );

  // Diverged local main: --ff-only refuses cleanly and leaves local commits intact.
  git(work, 'add', 'wip.txt');
  git(work, 'commit', '-q', '-m', 'local diverge');

  const diverged = await h.checkDefaultBranch(workspaceId, 'local', true);
  assert.deepEqual(diverged, {fetched: true, pulled: false});
  assert.equal(existsSync(join(work, 'dirty-skip.txt')), false);

  host.dispose();
});

test('pulling brings origin into Local, and says when there is nothing to pull', async () => {
  const {dir, origin, h, workspaceId, work, host} = await setup();

  assert.equal(
    (await h.pullCurrent(workspaceId)).message,
    'Already up to date.',
  );

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');

  const pulled = await h.pullCurrent(workspaceId);
  assert.equal(pulled.message, 'Pulled the latest changes.');
  assert.equal(readFileSync(join(work, 'remote.txt'), 'utf8'), 'from origin\n');

  // A branch with no upstream has nothing to pull from.
  git(work, 'checkout', '-q', '-b', 'loose');
  await assert.rejects(
    async () => h.pullCurrent(workspaceId),
    /doesn't track a remote/,
  );

  host.dispose();
});

test('a pull whose changes clash with uncommitted work reports the conflicts and where the work is', async () => {
  const {dir, origin, h, workspaceId, work, host} = await setup();
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'a.txt', 'from origin\n');
  git(other, 'push', '-q');
  writeFileSync(join(work, 'a.txt'), 'unsaved\n');

  const pulled = await h.pullCurrent(workspaceId);
  assert.match(pulled.message, /hit conflicts/);
  assert.deepEqual(pulled.conflicts, ['app/a.txt']);
  assert.match(pulled.warnings.join(), /git stash list/);
  assert.equal(git(work, 'show', 'stash@{0}:a.txt'), 'unsaved');

  host.dispose();
});

test('pulling waits for a merge or rebase in progress, and says so', async () => {
  const {h, workspaceId, work, host} = await setup();

  git(work, 'checkout', '-q', '-b', 'side');
  commit(work, 'a.txt', 'side\n');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'a.txt', 'main\n');
  assert.throws(() => git(work, 'merge', 'side'));

  await assert.rejects(
    async () => h.pullCurrent(workspaceId),
    /app is in the middle of a merge\. Finish or abort it first\./,
  );

  // Nothing was touched: the merge is still there to finish.
  assert.ok(existsSync(join(work, '.git', 'MERGE_HEAD')));

  host.dispose();
});

test('pulling leaves a cherry-pick the user resolved alone, and names the way out', async () => {
  const {dir, origin, h, workspaceId, work, host} = await setup();
  git(work, 'checkout', '-q', '-b', 'side');
  commit(work, 'a.txt', 'side\n');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'a.txt', 'main\n');
  assert.throws(() => git(work, 'cherry-pick', 'side'));
  writeFileSync(join(work, 'a.txt'), 'resolved by hand\n');
  git(work, 'add', 'a.txt');
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');

  const pull = async () => h.pullCurrent(workspaceId);
  const refused = await pull().catch(String);

  assert.equal(
    git(work, 'rev-parse', 'CHERRY_PICK_HEAD'),
    git(work, 'rev-parse', 'side'),
  );

  assert.equal(git(work, 'show', ':a.txt'), 'resolved by hand');
  assert.match(String(refused), /git cherry-pick --continue/);

  host.dispose();
});

test('a conflicting sync is left to resolve: listed, resolved file by file, then finished', async () => {
  const {h, workspaceId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  commit(path, 'a.txt', 'feature\n');
  commit(work, 'a.txt', 'main\n');
  git(work, 'push', '-q');

  const synced = await h.syncWorktree(workspaceId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.match(synced.message, /hit conflicts/);
  const place = {workspaceId, worktreeId: id};
  const state = await h.getConflicts(place);
  const checkout = state.checkouts[0]!;
  assert.equal(checkout.operation, 'merge');
  assert.deepEqual(
    checkout.files.map(f => f.path),
    ['a.txt'],
  );

  const resolved = await h.resolveConflict(place, {
    checkout: checkout.id,
    path: 'a.txt',
    resolution: {kind: 'text', text: 'both\n'},
  });

  assert.equal(resolved.checkouts[0]!.files.length, 0);
  const finished = await h.finishConflicts(place);
  assert.equal(finished.checkouts.length, 0);
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'both\n');
  assert.equal(git(path, 'status', '--porcelain'), '');

  host.dispose();
});

test('aborting conflicts puts the checkout back as it was', async () => {
  const {h, workspaceId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  commit(path, 'a.txt', 'feature\n');
  commit(work, 'a.txt', 'main\n');
  git(work, 'push', '-q');
  const before = git(path, 'rev-parse', 'HEAD');

  await h.syncWorktree(workspaceId, id, {strategy: 'merge', commit: false});
  const place = {workspaceId, worktreeId: id};
  assert.equal((await h.getConflicts(place)).checkouts.length, 1);

  const aborted = await h.abortConflicts(place);
  assert.equal(aborted.checkouts.length, 0);
  assert.equal(git(path, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'feature\n');

  host.dispose();
});

test('createWorktree fetches and starts from the latest origin/main even when Local is on another branch', async () => {
  const {dir, origin, work, worktree, host} = await setup();

  // Put Local on a different branch with a local-only commit.
  git(work, 'checkout', '-q', '-b', 'local-wip');
  commit(work, 'local-wip.txt', 'wip\n');

  // Advance origin/main from another clone.
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'latest-main.txt', 'from origin\n');
  git(other, 'push', '-q');

  const {path} = await worktree('fresh-feat');
  assert.equal(
    readFileSync(join(path, 'latest-main.txt'), 'utf8'),
    'from origin\n',
  );

  assert.equal(existsSync(join(path, 'local-wip.txt')), false);

  host.dispose();
});

test('a thread in a worktree sees skills from its worktree, not the main checkout', async () => {
  const {ctx, workspaceId, work, worktree, thread, host} = await setup();

  try {
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Test',
        providerId: 'custom',
        adapter: 'anthropic',
        baseURL: 'https://provider.test/v1',
        apiKey: 'test-key',
      },
      [],
    );

    ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test',
          modelId: 'test-model',
          credentialId,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      {},
    );

    const {id: wtId, path: wtPath} = await worktree('feat');

    const writeSkill = (root: string, name: string, desc: string) => {
      const dir = join(root, '.agents', 'skills', name);
      mkdirSync(dir, {recursive: true});
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name}.\n`,
      );
    };

    writeSkill(work, 'main-only', 'Only on main.');
    writeSkill(wtPath, 'wt-only', 'Only in the worktree.');

    const skillsOf = async (threadId: string) => {
      const provider = await sessionTools(ctx)(workspaceId, threadId);
      const section = provider.sections?.find(s => s.slot === 'skills');

      return section?.context ?? '';
    };

    const wtSkills = await skillsOf(thread('in worktree', wtId));
    assert.match(wtSkills, /wt-only: Only in the worktree\./);
    assert.doesNotMatch(wtSkills, /main-only/);

    const localSkills = await skillsOf(thread('on main'));
    assert.match(localSkills, /main-only: Only on main\./);
    assert.doesNotMatch(localSkills, /wt-only/);
  } finally {
    host.dispose();
  }
});

test("the skills listing for a worktree shows the worktree's skills, as its threads see them", async () => {
  const {h, workspaceId, work, worktree, host} = await setup();

  try {
    const {id: wtId, path: wtPath} = await worktree('feat');

    const writeSkill = (root: string, name: string) => {
      const dir = join(root, '.agents', 'skills', name);
      mkdirSync(dir, {recursive: true});
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name} skill.\n---\nBody.\n`,
      );
    };

    writeSkill(work, 'main-only');
    writeSkill(wtPath, 'wt-only');

    const projectSkills = async (worktreeId?: string) =>
      (await h.skills({workspaceId, worktreeId})).skills
        .filter(s => s.scope === 'workspace')
        .map(s => s.name);

    assert.deepEqual(await projectSkills(wtId), ['wt-only']);
    assert.deepEqual(await projectSkills(), ['main-only']);
    // An unknown worktree falls back to the main checkout rather than failing.
    assert.deepEqual(await projectSkills('missing'), ['main-only']);

    // Opening checks the same listing: a worktree's skill can only be opened from that worktree.
    const wtFile = (
      await h.skills({workspaceId, worktreeId: wtId})
    ).skills.find(s => s.name === 'wt-only')!.file;

    await assert.rejects(
      async () => h.openSkill({workspaceId, file: wtFile, action: 'open'}),
      /Skill not found/,
    );
  } finally {
    host.dispose();
  }
});

test('status calls made together share one read, but never one from before a git change the host made', async () => {
  const {h, ctx, workspaceId, work, host} = await setup();

  const together = [
    h.getWorktreeStatus(workspaceId),
    h.getWorktreeStatus(workspaceId),
  ];

  assert.equal(together[0], together[1], 'asked at once, read once');
  assert.notEqual(
    h.getWorktreeStatus(workspaceId, 'cloud'),
    together[0],
    "another placement's status is its own",
  );

  await Promise.all(together);

  // Once settled, the entry is evicted so external file/git changes are never masked by stale cache.
  const fresh = h.getWorktreeStatus(workspaceId);
  assert.notEqual(fresh, together[0], 'settled read is not reused');
  await fresh;

  // A read still under way when workspace sources change isn't shared with the reads after it.
  const beforeSourceChange = h.getWorktreeStatus(workspaceId);
  const currentProject = ctx.store.workspace(workspaceId)!;
  const originalSources = currentProject.sources.map(s =>
    s.kind === 'folder'
      ? {id: s.id, kind: 'folder' as const, path: s.path ?? ''}
      : {id: s.id, kind: 'repo' as const, url: s.url, branch: s.branch},
  );

  ctx.store.updateWorkspace(workspaceId, {
    name: currentProject.name,
    sources: [...originalSources, {kind: 'folder', path: join(work, '.git')}],
  });

  const afterSourceChange = h.getWorktreeStatus(workspaceId);
  assert.notEqual(
    afterSourceChange,
    beforeSourceChange,
    'source change invalidates in-flight status read',
  );

  await Promise.all([beforeSourceChange, afterSourceChange]);
  ctx.store.updateWorkspace(workspaceId, {
    name: currentProject.name,
    sources: originalSources,
  });

  // A read still under way when the user's own switch lands isn't shared with the reads after it.
  const before = h.getWorktreeStatus(workspaceId);
  await h.checkoutLocal(workspaceId, 'side', 'local', undefined, true);
  const after = h.getWorktreeStatus(workspaceId);
  assert.notEqual(after, before);
  assert.equal((await after).branch, 'side');
  assert.equal(git(work, 'branch', '--show-current'), 'side');

  // So is one under way while locked git work runs.
  let finish!: () => void;
  const running = ctx.gitLocks.repo(
    work,
    () => new Promise<void>(r => (finish = r)),
  );

  const during = h.getWorktreeStatus(workspaceId);
  assert.notEqual(h.getWorktreeStatus(workspaceId), during);
  while (!finish) await new Promise(r => setTimeout(r, 5));
  finish();
  await Promise.all([running, during]);

  host.dispose();
});

test('a worktree made before its repository was moved can still be removed', async () => {
  const {h, ctx, dir, workspaceId, work, worktree, stored, host} =
    await setup();

  const kept = await worktree('kept');
  const gone = await worktree('gone');

  // The repository moves, git is told (`git worktree repair`), and the project is pointed at the new folder.
  mkdirSync(join(dir, 'moved'));
  const moved = join(dir, 'moved', 'app');
  renameSync(work, moved);
  git(moved, 'worktree', 'repair', kept.path, gone.path);
  git(moved, 'worktree', 'remove', '--force', gone.path);
  const source = ctx.store.workspace(workspaceId)!.sources[0]!.id;
  ctx.store.bindFolder(workspaceId, source, moved);

  await h.getWorktreeStatus(workspaceId);
  assert.equal(stored(kept.id)!.repos[0]!.repoRoot, moved);
  assert.equal(stored(gone.id)!.repos[0]!.repoRoot, moved);

  for (const {id, path} of [kept, gone]) {
    await h.removeWorktree(workspaceId, id, {threads: 'archive', force: false});
    assert.equal(stored(id), undefined);
    assert.ok(!existsSync(path));
  }

  host.dispose();
});

test('branch lists follow the branches and worktrees the user makes', async () => {
  const {h, workspaceId, work, worktree, host} = await setup();
  const names = async () =>
    (await h.listBranches(workspaceId, '')).map(b => b.name);

  assert.deepEqual(await names(), ['main', 'origin/main']);
  git(work, 'branch', 'made-in-a-terminal');
  assert.ok((await names()).includes('made-in-a-terminal'));

  await worktree('feat');
  const feat = (await h.listBranches(workspaceId, 'feat'))[0];
  assert.equal(feat?.taken, 'has a worktree');
  assert.equal(
    (await h.listLocalBranches(workspaceId)).find(b => b.name === 'feat')
      ?.heldBy,
    'feat',
  );

  git(work, 'branch', '-D', 'made-in-a-terminal');
  assert.ok(!(await names()).includes('made-in-a-terminal'));
  assert.ok(
    !(await h.listLocalBranches(workspaceId)).some(
      b => b.name === 'made-in-a-terminal',
    ),
  );

  host.dispose();
});

test('merging a worktree while a thread is working in Local or the worktree queues and runs once idle', async () => {
  const {h, ctx, workspaceId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const localThread = thread('working on main');
  commit(path, 'b.txt', 'feature\n');

  // Simulate an active turn in Local by overriding status for that thread.
  let busy = true;
  const origStatus = ctx.threads.status.bind(ctx.threads);
  ctx.threads.status = (tid: string) =>
    tid === localThread && busy ? 'running' : origStatus(tid);

  const queued = await h.mergeWorktree(workspaceId, id, {
    commit: false,
    switchMain: false,
  });

  assert.ok(queued.queued, 'merge is queued instead of throwing');
  assert.equal(queued.queued.busy, 1);
  assert.match(queued.message, /Merge into main queued/);
  assert.ok(stored(id), 'worktree is still open while queued');
  assert.ok(ctx.gitQueue.holds(localThread), 'Local threads are held');

  // Wait for the queued job to finish once Local goes idle.
  const finished = new Promise<void>(resolve => {
    const off = ctx.events.subscribe(name => {
      if (name === 'gitJobFinished') {
        off();
        resolve();
      }
    });
  });

  busy = false;
  ctx.gitQueue.check();
  await finished;

  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'feature\n');
  assert.equal(stored(id), undefined);
  assert.ok(!existsSync(path));

  host.dispose();
});

test('repeated pullCurrent calls while a thread is working reuse the single queued pull job', async () => {
  const {h, ctx, workspaceId, thread, host} = await setup();
  const localThread = thread('working on main');

  let busy = true;
  const origStatus = ctx.threads.status.bind(ctx.threads);
  ctx.threads.status = (tid: string) =>
    tid === localThread && busy ? 'running' : origStatus(tid);

  const first = await h.pullCurrent(workspaceId);
  const second = await h.pullCurrent(workspaceId);
  const third = await h.pullCurrent(workspaceId);

  assert.ok(first.queued);
  assert.equal(second.queued?.jobId, first.queued.jobId);
  assert.equal(third.queued?.jobId, first.queued.jobId);
  assert.equal(ctx.gitQueue.list().length, 1);

  busy = false;
  ctx.gitQueue.remove(first.queued.jobId);
  host.dispose();
});

test('worktrees made outside Boxy are listed and imported together, and can be removed without deleting them', async () => {
  const {dir, h, work, worktree, host, workspaceId, stored} = await setup();
  await worktree('ours');
  const a = join(work, '.claude', 'worktrees', 'a');
  const b = join(dir, 'elsewhere', 'b');
  git(work, 'worktree', 'add', '-q', a, '-b', 'a');
  git(work, 'worktree', 'add', '-q', b, '-b', 'b');
  git(work, 'worktree', 'add', '-q', '--detach', join(dir, 'detached'));

  const found = await h.listOutsideWorktrees(workspaceId);
  assert.deepEqual(found.map(w => w.branch).sort(), ['a', 'b']);

  const made = await h.importWorktrees(workspaceId, [a, b, join(dir, 'nope')]);
  assert.match(made.message, /Added 2 worktrees/);
  assert.equal(made.warnings.length, 1);
  assert.deepEqual(await h.listOutsideWorktrees(workspaceId), []);

  const adopted = host.context.store
    .workspace(workspaceId)!
    .worktrees!.filter(w => w.adopted);

  assert.equal(adopted.length, 2);
  await h.removeWorktree(workspaceId, adopted[0]!.id, {
    threads: 'archive',
    force: false,
  });

  assert.equal(stored(adopted[0]!.id), undefined);
  assert.ok(existsSync(adopted[0]!.repos[0]!.path));
  assert.equal((await h.listOutsideWorktrees(workspaceId)).length, 1);

  host.dispose();
});

test('worktrees made outside Boxy can be deleted from disk, keeping dirty ones and local branches', async () => {
  const {dir, h, work, host, workspaceId} = await setup();
  const merged = join(dir, 'out', 'merged');
  const ahead = join(dir, 'out', 'ahead');
  const dirty = join(dir, 'out', 'dirty');
  git(work, 'worktree', 'add', '-q', merged, '-b', 'merged');
  git(work, 'worktree', 'add', '-q', ahead, '-b', 'ahead');
  git(work, 'worktree', 'add', '-q', dirty, '-b', 'dirty');
  git(ahead, 'commit', '-q', '--allow-empty', '-m', 'not landed');
  writeFileSync(join(dirty, 'wip.txt'), 'wip');
  const mergedTip = git(work, 'rev-parse', 'refs/heads/merged');
  const aheadTip = git(work, 'rev-parse', 'refs/heads/ahead');

  const res = await h.deleteOutsideWorktrees(workspaceId, [
    merged,
    ahead,
    dirty,
    work,
  ]);

  assert.match(res.message, /Deleted 2 worktrees/);
  assert.ok(!existsSync(merged) && !existsSync(ahead) && existsSync(dirty));
  assert.ok(res.warnings.some(w => /dirty: .*uncommitted/.test(w)));
  // The main checkout is never one of them, whatever the renderer sends.
  assert.ok(res.warnings.some(w => /isn't a worktree outside/.test(w)));
  assert.ok(existsSync(work));
  assert.equal(git(work, 'rev-parse', 'refs/heads/merged'), mergedTip);
  assert.equal(git(work, 'rev-parse', 'refs/heads/ahead'), aheadTip);

  host.dispose();
});

test('syncWorktree fetches non-default remote base branches (origin/<branch>) before syncing', async () => {
  const {dir, origin, work, h, workspaceId, stored, host} = await setup();

  // Create and push a non-default branch `release` on origin.
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  git(other, 'checkout', '-q', '-b', 'release');
  commit(other, 'release-v1.txt', 'v1\n');
  git(other, 'push', '-q', '-u', 'origin', 'release');

  // Fetch release into main checkout so we can cut a worktree from origin/release.
  git(work, 'fetch', '-q', 'origin', 'release');
  const created = await h.createWorktree(workspaceId, {
    branch: 'feat-on-release',
    from: 'origin/release',
  });

  const id = created.worktreeId!;
  const wtPath = stored(id)!.repos[0]!.path;
  assert.equal(readFileSync(join(wtPath, 'release-v1.txt'), 'utf8'), 'v1\n');

  // Push a new commit to origin/release from the other clone.
  commit(other, 'release-v2.txt', 'v2\n');
  git(other, 'push', '-q', 'origin', 'release');

  // syncWorktree must fetch origin/release (not only origin/main) and bring v2 in.
  const synced = await h.syncWorktree(workspaceId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.doesNotMatch(synced.message, /Already up to date/);
  assert.equal(readFileSync(join(wtPath, 'release-v2.txt'), 'utf8'), 'v2\n');

  host.dispose();
});

test('createForNewThread prefers the suggested slug, avoids local and origin collisions, and skips non-git projects', async () => {
  const {dir, origin, work, h, ctx, workspaceId, stored, host} = await setup();

  const wt = worktreeService(ctx);

  try {
    // Suggested slug wins over raw prompt text.
    const firstId = await wt.createForNewThread(
      workspaceId,
      'local',
      'it seems like whenever i start a new thread it picks bad names',
      async () => 'fix-login-redirect',
    );

    assert.ok(firstId);
    assert.equal(stored(firstId)!.repos[0]!.branch, 'werk/fix-login-redirect');

    // Local collision appends -2 instead of discarding the slug.
    const secondId = await wt.createForNewThread(
      workspaceId,
      'local',
      'some prompt',
      'fix-login-redirect',
    );

    assert.ok(secondId);
    assert.equal(
      stored(secondId)!.repos[0]!.branch,
      'werk/fix-login-redirect-2',
    );

    // Remote origin collision also increments to -3.
    const other = join(dir, 'other');
    git(dir, 'clone', '-q', origin, other);
    git(other, 'checkout', '-q', '-b', 'werk/fix-login-redirect-3');
    commit(other, 'remote-collision.txt', 'taken\n');
    git(other, 'push', '-q', '-u', 'origin', 'werk/fix-login-redirect-3');
    git(work, 'fetch', '-q', 'origin', 'werk/fix-login-redirect-3');

    const thirdId = await wt.createForNewThread(
      workspaceId,
      'local',
      'some prompt',
      'fix-login-redirect',
    );

    assert.ok(thirdId);
    assert.equal(
      stored(thirdId)!.repos[0]!.branch,
      'werk/fix-login-redirect-4',
    );

    // Null/unusable suggestion falls back to message text; unusable message falls back to werk/<id>.
    const msgId = await wt.createForNewThread(
      workspaceId,
      'local',
      'Add dark mode toggle',
      null,
    );

    assert.equal(stored(msgId!)!.repos[0]!.branch, 'werk/add-dark-mode-toggle');

    const uuidId = await wt.createForNewThread(
      workspaceId,
      'local',
      '???',
      '???',
    );

    assert.match(stored(uuidId!)!.repos[0]!.branch, /^werk\/[0-9a-f]{8}$/);

    // A non-git project returns null without invoking the slug callback.
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    await h.createWorkspace({
      name: 'Plain',
      sources: [{kind: 'folder', path: plain}],
    });

    const plainProjectId = ctx.store.activeWorkspaceId!;
    let called = false;
    const none = await wt.createForNewThread(
      plainProjectId,
      'local',
      'Do something',
      async () => {
        called = true;

        return 'should-not-run';
      },
    );

    assert.equal(none, null);
    assert.equal(called, false);
  } finally {
    host.dispose();
  }
});

/** A project whose origin has pull request 5, whose branch `gh` calls `head`, or can't say when that's null. */
async function setupPr(t: TestContext, head: string | null) {
  const s = await setup();
  const {dir, origin, work, h, workspaceId, stored, host} = s;
  const base = git(work, 'rev-parse', 'main');

  /** Makes the pull request one commit on top of `from`, so pushing again rewrites it unless `from` is its last. */
  const pushPr = (text: string, from = base) => {
    git(work, 'checkout', '-q', '-b', 'tmp', from);
    commit(work, 'a.txt', text, `pr ${text}`);
    git(work, 'push', '-qf', origin, 'HEAD:refs/pull/5/head');
    git(work, 'checkout', '-q', 'main');
    git(work, 'branch', '-qD', 'tmp');
  };

  const subject = (branch: string) =>
    git(work, 'log', '-1', '--format=%s', branch, '--');

  const open = async () => {
    const made = await h.createWorktree(workspaceId, {pr: 5});
    const {branch, path} = stored(made.worktreeId!)!.repos[0]!;

    return {
      id: made.worktreeId!,
      path,
      at: `${branch}: ${git(path, 'log', '-1', '--format=%s')}`,
    };
  };

  const remove = (id: string) =>
    h.removeWorktree(workspaceId, id, {force: false, threads: 'local'});

  mkdirSync(join(dir, 'bin'));
  writeFileSync(
    join(dir, 'bin', 'gh'),
    head === null
      ? '#!/bin/sh\nexit 1\n'
      : `#!/bin/sh\necho '{"headRefName":"${head}","baseRefName":"main","title":"t"}'\n`,
    {mode: 0o755},
  );

  const {PATH} = process.env;
  process.env.PATH = `${join(dir, 'bin')}${delimiter}${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    host.dispose();
  });

  pushPr('one');

  return {...s, base, pushPr, subject, open, remove};
}

test('opening a pull request again never moves a branch that has commits of its own', async t => {
  // As from a fork's `main`, which Local has too.
  const {work, pushPr, subject, open, remove} = await setupPr(t, 'main');

  const first = await open();
  assert.equal(first.at, 'pr-5: pr one');

  // The branch stays when its worktree goes, as its commit is nowhere else.
  commit(first.path, 'mine.txt', 'mine\n', 'my commit');
  await remove(first.id);
  const again = await open();
  assert.equal(subject('pr-5'), 'my commit');
  assert.equal(again.at, 'pr-5-2: pr one');
  assert.equal((await open()).at, 'pr-5-3: pr one', 'pr-5-2 is checked out');

  // One with nothing of its own moves on with the pull request.
  await remove(again.id);
  pushPr('two', git(work, 'rev-parse', 'pr-5-2'));
  const moved = await open();
  assert.equal(moved.at, 'pr-5-2: pr two');

  // A force-push leaves the old commits on no other branch, so they stay on theirs.
  await remove(moved.id);
  pushPr('rewritten');
  assert.equal((await open()).at, 'pr-5-4: pr rewritten');
  assert.equal(subject('pr-5-2'), 'pr two');
  assert.equal(subject('pr-5'), 'my commit');
  assert.equal(subject('main'), 'init');
});

test("a pull request gets its own branch name when that's free, and pr-<n> when git refuses it", async t => {
  const {work, subject, open} = await setupPr(t, 'feat');
  git(work, 'branch', 'feat/x');
  assert.equal((await open()).at, 'pr-5: pr one', 'feat clashes with feat/x');

  git(work, 'branch', '-m', 'feat/x', 'other');
  assert.equal((await open()).at, 'feat: pr one');
  assert.equal(subject('other'), 'init');
});

test('a pull request opened twice at once, without an answer from gh, gets two branches', async t => {
  const {open} = await setupPr(t, null);
  const both = await Promise.all([open(), open()]);
  assert.deepEqual(both.map(w => w.at).sort(), [
    'pr-5-2: pr one',
    'pr-5: pr one',
  ]);
});

test('opening a pull request again leaves a branch in the middle of a rebase alone', async t => {
  const {base, pushPr, subject, open} = await setupPr(t, 'main');
  const {path} = await open();
  assert.throws(() => git(path, 'rebase', '-q', '-f', '-x', 'false', base));
  assert.equal(git(path, 'branch', '--show-current'), '', 'stopped midway');

  pushPr('two', git(path, 'rev-parse', 'pr-5'));
  assert.equal((await open()).at, 'pr-5-2: pr two');
  assert.equal(subject('pr-5'), 'pr one');
});

test("a pull request whose branch can't be written stops with git's error", async t => {
  const {work, ctx, workspaceId, open} = await setupPr(t, 'main');
  writeFileSync(join(work, '.git', 'refs', 'heads', 'pr-5.lock'), '');

  await assert.rejects(open(), /pr-5\.lock/);
  assert.equal(git(work, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(ctx.store.workspace(workspaceId)!.worktrees?.length ?? 0, 0);
});

test('createForNewThread awaits fetchDefaultBranches so new branch starts from latest origin/main', async () => {
  const {dir, origin, ctx, workspaceId, stored, host} = await setup();

  try {
    // Advance origin/main from another clone while local main and origin/main remain stale.
    const other = join(dir, 'other-remote-advance');
    git(dir, 'clone', '-q', origin, other);
    commit(other, 'upstream-latest.txt', 'fresh\n');
    git(other, 'push', '-q', 'origin', 'main');
    const latestRemoteHead = git(other, 'rev-parse', 'HEAD');

    const wtId = await worktreeService(ctx).createForNewThread(
      workspaceId,
      'local',
      'Fresh base task',
      'fresh-base',
    );

    assert.ok(wtId);
    const wtPath = stored(wtId)!.repos[0]!.path;
    assert.equal(
      git(wtPath, 'rev-parse', 'HEAD'),
      latestRemoteHead,
      'new worktree should cut from fetched origin/main, not stale local origin/main',
    );
  } finally {
    host.dispose();
  }
});

test('create and createForNewThread await worktree:create hooks before returning', async () => {
  const {ctx, workspaceId, stored, host} = await setup();

  try {
    ctx.store.addWorkspaceHook(workspaceId, {
      trigger: 'worktree:create',
      command:
        "node -e \"setTimeout(() => require('node:fs').writeFileSync('.hook-ran', 'ok'), 150)\"",
    });

    const service = worktreeService(ctx);
    const created = await service.create(workspaceId, {
      branch: 'feat/hook-create',
      placement: 'local',
    });

    assert.ok(created.worktreeId);
    const createdPath = stored(created.worktreeId)!.repos[0]!.path;
    assert.equal(
      existsSync(join(createdPath, '.hook-ran')),
      true,
      'create() must await worktree:create hook before resolving',
    );

    const newThreadWtId = await service.createForNewThread(
      workspaceId,
      'local',
      'Hook before turn',
      'hook-new-thread',
    );

    assert.ok(newThreadWtId);
    const newThreadPath = stored(newThreadWtId)!.repos[0]!.path;
    assert.equal(
      existsSync(join(newThreadPath, '.hook-ran')),
      true,
      'createForNewThread() must await worktree:create hook before resolving',
    );
  } finally {
    host.dispose();
  }
});

test('removing a worktree with archive preserves thread recovery snapshots and enforces target bindings', async () => {
  const {work, ctx, workspaceId, stored, host} = await setup();

  try {
    const service = worktreeService(ctx);
    const created = await service.create(workspaceId, {
      branch: 'feat/archive-keep-snap',
      placement: 'local',
    });

    const wtId = created.worktreeId!;
    const wtPath = stored(wtId)!.repos[0]!.path;
    const thread = ctx.store.createThread(
      workspaceId,
      'Archived thread',
      'm1',
      wtId,
      'local',
    );

    // Record both recovery snapshot ref families for the thread.
    const head = git(wtPath, 'rev-parse', 'HEAD');
    git(work, 'update-ref', `refs/rokura/${thread.id}`, head);
    git(work, 'update-ref', `refs/rokura-turns/${thread.id}/1`, head);

    // Target-binding mismatch (branch) rejects before removing anything.
    await assert.rejects(
      async () =>
        service.remove(workspaceId, wtId, {
          threads: 'archive',
          force: false,
          expectedBranch: 'feat/wrong-branch',
        }),
      /not feat\/wrong-branch/,
    );

    // Clean-only removal (force: false) refuses late uncommitted changes injected AFTER `changedFiles` precheck
    // has already passed (proving `git worktree remove` runs without `--force` and preserves the on-disk edit).
    const {removeWorktrees} = await import('../src/worktrees/worktrees.ts');
    const {Git, localRepos} = await import('../src/git/git.ts');
    const dirtyFile = join(wtPath, 'late-edit.txt');
    let injected = false;
    const lateEditGit = new Git({
      ...localRepos.host,
      async gitRaw(cwd, args, env, opts) {
        if (!injected && args[0] === 'worktree' && args[1] === 'remove') {
          injected = true;
          writeFileSync(dirtyFile, 'late change after precheck\n');
        }

        return localRepos.host.gitRaw(cwd, args, env, opts);
      },
    });

    await assert.rejects(
      async () =>
        removeWorktrees(stored(wtId)!.repos, {force: false}, lateEditGit),
      /modified or untracked|uncommitted changes/i,
    );

    assert.equal(
      injected,
      true,
      'late edit must be injected right before git worktree remove',
    );

    assert.equal(
      readFileSync(dirtyFile, 'utf8'),
      'late change after precheck\n',
      'clean-only git worktree remove must preserve the late on-disk edit',
    );

    // Once clean, removal archives the thread, preserves both recovery snapshot ref families, and performs no git fetch.
    const {rmSync: removeFile} = await import('node:fs');
    removeFile(dirtyFile);
    const {localGit} = await import('../src/git/git-host.ts');
    const origGitRaw = localGit.gitRaw;
    let cleanupFetchCalls = 0;

    localGit.gitRaw = async (cwd, args, env, opts) => {
      if (args[0] === 'fetch') cleanupFetchCalls++;

      return origGitRaw(cwd, args, env, opts);
    };

    try {
      await service.remove(workspaceId, wtId, {
        threads: 'archive',
        force: false,
        expectedBranch: 'feat/archive-keep-snap',
        expectedHead: head,
      });
    } finally {
      localGit.gitRaw = origGitRaw;
    }

    assert.equal(
      cleanupFetchCalls,
      0,
      'ordinary worktree cleanup must not request a default-branch git fetch',
    );

    assert.equal(stored(wtId), undefined);
    assert.notEqual(
      git(work, 'for-each-ref', `refs/rokura/${thread.id}`),
      '',
      'archiving a worktree must preserve refs/rokura/* recovery snapshots',
    );

    assert.notEqual(
      git(work, 'for-each-ref', `refs/rokura-turns/${thread.id}/1`),
      '',
      'archiving a worktree must preserve refs/rokura-turns/* recovery snapshots',
    );

    // Permanent thread deletion via the production owner cleans up both snapshot ref families.
    ctx.store.deleteThread(thread.id);
    const deadline = Date.now() + 2_000;

    while (
      Date.now() < deadline &&
      (git(work, 'for-each-ref', `refs/rokura/${thread.id}`) !== '' ||
        git(work, 'for-each-ref', `refs/rokura-turns/${thread.id}`) !== '')
    ) {
      await new Promise(r => setTimeout(r, 25));
    }

    assert.equal(
      git(work, 'for-each-ref', `refs/rokura/${thread.id}`),
      '',
      'permanent thread deletion must clean up refs/rokura/*',
    );

    assert.equal(
      git(work, 'for-each-ref', `refs/rokura-turns/${thread.id}`),
      '',
      'permanent thread deletion must clean up refs/rokura-turns/*',
    );
  } finally {
    host.dispose();
  }
});

test('merged-PR cleanup invokes fresh host-scoped PR lookup, rejects wrong-repository PR response, and removes matching PR', async () => {
  const {ghExec} = await import('../src/git/branch-pr.ts');
  const {work, ctx, workspaceId, stored, host} = await setup();
  const origGhRun = ghExec.run;

  try {
    const service = worktreeService(ctx);
    const created = await service.create(workspaceId, {
      branch: 'feat/pr-repo-bind',
      placement: 'local',
    });

    const wtId = created.worktreeId!;
    const wtPath = stored(wtId)!.repos[0]!.path;
    const headSha = git(wtPath, 'rev-parse', 'HEAD');
    const localBareOrigin = git(work, 'remote', 'get-url', 'origin');
    // Keep git fetch transport 100% local via insteadOf while `config --get remote.origin.url` preserves canonical identity.
    git(
      work,
      'config',
      `url.${localBareOrigin}.insteadOf`,
      'https://github.com/acme/actual-repo.git',
    );

    git(
      work,
      'remote',
      'set-url',
      'origin',
      'https://github.com/acme/actual-repo.git',
    );

    const ghCalls: string[][] = [];
    let currentPayload = '';

    ghExec.run = ((
      _file: string,
      args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      ghCalls.push([...args]);
      cb(null, currentPayload, '');
    }) as typeof ghExec.run;

    // 1. Repository matches `expectedPrUrl`, so lookup runs scoped with `-R github.com/acme/actual-repo`; forge returns a valid PR object for a DIFFERENT repo -> refused.
    currentPayload = JSON.stringify({
      number: 42,
      title: 'Wrong repo PR',
      url: 'https://github.com/acme/other-repo/pull/42',
      state: 'MERGED',
      baseRefName: 'main',
      headRefOid: headSha,
    });

    await assert.rejects(
      async () =>
        service.remove(workspaceId, wtId, {
          threads: 'archive',
          force: false,
          expectedBranch: 'feat/pr-repo-bind',
          expectedPrNumber: 42,
          expectedPrUrl: 'https://github.com/acme/actual-repo/pull/42',
        }),
      /no longer matches merged PR #42/,
    );

    assert.equal(ghCalls.length, 1, 'fresh PR lookup must have invoked gh');
    assert.deepEqual(
      ghCalls[0]!.slice(0, 5),
      ['pr', 'view', '42', '-R', 'github.com/acme/actual-repo'],
      'local fresh PR lookup must scope gh with full -R <host/owner/repo>',
    );

    assert.ok(
      stored(wtId),
      'worktree must remain intact when live PR response belongs to a different repository',
    );

    // 2. Matching PR response, but an archive hook rewrites `origin` before final verification -> refused with checkout and thread intact.
    const prThread = ctx.store.createThread(
      workspaceId,
      'PR thread',
      undefined,
      wtId,
    );

    currentPayload = JSON.stringify({
      number: 42,
      title: 'Matching PR',
      url: 'https://github.com/acme/actual-repo/pull/42',
      state: 'MERGED',
      baseRefName: 'main',
      headRefOid: headSha,
    });

    const origRunHooks = ctx.scripts.runHooksForTrigger.bind(ctx.scripts);
    let archiveHookRan = false;

    (ctx.scripts as any).runHooksForTrigger = async (
      place: unknown,
      trigger: string,
    ) => {
      if (trigger === 'worktree:archive') {
        archiveHookRan = true;
        git(
          work,
          'remote',
          'set-url',
          'origin',
          'https://github.com/acme/hijacked-repo.git',
        );
      }

      return {ok: true, status: 'succeeded', failedHooks: []};
    };

    try {
      await assert.rejects(
        async () =>
          service.remove(workspaceId, wtId, {
            threads: 'archive',
            force: false,
            expectedBranch: 'feat/pr-repo-bind',
            expectedPrNumber: 42,
            expectedPrUrl: 'https://github.com/acme/actual-repo/pull/42',
          }),
        /no longer matches merged PR #42/,
      );
    } finally {
      (ctx.scripts as any).runHooksForTrigger = origRunHooks;
      git(
        work,
        'remote',
        'set-url',
        'origin',
        'https://github.com/acme/actual-repo.git',
      );
    }

    assert.equal(archiveHookRan, true, 'archive hook must have executed');
    assert.ok(
      stored(wtId),
      'worktree must remain intact when an archive hook changes origin before final verification',
    );

    assert.equal(
      ctx.store.thread(prThread.id)?.worktreeId,
      wtId,
      'thread must remain attached to the worktree when post-hook origin check refuses removal',
    );

    assert.equal(
      Boolean(ctx.store.thread(prThread.id)?.archivedAt),
      false,
      'thread must not be archived when post-hook origin check refuses removal',
    );

    // 3. Matching merged PR object for `acme/actual-repo` with intact origin -> lookup passes and worktree is removed locally (zero network).
    await service.remove(workspaceId, wtId, {
      threads: 'archive',
      force: false,
      expectedBranch: 'feat/pr-repo-bind',
      expectedPrNumber: 42,
      expectedPrUrl: 'https://github.com/acme/actual-repo/pull/42',
    });

    assert.equal(
      stored(wtId),
      undefined,
      'matching merged PR must pass fresh verification and remove the worktree',
    );

    assert.equal(
      existsSync(wtPath),
      false,
      'matching merged PR cleanup must remove the worktree folder from disk',
    );

    assert.equal(
      git(work, 'rev-parse', 'refs/heads/feat/pr-repo-bind'),
      headSha,
      'merged-PR cleanup must keep the local branch at its exact tip',
    );

    assert.equal(
      ghCalls.length,
      3,
      'fresh PR verification must bypass any 1-minute cache on every call',
    );
  } finally {
    ghExec.run = origGhRun;
    host.dispose();
  }
});

test('ensureWorktreeReadyForSend retries failed setup on the same checkout without admitting an early turn', async () => {
  const {ctx, workspaceId, stored, host} = await setup();

  try {
    const {ensureWorktreeReadyForSend} =
      await import('../src/worktrees/worktree-service.ts');

    const service = worktreeService(ctx);
    let attempts = 0;
    let shouldFail = true;

    (ctx.scripts as any).runHooksForTrigger = async (
      _place: unknown,
      trigger: string,
    ) => {
      if (trigger !== 'worktree:create') {
        return {ok: true, status: 'succeeded', failedHooks: []};
      }

      attempts++;

      return shouldFail
        ? {ok: false, status: 'failed', failedHooks: ['npm ci']}
        : {ok: true, status: 'succeeded', failedHooks: []};
    };

    let createdId = '';
    await assert.rejects(
      () =>
        service.createForNewThread(
          workspaceId,
          'local',
          'Retry setup',
          'retry-setup',
          undefined,
          id => {
            createdId = id;
          },
        ),
      /Worktree setup hook failed/,
    );

    assert.ok(createdId.length > 0);
    assert.ok(stored(createdId)?.setupError);

    // Retrying while the hook still fails rejects without clearing setupError.
    await assert.rejects(
      () => ensureWorktreeReadyForSend(ctx, workspaceId, createdId),
      /Worktree setup hook failed/,
    );

    assert.equal(attempts, 2);
    assert.ok(stored(createdId)?.setupError);

    // Once the hook passes, retrying on the same checkout succeeds and clears setupError.
    shouldFail = false;
    await ensureWorktreeReadyForSend(ctx, workspaceId, createdId);
    assert.equal(attempts, 3);
    assert.equal(stored(createdId)?.setupError, undefined);
  } finally {
    host.dispose();
  }
});

test('fresh-worktree send activates the new thread, and retrying after failed setup reuses the checkout without empty threads', async () => {
  const {h, ctx, workspaceId, host} = await setup();

  try {
    // Stub runtime and startTurn so we test thread creation/activation/setup admission without calling a model.
    const startedThreads: string[] = [];
    (ctx as any).runtime = () => ({});

    (ctx as any).startTurn = async (tid: string) => {
      startedThreads.push(tid);
    };

    // 1. Successful fresh-worktree send must activate the newly created thread (not leave the blank draft selected).
    ctx.activate(workspaceId, null, null, 'local');
    await h.sendMessage({
      text: 'Build feature',
      attachments: [],
      freshWorktree: true,
    });

    assert.ok(
      ctx.store.activeThreadId,
      'successful fresh-worktree send must activate the newly created thread',
    );

    const firstThread = ctx.store.thread(ctx.store.activeThreadId!);
    assert.ok(firstThread?.worktreeId);
    assert.equal(startedThreads.length, 1);

    // 2. Failed setup binds the draft to the created worktree, creates NO empty thread, and retries the same checkout.
    let hookFail = true;

    (ctx.scripts as any).runHooksForTrigger = async (
      _place: unknown,
      trigger: string,
    ) => {
      if (trigger !== 'worktree:create') {
        return {ok: true, status: 'succeeded', failedHooks: []};
      }

      return hookFail
        ? {ok: false, status: 'failed', failedHooks: ['npm ci']}
        : {ok: true, status: 'succeeded', failedHooks: []};
    };

    const countThreads = () =>
      ctx.store.threads.filter(t => t.workspaceId === workspaceId).length;

    ctx.activate(workspaceId, null, null, 'local');
    const threadsBeforeFail = countThreads();
    const wtsBeforeFail = (ctx.store.workspace(workspaceId)?.worktrees ?? [])
      .length;

    await assert.rejects(
      async () =>
        h.sendMessage({
          text: 'Retry draft',
          attachments: [],
          freshWorktree: true,
        }),
      /Worktree setup hook failed/,
    );

    const boundWtId = ctx.store.draftWorktreeId;
    assert.ok(
      boundWtId,
      'failed setup must bind the blank draft to the created worktree',
    );

    assert.equal(ctx.store.activeThreadId, null);
    assert.equal(
      countThreads(),
      threadsBeforeFail,
      'failed setup must not create an empty thread',
    );

    assert.equal(
      (ctx.store.workspace(workspaceId)?.worktrees ?? []).length,
      wtsBeforeFail + 1,
    );

    // Resending while setup still fails must NOT allocate a second worktree or create an empty thread.
    await assert.rejects(
      async () =>
        h.sendMessage({
          text: 'Retry draft',
          attachments: [],
          freshWorktree: true,
        }),
      /Worktree setup hook failed/,
    );

    assert.equal(ctx.store.draftWorktreeId, boundWtId);
    assert.equal(
      countThreads(),
      threadsBeforeFail,
      'failed retry must not leave an empty conversation',
    );

    assert.equal(
      (ctx.store.workspace(workspaceId)?.worktrees ?? []).length,
      wtsBeforeFail + 1,
      'retry must reuse the same worktree instead of allocating a second one',
    );

    // Once setup passes, resending reuses boundWtId and activates the new thread.
    hookFail = false;
    await h.sendMessage({
      text: 'Retry draft',
      attachments: [],
      freshWorktree: true,
    });

    assert.ok(ctx.store.activeThreadId);
    assert.equal(
      ctx.store.thread(ctx.store.activeThreadId!)?.worktreeId,
      boundWtId,
      'successful retry must start the thread on the same checkout',
    );

    assert.equal(
      (ctx.store.workspace(workspaceId)?.worktrees ?? []).length,
      wtsBeforeFail + 1,
    );

    // 3. Named-project draft whose setup fails and then succeeds on retry must preserve project membership.
    await h.updateSettings({featureFlags: {projects: true}});
    await h.saveWorkspaceGroup(
      workspaceId,
      {
        id: 'proj-alpha',
        name: 'Alpha',
        description: '',
        notes: '',
        issueIds: [],
        linearProjectIds: [],
        worktreeIds: [],
      },
      'create',
    );

    hookFail = true;
    h.newThread(workspaceId, null, undefined, null, 'proj-alpha');
    await assert.rejects(
      async () =>
        h.sendMessage({
          text: 'Named project draft',
          attachments: [],
          freshWorktree: true,
        }),
      /Worktree setup hook failed/,
    );

    const namedWtId = ctx.store.draftWorktreeId!;
    assert.ok(namedWtId);
    hookFail = false;
    await h.sendMessage({
      text: 'Named project draft',
      attachments: [],
      freshWorktree: true,
    });

    const recoveredThread = ctx.store.thread(ctx.store.activeThreadId!)!;
    assert.equal(recoveredThread.worktreeId, namedWtId);
    assert.deepEqual(
      ctx.store.workspace(workspaceId)?.groups?.find(g => g.id === 'proj-alpha')
        ?.worktreeIds,
      [namedWtId],
      'retrying a named-project draft after failed setup must keep the worktree in that project',
    );

    // 4. A throwing onWorktreeCreated callback (e.g. failing project assignment) must abort and settle the setup
    // barrier so subsequent admission or retry settles instead of hanging forever.
    const {awaitWorktreeReady, ensureWorktreeReadyForSend} =
      await import('../src/worktrees/worktree-service.ts');

    const service = worktreeService(ctx);
    let strandedId = '';
    await assert.rejects(
      () =>
        service.createForNewThread(
          workspaceId,
          'local',
          'Throwing group write',
          'throw-group',
          undefined,
          id => {
            strandedId = id;
            throw new Error('simulated project write failure');
          },
        ),
      /simulated project write failure/,
    );

    assert.ok(strandedId.length > 0);
    await assert.rejects(
      () => awaitWorktreeReady(ctx, workspaceId, strandedId),
      /simulated project write failure/,
    );

    // A subsequent retry via ensureWorktreeReadyForSend settles cleanly once hooks succeed.
    hookFail = false;
    await ensureWorktreeReadyForSend(ctx, workspaceId, strandedId);
    await awaitWorktreeReady(ctx, workspaceId, strandedId);

    // 4. Empty-message error in onWorktreeCreated must abort without running hooks.
    let emptyAbortHooksCalled = 0;
    const prevRunHooks = ctx.scripts.runHooksForTrigger;

    (ctx.scripts as any).runHooksForTrigger = async (
      place: unknown,
      trigger: string,
    ) => {
      if (trigger === 'worktree:create') emptyAbortHooksCalled++;

      return prevRunHooks.call(ctx.scripts, place as any, trigger as any);
    };

    let emptyErrWtId = '';
    await assert.rejects(
      () =>
        service.createForNewThread(
          workspaceId,
          'local',
          'Empty error throw',
          'empty-err',
          undefined,
          id => {
            emptyErrWtId = id;
            throw new Error('');
          },
        ),
      Error,
    );

    assert.ok(emptyErrWtId.length > 0);
    await assert.rejects(
      () => awaitWorktreeReady(ctx, workspaceId, emptyErrWtId),
      /Worktree setup was aborted/,
    );

    assert.equal(
      emptyAbortHooksCalled,
      0,
      'empty-message callback error must abort setup without running hooks',
    );

    (ctx.scripts as any).runHooksForTrigger = prevRunHooks;

    // 5. Shared closing reservation blocks BOTH createReviewThread and prepareFork while removal is in progress.
    const existingInWt = ctx.store.createThread(
      workspaceId,
      'Source thread for fork',
      'm1',
      strandedId,
      'local',
    );

    let reviewBlocked = false;
    let forkBlocked = false;
    const origRunHooks = ctx.scripts.runHooksForTrigger.bind(ctx.scripts);

    (ctx.scripts as any).runHooksForTrigger = async (
      place: {worktreeId: string | null},
      trigger: string,
    ) => {
      if (trigger === 'worktree:archive' && place.worktreeId === strandedId) {
        assert.throws(
          () => h.createReviewThread(workspaceId, strandedId, 'Late review'),
          /being removed/,
        );

        reviewBlocked = true;

        assert.throws(
          () =>
            ctx.store.prepareFork(existingInWt.id, 0, () => ({
              history: [],
              messages: [],
              events: [],
            })),
          /being removed/,
        );

        forkBlocked = true;
      }

      return origRunHooks(place as any, trigger as any);
    };

    await service.remove(workspaceId, strandedId, {
      threads: 'archive',
      force: false,
    });

    assert.equal(
      reviewBlocked,
      true,
      'createReviewThread must be blocked while worktree removal is reserved',
    );

    assert.equal(
      forkBlocked,
      true,
      'prepareFork must be blocked while worktree removal is reserved',
    );
  } finally {
    host.dispose();
  }
});
