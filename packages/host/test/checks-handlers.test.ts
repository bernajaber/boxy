import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test} from 'node:test';

import {appendPrFooter} from '../src/handlers/checks-gh.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

const base = realpathSync(mkdtempSync(join(tmpdir(), 'loop-checks-')));
const log = join(base, 'gh-calls.jsonl');

/**
 * A stand-in for `gh` on PATH: it writes down each call and the folder it ran in, and answers as GitHub would for
 * `acme/app`, with an open pull request whose head is the branch checked out where it ran. FAKE_GH_MODE makes it
 * fail: `no-pr`, `no-auth`, `no-checks`, `rate-limit` for the checks and the user, or `fail` for anything that isn't
 * a read.
 */
const fake = `import {appendFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, cwd: process.cwd()}) + '\\n');
const mode = process.env.FAKE_GH_MODE ?? '';
const fail = (s) => { process.stderr.write(s); process.exit(1); };
const [a, b] = args;
if (mode === 'no-auth') fail('To get started with GitHub CLI, please run:  gh auth login\\n');
if (a === 'repo' && b === 'view') {
  process.stdout.write('{"nameWithOwner":"acme/app"}');
} else if (a === 'pr' && b === 'view') {
  if (mode === 'no-pr') fail('no pull requests found for branch\\n');
  if (mode === 'detached') fail('could not determine current branch: failed to run git: not on any branch\\n');
  const head = execFileSync('git', ['branch', '--show-current'], {encoding: 'utf8'}).trim();
  process.stdout.write(JSON.stringify({number: 7, title: 'T', state: 'OPEN', url: 'https://github.com/acme/app/pull/7',
    isDraft: false, reviewDecision: null, mergeStateStatus: null, mergeable: null, baseRefName: 'main', headRefName: head}));
} else if (a === 'pr' && b === 'checks') {
  if (mode === 'no-checks') fail("no checks reported on the 'feat' branch\\n");
  if (mode === 'rate-limit') fail('API rate limit exceeded for user ID 1.\\n');
  process.stdout.write('[]');
} else if (a === 'pr' && b === 'list') {
  const pr = {number: 7, title: 'T', url: 'https://github.com/acme/app/pull/7', headRefName: 'feat', baseRefName: 'main', author: {login: 'octocat'}};
  process.stdout.write(JSON.stringify(mode === 'no-pr' ? [] : [pr]));
}
else if (a === 'stack' && mode === 'stack') process.stdout.write('{"trunk":"main","branches":[{"name":"feat","isCurrent":true,"pr":{"number":7}}]}');
else if (a === 'api' && b === 'user') { if (mode === 'rate-limit') fail('API rate limit exceeded for user ID 1.\\n'); process.stdout.write('octocat\\n'); }
else if (a === 'api' && b === 'graphql' && args.some(x => x.startsWith('query=query'))) process.stdout.write('{"data":{}}');
else if (mode === 'fail') fail('HTTP 404\\n');
else process.stdout.write('line 1\\nline 2\\n');
`;

const bin = join(base, 'bin');
mkdirSync(bin);
writeFileSync(join(base, 'gh.mjs'), fake);
writeFileSync(
  join(bin, 'gh'),
  `#!/bin/sh\nexec "${process.execPath}" "${join(base, 'gh.mjs')}" "$@"\n`,
);

chmodSync(join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

/** The `gh` calls made since the last read, and clears them. */
function calls(): {args: string[]; cwd: string}[] {
  if (!existsSync(log)) return [];
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  rmSync(log);

  return lines.map(l => JSON.parse(l) as {args: string[]; cwd: string});
}

/** A project on `main`, with a worktree on `feat`: the place whose pull request each action must reach. */
async function setup() {
  const dir = mkdtempSync(join(base, 'p-'));
  const origin = join(dir, 'origin.git');
  const app = join(dir, 'app');
  mkdirSync(app);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'config', 'user.email', 't@t');
  git(app, 'config', 'user.name', 't');
  writeFileSync(join(app, 'a.txt'), 'one\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'init');
  git(app, 'remote', 'add', 'origin', origin);
  git(app, 'push', '-q', '-u', 'origin', 'main');

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {store} = host.context;
  const projectId = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  }).id;

  const worktreeId = (
    await host.handlers.createWorktree(projectId, {
      branch: 'feat',
    })
  ).worktreeId!;

  const worktree = store
    .project(projectId)!
    .worktrees!.find(w => w.id === worktreeId)!.repos[0]!.path;

  calls();

  return {
    host,
    app,
    worktree,
    main: {projectId, worktreeId: null},
    feat: {projectId, worktreeId},
  };
}

test("getChecks shows the pull request of the place's own branch: a worktree's, not the main checkout's", async () => {
  const {host, app, worktree, main, feat} = await setup();

  const own = await host.handlers.getChecks(feat);
  assert.equal(own.kind === 'pr' && own.pr.headRefName, 'feat');
  assert.ok(calls().every(c => c.cwd === worktree));

  const local = await host.handlers.getChecks(main);
  assert.equal(local.kind === 'pr' && local.pr.headRefName, 'main');
  assert.ok(calls().every(c => c.cwd === app));

  await host.dispose(0);
});

test('each pull request action runs in the place’s checkout and names the repository, pull request and ids it was given', async () => {
  const {host, worktree, feat} = await setup();
  const h = host.handlers;
  const url = 'https://github.com/acme/app/pull/7';

  const actions: [() => unknown, string[]][] = [
    [
      () => h.createPullRequest(feat, {title: 'T', body: 'B', base: 'main'}),
      [
        'pr',
        'create',
        '--title',
        'T',
        '--body',
        appendPrFooter('B'),
        '--base',
        'main',
      ],
    ],
    [
      () => h.postPrComment(feat, url, 'hi'),
      ['pr', 'comment', url, '--body', 'hi'],
    ],
    [
      () => h.replyToPrComment(feat, 7, 55, 'yes'),
      ['api', 'repos/acme/app/pulls/7/comments/55/replies', '-f', 'body=yes'],
    ],
    [
      () => h.editPrComment(feat, 55, 'better'),
      [
        'api',
        '-X',
        'PATCH',
        'repos/acme/app/pulls/comments/55',
        '-f',
        'body=better',
      ],
    ],
    [
      () => h.deletePrComment(feat, 55),
      ['api', '-X', 'DELETE', 'repos/acme/app/pulls/comments/55'],
    ],
    [
      () =>
        h.getCheckLog(
          feat,
          'https://github.com/acme/app/actions/runs/1/job/99',
        ),
      ['api', 'repos/acme/app/actions/jobs/99/logs'],
    ],
  ];

  // The repository is looked up on the first action only; each action is then the first call made.
  const made = () =>
    calls().filter(c => !(c.args[0] === 'repo' && c.args[1] === 'view'));

  for (const [act, expected] of actions) {
    await act();
    const all = made();
    assert.deepEqual(all[0]?.args, expected);
    assert.ok(all.every(c => c.cwd === worktree));
  }

  await h.resolvePrThread(feat, 'PRRT_1');
  const resolve = made()[0]!;
  assert.equal(resolve.args.at(-1), 'id=PRRT_1');
  assert.match(resolve.args[3]!, /resolveReviewThread/);

  await host.dispose(0);
});

test('a cloud place, or a log link that is not a job, runs no action', async () => {
  const {host, feat, main} = await setup();
  const cloud = {...main, placement: 'cloud' as const};

  assert.deepEqual(await host.handlers.getChecks(cloud), {
    kind: 'unavailable',
    reason: 'cloud',
  });

  await assert.rejects(async () =>
    host.handlers.postPrComment(
      cloud,
      'https://github.com/acme/app/pull/7',
      'hi',
    ),
  );

  assert.deepEqual(calls(), []);

  assert.equal(
    await host.handlers.getCheckLog(feat, 'https://example.com/job/1'),
    null,
  );

  assert.deepEqual(
    calls().map(c => c.args[0]),
    ['repo'],
  );

  await host.dispose(0);
});

test('a failed action throws and is not reported as done', async () => {
  const {host, feat} = await setup();
  process.env.FAKE_GH_MODE = 'fail';

  try {
    await assert.rejects(
      async () =>
        host.handlers.postPrComment(
          feat,
          'https://github.com/acme/app/pull/7',
          'hi',
        ),
      /Couldn't post the comment/,
    );

    await assert.rejects(
      async () => host.handlers.deletePrComment(feat, 55),
      /Couldn't delete the comment/,
    );
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  await host.dispose(0);
});

test('getChecks tells the default branch from a branch with no pull request yet, and a signed-out gh', async () => {
  const {host, main, feat} = await setup();
  process.env.FAKE_GH_MODE = 'no-pr';

  try {
    assert.deepEqual(await host.handlers.getChecks(main), {
      kind: 'unavailable',
      reason: 'default-branch',
    });

    assert.deepEqual(await host.handlers.getChecks(feat), {kind: 'no-pr'});
    process.env.FAKE_GH_MODE = 'no-auth';
    assert.deepEqual(await host.handlers.getChecks(feat), {
      kind: 'unavailable',
      reason: 'no-auth',
    });
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  await host.dispose(0);
});

test('getChecks carries the gh stack the branch is in, and none outside a stack', async () => {
  const {host, feat} = await setup();
  const outside = await host.handlers.getChecks(feat);
  assert.equal(outside.kind === 'pr' && outside.stack, undefined);
  process.env.FAKE_GH_MODE = 'stack';

  try {
    const view = await host.handlers.getChecks(feat);
    assert.deepEqual(view.kind === 'pr' && view.stack, {
      trunk: 'main',
      branches: [
        {
          name: 'feat',
          current: true,
          merged: false,
          needsRebase: false,
          pr: {
            number: 7,
            url: 'https://github.com/acme/app/pull/7',
            title: null,
            draft: false,
            closed: false,
            checks: null,
          },
        },
      ],
    });
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  await host.dispose(0);
});

test('the repository is looked up once per checkout, but only once gh has found it', async () => {
  const {host, feat} = await setup();
  const repoViews = () =>
    calls().filter(c => c.args[0] === 'repo' && c.args[1] === 'view').length;

  process.env.FAKE_GH_MODE = 'no-auth';

  try {
    assert.deepEqual(await host.handlers.getChecks(feat), {
      kind: 'unavailable',
      reason: 'no-auth',
    });
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  assert.equal(repoViews(), 1);
  // Signed in now: the failed lookup wasn't kept, so the pull request shows.
  assert.equal((await host.handlers.getChecks(feat)).kind, 'pr');
  assert.equal(repoViews(), 1);
  assert.equal((await host.handlers.getChecks(feat)).kind, 'pr');
  assert.equal(repoViews(), 0);

  await host.dispose(0);
});

test('getChecks returns unavailable detached-head cleanly on a detached HEAD', async () => {
  const {host, worktree, feat} = await setup();
  git(worktree, 'checkout', '--detach', 'HEAD');
  process.env.FAKE_GH_MODE = 'detached';

  try {
    assert.deepEqual(await host.handlers.getChecks(feat), {
      kind: 'unavailable',
      reason: 'detached-head',
    });
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  await host.dispose(0);
});

test('getChecks tells checks that could not be read from a pull request without any', async () => {
  const {host, feat} = await setup();

  const read = async (mode: string, act: () => unknown) => {
    process.env.FAKE_GH_MODE = mode;

    try {
      return ((await act()) as {checks: unknown}).checks;
    } finally {
      delete process.env.FAKE_GH_MODE;
    }
  };

  const get = () => host.handlers.getChecks(feat);
  assert.deepEqual(await read('no-checks', get), []);
  assert.equal(await read('rate-limit', get), null);

  // A comment GitHub took must not look refused, or it's sent twice.
  const url = 'https://github.com/acme/app/pull/7';
  const post = () => host.handlers.postPrComment(feat, url, 'hi');
  assert.equal(await read('rate-limit', post), null);
  await host.dispose(0);
});

test('the signed-in user is asked for again after a failed lookup', async () => {
  const {host, feat} = await setup();

  const viewer = async () => {
    const view = await host.handlers.getChecks(feat);

    return view.kind === 'pr' && view.viewer;
  };

  process.env.FAKE_GH_MODE = 'rate-limit';

  try {
    assert.equal(await viewer(), null);
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  assert.equal(await viewer(), 'octocat');
  await host.dispose(0);
});

test('a pull request created in the app shows at once wherever its branch is shown', async () => {
  const {host, feat} = await setup();
  const h = host.handlers;
  const {projectId, worktreeId} = feat;

  const shown = async () => [
    (await h.getBranchPr(feat))?.number,
    (await h.getWorktreePrs(projectId))[worktreeId]?.number,
    (await h.listPullRequests(projectId))[0]?.number,
  ];

  process.env.FAKE_GH_MODE = 'no-pr';

  try {
    assert.deepEqual(await shown(), [undefined, undefined, undefined]);
  } finally {
    delete process.env.FAKE_GH_MODE;
  }

  await h.createPullRequest(feat, {title: 'T', body: 'B'});
  assert.deepEqual(await shown(), [7, 7, 7]);
  await host.dispose(0);
});
