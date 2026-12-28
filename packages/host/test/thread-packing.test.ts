import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  packHistory,
  packHistoryFrom,
  unpackHistory,
} from '../src/stores/thread-packing';

const user = (text: string, context?: Record<string, string>) => ({
  role: 'user',
  content: text,
  providerOptions: context ? {rokura: {at: 1, context}} : undefined,
});

const tool = (observations: string) => ({
  role: 'tool',
  content: [],
  providerOptions: {
    anthropic: {x: 1},
    rokura: {
      observation: {observations, tokens: 3, covers: 2, at: 1, files: {}},
    },
  },
});

const history = [
  user('a', {Skills: 'S'.repeat(500), Memory: 'one'}),
  tool('- first line\n'),
  user('b', {Skills: 'S'.repeat(500), Memory: 'two'}),
  tool('- first line\n- second line\n'),
  user('c', {Skills: 'S'.repeat(500), Memory: 'two', New: 'x'}),
  tool('- rewritten by the reflector\n'),
  {role: 'assistant', content: 'plain'},
  tool('- rewritten by the reflector\n- and more\n'),
];

test('packing round-trips the history', () => {
  const packed = packHistory(history);
  assert.deepEqual(unpackHistory(JSON.parse(JSON.stringify(packed))), history);
});

test('packed history leaves repeats out', () => {
  const packed = JSON.stringify(packHistory(history));
  assert.equal(packed.split('S'.repeat(500)).length - 1, 1);
  assert.equal(packed.split('- first line').length - 1, 1);
});

test('unpacked files read as they are', () => {
  assert.deepEqual(unpackHistory(history), history);
});

const lines = (history: readonly unknown[]) =>
  history.map(m => JSON.stringify(m));

const reopen = (stored: readonly string[]) =>
  unpackHistory(stored.map(line => JSON.parse(line) as unknown));

test('a reopened history packs to the bytes it was read from, however its context changed', () => {
  const titles = ['Environment', 'Skills'];

  // Each section is missing, or has one of two bodies: every context a turn can have, in the order sections are told.
  const contexts = Array.from({length: 9}, (_, n) =>
    Object.fromEntries(
      titles.flatMap((title, i) => {
        const body = Math.floor(n / 3 ** i) % 3;

        return body ? [[title, `${title} ${body}`]] : [];
      }),
    ),
  );

  for (const a of contexts)
    for (const b of contexts)
      for (const c of contexts) {
        let live: unknown[] = [];
        let stored: string[] = [];

        // Two turns in the first run of the app, and one more after reopening the thread.
        for (const turns of [[a, b], [c]]) {
          live = [
            ...live,
            ...turns.flatMap((context, i) => [
              user(`${i}`, context),
              tool(`- log ${JSON.stringify(context)}\n`),
            ]),
          ];

          const told = JSON.parse(JSON.stringify(live)) as unknown[];
          stored = lines(packHistory(live));
          live = reopen(stored);
          assert.deepEqual(live, told);
          assert.deepEqual(lines(packHistory(live)), stored);
          assert.deepEqual(lines(packHistoryFrom(live, 2)), stored.slice(2));
        }
      }
});

test('rows an older version repacked in another key order keep their bytes and content', () => {
  const stored = lines([
    user('a', {Environment: 'one', Skills: 'S', Memory: 'M'}),
    {
      role: 'user',
      content: 'b',
      providerOptions: {
        rokura: {
          at: 1,
          context: {Environment: 'two'},
          contextSame: ['Skills', 'Memory'],
        },
      },
    },
    {
      role: 'user',
      content: 'c',
      providerOptions: {
        rokura: {
          at: 1,
          context: {},
          contextSame: ['Memory', 'Environment', 'Skills'],
        },
      },
    },
  ]);

  const history = reopen(stored);
  const now = {Environment: 'two', Skills: 'S', Memory: 'M'};
  assert.deepEqual(history.slice(1), [user('b', now), user('c', now)]);
  assert.deepEqual(lines(packHistory(history)), stored);
});
