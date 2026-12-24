import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type CheckBucket,
  type CheckRun,
  checksStatus,
  hasConflicts,
  isOwnComment,
} from '@n8n-werk/protocol/host-api/checks';

import {
  appendPrFooter,
  classifyGhError,
  prFooter,
  deleteCommentArgs,
  editCommentArgs,
  parseChecks,
  parsePrComments,
  parsePrView,
  parseReviewThreads,
  parseStack,
  postCommentArgs,
  stackPrsQuery,
  withStackPrs,
} from '../src/handlers/checks-gh.ts';

test('parseStack reads gh stack view --json, and withStackPrs fills in what GitHub says of its pull requests', () => {
  const stack = parseStack(
    JSON.stringify({
      trunk: 'main',
      currentBranch: 's2',
      branches: [
        {name: 's1', isMerged: true, pr: {number: 1, url: 'https://x/1'}},
        {name: 's2', isCurrent: true, pr: {number: 2}},
        {name: 's3', needsRebase: true},
      ],
    }),
    'acme/app',
  )!;

  assert.deepEqual(
    stack.branches.map(b => [b.name, b.current, b.merged, b.needsRebase]),
    [
      ['s1', false, true, false],
      ['s2', true, false, false],
      ['s3', false, false, true],
    ],
  );

  assert.equal(stack.branches[0]!.pr!.url, 'https://x/1');
  assert.equal(
    stack.branches[1]!.pr!.url,
    'https://github.com/acme/app/pull/2',
  );

  assert.equal(stack.branches[2]!.pr, null);
  assert.match(stackPrsQuery([1, 2]), /pr1: pullRequest\(number: 1\).*pr2:/);

  const rollup = (state: string) => ({
    nodes: [{commit: {statusCheckRollup: {state}}}],
  });

  const filled = withStackPrs(
    stack,
    JSON.stringify({
      data: {
        repository: {
          pr1: {title: 'One', isDraft: false, commits: rollup('SUCCESS')},
          pr2: {
            title: 'Two',
            isDraft: true,
            state: 'CLOSED',
            url: 'https://ghe.acme.dev/acme/app/pull/2',
            commits: rollup('ERROR'),
          },
        },
      },
    }),
  );

  assert.deepEqual(
    filled.branches.map(
      b => b.pr && [b.pr.title, b.pr.draft, b.pr.closed, b.pr.checks],
    ),
    [['One', false, false, 'success'], ['Two', true, true, 'failure'], null],
  );

  assert.equal(
    filled.branches[1]!.pr!.url,
    'https://ghe.acme.dev/acme/app/pull/2',
  );

  assert.equal(withStackPrs(stack, 'not json'), stack);
});

test('parseStack takes anything that is not a stack as none', () => {
  assert.equal(
    parseStack('✗ current branch "x" is not part of a stack', 'a/b'),
    null,
  );

  assert.equal(parseStack('{"branches":[]}', 'a/b'), null);
});

test('parsePrView reads gh pr view --json into PullRequestInfo', () => {
  const pr = parsePrView(
    JSON.stringify({
      number: 42,
      title: 'Add thing',
      state: 'OPEN',
      url: 'https://github.com/acme/api/pull/42',
      isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeStateStatus: 'CLEAN',
      mergeable: 'MERGEABLE',
      baseRefName: 'main',
      headRefName: 'feature',
    }),
  );

  assert.equal(pr.number, 42);
  assert.equal(pr.state, 'OPEN');
  assert.equal(pr.headRefName, 'feature');
});

test('parsePrView rejects a response missing a required field', () => {
  assert.throws(() =>
    parsePrView(JSON.stringify({number: 42, title: 'Add thing'})),
  );
});

test('parseChecks reads gh pr checks --json into CheckRun[]', () => {
  const checks = parseChecks(
    JSON.stringify([
      {
        name: 'build',
        bucket: 'pass',
        state: 'SUCCESS',
        link: 'https://github.com/acme/api/actions/runs/1/job/2',
        startedAt: '2026-11-18T00:00:00Z',
        completedAt: '2026-11-18T00:01:00Z',
        workflow: 'CI',
      },
      {
        name: 'lint',
        bucket: 'fail',
        state: 'FAILURE',
        link: null,
        startedAt: null,
        completedAt: null,
        workflow: 'CI',
      },
    ]),
  );

  assert.equal(checks.length, 2);
  assert.equal(checks[0]?.bucket, 'pass');
  assert.equal(checks[1]?.bucket, 'fail');
});

test('parseChecks rejects a bucket gh has never sent', () => {
  assert.throws(() =>
    parseChecks(
      JSON.stringify([{name: 'build', bucket: 'bogus', state: 'SUCCESS'}]),
    ),
  );
});

test('parseReviewThreads reads the reviewThreads GraphQL response into PrThread[]', () => {
  const threads = parseReviewThreads(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'RT_1',
                  isResolved: false,
                  path: 'src/app.ts',
                  line: 81,
                  diffSide: 'RIGHT',
                  startLine: null,
                  comments: {
                    nodes: [
                      {
                        databaseId: 100,
                        body: 'Why this cast?',
                        createdAt: '2026-11-18T00:00:00Z',
                        url: 'https://github.com/acme/api/pull/42#discussion_r100',
                        author: {
                          login: 'octocat',
                          avatarUrl:
                            'https://avatars.githubusercontent.com/u/1',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  assert.equal(threads.length, 1);
  assert.equal(threads[0]?.resolved, false);
  assert.equal(threads[0]?.line, 81);
  assert.equal(threads[0]?.comments[0]?.id, 100);
  assert.equal(threads[0]?.comments[0]?.author, 'octocat');
  assert.equal(
    threads[0]?.comments[0]?.authorAvatarUrl,
    'https://avatars.githubusercontent.com/u/1',
  );
});

test('parseReviewThreads uses the first current-side line, never a deleted line', () => {
  const thread = {isResolved: false, path: 'app.ts'};
  const range = {...thread, startLine: 42, line: 48};
  const nodes = [
    {...range, id: 'range', startDiffSide: 'RIGHT', diffSide: 'RIGHT'},
    {...range, id: 'mixed', startDiffSide: 'LEFT', diffSide: 'RIGHT'},
    {...range, id: 'deleted-range', startDiffSide: 'LEFT', diffSide: 'LEFT'},
    {...thread, id: 'deleted', line: 20, diffSide: 'LEFT'},
    {...thread, id: 'file', startLine: null, line: null},
  ];

  const threads = parseReviewThreads(
    JSON.stringify({
      data: {repository: {pullRequest: {reviewThreads: {nodes}}}},
    }),
  );

  assert.deepEqual(
    threads.map(t => t.line),
    [42, 48, null, null, null],
  );
});

test('parseReviewThreads is empty for a pull request with no threads', () => {
  assert.deepEqual(
    parseReviewThreads(JSON.stringify({data: {repository: {pullRequest: {}}}})),
    [],
  );
});

test('classifyGhError sorts gh failures by their own wording', () => {
  assert.deepEqual(classifyGhError('ENOENT', ''), {kind: 'no-gh'});
  assert.deepEqual(
    classifyGhError(
      undefined,
      'To get started with GitHub CLI, please run: gh auth login',
    ),
    {kind: 'no-auth'},
  );

  assert.deepEqual(
    classifyGhError(undefined, 'no pull requests found for branch "feature"'),
    {kind: 'no-pr'},
  );

  assert.deepEqual(
    classifyGhError(
      undefined,
      'could not determine current branch: failed to run git: not on any branch',
    ),
    {kind: 'detached-head'},
  );

  assert.deepEqual(
    classifyGhError(undefined, 'no checks reported on the "feature" branch'),
    {kind: 'no-checks'},
  );

  assert.deepEqual(classifyGhError(undefined, 'rate limited'), {
    kind: 'other',
    message: 'rate limited',
  });
});

test('checksStatus rolls checks up for the Checks tab dot', () => {
  const run = (bucket: CheckBucket): CheckRun => ({
    name: 'x',
    bucket,
    state: 'x',
    workflow: null,
    link: null,
    startedAt: null,
    completedAt: null,
  });

  assert.equal(checksStatus([]), null);
  assert.equal(checksStatus([run('pass')]), 'success');
  assert.equal(checksStatus([run('pass'), run('pending')]), 'pending');
  assert.equal(
    checksStatus([run('pass'), run('fail'), run('pending')]),
    'failure',
  );

  assert.equal(checksStatus([run('skipping'), run('cancel')]), 'cancelled');
});

test('checksStatus is cancelled when nothing else beats it', () => {
  const run = (bucket: CheckBucket): CheckRun => ({
    name: 'x',
    bucket,
    state: 'x',
    workflow: null,
    link: null,
    startedAt: null,
    completedAt: null,
  });

  assert.equal(checksStatus([run('cancel'), run('skipping')]), 'cancelled');
  assert.equal(checksStatus([run('pass'), run('cancel')]), 'success');
});

test("parsePrComments reads a pull request's top-level comments", () => {
  const comments = parsePrComments(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              nodes: [
                {
                  databaseId: 200,
                  body: 'Looks good overall.',
                  createdAt: '2026-11-18T00:00:00Z',
                  url: 'https://github.com/acme/api/pull/42#issuecomment-200',
                  author: {
                    login: 'octocat',
                    avatarUrl: 'https://avatars.githubusercontent.com/u/1',
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.id, 200);
  assert.equal(comments[0]?.author, 'octocat');
  assert.equal(
    comments[0]?.authorAvatarUrl,
    'https://avatars.githubusercontent.com/u/1',
  );
});

test('parsePrComments is empty for a pull request with no top-level comments', () => {
  assert.deepEqual(
    parsePrComments(JSON.stringify({data: {repository: {pullRequest: {}}}})),
    [],
  );
});

test('isOwnComment is true for the signed-in viewer', () => {
  assert.equal(isOwnComment('octocat', 'octocat'), true);
});

test('isOwnComment is false for someone else, or when there is no viewer', () => {
  assert.equal(isOwnComment('octocat', 'other'), false);
  assert.equal(isOwnComment('octocat', null), false);
});

test('hasConflicts is true when gh reports the pull request conflicting', () => {
  assert.equal(hasConflicts({mergeable: 'CONFLICTING'}), true);
});

test('hasConflicts is false when the pull request can merge', () => {
  assert.equal(hasConflicts({mergeable: 'MERGEABLE'}), false);
  assert.equal(hasConflicts({mergeable: null}), false);
});

test('appendPrFooter appends the Boxy footer once and omits the rule on empty bodies', () => {
  const footer = prFooter();
  assert.equal(appendPrFooter('Summary'), `Summary\n\n---\n${footer}`);
  assert.equal(appendPrFooter('Summary\n\n'), `Summary\n\n---\n${footer}`);
  assert.equal(appendPrFooter(''), footer);
  assert.equal(appendPrFooter('   \n'), footer);
  const once = appendPrFooter('Summary');
  assert.equal(appendPrFooter(once), once);
});

test('postCommentArgs builds `gh pr comment`', () => {
  assert.deepEqual(
    postCommentArgs('https://github.com/o/r/pull/42', 'Nice work'),
    ['pr', 'comment', 'https://github.com/o/r/pull/42', '--body', 'Nice work'],
  );
});

test("editCommentArgs builds `gh api -X PATCH` on the comment's REST id", () => {
  assert.deepEqual(editCommentArgs('acme/api', 100, 'Updated'), [
    'api',
    '-X',
    'PATCH',
    'repos/acme/api/pulls/comments/100',
    '-f',
    'body=Updated',
  ]);
});

test("deleteCommentArgs builds `gh api -X DELETE` on the comment's REST id", () => {
  assert.deepEqual(deleteCommentArgs('acme/api', 100), [
    'api',
    '-X',
    'DELETE',
    'repos/acme/api/pulls/comments/100',
  ]);
});

test('appendPrFooter links to the repo and avoids duplicating current, unlinked, or legacy footers', () => {
  assert.ok(
    prFooter().includes('[**Boxy**](https://github.com/bernajaber/boxy)'),
  );

  const legacy = 'PR body\n\n---\n<sub>Made with **n8n Loop**</sub>';
  assert.equal(appendPrFooter(legacy), legacy);
  const unlinked = 'PR body\n\n---\n<sub>Made with **Boxy**</sub>';
  assert.equal(appendPrFooter(unlinked), unlinked);
  const current = appendPrFooter('PR body');
  assert.equal(appendPrFooter(current), current);
});

test('prFooter names the provider and model, and a body that names another model keeps its footer', () => {
  const claude = prFooter({
    providerName: 'Anthropic',
    name: 'Claude Opus 5.6 (Bifrost)',
  });

  assert.equal(
    claude,
    '<sub>Made with [**Boxy**](https://github.com/bernajaber/boxy) · Anthropic · Claude Opus 5.6</sub>',
  );

  const body = appendPrFooter('Summary', claude);
  assert.equal(body, `Summary\n\n---\n${claude}`);
  assert.equal(
    appendPrFooter(body, prFooter({providerName: 'OpenAI', name: 'GPT'})),
    body,
  );

  // Mentioning the footer in prose isn't having one.
  const prose = 'Replaces "Made with **Boxy**".';
  assert.equal(appendPrFooter(prose, claude), `${prose}\n\n---\n${claude}`);
});
