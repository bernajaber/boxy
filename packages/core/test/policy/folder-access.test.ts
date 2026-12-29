import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEventInput, PermissionRule} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {builtinTools} from '../../src/control/capabilities/tools/registry.ts';
import {
  ApprovalFlow,
  type AskApproval,
} from '../../src/control/policy/approval-flow.ts';

type Asked = Extract<CoreEventInput, {type: 'approval.request'}>;

const tempDir = (name: string) =>
  realpathSync(mkdtempSync(path.join(tmpdir(), name)));

/** Waits for a condition, however slow the machine is, and fails when it never comes. */
async function until(what: string, done: () => boolean) {
  for (const end = Date.now() + 10_000; !done();) {
    assert.ok(Date.now() < end, `Timed out waiting for ${what}`);
    // Not a timeout: a test can hold those back.
    await new Promise(resolve => setImmediate(resolve));
  }
}

function setup(opts: {expireAfterMs?: number} = {}) {
  const outside = tempDir('werk-outside-');
  for (const f of ['a.txt', 'b.txt', 'c.txt'])
    writeFileSync(path.join(outside, f), f);

  const sandbox = new LocalSandbox({
    root: tempDir('werk-workspace-'),
    isolation: 'none',
  });

  const events: CoreEventInput[] = [];
  const saved: PermissionRule[] = [];
  const turn = new AbortController();

  const flowSignals = new WeakMap<ApprovalFlow, AbortSignal>();

  const flowFor = (controller: AbortController, askApproval?: AskApproval) => {
    const f = new ApprovalFlow({
      opts: {
        policy: 'auto',
        sandbox,
        permissions: {
          rules: () => saved,
          remember: rules => saved.push(...rules),
        },
        ...(askApproval && {askApproval}),
      },
      emit: e => events.push(e),
      signal: () => controller.signal,
      expireAfterMs: () => opts.expireAfterMs,
    });

    flowSignals.set(f, controller.signal);

    return f;
  };

  const flow = flowFor(turn);

  // Every call, a subagent's too, asks through here: it either opens a card or joins the one already open.
  let requests = 0;
  const request = flow.request.bind(flow);

  flow.request = (...args) => {
    const answer = request(...args);
    requests++;

    return answer;
  };

  const read = (
    file: string,
    from = flow,
    signal = flowSignals.get(from) ?? turn.signal,
  ) =>
    from.authorize(
      builtinTools.read_file!,
      {path: path.join(outside, file)},
      {
        sessionId: 's',
        callId: 'call',
        toolName: 'read_file',
        input: {},
        signal,
      },
    );

  return {
    outside,
    sandbox,
    saved,
    turn,
    flow,
    read,
    /** Resolves once this many calls, counted from the start of the test, have asked: no card of theirs is still to come. */
    requested: (count: number) =>
      until(`${count} calls to ask`, () => requests >= count),
    /** A subagent's flow: it asks through the parent, with a turn of its own. */
    child: (controller = new AbortController()) =>
      flowFor(controller, (gate, callId, signal) =>
        flow.request(gate, callId, signal),
      ),
    asked: () =>
      events.filter((e): e is Asked => e.type === 'approval.request'),
    resolved: () =>
      events.flatMap(e => (e.type === 'approval.resolved' ? [e.approved] : [])),
  };
}

const refusedReason = (auth: Awaited<ReturnType<ApprovalFlow['authorize']>>) =>
  'refused' in auth ? auth.refused.reason : undefined;

test('parallel calls into one outside folder share a card, and its approval', async () => {
  const s = setup();
  const reads = Promise.all(['a.txt', 'b.txt', 'c.txt'].map(f => s.read(f)));
  await s.requested(3);
  assert.equal(s.asked().length, 1);

  s.flow.respond(s.asked()[0]!.requestId, {approved: true});
  assert.deepEqual((await reads).map(refusedReason), [
    undefined,
    undefined,
    undefined,
  ]);

  assert.equal(s.asked().length, 1);
});

test('"Always allow" on the shared card saves one rule and lets every waiting call run', async () => {
  const s = setup();
  const reads = Promise.all(['a.txt', 'b.txt'].map(f => s.read(f)));
  await s.requested(2);
  const [card] = s.asked();
  s.flow.respond(card!.requestId, {approved: true, remember: card!.suggest});

  assert.deepEqual((await reads).map(refusedReason), [undefined, undefined]);
  assert.equal(s.saved.length, 1);
  assert.equal(s.asked().length, 1);
});

test('a rejection, with its note, applies to every call waiting on the folder, but not to later ones', async () => {
  const s = setup();
  const reads = Promise.all(['a.txt', 'b.txt'].map(f => s.read(f)));
  await s.requested(2);
  s.flow.respond(s.asked()[0]!.requestId, {approved: false, note: 'private'});

  for (const auth of await reads)
    assert.match(refusedReason(auth) ?? '', /didn't allow access.*private/);

  assert.equal(s.asked().length, 1);
  assert.ok(s.sandbox.outsideFolder(path.join(s.outside, 'a.txt')));

  const later = s.read('a.txt');
  await s.requested(3);
  assert.equal(s.asked().length, 2);
  s.flow.respond(s.asked()[1]!.requestId, {approved: true});
  assert.equal(refusedReason(await later), undefined);
});

test('an unanswered card expires for every call waiting on it', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const s = setup({expireAfterMs: 30});
  const reads = Promise.all(['a.txt', 'b.txt'].map(f => s.read(f)));
  await s.requested(2);
  t.mock.timers.tick(30);

  for (const auth of await reads)
    assert.match(refusedReason(auth) ?? '', /Nobody answered/);

  assert.equal(s.asked().length, 1);
});

test('unrelated folders are still asked about at the same time', async () => {
  const s = setup();
  const other = path.join(tempDir('werk-other-'), 'x.txt');
  writeFileSync(other, 'x');
  const inside = s.read('a.txt');
  await s.requested(1);
  const reads = Promise.all([inside, s.read(path.relative(s.outside, other))]);
  await s.requested(2);
  assert.equal(s.asked().length, 2);
  s.flow.respond(s.asked()[0]!.requestId, {approved: false});
  s.flow.respond(s.asked()[1]!.requestId, {approved: true});

  const [first, second] = await reads;
  assert.ok(refusedReason(first!));
  assert.equal(refusedReason(second!), undefined);
});

test('subagents share the card with each other and the main agent', async () => {
  const s = setup();
  const reads = Promise.all([
    s.read('a.txt'),
    s.read('b.txt', s.child()),
    s.read('c.txt', s.child()),
  ]);

  await s.requested(3);
  assert.equal(s.asked().length, 1);
  s.flow.respond(s.asked()[0]!.requestId, {approved: true});
  assert.deepEqual((await reads).map(refusedReason), [
    undefined,
    undefined,
    undefined,
  ]);
});

test('a stopped subagent leaves the card it asked for to the others waiting on it', async () => {
  const s = setup();
  const stopped = new AbortController();
  const first = s.read('a.txt', s.child(stopped));
  await s.requested(1);
  const second = s.read('b.txt', s.child());
  await s.requested(2);

  stopped.abort();
  assert.ok(refusedReason(await first));
  assert.deepEqual(s.resolved(), []);

  s.flow.respond(s.asked()[0]!.requestId, {approved: true});
  assert.equal(refusedReason(await second), undefined);
  assert.equal(s.asked().length, 1);
});

test('the card closes once every subagent waiting on it is stopped, and can be asked again', async () => {
  const s = setup();
  const stopped = new AbortController();
  const reads = Promise.all(
    ['a.txt', 'b.txt'].map(f => s.read(f, s.child(stopped))),
  );

  await s.requested(2);
  stopped.abort();
  for (const auth of await reads) assert.ok(refusedReason(auth));
  assert.deepEqual(s.resolved(), [false]);

  const later = s.read('c.txt');
  await s.requested(3);
  assert.equal(s.asked().length, 2);
  s.flow.respond(s.asked()[1]!.requestId, {approved: true});
  assert.equal(refusedReason(await later), undefined);
});

test('stopping the turn ends every waiting call without another card', async () => {
  const s = setup();
  const reads = Promise.all(['a.txt', 'b.txt', 'c.txt'].map(f => s.read(f)));
  await s.requested(3);
  s.turn.abort();
  s.flow.cancelAll();

  for (const auth of await reads) assert.ok(refusedReason(auth));
  assert.equal(s.asked().length, 1);
  assert.deepEqual(s.resolved(), [false]);
});

test('aborting a per-call signal cancels a pending outside-folder card and ignores late approval', async () => {
  const s = setup();
  const callAbort = new AbortController();
  const pending = s.read('a.txt', s.flow, callAbort.signal);
  await s.requested(1);
  assert.equal(s.asked().length, 1);
  const [card] = s.asked();

  callAbort.abort();
  assert.ok(refusedReason(await pending));
  assert.deepEqual(s.resolved(), [false]);
  assert.ok(s.sandbox.outsideFolder(path.join(s.outside, 'a.txt')));

  // A late approval with "Always allow" must be a complete no-op.
  s.flow.respond(card!.requestId, {approved: true, remember: card!.suggest});
  assert.equal(s.saved.length, 0);
  assert.deepEqual(s.resolved(), [false]);
  assert.ok(s.sandbox.outsideFolder(path.join(s.outside, 'a.txt')));
});

test('aborting a per-call signal cancels a pending gated tool card and ignores late approval', async () => {
  const s = setup();
  const callAbort = new AbortController();
  const pending = s.flow.authorize(
    builtinTools.run_command!,
    {command: 'rm -rf /tmp/never-runs'},
    {
      sessionId: 's',
      callId: 'call',
      toolName: 'run_command',
      input: {command: 'rm -rf /tmp/never-runs'},
      signal: callAbort.signal,
    },
  );

  await s.requested(1);
  assert.equal(s.asked().length, 1);
  const [card] = s.asked();

  callAbort.abort();
  assert.ok(refusedReason(await pending));
  assert.deepEqual(s.resolved(), [false]);

  s.flow.respond(card!.requestId, {approved: true, remember: card!.suggest});
  assert.equal(s.saved.length, 0);
  assert.deepEqual(s.resolved(), [false]);
});

test('already-aborted signal refuses without granting folder access even under yolo policy', async () => {
  const outside = tempDir('werk-outside-yolo-');
  writeFileSync(path.join(outside, 'a.txt'), 'a');
  const sandbox = new LocalSandbox({
    root: tempDir('werk-workspace-yolo-'),
    isolation: 'none',
  });

  const flow = new ApprovalFlow({
    opts: {policy: 'yolo', sandbox},
    emit: () => {},
    signal: () => new AbortController().signal,
  });

  const callAbort = new AbortController();
  callAbort.abort();

  const auth = await flow.authorize(
    builtinTools.read_file!,
    {path: path.join(outside, 'a.txt')},
    {
      sessionId: 's',
      callId: 'call',
      toolName: 'read_file',
      input: {},
      signal: callAbort.signal,
    },
  );

  assert.ok(refusedReason(auth));
  assert.ok(sandbox.outsideFolder(path.join(outside, 'a.txt')));
});
