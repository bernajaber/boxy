import assert from 'node:assert/strict';
import {rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, test, type TestContext} from 'node:test';

import {
  commit,
  type El,
  elements,
  git,
  gitPlace,
  renderer,
} from './git-place.ts';

let useGitActions: (...args: any[]) => any;
let WorkspaceLine: (props: object) => unknown;

before(async () => {
  ({useGitActions} = await import(
    renderer('features/sidebar/use-git-actions.ts')
  ));

  ({WorkspaceLine} = await import(
    renderer('features/composer/workspace-line.tsx')
  ));
});

const nothing = async () => {};

/** Local's branch picker, in the sidebar and under the composer: what the user clicks there, and the notice shown. */
const PICKERS = {
  async sidebar(app: Awaited<ReturnType<typeof gitPlace>>) {
    const seen = await app.render(
      project => useGitActions(project, [], nothing, nothing),
      await app.project(),
    );

    return {
      switchTo: (branch: string) =>
        app.act(() => seen.current.switchLocal('local', branch)),
      pull: () => app.act(() => seen.current.pullLocal('main', 'local')),
      fetch: () => app.act(() => seen.current.fetchAll('local', 'local')),
      notice: () => seen.current.notice,
    };
  },
  async composer(app: Awaited<ReturnType<typeof gitPlace>>) {
    const seen = await app.render(
      project => WorkspaceLine({project, worktreeId: null}),
      await app.project(),
    );

    const find = (prop: string): El =>
      elements(seen.current).find(e => prop in e.props)!;

    const action = (label: RegExp) => {
      const found = find('onSwitch').props.actions.find((a: {label: string}) =>
        label.test(a.label),
      );

      assert.ok(found && !found.blocked, `${label} is offered`);

      return app.act(() => found.act());
    };

    return {
      switchTo: (branch: string) =>
        app.act(() => find('onSwitch').props.onSwitch(branch)),
      pull: () => action(/^Pull/),
      fetch: () => action(/^Fetch/),
      notice: () => find('notice')?.props.notice ?? null,
    };
  },
};

const says = (notice: any) =>
  [notice?.error, notice?.result?.message, ...(notice?.result?.warnings ?? [])]
    .filter(Boolean)
    .join('\n');

for (const [where, open] of Object.entries(PICKERS)) {
  const setup = async (t: TestContext) => {
    const app = await gitPlace(t);

    return {
      ...app,
      threads: () => app.ctx.store.threads.length,
      branch: () => git(app.work, 'branch', '--show-current'),
      picker: await open(app),
    };
  };

  test(`${where}: a switch refused as a thread is working is shown, and starts no agent`, async t => {
    const app = await gitPlace(t);
    git(app.work, 'branch', 'other');
    await app.h.sendMessage({text: 'Refactor a.txt', attachments: []});
    const picker = await open(app);

    await picker.switchTo('other');

    assert.equal(app.ctx.store.threads.length, 1);
    assert.match(says(picker.notice()), /still working/);
    assert.equal(git(app.work, 'branch', '--show-current'), 'main');
  });

  test(`${where}: a switch that works says so, in place of an earlier refusal`, async t => {
    const {work, branch, picker} = await setup(t);
    git(work, 'branch', 'other');
    await picker.switchTo('gone');

    await picker.switchTo('other');

    assert.equal(says(picker.notice()), 'Local is on other now.');
    assert.equal(branch(), 'other');
  });

  test(`${where}: a switch refused over an unfinished merge is shown, and starts no agent`, async t => {
    const {work, threads, picker} = await setup(t);
    git(work, 'checkout', '-qb', 'other');
    commit(work, 'a.txt', 'other\n');
    git(work, 'checkout', '-q', 'main');
    commit(work, 'a.txt', 'main\n');
    assert.throws(() => git(work, 'merge', 'other'));

    await picker.switchTo('other');

    assert.equal(threads(), 0);
    assert.match(says(picker.notice()), /conflicted file/);
  });

  test(`${where}: a switch git itself refuses goes to an agent, with git's reason`, async t => {
    const {work, threads, branch, model, picker} = await setup(t);
    git(work, 'checkout', '-qb', 'other');
    commit(work, 'a.txt', 'other\n');
    git(work, 'checkout', '-q', 'main');
    writeFileSync(join(work, 'a.txt'), 'unsaved\n');
    // An earlier refusal's notice goes once the agent takes over.
    await picker.switchTo('gone');
    assert.match(says(picker.notice()), /no branch called gone/);

    await picker.switchTo('other');

    assert.equal(threads(), 1);
    assert.match(await model.asked, /would be overwritten by checkout/);
    assert.equal(picker.notice(), null);
    assert.equal(branch(), 'main');
  });

  test(`${where}: a pull with nothing to pull from is shown, and starts no agent`, async t => {
    const app = await gitPlace(t);
    git(app.work, 'branch', '--unset-upstream');
    const picker = await open(app);

    await picker.pull();

    assert.equal(app.ctx.store.threads.length, 0);
    assert.match(says(picker.notice()), /doesn't track a remote branch/);
  });

  test(`${where}: a pull that fails in git goes to an agent, with git's reason`, async t => {
    const {origin, threads, model, picker} = await setup(t);
    rmSync(origin, {recursive: true});

    await picker.pull();

    assert.equal(threads(), 1);
    assert.match(await model.asked, /does not appear to be a git repository/);
    assert.equal(picker.notice(), null);
  });

  test(`${where}: fetching says whether it worked`, async t => {
    const {origin, picker} = await setup(t);

    await picker.fetch();
    assert.equal(says(picker.notice()), 'Fetched all remotes.');

    rmSync(origin, {recursive: true});
    await picker.fetch();
    assert.match(picker.notice().error, /^Couldn't fetch/);
  });
}
