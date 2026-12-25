import assert from 'node:assert/strict';
import {test} from 'node:test';

import {resolveOutcomes} from '../src/renderer/src/features/transcript/resolve-outcomes';
import type {Item} from '../src/renderer/src/features/transcript/transcript-reducer';

const userResolve = (
  id: string,
  paths: string[],
  operation?: 'merge' | 'rebase',
): Item => ({
  id,
  kind: 'user',
  threadId: 'thread-1',
  text: 'Resolve conflicts',
  attachments: [],
  intent: operation
    ? {kind: 'resolve', paths, operation}
    : {kind: 'resolve', paths},
});

const cmd = (
  id: string,
  command: string,
  status: 'running' | 'ok' | 'error',
  output = '',
): Item => ({
  id,
  kind: 'tool',
  tool: 'run_command',
  input: {command},
  status,
  output,
});

test('marks merge resolution resolved with commit hash', () => {
  const outcomes = resolveOutcomes([
    userResolve('u1', ['src/a.ts', 'src/b.ts'], 'merge'),
    cmd(
      't1',
      'git status',
      'ok',
      'All conflicts fixed but you are still merging',
    ),
    cmd('t2', 'git commit --no-edit', 'ok', '[main 9c41f2a] Merge branch feat'),
  ]);

  assert.deepEqual(outcomes.get('u1'), {
    status: 'resolved',
    operation: 'merge',
    hash: '9c41f2a',
  });
});

test('marks rebase resolution resolved after retry on second conflict', () => {
  const outcomes = resolveOutcomes([
    userResolve('u1', ['src/a.ts']),
    cmd(
      't1',
      'git rebase --continue',
      'error',
      'CONFLICT (content): Merge conflict in src/b.ts',
    ),
    cmd(
      't2',
      'git rebase --continue',
      'ok',
      'Successfully rebased and updated refs/heads/feat.',
    ),
  ]);

  assert.deepEqual(outcomes.get('u1'), {
    status: 'resolved',
    operation: 'rebase',
  });
});

test('marks aborted resolution as aborted', () => {
  const outcomes = resolveOutcomes([
    userResolve('u1', ['src/a.ts']),
    cmd('t1', 'git merge --abort', 'ok', ''),
  ]);

  assert.deepEqual(outcomes.get('u1'), {
    status: 'aborted',
    operation: 'merge',
  });
});

test('keeps steered user messages within the active resolve turn', () => {
  const outcomes = resolveOutcomes([
    userResolve('u1', ['src/a.ts'], 'rebase'),
    {
      id: 'u2',
      kind: 'user',
      threadId: 'thread-1',
      text: 'Keep incoming on a.ts',
      attachments: [],
      steered: true,
    },
    cmd('t1', 'git rebase --continue', 'ok', 'Successfully rebased'),
  ]);

  assert.deepEqual(outcomes.get('u1'), {
    status: 'resolved',
    operation: 'rebase',
  });
});

test('a rebase that stops at the next conflict is not over, and skipping its last commit finishes it', () => {
  const stopped: Item = {
    ...cmd('t1', 'git rebase --continue', 'ok', 'CONFLICT (content): a.ts'),
    exitCode: 1,
  } as Item;

  const items = [userResolve('u1', ['src/a.ts'], 'rebase'), stopped];
  assert.equal(resolveOutcomes(items).get('u1')?.status, 'pending');

  items.push(cmd('t2', 'git rebase --skip', 'ok', 'Successfully rebased'));
  assert.equal(resolveOutcomes(items).get('u1')?.status, 'resolved');
});

test('a merge made after giving up the rebase shows as resolved', () => {
  const outcomes = resolveOutcomes([
    userResolve('u1', ['src/a.ts'], 'rebase'),
    cmd('t1', 'git rebase --abort', 'ok'),
    cmd('t2', 'git commit --no-edit', 'ok', "[feat 9c41f2a] Merge 'main'"),
  ]);

  assert.deepEqual(outcomes.get('u1'), {
    status: 'resolved',
    operation: 'merge',
    hash: '9c41f2a',
  });
});
