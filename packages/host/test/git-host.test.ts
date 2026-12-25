import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  MAX_CONCURRENT_GIT,
  withGitPriority,
  withGitSlot,
  withOneGitSlot,
} from '../src/git/git-host.ts';

test('withGitSlot caps concurrency under a synchronous Promise.all burst and waiter handoff', async () => {
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  let injected = false;
  const extras: Promise<void>[] = [];

  const runTask = () =>
    withGitSlot(async () => {
      active++;
      if (active > maxActive) maxActive = active;

      // Let microtasks and timers interleave while this slot is held.
      await new Promise(resolve => setTimeout(resolve, 15));

      // Right before releasing the first slot while waiters are queued, fire synchronous callers
      // to ensure they cannot steal the handed-off slot and exceed MAX_CONCURRENT_GIT.
      if (!injected) {
        injected = true;

        for (let i = 0; i < 4; i++) {
          extras.push(runTask());
        }
      }

      active--;
      completed++;
    });

  await Promise.all(Array.from({length: 20}, () => runTask()));
  await Promise.all(extras);

  assert.equal(active, 0);
  assert.equal(completed, 24);
  assert.equal(maxActive, MAX_CONCURRENT_GIT);
});

test('withGitSlot releases the slot when work rejects', async () => {
  await assert.rejects(
    withGitSlot(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );

  // Fill all slots afterwards to prove none leaked.
  let maxActive = 0;
  let active = 0;

  await Promise.all(
    Array.from({length: MAX_CONCURRENT_GIT + 2}, () =>
      withGitSlot(async () => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
      }),
    ),
  );

  assert.equal(active, 0);
  assert.equal(maxActive, MAX_CONCURRENT_GIT);
});

test('withGitPriority(high) bypasses a saturated normal queue via reserved slots', async () => {
  const release: (() => void)[] = [];
  const hold = () =>
    withGitSlot(
      () =>
        new Promise<void>(resolve => {
          release.push(resolve);
        }),
    );

  // Fill all MAX_CONCURRENT_GIT normal slots and queue extra normal callers behind them.
  const background = Array.from({length: MAX_CONCURRENT_GIT + 3}, () => hold());
  await new Promise(r => setTimeout(r, 10));
  assert.equal(release.length, MAX_CONCURRENT_GIT);

  // A high-priority interactive call should complete immediately without waiting for any normal slot.
  let highDone = false;
  await withGitPriority('high', () =>
    withGitSlot(async () => {
      highDone = true;
    }),
  );

  assert.equal(highDone, true);

  while (release.length > 0) {
    release.shift()!();
    await new Promise(res => setTimeout(res, 5));
  }

  await Promise.all(background);
});

test('work in one slot runs its git ahead of what waits for a slot', async () => {
  const order: string[] = [];
  const holders = Array.from({length: MAX_CONCURRENT_GIT}, (_, i) =>
    withOneGitSlot(async () => {
      await new Promise(resolve => setImmediate(resolve));
      await withGitSlot(async () => {
        order.push(`own ${i}`);
      });
    }),
  );

  const waiter = withGitSlot(async () => {
    order.push('waiter');
  });

  await Promise.all([...holders, waiter]);
  assert.equal(order.length, MAX_CONCURRENT_GIT + 1);
  assert.equal(order[0], 'own 0');
});
