import assert from 'node:assert/strict';
import {test} from 'node:test';

import {commitOutcomes} from '../src/renderer/src/features/transcript/commit-outcomes';
import {resolveOutcomes} from '../src/renderer/src/features/transcript/resolve-outcomes';
import type {Item} from '../src/renderer/src/features/transcript/transcript-reducer';

type Tool = Extract<Item, {kind: 'tool'}>;

const MADE = '[main a3f9c1e] fix: x\n 1 file changed, 1 insertion(+)';

const script = (
  subject: string,
  exitCode: number | undefined,
  output = '',
  job?: Partial<Tool['job']>,
): Item => ({
  kind: 'tool',
  id: subject,
  tool: 'run_script',
  input: {},
  output: '',
  status: 'ok',
  scriptSteps: [
    {
      tool: 'run_command',
      subject,
      output,
      status: exitCode ? 'error' : 'ok',
      ...(exitCode !== undefined && {exitCode}),
    },
  ],
  ...(job && {job: job as Tool['job']}),
});

const asked = (kind: 'commit' | 'resolve'): Item => ({
  kind: 'user',
  id: 'u',
  text: '',
  threadId: 't',
  attachments: [],
  intent: {kind, paths: ['a.ts']},
});

const commit = (...items: Item[]) =>
  commitOutcomes([asked('commit'), ...items]).get('u')!;

const resolve = (...items: Item[]) =>
  resolveOutcomes([asked('resolve'), ...items]).get('u')!;

test('a git command that is only written about did not run', () => {
  for (const command of [
    'rg "git commit" src/',
    'echo git commit -m x',
    'git commit --dry-run -m x',
    "cat > notes.md <<'EOF'\ngit commit -m x\nEOF",
  ])
    assert.deepEqual(commit(script(command, 0)), {status: 'pending'}, command);

  assert.equal(
    commit(script('git commit -m "fix: x after git push"', 0, MADE)).pushed,
    undefined,
  );

  assert.equal(
    resolve(script('rg "git rebase --continue"', 0)).status,
    'pending',
  );

  assert.equal(
    resolve(script('git commit -m "handle git rebase --abort"', 0, MADE))
      .status,
    'resolved',
  );
});

test('a commit counts however git is called', () => {
  for (const command of [
    'cd app && git add . && git commit -qm x',
    'GIT_EDITOR=true git -c user.name="J D" commit -qm x',
    String.raw`git -C '/Users/o'\''neil/app' commit -qm x`,
    '(cd app; git commit -qm x)',
    `git commit -q -m "$(cat <<'EOF'\nfix: don't; stop | here\nEOF\n)"`,
    'git commit -qm x 2>&1',
    'git commit \\\n  -qm x',
    "# don't add a.ts, not a --dry-run\ngit commit -qm x # done",
    '{ git add . && git commit -qm x; }',
    'env GIT_EDITOR=true git commit -qm x',
  ])
    assert.equal(commit(script(command, 0)).status, 'committed', command);
});

test('a commit followed by something else is told by the line git prints', () => {
  for (const after of ['| tail -3', '|| true', '; git status', '&& git push']) {
    const command = `git commit -m "fix: x" ${after}`;
    const exit = after === '&& git push' ? 1 : 0;
    const made = commit(script(command, exit, MADE));
    assert.deepEqual(
      [made.status, made.hash, made.pushed],
      ['committed', 'a3f9c1e', undefined],
      command,
    );
  }

  // The shell's exit code is another command's, or git was told to be quiet.
  for (const [command, exit] of [
    ['git diff --cached --quiet || git commit -m "fix: x"', 0],
    ['git commit -qm "fix: x" && git push', 1],
    ['git commit -m "fix: x" &', 0],
    ['git diff --cached --quiet || { echo none; git commit -m "fix: x"; }', 0],
  ] as const)
    assert.equal(
      commit(script(command, exit, 'fatal: no upstream')).status,
      'pending',
      command,
    );

  // The push failed, but what the hook printed left no room for git's line: nothing says how the commit went.
  const noisy = `${'lint ok\n'.repeat(249)}…`;
  assert.equal(
    commit(script('git commit -m "fix: x" && git push', 1, noisy)).status,
    'pending',
  );
});

test('a failed command whose output was not kept does not show the commit as failed', () => {
  const command = 'git commit -m "fix: x" && git push';
  for (const output of [
    '',
    'lint ok\n… [output truncated for display]',
    'lint ok\n[... 9000 characters omitted. Read the file for them ...]\nfailed',
  ])
    assert.equal(commit(script(command, 1, output)).status, 'pending');

  assert.equal(commit(script(command, 1, 'lint failed')).status, 'failed');
});

test('a command cut before its end is told by the line git prints', () => {
  // What came after the message, such as `; git status` or `--dry-run`, wasn't kept.
  const command = `git commit -m "fix: x\n\n${'y'.repeat(200)}…`;
  assert.deepEqual(commit(script(command, 0, ' M a.ts')), {status: 'pending'});
  assert.equal(commit(script(command, 1)).status, 'pending');
  assert.equal(commit(script(command, 1, 'lint failed')).status, 'failed');
  assert.deepEqual(commit(script(command, 0, MADE)), {
    status: 'committed',
    message: 'fix: x',
    hash: 'a3f9c1e',
  });
});

test('only a command that commits is read for the line git prints', () => {
  assert.equal(
    commit(script('rg "commit" notes.md', 0, MADE)).status,
    'pending',
  );

  // It wrote a file first, so what was kept of the command ends before the commit.
  const long = `cat > a.ts <<'EOF'\n${'x'.repeat(200)}…`;
  assert.equal(commit(script(long, 0, MADE)).status, 'committed');
});

test('a push counts when what follows it fails, but not a dry run or what a pull printed', () => {
  const push = (command: string, exitCode: number, output: string) =>
    commit(
      script('git commit -m x', 0, MADE),
      script(command, exitCode, output),
    ).pushed;

  const sent = 'To o.git\n * [new branch]      feat -> feat';
  assert.equal(push('git push -u origin feat && gh pr create', 1, sent), true);
  assert.equal(push('git push -n origin feat', 0, sent), undefined);
  assert.equal(push(`git commit -m "${'y'.repeat(200)}…`, 0, sent), true);
  assert.equal(
    push(
      'git push --all',
      1,
      `${sent}\n ! [rejected]  main -> main (fetch first)`,
    ),
    undefined,
  );

  assert.equal(
    push(
      'git pull && git push',
      1,
      'From o.git\n   1a2b3c4..5d6e7f8  main -> origin/main\nfatal: timed out',
    ),
    undefined,
  );

  assert.equal(
    push(
      'git push; git pull',
      0,
      'To o.git\nremote: denied\nFrom o.git\n   1a2b3c4..5d6e7f8  main -> origin/main',
    ),
    undefined,
  );
});

test('a long line of options does not hang the reader', () => {
  for (const command of [
    `git ${'-C '.repeat(5000)}status`,
    `echo <<${'a'.repeat(20_000)}`,
  ])
    assert.equal(commit(script(command, 0)).status, 'pending');
});

test('a push behind a pipe is told by what git prints for the branch', () => {
  const push = (output: string) =>
    commit(
      script('git commit -m "fix: x"', 0, MADE),
      script('git push 2>&1 | tail -5', 0, output),
    ).pushed;

  assert.equal(push('To o.git\n   1a2b3c4..a3f9c1e  main -> main'), true);
  assert.equal(push('To o.git\n * [new branch]      main -> main'), true);
  assert.equal(
    push(
      '   1a2b3c4..5d6e7f8  main -> origin/main\nTo o.git\n ! [rejected]  main -> main (fetch first)',
    ),
    undefined,
  );
});

test('a commit made after a push is not shown as pushed', () => {
  const outcome = commit(
    script('git commit -m "fix: w" && git push', 0, MADE),
    script('git commit -m "fix: x"', 0, MADE),
  );

  assert.equal(outcome.pushed, undefined);
});

test("another command's end says nothing about a commit left in the background", () => {
  const job = {state: 'exited' as const, exitCode: 0, output: ''};
  const step = 'git commit -m "fix: x"';
  assert.equal(
    commit(script(step, undefined, '', {...job, command: 'npm test'})).status,
    'pending',
  );

  assert.equal(
    commit(script(step, undefined, '', {...job, command: step})).status,
    'committed',
  );
});

test('a failed commit in a thread saved without exit codes shows as failed', () => {
  const saved: Item = {
    kind: 'tool',
    id: 't1',
    tool: 'run_command',
    input: {command: 'git commit -m x'},
    output: 'refused\n\n[exit code 1]',
    summary: '`git commit -m x` → exit code 1',
    status: 'ok',
  };

  assert.equal(commit(saved).status, 'failed');
});

test('a finished rebase is resolved whatever its commits are called', () => {
  const output =
    '[detached HEAD 1234567] fix: read CONFLICT lines\nSuccessfully rebased and updated refs/heads/feat.';

  for (const command of [
    'git rebase -q --continue',
    'git rebase --continue',
    'git rebase --continue | tail',
  ])
    assert.equal(resolve(script(command, 0, output)).status, 'resolved');
});

test('a rebase continued past the cut of a long command is told by what git prints', () => {
  const command = `git add ${'src/a.ts '.repeat(25)}…`;
  const stopped =
    '[detached HEAD 77b31ca] one\nCONFLICT (content): Merge conflict in b.ts';

  assert.deepEqual(resolve(script(command, 1, stopped)), {
    status: 'pending',
    operation: 'rebase',
  });

  const done =
    '[detached HEAD 77b31ca] one\nSuccessfully rebased and updated refs/heads/feat.';

  assert.deepEqual(resolve(script(command, 0, done)), {
    status: 'resolved',
    operation: 'rebase',
  });
});

test('a finished rebase stays resolved when the agent continues it once more', () => {
  const outcome = resolve(
    script('git rebase --continue', 0),
    script('git rebase --continue', 128, 'fatal: no rebase in progress'),
  );

  assert.equal(outcome.status, 'resolved');
});
