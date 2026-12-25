import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {type LogSink, logger, setLogSink} from '../src/log.ts';
import {checkoutLocal} from '../src/worktrees/worktrees.ts';

function capture() {
  const lines: Parameters<LogSink>[] = [];
  setLogSink((...line) => void lines.push(line));

  return lines;
}

afterEach(() => setLogSink());

test('a logger writes its lines under its scope', () => {
  const lines = capture();
  const log = logger('worktrees');
  const err = new Error('boom');

  log.info('ready');
  log.error('broke', err);

  assert.deepEqual(lines, [
    ['info', 'worktrees', 'ready', undefined],
    ['error', 'worktrees', 'broke', err],
  ]);
});

test('ignore() lets a failure go, as a warning saying what failed', async () => {
  const lines = capture();
  const err = new Error('locked');

  const settled = await Promise.reject(err).catch(
    logger('git').ignore('Dropping the stash'),
  );

  assert.equal(settled, undefined);
  assert.deepEqual(lines, [['warn', 'git', 'Dropping the stash failed', err]]);
});

test('a rollback step that fails is logged, and the first error is still the one thrown', async () => {
  const lines = capture();
  const calls: string[] = [];

  const g = {
    currentBranch: async () => 'main',
    headCommit: async () => 'abc',
    operationInProgress: async () => null,
    unmergedFiles: async () => [],
    git: async (root: string, args: string[]) => {
      calls.push(`${root}: ${args.join(' ')}`);
      // The second repository can't switch, and the first can't be put back either.
      if (root === '/b' || args[1] === 'main') throw new Error(`no ${root}`);

      return '';
    },
  };

  await assert.rejects(
    checkoutLocal(['/a', '/b'], 'feature', g as never),
    /no \/b/,
  );

  assert.deepEqual(calls, [
    '/a: checkout feature --',
    '/b: checkout feature --',
    '/a: checkout main --',
  ]);

  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.[0], 'warn');
  assert.equal(lines[0]?.[1], 'worktrees');
  assert.equal(lines[0]?.[2], 'Rolling back: checking out main in /a failed');
});
