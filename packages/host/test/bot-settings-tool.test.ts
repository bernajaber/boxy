import assert from 'node:assert/strict';
import {test} from 'node:test';

import {AppProposal, type CoreEvent} from '@n8n-werk/protocol';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';

import {
  botSettingsTools,
  type BotSettingsDeps,
} from '../src/bots/bot-settings-tool.ts';
import type {StoredBot} from '../src/bots/bots.ts';

type BotProposal = Extract<AppProposal, {domain: 'bot'}>;

function bot(
  id: string,
  name: string,
  extra: Partial<StoredBot> = {},
): StoredBot {
  return {
    id,
    name,
    job: `${name}'s job.`,
    mcpServers: [],
    access: {},
    policy: 'ask',
    routines: [],
    projectId: `p-${id}`,
    threadId: `t-${id}`,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  } as StoredBot;
}

function world(
  self?: StoredBot,
  intent?: object,
  now?: () => number,
  appEvents?: BotSettingsDeps['appEvents'],
) {
  const saved: {id: string | null; input: BotInput}[] = [];
  const rebuilt: string[] = [];
  const bots = self ? [self, bot('b', 'Scout')] : [bot('b', 'Scout')];
  const deps: BotSettingsDeps = {
    self: () => self,
    bots: () => bots,
    events: () => [
      {
        type: 'turn.started',
        at: 1,
        ...(intent && {intent}),
      } as unknown as CoreEvent,
    ],
    save(id, input) {
      saved.push({id, input});

      return bot(id ?? 'new', input.name, {
        routines: input.routines.map((r, n) => ({
          ...r,
          id: `r${n}`,
          nextRunAt: 1,
          lastRunAt: null,
        })),
      });
    },
    apps: () => ['slack', 'linear'],
    appEvents,
    knownModel: id => id === 'fast',
    rebuild: id => rebuilt.push(id),
    projects: () => [{id: 'p1', name: 'rokura'}],
    ...(now && {now}),
  };

  const tool = botSettingsTools(deps).tools.werk_bots!;
  const ctx = {signal: new AbortController().signal} as never;

  const approval = async (input: object) => tool.policy.approval?.(input, ctx);
  const run = async (input: object, proposal?: BotProposal) =>
    tool.run(input, {
      ...(ctx as object),
      ...(proposal && {approved: {kind: 'app', proposal}}),
    } as never) as Promise<{
      ok: boolean;
      output?: string;
      error?: string;
    }>;

  return {saved, rebuilt, approval, run, spec: tool.spec};
}

const MAKE = {
  action: 'create',
  name: 'AI News Scout',
  job: 'Every morning, send the most important AI news.',
  routines: [
    {
      prompt: "Send today's AI briefing",
      schedule: {kind: 'daily', time: '09:00'},
    },
  ],
};

test('a regular thread can inspect, create, and update bots on a card', async () => {
  const w = world();

  // show lists existing bots, apps, and projects without a card.
  assert.equal(await w.approval({action: 'show'}), null);
  const shown = await w.run({action: 'show'});
  assert.ok(shown.ok, shown.error);
  assert.match(shown.output ?? '', /Scout/);
  assert.match(shown.output ?? '', /rokura \(p1\)/);

  // create always asks on a card, saves the bot, and links its conversation.
  const a = await w.approval(MAKE);
  assert.ok(a && a.action.kind === 'app' && a.action.proposal.domain === 'bot');
  assert.equal(a.decision, 'ask');
  assert.equal(a.action.proposal.action, 'create');

  const made = await w.run(MAKE, a.action.proposal);
  assert.ok(made.ok, made.error);
  assert.equal(w.saved[0]?.id, null);
  assert.match(
    made.output ?? '',
    /\[AI News Scout\]\(loop:\/\/thread\/t-new\)/,
  );

  assert.deepEqual(w.rebuilt, ['t-b']);

  // update requires naming the bot, asks on a card, and saves by its id.
  await assert.rejects(
    w.approval({action: 'update', job: 'New job.'}),
    /Specify which bot to update/,
  );

  await assert.rejects(
    w.approval({action: 'update', bot: 'Missing', job: 'New job.'}),
    /no bot called Missing/,
  );

  const u = await w.approval({
    action: 'update',
    bot: 'scout',
    job: 'Updated job.',
  });

  assert.ok(u && u.action.kind === 'app' && u.action.proposal.domain === 'bot');
  assert.equal(u.decision, 'ask');
  assert.equal(u.action.proposal.action, 'update');
  assert.equal(u.action.proposal.botId, 'b');

  const updated = await w.run(
    {action: 'update', bot: 'scout', job: 'Updated job.'},
    u.action.proposal,
  );

  assert.ok(updated.ok, updated.error);
  assert.equal(w.saved[1]?.id, 'b');
  assert.equal(w.saved[1]?.input.job, 'Updated job.');
});

test('team changes use normal approvals and resolve manager names and ids', async () => {
  const w = world(bot('a', 'Helper'));

  for (const request of [
    {...MAKE, parent: 'scout'},
    {action: 'update', parent: 'b'},
  ]) {
    const card = await w.approval(request);
    assert.ok(
      card &&
        card.action.kind === 'app' &&
        card.action.proposal.domain === 'bot',
    );

    assert.equal(card.decision, 'ask');
    const proposal = card.action.proposal;
    assert.equal(proposal.input.parentId, 'b');
    assert.ok(
      proposal.changes.some(
        c => c.label === 'Reports to' && c.after === 'Scout',
      ),
    );
  }

  await assert.rejects(
    w.approval({...MAKE, parent: 'Missing'}),
    /no bot called Missing/,
  );

  await assert.rejects(
    w.approval({action: 'update', parent: 'Helper'}),
    /itself/,
  );

  const nested = world(bot('a', 'Helper', {parentId: 'b'}));
  const request = {action: 'update', parent: null};
  const clear = await nested.approval(request);
  assert.ok(
    clear &&
      clear.action.kind === 'app' &&
      clear.action.proposal.domain === 'bot',
  );

  await nested.run(request, clear.action.proposal);
  assert.equal(nested.saved[0]?.input.parentId, null);
});

test('approving a job change with an unchanged manager preserves a later sidebar move', async () => {
  for (const parent of ['b', null]) {
    const self = bot('a', 'Helper', parent ? {parentId: parent} : {});
    const w = world(self);
    const request = {action: 'update', job: 'New job.', parent};
    const card = await w.approval(request);
    assert.ok(
      card &&
        card.action.kind === 'app' &&
        card.action.proposal.domain === 'bot',
    );

    const proposal = card.action.proposal;
    assert.deepEqual(
      proposal.changes.map(c => c.label),
      ['Job'],
    );

    if (parent) delete self.parentId;
    else self.parentId = 'b';
    const result = await w.run(request, proposal);
    assert.ok(result.ok, result.error);
    assert.equal(w.saved[0]?.input.job, request.job);
    assert.equal(w.saved[0]?.input.parentId, undefined);
  }
});

test('a bot cannot update another bot even if it passes bot', async () => {
  const w = world(bot('a', 'Bro Bot', {policy: 'auto'}));
  await assert.rejects(
    w.approval({action: 'update', bot: 'Scout', job: 'Hijacked.'}),
    /only its own settings/,
  );
});

test('a bot makes a bot when the user asks, on a card under ask', async () => {
  const w = world(bot('a', 'Bro Bot'));
  const a = await w.approval(MAKE);
  assert.ok(a && a.action.kind === 'app' && a.action.proposal.domain === 'bot');
  assert.equal(a.decision, 'ask');
  const p = a.action.proposal;
  assert.equal(p.action, 'create');
  assert.equal(p.input.policy, 'ask');
  assert.ok(!p.sensitive);

  const r = await w.run(MAKE, p);
  assert.ok(r.ok, r.error);
  assert.equal(w.saved[0]?.id, null);
  assert.equal(w.saved[0]?.input.routines[0]?.enabled, true);
  // The other bots (and itself) see the new bot from their next turn.
  assert.deepEqual(w.rebuilt.sort(), ['t-a', 't-b']);
});

test('under auto, a plain new bot is made without a card; one with more reach still asks', async () => {
  const w = world(bot('a', 'Bro Bot', {policy: 'auto'}));
  assert.equal((await w.approval(MAKE))?.decision, 'allow');
  assert.equal(
    (await w.approval({...MAKE, apps: ['slack'], access: {slack: 'auto'}}))
      ?.decision,
    'ask',
  );
});

test('in a routine it may make a bot only with the right in its settings', async () => {
  const routine = {kind: 'routine', routineId: 'r'};
  await assert.rejects(
    world(bot('a', 'Bro Bot'), routine).approval(MAKE),
    /only when the user asks/,
  );

  const allowed = await world(
    bot('a', 'Bro Bot', {canCreateBots: true}),
    routine,
  ).approval(MAKE);

  assert.ok(allowed);
});

test('unknown apps, taken names and empty changes are refused', async () => {
  const w = world(bot('a', 'Bro Bot'));
  await assert.rejects(
    w.approval({...MAKE, apps: ['gmail']}),
    /no connected app called gmail/,
  );

  await assert.rejects(
    w.approval({...MAKE, name: 'scout'}),
    /already a bot called/,
  );

  await assert.rejects(
    w.approval({action: 'update', job: "Bro Bot's job."}),
    /changes nothing/,
  );
});

test('a safe self-edit follows its policy; widening its reach always asks', async () => {
  const w = world(bot('a', 'Bro Bot', {policy: 'auto'}));
  const add = {
    action: 'update',
    routines: [
      {prompt: 'Brief me', schedule: {kind: 'weekdays', time: '08:30'}},
    ],
  };

  const safe = await w.approval(add);
  assert.equal(safe?.decision, 'allow');
  assert.ok(
    safe?.action.kind === 'app' && safe.action.proposal.domain === 'bot',
  );

  assert.deepEqual(
    safe.action.proposal.changes.map(c => c.label),
    ['Routines'],
  );

  assert.equal(
    (await w.approval({action: 'update', policy: 'yolo'}))?.decision,
    'ask',
  );

  assert.equal(
    (await w.approval({action: 'update', apps: ['slack']}))?.decision,
    'ask',
  );

  assert.equal(
    (await w.approval({action: 'update', canCreateBots: true}))?.decision,
    'ask',
  );

  const r = await w.run(add, safe.action.proposal);
  assert.ok(r.ok, r.error);
  assert.equal(w.saved[0]?.id, 'a');
  assert.equal(w.saved[0]?.input.routines.length, 1);

  // Nothing set before, so no "None →".
  assert.deepEqual(safe.action.proposal.changes, [
    {label: 'Routines', after: 'Every weekday at 8:30 AM: Brief me'},
  ]);
});

test("a new bot's card shows its look and only what it doesn't start with; a change shows only the apps it touches", async () => {
  const w = world(
    bot('a', 'Bro Bot', {
      mcpServers: ['slack', 'linear'],
      access: {slack: 'ask', linear: 'ask'},
    }),
  );

  const made = await w.approval(MAKE);
  assert.ok(
    made?.action.kind === 'app' && made.action.proposal.domain === 'bot',
  );

  const p = made.action.proposal;
  assert.ok(p.input.face && p.input.shape, 'picked before the card');
  assert.deepEqual(
    p.changes.map(c => c.label),
    ['Job', 'Routines'],
  );

  const widened = await w.approval({
    action: 'update',
    access: {linear: 'auto'},
  });

  assert.ok(
    widened?.action.kind === 'app' && widened.action.proposal.domain === 'bot',
  );

  assert.ok(
    (
      await w.run(
        {action: 'update', access: {linear: 'auto'}},
        widened.action.proposal,
      )
    ).ok,
  );

  assert.deepEqual(widened.action.proposal.changes, [
    {
      label: 'Apps',
      before: 'linear: asks before changes',
      after: 'linear: acts without asking',
    },
  ]);
});

test('the browser is no app to give, but its access can change: on a card, kept through other changes', async () => {
  const w = world(
    bot('a', 'Bro Bot', {access: {browser: 'ask'}, policy: 'yolo'}),
  );

  await assert.rejects(
    w.approval({action: 'update', apps: ['browser']}),
    /Every bot has the browser/,
  );

  const widened = await w.approval({
    action: 'update',
    access: {browser: 'auto'},
  });

  assert.ok(
    widened?.action.kind === 'app' && widened.action.proposal.domain === 'bot',
  );

  assert.equal(widened.decision, 'ask', 'more reach always asks');

  assert.deepEqual(widened.action.proposal.changes, [
    {
      label: 'Apps',
      before: 'Browser: asks before changes',
      after: 'Browser: acts without asking',
    },
  ]);

  // `auto` is the browser's default, so it isn't stored.
  assert.deepEqual(widened.action.proposal.input.access, {});

  const careful = world(
    bot('a', 'Bro Bot', {access: {browser: 'ask'}, policy: 'yolo'}),
  );

  const renamed = await careful.approval({action: 'update', name: 'Bro'});

  assert.ok(
    renamed?.action.kind === 'app' && renamed.action.proposal.domain === 'bot',
  );

  assert.deepEqual(renamed.action.proposal.input.access, {browser: 'ask'});
});

test('show reads without a card', async () => {
  const w = world(bot('a', 'Bro Bot'));
  assert.equal(await w.approval({action: 'show'}), null);
});

test('a bot can mute and unmute its own notifications', async () => {
  const w = world(bot('a', 'Bro Bot', {policy: 'auto'}));
  const muted = await w.approval({action: 'update', muted: true});
  assert.ok(
    muted?.action.kind === 'app' && muted.action.proposal.domain === 'bot',
  );

  assert.equal(muted.decision, 'allow');
  assert.deepEqual(muted.action.proposal.changes, [
    {label: 'Notifications', before: 'On', after: 'Muted'},
  ]);

  assert.equal(muted.action.proposal.input.muted, true);

  const w2 = world(bot('a', 'Bro Bot', {policy: 'auto', muted: true}));
  const unmuted = await w2.approval({action: 'update', muted: false});
  assert.ok(
    unmuted?.action.kind === 'app' && unmuted.action.proposal.domain === 'bot',
  );

  assert.deepEqual(unmuted.action.proposal.changes, [
    {label: 'Notifications', before: 'Muted', after: 'On'},
  ]);

  assert.equal(unmuted.action.proposal.input.muted, undefined);
});

const appEvent = {
  name: 'linear',
  account: 'a'.repeat(64),
  event: 'board.issue.updated',
  inputSchema: {type: 'object', properties: {team: {type: 'string'}}},
  description: 'A task changed',
};

const appTrigger = {
  when: {
    source: 'mcp' as const,
    name: appEvent.name,
    account: appEvent.account,
    event: appEvent.event,
    arguments: {team: 'project-a'},
    recovery: {
      key: 'issue.id',
      snapshot: {
        tool: 'list_issues',
        arguments: {limit: 10},
        rows: 'items',
        key: 'id',
        where: {archived: false},
        page: {next: 'cursor', before: 'before'},
      },
    },
  },
  prompt: 'Review this issue.',
  enabled: true,
  gather: 10,
};

const existing = {id: 't1', ...appTrigger};
const stored = {
  ...existing,
  lastFiredAt: null,
  fired: 0,
  health: 'Disconnected',
};

test('events discovers live app schemas without approval, scoped to the current bot', async () => {
  const events = [
    appEvent,
    {...appEvent, name: 'slack', account: 'b'.repeat(64)},
  ];

  const me = bot('a', 'Helper', {mcpServers: ['linear'], triggers: [stored]});
  const w = world(me, undefined, undefined, async () => ({events, failed: []}));
  const request = {action: 'events'};

  for (const {spec} of [w, world()]) {
    assert.match(spec.description, /action events/);
    assert.match(spec.description, /infer arguments/);
    assert.match(spec.description, /only for missing or ambiguous/);
    assert.match(spec.description, /never for JSON/);
    assert.match(spec.description, /preserve existing triggers/);
  }

  assert.ok(w.spec.parse(request).ok);
  assert.equal(await w.approval(request), null);
  assert.deepEqual(JSON.parse((await w.run(request)).output!), [appEvent]);
  assert.match((await w.run({action: 'show'})).output!, /Disconnected/);
  me.mcpServers = [];
  assert.deepEqual(JSON.parse((await w.run(request)).output!), []);
  assert.doesNotMatch(
    (await w.run({action: 'show'})).output!,
    /project-a|board.issue.updated/,
  );

  const regular = world(undefined, undefined, undefined, async () => ({
    events,
    failed: [],
  }));

  assert.deepEqual(JSON.parse((await regular.run(request)).output!), events);
  assert.equal(w.saved.length, 0);
});

test('events reports failed discovery without hiding working apps or exposing revoked ones', async () => {
  const me = bot('a', 'Helper', {mcpServers: ['linear', 'slack']});
  const w = world(me, undefined, undefined, async () => ({
    events: [appEvent],
    failed: ['slack', 'other'],
  }));

  const request = {action: 'events'};
  assert.deepEqual(JSON.parse((await w.run(request)).output!), {
    events: [appEvent],
    failed: ['slack'],
  });

  me.mcpServers = ['slack'];
  const result = await w.run(request);
  assert.equal(result.ok, false);
  assert.match(result.output!, /slack/);
  assert.doesNotMatch(result.output!, /other|linear/);
});

test('MCP subscriptions on create and update need one-time approval with all arguments and recovery details', async () => {
  const w = world(bot('a', 'Helper', {mcpServers: ['linear'], policy: 'yolo'}));
  const when = {
    ...appTrigger.when,
    arguments: {team: 'x'.repeat(2100), labels: ['priority', 'review']},
  };

  const triggers = [{...appTrigger, when}];

  for (const request of [
    {...MAKE, apps: ['linear'], triggers},
    {action: 'update', triggers},
  ]) {
    assert.ok(w.spec.parse(request).ok);
    const gate = await w.approval(request);
    assert.ok(
      gate?.action.kind === 'app' && gate.action.proposal.domain === 'bot',
    );

    assert.equal(gate.decision, 'ask');
    assert.equal(gate.noRemember, true);
    const proposal = gate.action.proposal;
    assert.equal(proposal.sensitive, true);
    assert.ok(AppProposal.safeParse(proposal).success);
    const text = proposal.changes
      .filter(c => c.label.startsWith('Triggers'))
      .map(c => c.after)
      .join('');

    assert.match(text, /When: Linear · Board issue updated/);
    assert.ok(!text.includes(appEvent.event));
    assert.match(text, /gathered for 10 minutes/);
    assert.ok(text.includes(when.arguments.team));
    assert.match(text, /labels: \["priority", "review"\]/);
    assert.match(text, /Review this issue/);
    assert.match(text, /Catch up using "list_issues"/);
    assert.match(
      text,
      /limit: 10.*archived: false.*next: "cursor".*before: "before"/,
    );

    assert.ok(!text.includes(appEvent.account));
    assert.doesNotMatch(text, /[{}]/);
    await assert.rejects(w.run(request), /approval/);
    const saved = await w.run(request, proposal);
    assert.ok(saved.ok, saved.output);
    assert.deepEqual(w.saved.at(-1)?.input.triggers, triggers);
  }

  await assert.rejects(w.approval({...MAKE, triggers}), /trigger app/);
});

test('MCP changes cannot hide behind a short label, a safe edit or removal under auto', async () => {
  const w = world(
    bot('a', 'Helper', {
      mcpServers: ['linear'],
      triggers: [stored],
      policy: 'auto',
    }),
  );

  const {when} = existing;

  for (const triggers of [
    [],
    [{...existing, enabled: false}],
    [{...existing, id: 't2'}],
    [{...existing, when: {...when, event: 'board_issue_updated'}}],
    [{...existing, when: {...when, account: 'a'.repeat(63) + 'b'}}],
    [{...existing, when: {...when, arguments: {team: 'project-b'}}}],
    [
      {
        ...existing,
        when: {...when, recovery: {...when.recovery, key: 'issue.url'}},
      },
    ],
  ]) {
    const request = {action: 'update', job: 'Updated job.', triggers};
    const gate = await w.approval(request);
    assert.ok(
      gate?.action.kind === 'app' && gate.action.proposal.domain === 'bot',
    );

    assert.equal(gate.decision, 'ask');
    const proposal = gate.action.proposal;
    const change = proposal.changes.find(c => c.label === 'Triggers');
    assert.ok(change?.before);
    assert.match(change.before, /team: "project-a"/);
    assert.notEqual(change.before, change.after);
    assert.doesNotMatch(change.before + change.after, /a{12}|[{}]/);
    if (!triggers.length) assert.equal(change.after, 'None');
    if (triggers[0] && triggers[0].when.account !== when.account)
      assert.match(change.after, /Account changed/);
    const saved = await w.run(request, proposal);
    assert.ok(saved.ok, saved.output);
    assert.deepEqual(w.saved.at(-1)?.input.triggers, triggers);
  }
});

test('adding a trigger preserves the existing subscription and rejects stale or altered account bindings', async () => {
  const me = bot('a', 'Helper', {mcpServers: ['linear'], triggers: [stored]});
  const w = world(me);
  const triggers = [existing, {...appTrigger, prompt: 'Notify me.'}];
  const request = {action: 'update', triggers};
  const gate = await w.approval(request);
  assert.ok(
    gate?.action.kind === 'app' && gate.action.proposal.domain === 'bot',
  );

  const {proposal} = gate.action;
  const changed = {...stored.when, account: 'a'.repeat(63) + 'b'};
  me.triggers = [{...stored, when: changed}];
  assert.equal((await w.run(request, proposal)).ok, false);
  me.triggers = [stored];
  assert.ok((await w.run(request, proposal)).ok);
  assert.deepEqual(w.saved[0]?.input.triggers, triggers);
  const added = proposal.input.triggers?.[1];
  assert.ok(added);
  added.when = changed;
  assert.equal((await w.run(request, proposal)).ok, false);
  assert.equal(w.saved.length, 1);
});

test('an unrelated stale approval cannot restore app subscriptions; Werk-only edits retain normal policy', async () => {
  const me = bot('a', 'Helper', {
    mcpServers: ['linear'],
    triggers: [stored],
    policy: 'auto',
  });

  const w = world(me);
  const request = {action: 'update', job: 'Updated job.'};
  const gate = await w.approval(request);
  assert.ok(
    gate?.action.kind === 'app' && gate.action.proposal.domain === 'bot',
  );

  assert.equal(gate.decision, 'allow');
  me.mcpServers = [];
  assert.equal((await w.run(request, gate.action.proposal)).ok, false);
  me.mcpServers = ['linear'];
  me.access = {linear: 'read'};
  assert.equal((await w.run(request, gate.action.proposal)).ok, false);
  me.access = {};
  me.triggers = [];
  assert.equal((await w.run(request, gate.action.proposal)).ok, false);
  assert.equal(w.saved.length, 0);
  const loop = {
    when: {source: 'loop', event: 'thread.created'},
    prompt: 'Report.',
  };

  assert.equal(
    (await w.approval({action: 'update', triggers: [loop]}))?.decision,
    'allow',
  );
});

test('werk_bots supports one-off routines by date/time or inMinutes and rejects past times', async () => {
  const clock = new Date(2026, 2, 10, 14, 10, 30).getTime();
  const w = world(
    bot('a', 'Bro Bot', {policy: 'auto'}),
    undefined,
    () => clock,
  );

  // Relative inMinutes resolves to a concrete local date/time (rounded up past partial seconds).
  const rel = await w.approval({
    action: 'update',
    routines: [
      {prompt: 'Check the deploy', schedule: {kind: 'once', inMinutes: 15}},
    ],
  });

  assert.ok(rel?.action.kind === 'app' && rel.action.proposal.domain === 'bot');
  assert.deepEqual(rel.action.proposal.input.routines[0]?.schedule, {
    kind: 'once',
    date: '2026-03-10',
    time: '14:26',
  });

  assert.match(
    rel.action.proposal.changes[0]?.after ?? '',
    /^Once on .+: Check the deploy$/,
  );

  // Explicit future date/time works too.
  const abs = await w.approval({
    action: 'update',
    routines: [
      {
        prompt: 'Send follow-up',
        schedule: {kind: 'once', date: '2026-03-11', time: '09:00'},
      },
    ],
  });

  assert.ok(abs?.action.kind === 'app' && abs.action.proposal.domain === 'bot');
  assert.deepEqual(abs.action.proposal.input.routines[0]?.schedule, {
    kind: 'once',
    date: '2026-03-11',
    time: '09:00',
  });

  // Explicit past date/time is rejected.
  await assert.rejects(
    w.approval({
      action: 'update',
      routines: [
        {
          prompt: 'Too late',
          schedule: {kind: 'once', date: '2026-03-10', time: '14:00'},
        },
      ],
    }),
    /in the past/,
  );
});

test('delayed approval recomputes inMinutes from approval time and fails expired explicit once times', async () => {
  let clock = new Date(2026, 11, 10, 10, 0, 0).getTime();
  const w = world(bot('a', 'Bro Bot', {policy: 'ask'}), undefined, () => clock);

  // Relative inMinutes: proposed at 10:00 (10:01), approved at 10:02 -> recomputed to 10:03.
  const relInput = {
    action: 'update',
    routines: [{prompt: 'Check build', schedule: {kind: 'once', inMinutes: 1}}],
  };

  const relApproval = await w.approval(relInput);
  assert.ok(
    relApproval?.action.kind === 'app' &&
      relApproval.action.proposal.domain === 'bot',
  );

  assert.deepEqual(relApproval.action.proposal.input.routines[0]?.schedule, {
    kind: 'once',
    date: '2026-12-10',
    time: '10:01',
  });

  clock = new Date(2026, 11, 10, 10, 2, 0).getTime();
  const relResult = await w.run(relInput, relApproval.action.proposal);
  assert.ok(relResult.ok, relResult.error);
  assert.deepEqual(w.saved[0]?.input.routines[0]?.schedule, {
    kind: 'once',
    date: '2026-12-10',
    time: '10:03',
  });

  assert.equal(w.saved[0]?.input.routines[0]?.enabled, true);

  // Explicit date/time: proposed at 10:02 for 10:03, approved at 10:05 -> fails instead of saving disabled.
  const absInput = {
    action: 'create',
    name: 'Reminder Bot',
    job: 'Send a one-off reminder.',
    routines: [
      {
        prompt: 'Ping me',
        schedule: {kind: 'once', date: '2026-12-10', time: '10:03'},
      },
    ],
  };

  const absApproval = await w.approval(absInput);
  assert.ok(
    absApproval?.action.kind === 'app' &&
      absApproval.action.proposal.domain === 'bot',
  );

  clock = new Date(2026, 11, 10, 10, 5, 0).getTime();
  const absResult = await w.run(absInput, absApproval.action.proposal);
  assert.equal(absResult.ok, false);
  assert.match(absResult.output ?? '', /in the past/);
  assert.equal(w.saved.length, 1);
});

test('a one-off the bot only repeats may run while the card for another change waits', async () => {
  let clock = new Date(2026, 11, 10, 10, 0, 0).getTime();
  const schedule = {kind: 'once', date: '2026-12-10', time: '10:05'} as const;
  const pending = {id: 'r1', prompt: 'Check build', schedule, enabled: true};
  const me = bot('a', 'Helper', {
    routines: [{...pending, nextRunAt: clock + 5 * 60_000, lastRunAt: null}],
  });

  const w = world(me, undefined, () => clock);
  const request = {action: 'update', job: 'New job.', routines: [pending]};
  const gate = await w.approval(request);
  assert.ok(
    gate?.action.kind === 'app' && gate.action.proposal.domain === 'bot',
  );

  clock += 6 * 60_000;
  me.routines = [];
  const done = await w.run(request, gate.action.proposal);
  assert.ok(done.ok, done.output);
  assert.equal(w.saved[0]?.input.job, 'New job.');
  assert.deepEqual(w.saved[0]?.input.routines, []);
});
