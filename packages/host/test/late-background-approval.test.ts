import assert from 'node:assert/strict';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {applySettings} from '../src/settings-apply.ts';
import {realHost} from './real-host.ts';

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;

  while (!check()) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting for: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function startLateBgApproval(
  t: TestContext,
  code: string,
  opts?: {unattended?: boolean},
) {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Late bg',
    s.modelId,
    undefined,
    'local',
    opts?.unattended ? {unattended: true} : undefined,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const event = payload as CoreEvent;
      if (event.sessionId === thread.id) events.push(event);
    }
  });

  t.after(unsub);

  // Trigger a background run_script that waits on a marker file so the main
  // turn deterministically finishes before sh() requests approval.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late background script',
      background: true,
      code: `for (;;) { try { await fs.read(".go"); break; } catch { await new Promise(r => setTimeout(r, 10)); } }\n${code}`,
    },
  };

  await s.client.invoke('messageThread', thread.id, {
    text: 'Run background script',
    attachments: [],
  });

  // Wait for the main turn to finish first.
  await waitFor(
    () =>
      events.some(e => e.type === 'turn.finished' && e.status === 'completed'),
    'main turn finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'session not running');

  // Release the background script now that the main turn is over.
  writeFileSync(join(s.folder, '.go'), '1');

  // Then wait for the background script's late approval request to appear.
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'late approval.request',
  );

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'waiting',
    'thread status waiting',
  );

  const request = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(request);

  return {...s, threadId: thread.id, events, request};
}

test('approving a late background run_script card executes the command and returns status to idle', async t => {
  const target = 'late-allow.txt';
  const {ctx, client, folder, threadId, events, request} =
    await startLateBgApproval(
      t,
      `await sh("echo late-ok > ${target}"); return "done";`,
    );

  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: request.requestId,
    decision: 'approve',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === true,
      ),
    'approval.resolved (approve)',
  );

  await waitFor(
    () => existsSync(join(folder, target)),
    'approved file created',
  );

  assert.equal(readFileSync(join(folder, target), 'utf8').trim(), 'late-ok');

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);
});

test('rejecting a late background run_script card skips the command and returns status to idle', async t => {
  const target = 'late-reject.txt';
  const {ctx, client, folder, threadId, events, request} =
    await startLateBgApproval(
      t,
      `try { await sh("echo should-not-run > ${target}"); } catch {} return "done";`,
    );

  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: request.requestId,
    decision: 'reject',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === false,
      ),
    'approval.resolved (reject)',
  );

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);
});

test('expiring a late background run_script card via timeout skips the command and returns status to idle', async t => {
  const prev = process.env.WERK_UNANSWERED_AFTER_MS;
  process.env.WERK_UNANSWERED_AFTER_MS = '80';
  t.after(() => {
    if (prev === undefined) delete process.env.WERK_UNANSWERED_AFTER_MS;
    else process.env.WERK_UNANSWERED_AFTER_MS = prev;
  });

  const target = 'late-expire-timer.txt';
  const {ctx, folder, threadId, events, request} = await startLateBgApproval(
    t,
    `try { await sh("echo should-not-run > ${target}"); } catch {} return "done";`,
    {unattended: true},
  );

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === false &&
          e.expired === true,
      ),
    'approval.resolved (expired timeout)',
  );

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
});

test('expiring a late background run_script card via inbox item skips the command and returns status to idle', async t => {
  const target = 'late-expire-inbox.txt';
  const {ctx, folder, threadId, events, request} = await startLateBgApproval(
    t,
    `try { await sh("echo should-not-run > ${target}"); } catch {} return "done";`,
  );

  const put = await ctx.threads.runs.put(threadId, {
    messageId: `expired-${request.requestId}`,
    body: {expired: {requestId: request.requestId, afterMs: 1000}},
  });

  assert.equal(put, true);
  await ctx.threads.receive(threadId);

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === false &&
          e.expired === true,
      ),
    'approval.resolved (expired inbox)',
  );

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);
});

test('multiple concurrent late background approval cards stay waiting until the last card resolves', async t => {
  const target1 = 'late-multi-1.txt';
  const target2 = 'late-multi-2.txt';
  const {ctx, client, folder, threadId, events} = await startLateBgApproval(
    t,
    `await Promise.all([sh("echo one > ${target1}"), sh("echo two > ${target2}")]); return "done";`,
  );

  await waitFor(
    () => events.filter(e => e.type === 'approval.request').length === 2,
    'two late approval requests',
  );

  const [req1, req2] = events.filter(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req1 && req2);

  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: req1.requestId,
    decision: 'approve',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === req1.requestId &&
          e.approved === true,
      ),
    'first approval.resolved',
  );

  await waitFor(() => existsSync(join(folder, target1)), 'first file created');
  // One card is still open, so status must remain waiting.
  assert.equal(ctx.threads.status(threadId), 'waiting');

  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: req2.requestId,
    decision: 'approve',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === req2.requestId &&
          e.approved === true,
      ),
    'second approval.resolved',
  );

  await waitFor(() => existsSync(join(folder, target2)), 'second file created');
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(readFileSync(join(folder, target1), 'utf8').trim(), 'one');
  assert.equal(readFileSync(join(folder, target2), 'utf8').trim(), 'two');
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);
});

test('a background run_script approval requested before turn.finished stays waiting and answerable after turn end', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Mid-turn bg',
    s.modelId,
  );

  const events: CoreEvent[] = [];

  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const event = payload as CoreEvent;
      if (event.sessionId === thread.id) events.push(event);
    }
  });

  t.after(unsub);

  const target = 'bg-across-turn-end.txt';
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Immediate background script',
      background: true,
      code: `await sh("echo across-ok > ${target}"); return "done";`,
    },
  };

  await s.client.invoke('messageThread', thread.id, {
    text: 'Start immediate background script',
    attachments: [],
  });

  await waitFor(
    () =>
      events.some(e => e.type === 'turn.finished' && e.status === 'completed'),
    'main turn finished',
  );

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'background approval.request',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'session not running');
  assert.equal(s.ctx.threads.status(thread.id), 'waiting');

  const request = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(request);

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: request.requestId,
    decision: 'approve',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === true,
      ),
    'approval.resolved after turn end',
  );

  await waitFor(() => existsSync(join(s.folder, target)), 'file created');
  assert.equal(
    readFileSync(join(s.folder, target), 'utf8').trim(),
    'across-ok',
  );

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'idle',
    'status idle',
  );
});
