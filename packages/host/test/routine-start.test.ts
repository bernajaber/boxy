import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import type {Schedule} from '@n8n-werk/protocol/host-api/schedule';

import {realHost} from './real-host.ts';

const DAY = 24 * 60 * 60_000;

/** A day from now, to the minute, as a schedule says it. */
function tomorrow(): {date: string; time: string} {
  const at = new Date(Date.now() + DAY);
  const two = (n: number) => String(n).padStart(2, '0');

  return {
    date: `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`,
    time: `${two(at.getHours())}:${two(at.getMinutes())}`,
  };
}

const {date, time} = tomorrow();
const once: Schedule = {kind: 'once', date, time};
const daily: Schedule = {kind: 'daily', time};

/** A bot or a thread with one schedule, and what the app does with it. */
async function scheduled(
  t: TestContext,
  of: 'bot' | 'thread',
  schedule: Schedule,
) {
  const s = await realHost(t);
  const {ctx, client} = s;
  let threadId: string;
  let run: () => Promise<unknown>;
  let left: () => {nextRunAt: number | null}[];

  if (of === 'bot') {
    const bot = await client.invoke('saveBot', null, {
      name: 'Briefer',
      job: 'Brief me.',
      mcpServers: [],
      policy: 'ask',
      routines: [{prompt: 'Brief me', schedule, enabled: true}],
    });

    ({threadId} = bot);
    run = () => client.invoke('runBotRoutine', bot.id, bot.routines[0]!.id);
    left = () => ctx.bots.all()[0]!.routines;
  } else {
    threadId = ctx.store.createThread(s.project.id, 'Mine', s.modelId).id;
    const routine = await client.invoke('saveThreadRoutine', threadId, {
      prompt: 'Brief me',
      schedule,
    });

    run = () => client.invoke('runThreadRoutine', threadId, routine.id);
    left = () => ctx.threadRoutines.list(threadId);
  }

  return {
    ...s,
    threadId,
    /** Presses "Run now". */
    run,
    /** The schedules it still has. */
    left,
    /** What the scheduler does when it looks tomorrow, just after the schedule is due. */
    async tick() {
      const at = Date.now() + DAY + 60_000;
      const clock = t.mock.method(Date, 'now', () => at);

      const looked = (of === 'bot' ? ctx.bots : ctx.threadRoutines).tick();
      clock.mock.restore();
      await looked;
      await s.until(() => s.quiet(threadId));
    },
  };
}

for (const of of ['bot', 'thread'] as const) {
  test(`a one-off of a ${of} that ran with "Run now" does not run again at its time`, async t => {
    const s = await scheduled(t, of, once);
    await s.run();
    await s.until(() => s.quiet(s.threadId));
    assert.deepEqual(s.started(s.threadId), ['Brief me']);

    await s.tick();
    assert.deepEqual(s.started(s.threadId), ['Brief me']);
    assert.deepEqual(s.left(), []);
  });

  for (const schedule of [once, daily])
    test(`a due ${schedule.kind} schedule of a ${of} waits while its turn cannot start, then runs once`, async t => {
      const s = await scheduled(t, of, schedule);
      const [before] = s.left();
      await s.client.invoke('removeModel', s.modelId);
      await s.tick();
      assert.deepEqual(s.started(s.threadId), []);
      assert.deepEqual(s.left(), [before]);
      assert.ok(!s.ctx.store.thread(s.threadId)!.unread);

      s.addModel();
      await s.tick();
      await s.tick();
      assert.deepEqual(s.started(s.threadId), ['Brief me']);
      assert.equal(s.left().length, schedule === daily ? 1 : 0);
    });

  test(`"Run now" says why a one-off of a ${of} cannot start, and keeps it`, async t => {
    const s = await scheduled(t, of, once);
    const before = s.left();
    await s.client.invoke('removeModel', s.modelId);
    await assert.rejects(s.run(), /No models are enabled/);
    assert.deepEqual(s.left(), before);
  });
}
