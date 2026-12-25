import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import {
  BOT_FACES,
  BOT_SHAPES,
  type BotInput,
} from '@n8n-werk/protocol/host-api/bots';

import {realHost} from './real-host.ts';

const helper: BotInput = {
  name: 'Helper',
  job: 'Old job.',
  mcpServers: [],
  policy: 'ask',
  routines: [],
};

/** A bot that asks on a card before it changes itself. */
async function asking(t: TestContext) {
  const s = await realHost(t);
  const {client, ctx, model} = s;
  const {id, threadId} = await client.invoke('saveBot', null, helper);
  const stored = () => ctx.bots.all().find(b => b.id === id)!;
  ctx.store.setActive(stored().projectId, threadId, null, 'local');

  return {
    ...s,
    id,
    threadId,
    stored,
    /** The bot asks for the change; resolves with what answers its card with a yes. */
    async ask(change: object) {
      model.call = {
        toolName: 'werk_bots',
        input: {action: 'update', ...change},
      };

      await client.invoke('messageThread', threadId, {
        text: 'Change your settings',
        attachments: [],
      });

      await s.until(() => !!s.card(threadId));
      const {requestId} = s.card(threadId)!;

      return async () => {
        await client.invoke('send', {
          type: 'approval.respond',
          requestId,
          decision: 'approve',
        });

        await s.until(() => s.quiet(threadId));
      };
    },
  };
}

test('approving an old card changes what it shows, and nothing the user changed since', async t => {
  const s = await asking(t);
  const approve = await s.ask({job: 'New job.'});
  await s.client.invoke('settings', {
    type: 'settings.setThreadAccess',
    threadId: s.threadId,
    policy: 'read-only',
  });

  await s.client.invoke('muteBot', s.id, true);
  const never = {
    decision: 'deny',
    match: {kind: 'exec', command: 'rm *'},
  } as const;

  s.ctx.bots.remember(s.id, [never]);
  await approve();
  const {job, policy, muted, rules} = s.stored();
  assert.deepEqual(
    {job, policy, muted, rules},
    {job: 'New job.', policy: 'read-only', muted: true, rules: [never]},
  );
});

test('a setting the bot only repeats is not on its card, so the user may change it meanwhile', async t => {
  const s = await asking(t);
  const approve = await s.ask({
    job: 'New job.',
    canCreateBots: false,
    triggers: [],
  });

  await s.client.invoke('saveBot', s.id, {...helper, canCreateBots: true});
  await approve();
  assert.equal(s.stored().job, 'New job.');
  assert.equal(s.stored().canCreateBots, true);
});

test('a card does not write over the same setting that the user changed since', async t => {
  const s = await asking(t);
  const lead = await s.client.invoke('saveBot', null, {
    ...helper,
    name: 'Lead',
  });

  const boss = await s.client.invoke('saveBot', null, {
    ...helper,
    name: 'Boss',
  });

  const approveJob = await s.ask({job: 'New job.'});
  await s.client.invoke('saveBot', s.id, {...helper, job: 'My own words.'});
  await approveJob();
  assert.equal(s.stored().job, 'My own words.');

  const approveMove = await s.ask({parent: lead.id});
  await s.client.invoke('moveBot', s.id, 0, boss.id);
  await approveMove();
  assert.equal(s.stored().parentId, boss.id);
});

test('a save that changes nothing on the card does not stop it', async t => {
  const s = await asking(t);
  const {ask} = s;

  // The settings page writes out what a new bot leaves out.
  const save = (name: string) =>
    s.client.invoke('saveBot', s.id, {
      ...helper,
      name,
      folders: [],
      rules: [],
      triggers: [],
      access: {browser: 'auto'},
    });

  const approveFolders = await ask({folders: ['/some/folder']});
  await save('Helper 2');
  await approveFolders();
  assert.deepEqual(s.stored().folders, ['/some/folder']);
  assert.equal(s.stored().name, 'Helper 2');
});

test('nor does one that only writes out what the bot may do in the browser by default', async t => {
  const s = await asking(t);
  const approve = await s.ask({access: {browser: 'read'}});
  await s.client.invoke('saveBot', s.id, {
    ...helper,
    name: 'Helper 2',
    access: {browser: 'auto'},
  });

  await approve();
  assert.deepEqual(s.stored().access, {browser: 'read'});
  assert.equal(s.stored().name, 'Helper 2');
});

test('a card for a new look changes both the colour and the shape', async t => {
  const s = await asking(t);
  const {face, shape} = s.stored();
  const look = {
    face: BOT_FACES.find(f => f !== face)!,
    shape: BOT_SHAPES.find(f => f !== shape)!,
  };

  const approve = await s.ask(look);
  await approve();
  assert.equal(s.stored().face, look.face);
  assert.equal(s.stored().shape, look.shape);
});
