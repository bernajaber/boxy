import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import {realHost} from './real-host.ts';

const REFUSED = /Wait for the agent to finish before editing\./;

/** Something the host waits for until the test lets it go on. */
function gate() {
  let open!: () => void;
  let reach!: () => void;
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });

  const reached = new Promise<void>(resolve => {
    reach = resolve;
  });

  return {
    open,
    reached,
    wait() {
      reach();

      return opened;
    },
  };
}

/** A thread with two finished turns and a message in its queue. */
async function conversation(t: TestContext) {
  const s = await realHost(t);
  const {ctx} = s;
  const id = ctx.store.createThread(s.project.id, 'Mine', s.modelId).id;

  for (const text of ['first', 'second']) {
    await ctx.startTurn(id, {text, attachments: []});
    await s.until(() => s.quiet(id));
  }

  // Wait for the turn's durable end write to release ownership before holdCutSave() intercepts changeIdle().
  await ctx.threads.flush(id);
  await s.until(() => ctx.threads.runs.owner(id) === undefined);

  // The queue looks for its next message just after a turn ends; one added before that would go out by itself.
  await new Promise(resolve => setTimeout(resolve, 20));

  const saved = async () => {
    const {events, history} = await ctx.threads.data(id);

    return structuredClone({events, history});
  };

  return {
    ...s,
    id,
    saved,
    async queue() {
      ctx.queue.add(id, {text: 'later', attachments: []}, {hold: true});
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(
        ctx.queue.list(id).map(m => m.text),
        ['later'],
      );
    },
    queued: () => ctx.queue.list(id).map(m => m.text),
    edit: () => s.client.invoke('rewindThread', id, 0, 'edited'),
    /** Starts a turn that stays in its preparations until the gate opens. */
    async start() {
      const preparing = gate();
      t.mock.method(ctx, 'ensureCatalogForModel', () => preparing.wait());
      const turn = ctx.startTurn(id, {text: 'third', attachments: []});
      await preparing.reached;
      assert.equal(ctx.isStartingTurn(id), true);
      assert.equal(ctx.threads.busy(id), false);

      return {
        async finish() {
          preparing.open();
          await turn;
        },
      };
    },
    /** Holds the edit at the point where it claims the thread. */
    holdClaim() {
      const claiming = gate();
      const {store} = ctx;
      const runsElsewhere = store.runsElsewhere.bind(store);
      t.mock.method(
        store,
        'runsElsewhere',
        async (threadId: string) => {
          await claiming.wait();

          return runsElsewhere(threadId);
        },
        {times: 1},
      );

      return claiming;
    },
    /** Holds the edit inside the rewind, after its last wait before the cut has begun. */
    holdBeforeCut() {
      const settling = gate();
      const session = ctx.threads.liveSession(id);
      assert.ok(session);
      Object.defineProperty(session, 'memorySettled', {
        configurable: true,
        get: () => settling.wait(),
      });

      return settling;
    },
    /** Holds the edit after the cut, while the cut is being saved. */
    holdCutSave() {
      const saving = gate();
      const registry = ctx.threads as unknown as {
        changeIdle(...args: unknown[]): Promise<void>;
      };

      const changeIdle = registry.changeIdle.bind(registry);
      t.mock.method(
        registry,
        'changeIdle',
        async (...args: unknown[]) => {
          await saving.wait();

          return changeIdle(...args);
        },
        {times: 1},
      );

      return saving;
    },
  };
}

test('an edit sent while a turn starts is refused and changes nothing', async t => {
  const s = await conversation(t);
  await s.queue();
  const before = await s.saved();
  const turn = await s.start();

  const edit = s.edit().then(
    () => undefined,
    (err: Error) => err,
  );

  // Unfixed, the edit waits for the turn that starts, so let it go on before looking at the answer.
  await Promise.race([edit, new Promise(resolve => setTimeout(resolve, 100))]);
  const during = {saved: await s.saved(), queued: s.queued()};
  await turn.finish();
  const err = await edit;

  assert.deepEqual(during.queued, ['later']);
  assert.deepEqual(during.saved, before);
  assert.match(String(err), REFUSED);
});

test('a turn that begins starting while the edit claims the thread refuses the edit', async t => {
  const s = await conversation(t);
  await s.queue();
  const before = await s.saved();
  const claiming = s.holdClaim();

  const edit = s.edit().then(
    () => undefined,
    (err: Error) => err,
  );

  await claiming.reached;
  const turn = await s.start();
  claiming.open();
  await Promise.race([edit, new Promise(resolve => setTimeout(resolve, 100))]);
  const during = {saved: await s.saved(), queued: s.queued()};
  await turn.finish();
  const err = await edit;

  assert.deepEqual(during.queued, ['later']);
  assert.deepEqual(during.saved, before);
  assert.match(String(err), REFUSED);
});

test('a turn already running once the edit has claimed the thread keeps the queue', async t => {
  const s = await conversation(t);
  await s.queue();
  s.model.hold = true;
  const claiming = s.holdClaim();

  const edit = s.edit().then(
    () => undefined,
    (err: Error) => err,
  );

  await claiming.reached;
  await s.ctx.startTurn(s.id, {text: 'third', attachments: []});
  await s.until(() => s.talking(s.id));
  claiming.open();

  assert.match(String(await edit), REFUSED);
  assert.deepEqual(s.queued(), ['later']);
  assert.deepEqual(s.started(s.id), ['first', 'second', 'third']);
});

for (const [where, hold] of [
  ['before the cut', 'holdBeforeCut'],
  ['while the cut is saved', 'holdCutSave'],
] as const)
  test(`a message sent ${where} is refused and the edit goes ahead`, async t => {
    const s = await conversation(t);
    await s.queue();
    const held = s[hold]();

    const edit = s.edit().then(
      () => undefined,
      (err: Error) => err,
    );

    await held.reached;
    const other = s.ctx.startTurn(s.id, {text: 'third', attachments: []}).then(
      () => undefined,
      (err: Error) => err,
    );

    await new Promise(resolve => setTimeout(resolve, 20));
    held.open();
    const [editError, otherError] = await Promise.all([edit, other]);
    await s.until(() => s.quiet(s.id));
    const {events} = await s.saved();
    const texts = events.flatMap(e =>
      e.type === 'turn.started' ? [e.text] : [],
    );

    assert.equal(editError, undefined);
    assert.deepEqual(texts, ['edited']);
    assert.match(String(otherError), /The agent is still working\./);
  });

test('a message queued while the cut is saved waits for the edit', async t => {
  const s = await conversation(t);
  const held = s.holdCutSave();
  const edit = s.edit().then(
    () => undefined,
    (err: Error) => err,
  );

  await held.reached;
  s.ctx.queue.add(s.id, {text: 'third', attachments: []});
  await new Promise(resolve => setTimeout(resolve, 20));
  held.open();
  assert.equal(await edit, undefined);
  await s.until(() => s.started(s.id).includes('third') && s.quiet(s.id));

  assert.deepEqual(s.started(s.id), ['first', 'second', 'edited', 'third']);
  assert.deepEqual(s.queued(), []);
});

test('an edit held back by a git change goes ahead of what was queued meanwhile', async t => {
  const s = await conversation(t);
  let holds = true;
  t.mock.method(s.ctx.gitQueue, 'holds', () => holds);
  const held = s.holdCutSave();
  const edit = s.edit();

  await held.reached;
  s.ctx.queue.add(s.id, {text: 'third', attachments: []});
  held.open();
  await edit;
  assert.deepEqual(s.queued(), ['edited', 'third']);
  assert.equal(s.ctx.isStartingTurn(s.id), false);

  holds = false;
  s.ctx.queue.resume(s.id);
  await s.until(() => s.started(s.id).includes('third') && s.quiet(s.id));
  assert.deepEqual(s.started(s.id).slice(-2), ['edited', 'third']);
});

test('a message queued during an edit that fails still goes out', async t => {
  const s = await conversation(t);
  const held = s.holdBeforeCut();
  const edit = s.client.invoke('rewindThread', s.id, 9, 'edited');
  const refused = assert.rejects(edit, /That message was not found/);

  await held.reached;
  s.ctx.queue.add(s.id, {text: 'third', attachments: []});
  assert.deepEqual(s.queued(), ['third']);
  held.open();
  await refused;
  await s.until(() => s.started(s.id).includes('third') && s.quiet(s.id));
  assert.deepEqual(s.started(s.id), ['first', 'second', 'third']);
});

test('a stop pressed while the cut is saved leaves the edit and a working thread', async t => {
  const s = await conversation(t);
  const held = s.holdCutSave();
  const edit = s.edit();

  await held.reached;
  await s.ctx.tell(s.id, {type: 'session.cancel'});
  held.open();
  await edit;
  await s.until(() => s.quiet(s.id));
  await s.ctx.startTurn(s.id, {text: 'third', attachments: []});
  await s.until(() => s.quiet(s.id));
  assert.deepEqual(s.started(s.id).slice(-2), ['edited', 'third']);
});

test('an edit that fails to save its cut leaves the thread able to start turns', async t => {
  const s = await conversation(t);
  t.mock.method(
    s.ctx.threads as unknown as {changeIdle(): Promise<void>},
    'changeIdle',
    async () => {
      throw new Error('disk full');
    },
    {times: 1},
  );

  await assert.rejects(s.edit(), /disk full/);
  assert.equal(s.ctx.isStartingTurn(s.id), false);
  await s.ctx.startTurn(s.id, {text: 'third', attachments: []});
  await s.until(() => s.quiet(s.id));
  assert.equal(s.started(s.id).at(-1), 'third');
});

test('an edit in an idle thread replaces the message and what came after it', async t => {
  const s = await conversation(t);
  await s.edit();
  await s.until(() => s.quiet(s.id));

  const {events} = await s.saved();
  assert.deepEqual(
    events.flatMap(e => (e.type === 'turn.started' ? [e.text] : [])),
    ['edited'],
  );
});
