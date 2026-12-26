import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {HostClient} from '@n8n-werk/host';

import {type CardEvent, followTurn} from '../src/host/turn.ts';

test('a card that fails to be answered is refused, and the next one is still asked', async t => {
  t.mock.method(console, 'error', () => {});
  const sent: unknown[] = [];
  let send!: (event: object) => void;

  const client = {
    closed: new Promise(() => {}),
    on: (_name: string, listener: typeof send) => {
      send = listener;

      return () => {};
    },
    invoke: async (_name: string, _threadId: string, message: object) => {
      sent.push(message);
    },
  } as unknown as HostClient;

  const turn = followTurn(client, 't', {
    answer: async (card: CardEvent) => {
      if (card.requestId === 'a') throw new Error('The keychain is locked.');

      return {decision: 'approve'};
    },
  });

  for (const requestId of ['a', 'b'])
    send({type: 'approval.request', sessionId: 't', requestId});
  send({type: 'turn.finished', sessionId: 't'});
  await turn.done;
  await new Promise(r => setImmediate(r));

  assert.deepEqual(sent, [
    {
      type: 'approval.respond',
      requestId: 'a',
      decision: 'reject',
      note: "The terminal couldn't answer this.",
    },
    {type: 'approval.respond', requestId: 'b', decision: 'approve'},
  ]);
});
