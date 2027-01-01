import assert from 'node:assert/strict';
import test from 'node:test';

import {
  botRowLines,
  botRowMood,
  computeBotWork,
  ownerOf,
  ownerStatus,
  showsStuck,
  stuckOf,
} from '../src/renderer/src/features/bots/bot-owner';

const bots = [
  {id: 'foreman', name: 'Foreman', threadId: 'chat-foreman'},
  {
    id: 'review',
    name: 'Review',
    threadId: 'chat-review',
    parentId: 'foreman',
  },
  {id: 'solo', name: 'Solo', threadId: 'chat-solo'},
];

const idle = {
  status: 'idle' as const,
  failed: false,
  interrupted: false,
  unread: false,
};

const thread = (title: string, extra: object = {}) => ({
  ...idle,
  title,
  archivedAt: null,
  startedBy: 'chat-foreman',
  ...extra,
});

test("ownerOf finds the bot whose chat started the thread, and nobody for the user's own", () => {
  assert.equal(ownerOf(bots, {startedBy: 'chat-review'})?.id, 'review');
  assert.equal(ownerOf(bots, {}), undefined);
  // Started by another thread of the user's, or by a bot deleted since.
  assert.equal(ownerOf(bots, {startedBy: 'some-thread'}), undefined);
  assert.equal(ownerOf([], {startedBy: 'chat-review'}), undefined);
});

test('ownerOf knows a thread a bot keeps to itself', () => {
  assert.equal(ownerOf(bots, {privateTo: 'solo'})?.id, 'solo');
});

test('ownerStatus says what the bot does or needs, and nothing once settled', () => {
  const [bot] = bots;
  assert.ok(bot);
  const said = (extra: object) => ownerStatus(bot, {...idle, ...extra});

  assert.equal(said({status: 'running'}), 'Foreman is working on this');
  assert.equal(said({status: 'waiting'}), 'Foreman needs your input');
  assert.equal(said({failed: true}), 'Foreman is stuck');
  assert.equal(said({interrupted: true}), 'Foreman is stuck');
  assert.equal(said({unread: true}), 'Unread, run by Foreman');
  assert.equal(said({failed: true, unread: true}), 'Foreman is stuck');
  assert.equal(said({}), null);
  // Picked up again: what it does now wins over how the last turn ended.
  assert.equal(
    said({status: 'running', failed: true}),
    'Foreman is working on this',
  );
});

test('computeBotWork groups running and stuck threads under their bot', () => {
  const work = computeBotWork(bots, [
    thread('Fix', {status: 'running'}),
    thread('Tests', {failed: true}),
    thread('Cut off', {interrupted: true}),
    thread('Waiting', {status: 'waiting'}),
    thread('Done'),
    thread('Check', {status: 'running', startedBy: 'chat-review'}),
    thread('Mine', {status: 'running', startedBy: undefined}),
    thread('Of a thread', {status: 'running', startedBy: 'some-thread'}),
  ]);

  assert.deepEqual(work.get('foreman'), {
    working: ['Fix'],
    stuck: ['Tests', 'Cut off'],
  });

  assert.deepEqual(work.get('review'), {working: ['Check'], stuck: []});
  assert.equal(work.has('solo'), false);
});

test('computeBotWork leaves out archived threads, names untitled ones, and counts a private one only while it works', () => {
  const work = computeBotWork(bots, [
    thread('Old', {failed: true, archivedAt: 1}),
    thread('Hidden', {failed: true, privateTo: 'foreman'}),
    thread('Digging', {status: 'running', privateTo: 'foreman'}),
    thread('  ', {status: 'running'}),
  ]);

  assert.deepEqual(work.get('foreman'), {
    working: ['Digging', 'A thread'],
    stuck: [],
  });
});

test("stuckOf adds folded bots' stuck threads only while they are folded", () => {
  const work = new Map([['review', {working: [], stuck: ['Check']}]]);

  assert.deepEqual(stuckOf(bots, work, 'foreman', false), []);
  assert.deepEqual(stuckOf(bots, work, 'foreman', true), ['Review › Check']);
  assert.deepEqual(stuckOf(bots, work, 'solo', true), []);
});

test("botRowMood goes with the row's mark: waiting, then stuck, then busy", () => {
  const none = {waiting: false, stuck: false, busy: false};
  assert.equal(
    botRowMood('done', {...none, waiting: true, stuck: true}),
    'waiting',
  );

  // A bot told of its failed thread has an unread chat, but doesn't smile beside a red dot.
  assert.equal(botRowMood('done', {...none, stuck: true, busy: true}), 'stuck');
  assert.equal(botRowMood('idle', {...none, busy: true}), 'working');
  assert.equal(botRowMood('done', {...none, busy: true}), 'done');
  assert.equal(botRowMood('idle', none), 'idle');
});

test('showsStuck comes before an unread chat, but not before one at work or waiting', () => {
  assert.equal(showsStuck({...idle}, ['Fix']), true);
  assert.equal(showsStuck(undefined, ['Fix']), true);
  assert.equal(showsStuck({...idle, status: 'running'}, ['Fix']), false);
  assert.equal(showsStuck({...idle, status: 'waiting'}, ['Fix']), false);
  assert.equal(showsStuck({...idle}, []), false);
});

test('botRowLines leads with what needs the user, then stuck, then working', () => {
  assert.deepEqual(
    botRowLines({
      waiting: 'needs your input',
      thread: {...idle},
      working: ['Fix'],
      stuck: ['Tests'],
    }),
    ['Needs your input', 'Tests is stuck', 'Working on Fix'],
  );
});

test("botRowLines caps a long list and falls back to the bot's own chat", () => {
  const none = {waiting: null, working: [], stuck: []};

  assert.deepEqual(
    botRowLines({
      ...none,
      thread: undefined,
      working: ['A', 'B', 'C', 'D', 'E'],
    }),
    ['Working on A', 'Working on B', 'Working on C', 'and 2 more'],
  );

  assert.deepEqual(
    botRowLines({...none, thread: {...idle, status: 'running'}}),
    ['Working'],
  );

  assert.deepEqual(botRowLines({...none, thread: {...idle, failed: true}}), [
    'Stuck',
  ]);

  assert.deepEqual(botRowLines({...none, thread: undefined}), [
    'Nothing running',
  ]);
});
