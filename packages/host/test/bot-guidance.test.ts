import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  BOT_TURN_BUDGET_MS,
  botContext,
  botGuidance,
} from '../src/bots/bot-guidance.ts';
import {botsNote} from '../src/bots/bot-handoff.ts';
import type {StoredBot} from '../src/bots/bots.ts';

const bot = {name: 'Ledger', job: '', routines: []} as unknown as StoredBot;

test('team context and handoff notes distinguish managers, teammates and reports', () => {
  const manager = {...bot, id: 'a', name: 'Lead'};
  const me = {...bot, id: 'b', parentId: 'a'};
  const peer = {...me, id: 'c', name: 'Peer'};
  const child = {...bot, id: 'd', parentId: 'b', name: 'Scout'};
  const nested = {...bot, id: 'e', parentId: 'd', name: 'Helper'};
  const others = [manager, peer, child, nested];
  const text = botContext(me, undefined, undefined, false, [...others, me]);
  assert.match(text, /You report to: Lead/);
  assert.match(text, /Your teammates .*Peer/);
  assert.match(text, /Scout - manages: Helper/);
  const note = botsNote(others, undefined, me);
  assert.ok(note);
  assert.match(note.text, /Lead \[your manager\]/);
  assert.match(note.text, /Peer \[teammate\]/);
  assert.match(note.text, /Scout \[reports to you\]/);
  assert.equal(botsNote(others, note.key, me), undefined);
  assert.ok(botsNote(others, note.key, {...me, parentId: 'c'}));
});

test('team context and handoff roles follow deep reports and stop at cycles', () => {
  const root = {...bot, id: 'a'};
  const child = {...bot, id: 'b', name: 'Scout', parentId: 'a'};
  const nested = {...bot, id: 'c', name: 'Helper', parentId: 'b'};
  const deep = {...bot, id: 'd', name: 'Analyst', parentId: 'c'};
  const others = [deep, nested, child];
  const note = botsNote(others, undefined, root);
  assert.match(note!.text, /Analyst \[reports to Helper\]/);

  for (const me of [root, {...root, parentId: deep.id}]) {
    const text = botContext(me, undefined, undefined, false, [...others, me]);
    assert.match(text, /Helper - manages: Analyst/);
    assert.doesNotMatch(text, /Analyst - manages: Ledger/);
    assert.match(
      botsNote(others, undefined, me)!.text,
      /Helper \[reports to Scout\]/,
    );
  }
});

function timeNote(botOf: () => StoredBot | undefined) {
  let clock = 0;
  const source = botGuidance(botOf, () => clock).notes![0]!;

  return {
    advance: (ms: number) => (clock += ms),
    check: (moment: 'turn' | 'step', last?: string) =>
      source.check({moment, ...(last ? {last} : {})}),
  };
}

test("a bot's turn past a minute is told once to answer with what it has", async () => {
  const t = timeNote(() => bot);
  await t.check('turn');
  t.advance(BOT_TURN_BUDGET_MS - 1);
  assert.equal(await t.check('step'), undefined);

  t.advance(1);
  const note = await t.check('step');
  assert.match(note?.text ?? '', /over a minute/);
  // Told once per turn.
  assert.equal(await t.check('step', note!.key), undefined);

  // A new turn starts the clock again.
  await t.check('turn');
  assert.equal(await t.check('step', note!.key), undefined);
  t.advance(BOT_TURN_BUDGET_MS);
  assert.ok(await t.check('step', note!.key));
});

test("a bot's context says what it can't do, so it doesn't promise it", () => {
  const text = botContext(bot);
  const at = text.indexOf("What it can't do:");
  assert.ok(at > 0);
  const limits = text.slice(at);

  // Routines need the app open, and missed runs fire once.
  assert.match(limits, /only while Boxy is open/);
  assert.match(limits, /runs once when it next opens/);
  // No channel to the user outside the app, short of a connected app's tools.
  assert.match(limits, /Slack, phone or email/);
  assert.match(limits, /connected app/);
  // The static Werk catalog and discovery for connected apps.
  for (const kind of ['daily', 'weekdays', 'weekly', 'hourly', 'once'])
    assert.match(limits, new RegExp(kind));
  assert.match(limits, /a thread finishes, a thread needs you/);
  assert.match(limits, /no webhook or outside-app triggers/);
  assert.match(limits, /werk_bots action events/);
  // Told to say so and offer the closest thing.
  assert.match(limits, /say so plainly/);
  assert.match(limits, /closest thing/);

  assert.equal(botContext(undefined), '');
});

test("a bot's context names its triggers' projects and says which gather", () => {
  const text = botContext(
    {
      ...bot,
      triggers: [
        {
          id: 't1',
          when: {
            source: 'loop',
            event: 'thread.created',
            match: {project: ['p1']},
          },
          prompt: 'Log it.',
          enabled: true,
          gather: 15,
          lastFiredAt: null,
          fired: 0,
        },
      ],
    },
    id => (id === 'p1' ? 'demo' : undefined),
  );

  assert.match(
    text,
    /- When a thread starts · demo \(gathered for 15 minutes\): Log it\./,
  );

  assert.doesNotMatch(text, /p1/);
});

test('threads that are not a bot conversation are never hurried', async () => {
  const t = timeNote(() => undefined);
  await t.check('turn');
  t.advance(BOT_TURN_BUDGET_MS * 10);
  assert.equal(await t.check('step'), undefined);
});

test('the Bots context section is marked own so it stays out of the shared cached prefix', () => {
  const section = botGuidance(() => bot).sections?.[0];
  assert.equal(section?.title, 'Bots');
  assert.equal(section?.own, true);
});
