import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {createHost} from '../src/index.ts';
import {applySettings} from '../src/settings-apply.ts';
import {testEnv} from './host-env.ts';
import {realHost} from './real-host.ts';

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;

  while (!check()) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting for: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForFileContent(
  path: string,
  expected: string,
  label = `file ${path}`,
) {
  await waitFor(
    () => existsSync(path) && readFileSync(path, 'utf8').trim() === expected,
    label,
  );
}

async function waitForScriptDone(logFile: string) {
  await waitFor(() => {
    if (!existsSync(logFile)) return false;

    try {
      const {status} = JSON.parse(readFileSync(logFile, 'utf8')) as {
        status?: string;
      };

      return (
        status === 'completed' || status === 'failed' || status === 'stopped'
      );
    } catch {
      return false;
    }
  }, 'background script log completed');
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

  // Trigger a background run_script that waits on a marker file (bounded poll,
  // retrying only missing-file errors) so the main turn deterministically
  // finishes before sh() requests approval.
  const waitMarker =
    'let ready = false;\n' +
    'for (let i = 0; i < 200; i++) {\n' +
    '  try { await fs.read(".go"); ready = true; break; }\n' +
    '  catch (e) {\n' +
    '    const m = String(e);\n' +
    '    if (!/ENOENT|not found|no such file/i.test(m)) throw e;\n' +
    '    await new Promise(r => setTimeout(r, 15));\n' +
    '  }\n' +
    '}\n' +
    'if (!ready) throw new Error("marker .go never appeared");\n';

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late background script',
      background: true,
      code: `${waitMarker}${code}`,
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
  await s.ctx.threads.flush(thread.id);

  // Release the background script now that the main turn is over.
  writeFileSync(join(s.folder, '.go'), '1');

  // Then wait for the background script's late approval request to appear.
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'late approval.request',
  );

  if (!opts?.unattended) {
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'waiting',
      'thread status waiting',
    );
  }

  const turnFinishedIdx = events.findIndex(
    e => e.type === 'turn.finished' && e.status === 'completed',
  );

  const approvalIdx = events.findIndex(e => e.type === 'approval.request');
  assert.ok(
    turnFinishedIdx >= 0 && approvalIdx > turnFinishedIdx,
    'approval.request must arrive strictly after turn.finished',
  );

  const request = events[approvalIdx];
  assert.equal(request?.type, 'approval.request');

  const initialStored = await s.ctx.store.loadThread(thread.id);
  const toolMsg = initialStored.history.find(m => m.role === 'tool');
  const toolPart =
    toolMsg && Array.isArray(toolMsg.content)
      ? toolMsg.content.find(p => p.type === 'tool-result')
      : undefined;

  const toolValue =
    toolPart && 'output' in toolPart && typeof toolPart.output === 'object'
      ? (toolPart.output as {value?: string}).value
      : undefined;

  assert.ok(toolValue, 'background script tool result must be stored');
  const {logFile} = JSON.parse(toolValue) as {logFile?: string};
  assert.ok(logFile, 'background script logFile must be recorded');

  return {...s, threadId: thread.id, events, request, logFile};
}

test('approving a late background run_script card executes the command, persists resolution, and returns status to idle', async t => {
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

  await waitForFileContent(join(folder, target), 'late-ok', 'approved file');

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);

  const stored = await ctx.store.loadThread(threadId);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === request.requestId &&
        e.approved === true,
    ),
  );
});

test('rejecting a late background run_script card skips the command, persists resolution, and returns status to idle', async t => {
  const target = 'late-reject.txt';
  const {ctx, client, folder, threadId, events, request, logFile} =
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

  await waitForScriptDone(logFile);

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);

  const stored = await ctx.store.loadThread(threadId);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === request.requestId &&
        e.approved === false,
    ),
  );
});

test('expiring a late background run_script card via timeout skips the command, persists resolution, and returns status to idle', async t => {
  const prev = process.env.WERK_UNANSWERED_AFTER_MS;
  process.env.WERK_UNANSWERED_AFTER_MS = '250';
  t.after(() => {
    if (prev === undefined) delete process.env.WERK_UNANSWERED_AFTER_MS;
    else process.env.WERK_UNANSWERED_AFTER_MS = prev;
  });

  const target = 'late-expire-timer.txt';
  const {ctx, folder, threadId, events, request, logFile} =
    await startLateBgApproval(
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

  await waitForScriptDone(logFile);

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
  await ctx.threads.flush(threadId);

  const stored = await ctx.store.loadThread(threadId);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === request.requestId &&
        e.approved === false &&
        e.expired === true,
    ),
  );
});

test('expiring a late background run_script card via durable inbox item (stops: true) skips the command and returns status to idle', async t => {
  const target = 'late-expire-inbox.txt';
  const {ctx, folder, threadId, events, request, logFile} =
    await startLateBgApproval(
      t,
      `try { await sh("echo should-not-run > ${target}"); } catch {} return "done";`,
    );

  await ctx.threads.flush(threadId);
  const put = await ctx.threads.runs.put(threadId, {
    messageId: `expired-${request.requestId}`,
    body: {expired: {requestId: request.requestId, afterMs: 1000}},
    stops: true,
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

  await waitForScriptDone(logFile);

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(ctx.threads.running(threadId), false);
  assert.equal(existsSync(join(folder, target)), false);
  await ctx.threads.flush(threadId);
  assert.deepEqual(await ctx.store.runs.inbox(threadId), []);

  const stored = await ctx.store.loadThread(threadId);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === request.requestId &&
        e.approved === false &&
        e.expired === true,
    ),
  );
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

  await waitForFileContent(join(folder, target1), 'one', 'first file');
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

  await waitForFileContent(join(folder, target2), 'two', 'second file');
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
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

  let resolveApprovalSeen!: () => void;
  const approvalSeen = new Promise<void>(resolve => {
    resolveApprovalSeen = resolve;
  });

  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const event = payload as CoreEvent;

      if (event.sessionId === thread.id) {
        events.push(event);
        if (event.type === 'approval.request') resolveApprovalSeen();
      }
    }
  });

  t.after(unsub);

  // Gate the model's post-tool reply until the background script has emitted
  // approval.request, guaranteeing approval.request precedes turn.finished.
  let streamCalls = 0;
  const origDoStream = s.model.doStream.bind(s.model);

  s.model.doStream = async args => {
    streamCalls++;
    if (streamCalls === 2) await approvalSeen;

    return origDoStream(args);
  };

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

  await waitFor(() => !s.ctx.threads.running(thread.id), 'session not running');
  assert.equal(s.ctx.threads.status(thread.id), 'waiting');

  const approvalIdx = events.findIndex(e => e.type === 'approval.request');
  const turnFinishedIdx = events.findIndex(
    e => e.type === 'turn.finished' && e.status === 'completed',
  );

  assert.ok(
    approvalIdx >= 0 && turnFinishedIdx > approvalIdx,
    'approval.request must precede turn.finished in the across-turn test',
  );

  const request = events[approvalIdx];
  assert.equal(request?.type, 'approval.request');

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

  await waitForFileContent(join(s.folder, target), 'across-ok', 'across file');

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'idle',
    'status idle',
  );
});

test('a follow-up turn completing while an older background approval is open keeps the background card waiting and answerable', async t => {
  const target = 'late-after-followup.txt';
  const {ctx, client, folder, threadId, events, request} =
    await startLateBgApproval(
      t,
      `await sh("echo overlap-ok > ${target}"); return "done";`,
    );

  // Send a follow-up turn while the background script card is still pending.
  await ctx.startTurn(threadId, {text: 'follow-up turn', attachments: []});

  await waitFor(
    () =>
      events.filter(e => e.type === 'turn.finished' && e.status === 'completed')
        .length === 2,
    'follow-up turn finished',
  );

  await waitFor(() => !ctx.threads.running(threadId), 'follow-up not running');
  assert.equal(ctx.threads.status(threadId), 'waiting');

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
    'approval.resolved after follow-up turn',
  );

  await waitForFileContent(join(folder, target), 'overlap-ok', 'overlap file');
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
});

test('an answer queued after an unread user message does not overtake that message in begin()', async t => {
  const target = 'late-fifo.txt';
  const {ctx, folder, threadId, events, request} = await startLateBgApproval(
    t,
    `await sh("echo fifo-ok > ${target}"); return "done";`,
  );

  await ctx.threads.flush(threadId);
  // Put a user message FIRST and the approval answer SECOND in the durable inbox.
  await ctx.threads.runs.put(threadId, {
    messageId: 'msg-first',
    body: {message: {text: 'queued before answer', attachments: []}},
  });

  await ctx.threads.runs.put(threadId, {
    messageId: 'ans-second',
    body: {
      control: {
        type: 'approval.respond',
        requestId: request.requestId,
        decision: 'approve',
      },
    },
    stops: true,
  });

  await ctx.threads.receive(threadId);

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === true,
      ),
    'approval.resolved after queued message started',
  );

  const followUpStartIdx = events.findIndex(
    e => e.type === 'turn.started' && e.text === 'queued before answer',
  );

  const resolvedIdx = events.findIndex(
    e => e.type === 'approval.resolved' && e.requestId === request.requestId,
  );

  assert.ok(
    followUpStartIdx >= 0 && resolvedIdx > followUpStartIdx,
    'queued user message must start before an answer placed behind it in the inbox',
  );

  await waitForFileContent(join(folder, target), 'fifo-ok', 'fifo file');
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
});

test('an approval sent from another worker at the same place reaches the owning host automatically and commits before execution', async t => {
  const shared = memoryStorage();
  const dirA = mkdtempSync(join(tmpdir(), 'boxy-shared-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'boxy-shared-b-'));
  const folder = join(dirA, 'project');
  mkdirSync(folder);

  // Intercept runs.append so we can hold the approval.resolved commit and prove
  // the approved command does NOT execute until the durable append commits.
  let holdResolvedAppend = false;
  let appendHeld = false;
  let releaseResolvedAppend: (() => void) | undefined;

  const baseRuns = shared.threadLog.runs;
  const origAppend = baseRuns.append.bind(baseRuns);

  baseRuns.append = async (id, owner, seq, step) => {
    const hasResolved = step.entries.some(e =>
      e.events?.some(ev => ev.type === 'approval.resolved'),
    );

    if (holdResolvedAppend && hasResolved) {
      holdResolvedAppend = false;
      appendHeld = true;
      await new Promise<void>(resolve => {
        releaseResolvedAppend = resolve;
      });
    }

    return origAppend(id, owner, seq, step);
  };

  const hostA = await createHost({
    env: {
      ...testEnv(join(dirA, 'data')),
      mcp: 'disabled',
      globalSkills: false,
      runTiming: {renewMs: 30, patienceMs: 300},
    },
    storage: shared,
    loadCatalog: false,
  });

  // Share hostA's host-id file with hostB so both workers have the exact same run place
  // and are both eligible to claim runs at that place.
  const dataB = join(dirB, 'data');
  mkdirSync(dataB, {recursive: true});
  writeFileSync(join(dataB, 'host-id'), hostA.context.store.hostId);

  const hostB = await createHost({
    env: {
      ...testEnv(dataB),
      mcp: 'disabled',
      globalSkills: false,
      runTiming: {renewMs: 30, patienceMs: 300},
    },
    storage: shared,
    loadCatalog: false,
  });

  assert.equal(hostA.context.place, hostB.context.place);

  t.after(async () => {
    releaseResolvedAppend?.();
    await Promise.all([hostA.dispose(1000), hostB.dispose(1000)]);
    rmSync(dirA, {recursive: true, force: true});
    rmSync(dirB, {recursive: true, force: true});
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  let callOnce: {toolName: string; input: object} | undefined = {
    toolName: 'run_script',
    input: {
      title: 'Shared-store late script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'await sh("echo shared-ok > shared.txt"); return "done";',
    },
  };

  const fakeModel = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const call = callOnce;
      callOnce = undefined;

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });

            const reason = call ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: reason, raw: reason},
            });

            c.close();
          },
        }),
      };
    },
  };

  const runtimeA = hostA.context.runtime.bind(hostA.context);
  hostA.context.runtime = ((...args: Parameters<typeof runtimeA>) => ({
    ...runtimeA(...args),
    model: fakeModel,
    memoryModel: undefined,
  })) as unknown as typeof hostA.context.runtime;

  const catalog = snapshotCatalog();
  const credentialId = hostA.context.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(catalog),
  );

  const [modelId] = hostA.context.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Local model',
        modelId: 'local',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(modelId);

  applySettings(hostA.context, {type: 'settings.setPolicy', policy: 'ask'});

  const project = hostA.context.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = hostA.context.store.createThread(
    project.id,
    'Shared',
    modelId,
  );

  await hostB.context.store.refreshAsync();

  const eventsA: CoreEvent[] = [];

  const unsubA = hostA.events.subscribe((name, payload) => {
    if (name === 'event') {
      const event = payload as CoreEvent;
      if (event.sessionId === thread.id) eventsA.push(event);
    }
  });

  t.after(unsubA);

  await hostA.handlers.messageThread(thread.id, {
    text: 'Run shared bg script',
    attachments: [],
  });

  await waitFor(
    () =>
      eventsA.some(e => e.type === 'turn.finished' && e.status === 'completed'),
    'hostA turn finished',
  );

  await waitFor(
    () => !hostA.context.threads.running(thread.id),
    'hostA not running',
  );

  await hostA.context.threads.flush(thread.id);
  writeFileSync(join(folder, '.go'), '1');

  await waitFor(
    () => eventsA.some(e => e.type === 'approval.request'),
    'hostA late approval.request',
  );

  // Do NOT flush hostA before hostB sends: deferred broadcast guarantees the lease is already held.
  const req = eventsA.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  // Hold the approval.resolved append before Host B sends the answer.
  holdResolvedAppend = true;

  try {
    // Host B (another eligible worker at the same place) opens the transcript (must NOT close Host A's live card),
    // tries pickUp (must NOT steal), and sends the approval answer. No manual savedElsewhere wakeup.
    await hostB.context.store.refreshAsync();
    const readByB = await hostB.context.threads.events(thread.id);
    assert.equal(
      readByB.some(
        e => e.type === 'approval.resolved' && e.requestId === req.requestId,
      ),
      false,
      'second worker reading the transcript while owner holds a live lease must not close the live card',
    );

    await hostB.context.pickUp();
    await hostB.handlers.sendToThread(thread.id, {
      type: 'approval.respond',
      requestId: req.requestId,
      decision: 'approve',
    });

    // Wait until Host A has received the answer and is blocked committing approval.resolved.
    await waitFor(() => appendHeld, 'approval.resolved append blocked');
    // While the durable append is uncommitted, the approved command must NOT have executed yet.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(existsSync(join(folder, 'shared.txt')), false);
  } finally {
    // Unconditionally release the append barrier even if an assertion fails.
    releaseResolvedAppend?.();
  }

  await waitFor(
    () =>
      eventsA.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === req.requestId &&
          e.approved === true,
      ),
    'hostA approval.resolved from hostB',
  );

  await waitForFileContent(
    join(folder, 'shared.txt'),
    'shared-ok',
    'shared-store approved file',
  );

  await waitFor(
    () => hostA.context.threads.status(thread.id) === 'idle',
    'hostA status idle',
  );

  await hostA.context.threads.flush(thread.id);
  const stored = await hostA.context.store.loadThread(thread.id);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === req.requestId &&
        e.approved === true,
    ),
  );
});

test('settings invalidation BEFORE a background script requests approval still routes the answer and restores idle', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Invalidate before ask',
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

  const target = 'late-invalidate-before.txt';
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Delayed background script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        `await sh("echo before-inv-ok > ${target}"); return "done";`,
    },
  };

  await s.client.invoke('messageThread', thread.id, {
    text: 'Run script then invalidate',
    attachments: [],
  });

  await waitFor(
    () =>
      events.some(e => e.type === 'turn.finished' && e.status === 'completed'),
    'main turn finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'session not running');
  await s.ctx.threads.flush(thread.id);

  // Invalidate and retire the thread's session BEFORE the background script emits approval.request.
  s.ctx.threads.invalidate(thread.id);
  assert.equal(s.ctx.threads.liveSession(thread.id), null);

  writeFileSync(join(s.folder, '.go'), '1');

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'approval.request after retirement',
  );

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'waiting',
    'status waiting',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === req.requestId &&
          e.approved === true,
      ),
    'approval.resolved after pre-request invalidation',
  );

  await waitForFileContent(
    join(s.folder, target),
    'before-inv-ok',
    'pre-invalidation approved file',
  );

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'idle',
    'status idle',
  );
});

test('restart after a late background approval closes the lost card and returns the durable run to idle without running the command', async t => {
  const shared = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), 'boxy-restart-late-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);

  const host1 = await createHost({
    env: {...testEnv(join(dir, 'data')), mcp: 'disabled', globalSkills: false},
    storage: shared,
    loadCatalog: false,
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  let callOnce: {toolName: string; input: object} | undefined = {
    toolName: 'run_script',
    input: {
      title: 'Crash-test background script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'await sh("echo never-run > crash.txt"); return "done";',
    },
  };

  const fakeModel = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const call = callOnce;
      callOnce = undefined;

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });

            const reason = call ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: reason, raw: reason},
            });

            c.close();
          },
        }),
      };
    },
  };

  const rt1 = host1.context.runtime.bind(host1.context);
  host1.context.runtime = ((...args: Parameters<typeof rt1>) => ({
    ...rt1(...args),
    model: fakeModel,
    memoryModel: undefined,
  })) as unknown as typeof host1.context.runtime;

  const catalog = snapshotCatalog();
  const credentialId = host1.context.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(catalog),
  );

  const [modelId] = host1.context.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Local model',
        modelId: 'local',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(modelId);
  applySettings(host1.context, {type: 'settings.setPolicy', policy: 'ask'});

  const project = host1.context.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = host1.context.store.createThread(project.id, 'Crash', modelId);
  const events1: CoreEvent[] = [];

  host1.events.subscribe((name, payload) => {
    if (name === 'event') {
      const event = payload as CoreEvent;
      if (event.sessionId === thread.id) events1.push(event);
    }
  });

  await host1.handlers.messageThread(thread.id, {
    text: 'Run script before restart',
    attachments: [],
  });

  await waitFor(
    () =>
      events1.some(e => e.type === 'turn.finished' && e.status === 'completed'),
    'host1 turn finished',
  );

  await waitFor(
    () => !host1.context.threads.running(thread.id),
    'host1 not running',
  );

  await host1.context.threads.flush(thread.id);
  writeFileSync(join(folder, '.go'), '1');

  await waitFor(
    () => events1.some(e => e.type === 'approval.request'),
    'host1 late approval.request',
  );

  await host1.context.threads.flush(thread.id);
  const req = events1.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  // Shut down host1 (simulating restart while the background card is unresolved).
  await host1.dispose(1000);

  const host2 = await createHost({
    env: {...testEnv(join(dir, 'data')), mcp: 'disabled', globalSkills: false},
    storage: shared,
    loadCatalog: false,
  });

  t.after(async () => {
    await host2.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  await host2.context.pickUp();
  await host2.context.threads.flush(thread.id);

  assert.equal(host2.context.threads.status(thread.id), 'idle');
  assert.equal(existsSync(join(folder, 'crash.txt')), false);

  const runAfter = await host2.context.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');

  const stored = await host2.context.store.loadThread(thread.id);
  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === req.requestId &&
        e.approved === false,
    ),
    'restart reconciliation must close unresolved post-turn approval cards',
  );
});

test('settings invalidation while a late background approval is open rebuilds the next turn on a fresh session, keeps one ordered seq stream, and still resolves the old card', async t => {
  const target = 'late-after-invalidate.txt';
  const {ctx, client, folder, threadId, events, request} =
    await startLateBgApproval(
      t,
      `await sh("echo invalidated-ok > ${target}"); return "done";`,
    );

  const oldSession = ctx.threads.liveSession(threadId);
  assert.ok(oldSession);

  // Trigger session invalidation while the late background approval card is waiting.
  // The idle session retires immediately so the next turn gets fresh settings, while the old card stays reachable.
  ctx.threads.invalidate(threadId);
  assert.equal(ctx.threads.status(threadId), 'waiting');
  assert.equal(ctx.threads.liveSession(threadId), null);

  // Start and finish a follow-up turn on a brand-new session while the old background card is still open.
  await ctx.startTurn(threadId, {text: 'fresh session turn', attachments: []});

  await waitFor(
    () =>
      events.filter(e => e.type === 'turn.finished' && e.status === 'completed')
        .length === 2,
    'fresh session follow-up finished',
  );

  const freshSession = ctx.threads.liveSession(threadId);
  assert.ok(freshSession && freshSession !== oldSession);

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
    'approval.resolved after invalidate and fresh-session turn',
  );

  await waitForFileContent(
    join(folder, target),
    'invalidated-ok',
    'invalidated file',
  );

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');

  // Now append a host-authored event (appendMcpUpdate) on the replacement session after the old session's
  // approval.resolved consumed a thread seq: nextSeq() must not collide with the old session's resolution seq.
  const added = await ctx.threads.appendMcpUpdate(
    threadId,
    'mcp-refresh-1',
    'MCP refreshed',
    () => true,
  );

  assert.equal(added, true);
  await ctx.threads.flush(threadId);

  // Verify one strictly monotonic seq stream and that reload retains BOTH the host event and approval.resolved.
  const stored = await ctx.store.loadThread(threadId);
  const seqs = stored.events.map(e => e.seq);

  for (let i = 1; i < seqs.length; i++) {
    const prev = seqs[i - 1];
    const cur = seqs[i];
    assert.ok(
      prev !== undefined && cur !== undefined && cur > prev,
      `expected strictly increasing seqs, got ${prev} then ${cur}`,
    );
  }

  assert.ok(
    stored.events.some(e => e.type === 'mcp.update'),
    'reloaded transcript must retain interleaved host-authored mcp.update event',
  );

  assert.ok(
    stored.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === request.requestId &&
        e.approved === true,
    ),
    'reloaded transcript must retain interleaved approval.resolved from old session',
  );
});

test('narrowing thread network access via setThreadAccess closes an open background approval without running the command', async t => {
  const target = 'late-downgraded.txt';
  const {ctx, folder, threadId, events, request, logFile} =
    await startLateBgApproval(
      t,
      `try { await sh("echo should-not-run > ${target}"); } catch {} return "done";`,
    );

  applySettings(ctx, {
    type: 'settings.setThreadAccess',
    threadId,
    network: 'off',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === request.requestId &&
          e.approved === false,
      ),
    'approval.resolved (rejected on network downgrade)',
  );

  await waitForScriptDone(logFile);
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
  assert.equal(existsSync(join(folder, target)), false);
});

test('narrowing thread network access aborts the old script so it cannot take an already-permitted action after rejection or execute an already-approved command held at commit', async t => {
  // Case A: script catches rejection and attempts an already-permitted fs.write (policy: 'edit' permits workspace writes
  // while still asking for sh()) without triggering another approval card.
  {
    const blockedCmd = 'downgrade-cmd.txt';
    const afterRevoke = 'downgrade-after-revoke.txt';
    const {ctx, folder, threadId, events, request, logFile} =
      await startLateBgApproval(
        t,
        `try { await sh("echo no > ${blockedCmd}"); } catch {} await fs.write("${afterRevoke}", "leaked"); return "done";`,
      );

    // Permit workspace file writes ('auto' allows workspace edits while still asking for sh()) so after rejection the
    // script could write without another approval card if not aborted.
    applySettings(ctx, {type: 'settings.setPolicy', policy: 'auto'});
    applySettings(ctx, {
      type: 'settings.setThreadAccess',
      threadId,
      network: 'off',
    });

    await waitFor(
      () =>
        events.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === request.requestId &&
            e.approved === false,
        ),
      'downgrade approval.resolved',
    );

    await waitForScriptDone(logFile);
    assert.equal(existsSync(join(folder, blockedCmd)), false);
    assert.equal(
      existsSync(join(folder, afterRevoke)),
      false,
      'revoked background script must not execute subsequent fs.write after rejection',
    );
  }

  // Case B: downgrade arrives while an already-approved command's durable append is held before execution.
  {
    const target = 'downgrade-during-commit.txt';
    const {ctx, client, folder, threadId, request, logFile} =
      await startLateBgApproval(
        t,
        `await sh("echo leaked > ${target}"); return "done";`,
      );

    let releaseAppend: (() => void) | undefined;
    let appendHeld = false;
    const origAppend = ctx.store.runs.append.bind(ctx.store.runs);

    ctx.store.runs.append = async (id, owner, nextSeq, step) => {
      if (
        id === threadId &&
        step.entries.some(e =>
          e.events?.some(
            ev =>
              ev.type === 'approval.resolved' &&
              ev.requestId === request.requestId &&
              ev.approved === true,
          ),
        )
      ) {
        appendHeld = true;
        await new Promise<void>(resolve => {
          releaseAppend = resolve;
        });
      }

      return origAppend(id, owner, nextSeq, step);
    };

    let sendPromise: Promise<unknown> | undefined;

    try {
      sendPromise = client.invoke('sendToThread', threadId, {
        type: 'approval.respond',
        requestId: request.requestId,
        decision: 'approve',
      });

      await waitFor(() => appendHeld, 'approval.resolved append held');

      // Narrow network access while the approved command is waiting on its durable append.
      applySettings(ctx, {
        type: 'settings.setThreadAccess',
        threadId,
        network: 'off',
      });
    } finally {
      releaseAppend?.();
    }

    await sendPromise;

    await waitForScriptDone(logFile);
    assert.equal(
      existsSync(join(folder, target)),
      false,
      'command approved before network downgrade must not execute if downgraded while commit is held',
    );
  }
});

test('active background script holds the thread lease and pins the thread from script start until completion without releasing at turn end', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Lease for live script',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', event => {
    if (event.sessionId === thread.id) events.push(event);
  });

  t.after(unsub);

  let releaseCallsBeforeScriptEnd = 0;
  let scriptDone = false;
  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread.id && step.release === 'finish' && !scriptDone) {
      releaseCallsBeforeScriptEnd++;
    }

    return origAppend(id, owner, nextSeq, step);
  };

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'lease-for-live-script-bg',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'try { await sh("echo pinned > pinned.txt"); } catch {}\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn finished while bg script runs',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  await s.ctx.threads.flush(thread.id);

  // Lease MUST still be held even before any approval.request exists.
  assert.equal(
    releaseCallsBeforeScriptEnd,
    0,
    'turn.finished must not release the run lease while a background script is active',
  );

  assert.notEqual(
    s.ctx.threads.runs.owner(thread.id),
    undefined,
    'originating host must keep owning the thread lease while the background script runs',
  );

  // Trigger eviction pressure: the thread must stay pinned in memory while the background script runs.
  for (let i = 0; i < 40; i++) {
    const other = s.ctx.store.createThread(
      s.project.id,
      `Other ${i}`,
      s.modelId,
    );

    s.ctx.threads.seedEmpty(other.id);
  }

  writeFileSync(join(s.folder, '.go'), '1');

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'late approval.request after eviction pressure',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);
  scriptDone = true;

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released once background script completes',
  );

  const runAfter = await s.ctx.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');
  assert.equal(s.ctx.threads.status(thread.id), 'idle');
});

test('foreground approvalTimeout on a parked unattended turn does not expire an older interactive background script card', async t => {
  const bgTarget = 'bg-survives-fg-expiry.txt';
  const {
    ctx,
    client,
    folder,
    threadId,
    events,
    request: bgReq,
    model,
  } = await startLateBgApproval(
    t,
    `await sh("echo bg-still-alive > ${bgTarget}"); return "done";`,
  );

  // Give this thread a direct foreground tool and configure a short approvalTimeout for foreground turns.
  const {tools} = await import('@n8n-werk/core');
  const {deps} = ctx.threads as unknown as {
    deps: {
      extraTools: (
        ...args: unknown[]
      ) => Promise<{tools: Record<string, unknown>}>;
      approvalTimeout?: (
        threadId: string,
      ) => ((intent: unknown) => number | undefined) | undefined;
    };
  };

  const origExtra = deps.extraTools;

  deps.extraTools = async (...args: unknown[]) => {
    const provider = await origExtra(...args);

    return {
      ...provider,
      tools: {...provider.tools, run_command: tools.run_command},
    };
  };

  deps.approvalTimeout = () => () => 60;
  ctx.threads.invalidate(threadId);

  model.call = {
    toolName: 'run_command',
    input: {command: 'echo fg-expires > fg-expires.txt'},
  };

  await ctx.startTurn(threadId, {text: 'routine turn', attachments: []});

  await waitFor(
    () =>
      events.some(
        e => e.type === 'approval.request' && e.requestId !== bgReq.requestId,
      ),
    'foreground approval.request',
  );

  const fgReq = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && e.requestId !== bgReq.requestId,
  );

  assert.ok(fgReq);

  // Wait for the foreground question to expire and its turn to finish.
  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === fgReq.requestId &&
          e.expired === true,
      ),
    'foreground question expired',
  );

  await waitFor(
    () =>
      events.filter(e => e.type === 'turn.finished' && e.status === 'completed')
        .length === 2,
    'foreground turn finished after expiry',
  );

  // Older interactive background script card must NOT have been expired!
  assert.equal(
    events.some(
      e => e.type === 'approval.resolved' && e.requestId === bgReq.requestId,
    ),
    false,
    'older background script card must not expire under the newer foreground turn timeout',
  );

  assert.equal(ctx.threads.status(threadId), 'waiting');

  // Approving the older background card still runs its command and returns to idle.
  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: bgReq.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(folder, bgTarget),
    'bg-still-alive',
    'background file after fg expiry',
  );

  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
});

test('restart recovery with an overlapping open foreground turn closes only the lost background script card and preserves the foreground question', async t => {
  const shared = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), 'boxy-restart-overlap-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);

  const bgTarget = 'restart-overlap-bg.txt';
  const fgTarget = 'restart-overlap-fg.txt';

  const host1 = await createHost({
    env: {...testEnv(join(dir, 'data')), mcp: 'disabled', globalSkills: false},
    storage: shared,
    loadCatalog: false,
  });

  t.after(() => host1.dispose());

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  let callOnce: {toolName: string; input: object} | undefined = {
    toolName: 'run_script',
    input: {
      title: 'Overlap restart bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        `await sh("echo never > ${bgTarget}"); return "done";`,
    },
  };

  const fakeModel = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const call = callOnce;
      callOnce = undefined;

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });
            c.enqueue({
              type: 'finish',
              finishReason: {
                unified: call ? 'tool-calls' : 'stop',
                raw: undefined,
              },
              usage,
            });

            c.close();
          },
        }),
      };
    },
  };

  const rt1 = host1.context.runtime.bind(host1.context);
  host1.context.runtime = ((...args: Parameters<typeof rt1>) => ({
    ...rt1(...args),
    model: fakeModel,
    memoryModel: undefined,
  })) as unknown as typeof host1.context.runtime;

  const catalog = snapshotCatalog();
  const credentialId = host1.context.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(catalog),
  );

  const [modelId] = host1.context.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Fake',
        modelId: 'fake',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(modelId);

  applySettings(host1.context, {type: 'settings.setPolicy', policy: 'ask'});

  const project = host1.context.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = host1.context.store.createThread(
    project.id,
    'Overlap restart',
    modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = host1.events.subscribe((name, payload) => {
    if (name === 'event') {
      const e = payload as CoreEvent;
      if (e.sessionId === thread.id) events.push(e);
    }
  });

  t.after(unsub);

  await host1.handlers.messageThread(thread.id, {
    text: 'start bg',
    attachments: [],
  });

  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'bg turn finished',
  );

  await host1.context.threads.flush(thread.id);
  writeFileSync(join(folder, '.go'), '1');

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'bg approval.request',
  );

  const bgReq = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(bgReq);

  // Add direct run_command so a newer foreground turn parks on its own foreground question.
  const {tools} = await import('@n8n-werk/core');
  const {deps} = host1.context.threads as unknown as {
    deps: {
      extraTools: (
        ...args: unknown[]
      ) => Promise<{tools: Record<string, unknown>}>;
    };
  };

  const origExtra = deps.extraTools;

  deps.extraTools = async (...args: unknown[]) => {
    const provider = await origExtra(...args);

    return {
      ...provider,
      tools: {...provider.tools, run_command: tools.run_command},
    };
  };

  host1.context.threads.invalidate(thread.id);
  callOnce = {
    toolName: 'run_command',
    input: {command: `echo fg-ok > ${fgTarget}`},
  };

  await host1.context.startTurn(thread.id, {
    text: 'open fg turn',
    attachments: [],
  });

  await waitFor(
    () =>
      events.some(
        e => e.type === 'approval.request' && e.requestId !== bgReq.requestId,
      ),
    'foreground approval.request',
  );

  await waitFor(
    () => !host1.context.threads.running(thread.id),
    'foreground turn parked',
  );

  const fgReq = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && e.requestId !== bgReq.requestId,
  );

  assert.ok(fgReq);
  await host1.context.threads.flush(thread.id);

  // Simulate an aged crash/restart (lease past pickup window, no fresh inbox work):
  // open a fresh host against the same storage and run noteOpen.
  await host1.dispose();
  const host2 = await createHost({
    env: {...testEnv(join(dir, 'data')), mcp: 'disabled', globalSkills: false},
    storage: shared,
    loadCatalog: false,
  });

  t.after(() => host2.dispose());

  // Simulate an aged crash/restart (lease past pickup window, no fresh inbox work):
  // backdate the run's lastAt/until in storage and run noteOpen on a fresh host.
  const runBefore = await host2.context.store.runs.run(thread.id);
  assert.ok(runBefore);
  const agedRun = {
    ...runBefore,
    state: 'running' as const,
    until: 0,
    lastAt: Date.now() - 24 * 60 * 60 * 1000,
  };

  const origRun = host2.context.store.runs.run.bind(host2.context.store.runs);

  host2.context.store.runs.run = async id => {
    const r = await origRun(id);
    if (id === thread.id && r && r.state === 'running' && !r.owner)
      return agedRun;

    return r;
  };

  // Inspect the FIRST recovery load view BEFORE noteOpen() invalidates it:
  // `get()` must put the background script's rejection strictly before the synthetic interrupted `turn.finished`.
  const firstLoad = await host2.context.threads.events(thread.id);
  const bgResolvedIdx = firstLoad.findIndex(
    e =>
      e.type === 'approval.resolved' &&
      e.requestId === bgReq.requestId &&
      e.approved === false,
  );

  const interruptedIdx = firstLoad.findIndex(
    e => e.type === 'turn.finished' && e.status === 'interrupted',
  );

  assert.ok(
    bgResolvedIdx !== -1 &&
      interruptedIdx !== -1 &&
      bgResolvedIdx < interruptedIdx,
    `expected bg approval.resolved before synthetic interrupted turn.finished on first load, got ${bgResolvedIdx} and ${interruptedIdx}`,
  );

  assert.ok(
    firstLoad[bgResolvedIdx]!.seq < firstLoad[interruptedIdx]!.seq,
    `expected bg approval.resolved seq (${firstLoad[bgResolvedIdx]!.seq}) < synthetic interrupted seq (${firstLoad[interruptedIdx]!.seq})`,
  );

  for (let i = 1; i < firstLoad.length; i++) {
    assert.ok(
      firstLoad[i]!.seq > firstLoad[i - 1]!.seq,
      `expected strictly increasing live seqs on first aged recovery load, got ${firstLoad[i - 1]!.seq} then ${firstLoad[i]!.seq}`,
    );
  }

  await host2.context.threads.flush(thread.id);
  await host2.context.threads.noteOpen([{id: thread.id, run: agedRun}]);

  const reloaded = await host2.context.store.loadThread(thread.id);
  assert.ok(
    reloaded.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === bgReq.requestId &&
        e.approved === false,
    ),
    'aged restart recovery must close the dead background script card even while a newer foreground turn is open',
  );

  assert.equal(
    reloaded.events.some(
      e => e.type === 'approval.resolved' && e.requestId === fgReq.requestId,
    ),
    false,
    'aged restart recovery must preserve the newer foreground turn question',
  );

  assert.equal(existsSync(join(folder, bgTarget)), false);
});

test('a background run_script with a long provider callId still stamps background: true on approval.request while a newer turn runs', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Long callId',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Use a provider callId longer than 64 chars so normalizeEventCallIds hashes/shortens it.
  const longCallId = `call_${'x'.repeat(100)}`;
  const origStream = s.model.doStream.bind(s.model);
  let useLongId = true;
  let secondTurnEntered = false;
  let releaseSecondTurn!: () => void;
  const secondTurnGate = new Promise<void>(resolve => {
    releaseSecondTurn = resolve;
  });

  t.after(() => releaseSecondTurn());

  s.model.doStream = async (...args) => {
    if (useLongId) {
      useLongId = false;

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            c.enqueue({
              type: 'tool-call',
              toolCallId: longCallId,
              toolName: 'run_script',
              input: JSON.stringify({
                title: 'Long id bg script',
                background: true,
                code:
                  'let ready = false;\n' +
                  'for (let i = 0; i < 200; i++) {\n' +
                  '  try { await fs.read(".go"); ready = true; break; }\n' +
                  '  catch (e) {\n' +
                  '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
                  '    await new Promise(r => setTimeout(r, 15));\n' +
                  '  }\n' +
                  '}\n' +
                  'if (!ready) throw new Error("marker .go never appeared");\n' +
                  'try { await sh("echo long-id > long-id.txt"); } catch {}\n' +
                  'return "done";',
              }),
            });

            c.enqueue({
              type: 'finish',
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 5, text: 5, reasoning: 0},
              },
              finishReason: {unified: 'tool-calls', raw: 'tool-calls'},
            });

            c.close();
          },
        }),
      };
    }

    if (!secondTurnEntered && events.some(e => e.type === 'turn.finished')) {
      secondTurnEntered = true;
      await secondTurnGate;
    }

    return origStream(...args);
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn 1 finished',
  );

  // Start turn 2 so t.session.running is true when the old background script emits approval.request.
  const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});

  try {
    await waitFor(() => secondTurnEntered, 'turn 2 running');
    writeFileSync(join(s.folder, '.go'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'bg approval.request while turn 2 runs',
    );
  } finally {
    releaseSecondTurn();
  }

  await turn2;
  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);
  assert.equal(
    req.background,
    true,
    'approval.request from a background run_script with a long provider callId must still carry background: true',
  );

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => s.ctx.threads.status(thread.id) === 'idle',
    'status idle',
  );
});

test('a second eligible worker cannot steal the thread at turn end while the original host background script is still active', async t => {
  const shared = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), 'boxy-release-steal-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);
  const sharedDataDir = join(dir, 'data');

  const hostA = await createHost({
    env: {
      ...testEnv(sharedDataDir),
      mcp: 'disabled',
      globalSkills: false,
      runTiming: {renewMs: 30, patienceMs: 300},
    },
    storage: shared,
    loadCatalog: false,
  });

  t.after(async () => {
    await hostA.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  let callOnceA: {toolName: string; input: object} | undefined = {
    toolName: 'run_script',
    input: {
      title: 'Contested release bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'await sh("echo owner-kept > owner-kept.txt");\n' +
        'return "done";',
    },
  };

  const makeModel = (
    takeCall: () => {toolName: string; input: object} | undefined,
  ) => ({
    specificationVersion: 'v4' as const,
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const call = takeCall();

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });
            const reason = call ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: reason, raw: reason},
            });

            c.close();
          },
        }),
      };
    },
  });

  const modelA = makeModel(() => {
    const c = callOnceA;
    callOnceA = undefined;

    return c;
  });

  const rtA = hostA.context.runtime.bind(hostA.context);
  hostA.context.runtime = ((...args: Parameters<typeof rtA>) => ({
    ...rtA(...args),
    model: modelA,
    memoryModel: undefined,
  })) as unknown as typeof hostA.context.runtime;

  const catalog = snapshotCatalog();
  const credentialId = hostA.context.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(catalog),
  );

  const [modelId] = hostA.context.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Fake',
        modelId: 'fake',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(modelId);
  applySettings(hostA.context, {type: 'settings.setPolicy', policy: 'ask'});

  const project = hostA.context.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = hostA.context.store.createThread(
    project.id,
    'Contested release',
    modelId,
  );

  const hostB = await createHost({
    env: {
      ...testEnv(sharedDataDir),
      mcp: 'disabled',
      globalSkills: false,
      runTiming: {renewMs: 30, patienceMs: 300},
    },
    storage: shared,
    loadCatalog: false,
  });

  t.after(() => hostB.dispose(1000));

  await hostB.context.store.refreshAsync();

  const eventsA: CoreEvent[] = [];
  const unsubA = hostA.events.subscribe((name, payload) => {
    if (name === 'event') {
      const e = payload as CoreEvent;
      if (e.sessionId === thread.id) eventsA.push(e);
    }
  });

  t.after(unsubA);

  await hostA.handlers.messageThread(thread.id, {
    text: 'start bg',
    attachments: [],
  });

  await waitFor(
    () => eventsA.some(e => e.type === 'turn.finished'),
    'hostA turn finished',
  );

  await waitFor(() => !hostA.context.threads.running(thread.id), 'not running');
  await hostA.context.threads.flush(thread.id);

  // Immediately after turn.finished (before any approval.request exists), stage a real unread inbox item on Host B
  // so Host B is genuinely eligible to take an idle run, then try to take ownership:
  // Host A still holds the lease for the live script, so Host B cannot steal it!
  const stealMsgId = randomUUID();
  await hostB.context.threads.runs.put(thread.id, {
    messageId: stealMsgId,
    body: {message: {text: 'competing message', attachments: []}},
  });

  assert.equal(
    await hostB.context.threads.runs.take(thread.id),
    false,
    'competing worker with an unread inbox item must not steal the thread lease while the original host background script is active',
  );

  // Owner-mediated withdrawal of the probe message so it cannot wake Host A and start an extra turn.
  const ownerA = hostA.context.threads.runs.owner(thread.id);
  assert.ok(ownerA);
  assert.equal(
    await hostA.context.store.runs.withdraw(thread.id, stealMsgId, ownerA),
    true,
    'owner-mediated withdrawal of the contender probe must succeed',
  );

  await hostB.context.pickUp();
  assert.equal(hostB.context.threads.runs.owner(thread.id), undefined);
  assert.notEqual(hostA.context.threads.runs.owner(thread.id), undefined);

  // Now the script requests approval; Host B sends the answer and Host A executes it under its held lease.
  writeFileSync(join(folder, '.go'), '1');
  await waitFor(
    () => eventsA.some(e => e.type === 'approval.request'),
    'hostA approval.request',
  );

  const req = eventsA.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  await hostB.handlers.sendToThread(thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(folder, 'owner-kept.txt'),
    'owner-kept',
    'approved file from original owner',
  );

  await waitFor(
    () => hostA.context.threads.runs.owner(thread.id) === undefined,
    'hostA releases lease once script completes',
  );

  assert.equal(hostA.context.threads.status(thread.id), 'idle');
});

test('narrowing thread network access stops detached shell jobs from a broader sandbox while keeping concurrent safe jobs running across differing-settings rebuilds', async t => {
  const s = await realHost(t);
  // Auto-approve shell commands so scripts immediately detach long-running shell jobs.
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'yolo'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Detached jobs revocation',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // 1. Start a concurrent SAFE detached job under `network: 'off'`.
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: thread.id,
    network: 'off',
  });

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Detach safe job',
      code: 'const r = await sh("sleep 30", {timeoutMs: 100}); return {job: r.job?.id ?? null};',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'detach safe', attachments: []});
  await waitFor(
    () =>
      events.some(e => e.type === 'job.updated' && e.state === 'running') &&
      events.some(e => e.type === 'turn.finished'),
    'safe detached job running',
  );

  const safeJobId = events.find(
    (e): e is Extract<CoreEvent, {type: 'job.updated'}> =>
      e.type === 'job.updated' && e.state === 'running',
  )?.jobId;

  assert.ok(safeJobId);

  // 2. Widen thread access to `git` (safe job keeps running) and start a concurrent UNSAFE job under `git`.
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: thread.id,
    network: 'git',
  });

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Detach unsafe job',
      code: 'const r = await sh("sleep 30", {timeoutMs: 100}); return {job: r.job?.id ?? null};',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'detach unsafe', attachments: []});
  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'job.updated' &&
          e.state === 'running' &&
          e.jobId !== safeJobId,
      ) && events.filter(e => e.type === 'turn.finished').length === 2,
    'unsafe detached job running',
  );

  const unsafeJobId = events.find(
    (e): e is Extract<CoreEvent, {type: 'job.updated'}> =>
      e.type === 'job.updated' &&
      e.state === 'running' &&
      e.jobId !== safeJobId,
  )?.jobId;

  assert.ok(unsafeJobId);

  // 3. Rebuild session with DIFFERENT settings (`network: 'full'`) and interact with the unsafe job via bg.wait.
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: thread.id,
    network: 'full',
  });

  const updatesBeforeWait = events.filter(
    e => e.type === 'job.updated' && e.jobId === unsafeJobId,
  ).length;

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Inspect detached job from full-network replacement session',
      code: `await bg.wait(${JSON.stringify(unsafeJobId)}, 100); return "waited";`,
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'wait on job', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 3,
    'turn 3 finished after bg.wait on rebuilt session',
  );

  assert.ok(
    events.filter(e => e.type === 'job.updated' && e.jobId === unsafeJobId)
      .length > updatesBeforeWait &&
      events.some(
        e =>
          e.type === 'job.updated' &&
          e.jobId === unsafeJobId &&
          e.waiting === true,
      ),
    'replacement session must emit a waiting job.updated for the unsafe detached job',
  );

  // 4. Downgrade to `network: 'off'`: the concurrent unsafe job must stop while the concurrent safe job stays running!
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: thread.id,
    network: 'off',
  });

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'job.updated' &&
          e.jobId === unsafeJobId &&
          e.state !== 'running',
      ),
    'unsafe detached job stopped on network downgrade',
  );

  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(
    events.some(
      e =>
        e.type === 'job.updated' &&
        e.jobId === safeJobId &&
        e.state !== 'running',
    ),
    false,
    'concurrent safe detached job launched under network off must remain running',
  );

  s.ctx.threads.stopJobs(thread.id);
});

test('stopping or archiving an idle thread whose background script is suspended on an unabortable promise still releases the lease', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Unabortable bg script',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Unabortable promise bg script',
      background: true,
      code: 'await new Promise(() => {}); return "never";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  assert.equal(s.ctx.threads.status(thread.id), 'idle');
  assert.notEqual(s.ctx.threads.runs.owner(thread.id), undefined);

  // Archive/discard cleanup calls stopJobs(threadId) even when foreground status is 'idle'.
  s.ctx.threads.stopJobs(thread.id);

  assert.equal(
    s.ctx.threads.liveSession(thread.id),
    null,
    'stopJobs must retire the cancelled session so reopening does not reuse an aborted bgSignal',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after stopJobs on unabortable background script',
  );

  await s.ctx.threads.flush(thread.id);
  const runAfter = await s.ctx.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');

  // Continuing the thread after archive/stopJobs without changing settings must build a fresh Session
  // whose background scripts are NOT aborted.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Fresh bg script after archive/reopen',
      background: true,
      code: 'await fs.write("after-archive.txt", "fresh-ok"); return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {
    text: 'continue after archive',
    attachments: [],
  });

  await waitForFileContent(
    join(s.folder, 'after-archive.txt'),
    'fresh-ok',
    'fresh background script output after archive/stopJobs',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after fresh script completes',
  );
});

test('finishing the last background script while a newer foreground turn is parked preserves the parked turn options on reload', async t => {
  const shared = memoryStorage();
  const dir = mkdtempSync(join(tmpdir(), 'boxy-parked-opts-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);

  const host1 = await createHost({
    env: {...testEnv(join(dir, 'data')), mcp: 'disabled', globalSkills: false},
    storage: shared,
    loadCatalog: false,
  });

  t.after(async () => {
    await host1.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  let nextCall: {toolName: string; input: object} | undefined = {
    toolName: 'run_script',
    input: {
      title: 'Background script finishing while fg parked',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".done"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'return "done";',
    },
  };

  const fakeModel = {
    specificationVersion: 'v4' as const,
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream() {
      const call = nextCall;
      nextCall = undefined;

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });
            const reason = call ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: reason, raw: reason},
            });

            c.close();
          },
        }),
      };
    },
  };

  const rt1 = host1.context.runtime.bind(host1.context);
  host1.context.runtime = ((...args: Parameters<typeof rt1>) => ({
    ...rt1(...args),
    model: fakeModel,
    memoryModel: undefined,
  })) as unknown as typeof host1.context.runtime;

  const catalog = snapshotCatalog();
  const credentialId = host1.context.settings.addCredential(
    {
      name: 'Local',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(catalog),
  );

  const [modelId] = host1.context.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Fake',
        modelId: 'fake',
        credentialId,
        contextWindow: 100_000,
        reasoning: [],
      },
    ],
    catalog,
  );

  assert.ok(modelId);
  applySettings(host1.context, {type: 'settings.setPolicy', policy: 'ask'});

  const project = host1.context.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = host1.context.store.createThread(
    project.id,
    'Parked options',
    modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = host1.events.subscribe((name, payload) => {
    if (name === 'event') {
      const e = payload as CoreEvent;
      if (e.sessionId === thread.id) events.push(e);
    }
  });

  t.after(unsub);

  await host1.handlers.messageThread(thread.id, {
    text: 'turn 1',
    attachments: [],
  });

  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn 1 finished',
  );

  // Add direct run_command so turn 2 parks on a foreground question with firstTurn options.
  const {tools} = await import('@n8n-werk/core');
  const {deps} = host1.context.threads as unknown as {
    deps: {
      extraTools: (
        ...args: unknown[]
      ) => Promise<{tools: Record<string, unknown>}>;
    };
  };

  const origExtra = deps.extraTools;

  deps.extraTools = async (...args: unknown[]) => {
    const provider = await origExtra(...args);

    return {
      ...provider,
      tools: {...provider.tools, run_command: tools.run_command},
    };
  };

  host1.context.threads.invalidate(thread.id);
  nextCall = {
    toolName: 'run_command',
    input: {command: 'echo fg-opts > fg-opts.txt'},
  };

  await host1.context.startTurn(thread.id, {
    text: 'turn 2 parked',
    attachments: [],
    firstTurn: {maxSteps: 7},
  });

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'foreground approval.request',
  );

  await waitFor(
    () => !host1.context.threads.running(thread.id),
    'foreground turn parked',
  );

  // Now let the background script finish while turn 2 is still parked.
  writeFileSync(join(folder, '.done'), '1');

  await waitFor(
    () => host1.context.threads.runs.owner(thread.id) === undefined,
    'lease released to wait once background script ends',
  );

  await host1.context.threads.flush(thread.id);
  const opened = await host1.context.store.openThread(thread.id);
  assert.ok(opened.open, 'parked foreground turn must remain open');
  assert.equal(
    opened.options?.maxSteps,
    7,
    'releasing lease when background script ends must preserve parked foreground turn options',
  );
});

test('rewinding an idle-looking thread while a background script holds the lease commits the cut durably across reload', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind under live lease',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Rewind-test bg script',
      background: true,
      code: 'await new Promise(() => {}); return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  assert.equal(s.ctx.threads.status(thread.id), 'idle');
  assert.notEqual(s.ctx.threads.runs.owner(thread.id), undefined);

  // Rewind to turn 0 without starting a follow-up turn.
  await s.ctx.threads.rewind(thread.id, 0);
  await s.ctx.threads.flush(thread.id);

  const reloaded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    reloaded.events.length,
    0,
    'rewind under a live background-script lease must commit durably to storage without a follow-up turn',
  );

  const runAfter = await s.ctx.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');
});

test('an idle MCP notice written under a held background-script lease is not overtaken by a concurrent late approval in push or catch-up order', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'MCP notice ordering',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'MCP race bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'try { await sh("echo mcp-order > mcp-order.txt"); } catch {}\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  await s.ctx.threads.flush(thread.id);

  let releaseMcp!: () => void;
  const mcpGate = new Promise<void>(resolve => {
    releaseMcp = resolve;
  });

  let mcpHeld = false;
  t.after(() => releaseMcp());

  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (
      id === thread.id &&
      !mcpHeld &&
      step.entries.some(e => e.events?.some(ev => ev.type === 'mcp.update'))
    ) {
      mcpHeld = true;
      await mcpGate;
    }

    return origAppend(id, owner, nextSeq, step);
  };

  const mcpPromise = s.ctx.threads.appendMcpUpdate(
    thread.id,
    'mcp-order-key',
    'MCP updated',
    () => true,
  );

  try {
    await waitFor(() => mcpHeld, 'mcp.update write held');

    // Trigger the late approval.request WHILE mcp.update is blocked committing, and wait on an observable
    // gate proving approval.request actually arrived inside ThreadRegistry while mcp.update is still held.
    writeFileSync(join(s.folder, '.go'), '1');
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'waiting',
      'late approval arrived inside ThreadRegistry while mcp.update write is held',
    );

    // approval.request must NOT overtake mcp.update in pushed events or in eventsSince catch-up!
    assert.equal(
      events.some(e => e.type === 'approval.request'),
      false,
      'approval.request must not be pushed ahead of an earlier uncommitted mcp.update',
    );

    const catchUpWhileHeld = await s.ctx.threads.eventsSince(thread.id, -1);
    assert.equal(
      catchUpWhileHeld.events.some(e => e.type === 'approval.request'),
      false,
      'approval.request must not appear in eventsSince catch-up ahead of an uncommitted mcp.update',
    );
  } finally {
    releaseMcp();
  }

  assert.equal(await mcpPromise, true);

  await waitFor(
    () =>
      events.some(e => e.type === 'mcp.update') &&
      events.some(e => e.type === 'approval.request'),
    'both mcp.update and approval.request pushed',
  );

  const mcpIdx = events.findIndex(e => e.type === 'mcp.update');
  const reqIdx = events.findIndex(e => e.type === 'approval.request');
  assert.ok(
    mcpIdx !== -1 && reqIdx !== -1 && mcpIdx < reqIdx,
    `expected mcp.update before approval.request in push order, got ${mcpIdx} and ${reqIdx}`,
  );

  assert.ok(
    events[mcpIdx]!.seq < events[reqIdx]!.seq,
    'expected strictly increasing seq from mcp.update to approval.request',
  );

  const live = await s.ctx.threads.events(thread.id);
  const liveMcpIdx = live.findIndex(e => e.type === 'mcp.update');
  const liveReqIdx = live.findIndex(e => e.type === 'approval.request');
  assert.ok(
    liveMcpIdx !== -1 && liveReqIdx !== -1 && liveMcpIdx < liveReqIdx,
    'catch-up events() must preserve mcp.update before approval.request',
  );

  const req = events[reqIdx];
  assert.equal(req?.type, 'approval.request');
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('answering a parked foreground question while a live background approval holds the lease resumes the foreground turn', async t => {
  const bgTarget = 'late-fg-overlap-bg.txt';
  const {
    ctx,
    client,
    folder,
    threadId,
    events,
    request: bgReq,
    model,
  } = await startLateBgApproval(
    t,
    `await sh("echo bg-ok > ${bgTarget}"); return "done";`,
  );

  // Give this thread a direct foreground tool (`run_command`) so a follow-up turn parks at a foreground question
  // while the background script's approval is still open.
  const {tools} = await import('@n8n-werk/core');
  const {deps} = ctx.threads as unknown as {
    deps: {
      extraTools: (
        ...args: unknown[]
      ) => Promise<{tools: Record<string, unknown>}>;
    };
  };

  const origExtra = deps.extraTools;

  deps.extraTools = async (...args: unknown[]) => {
    const provider = await origExtra(...args);

    return {
      ...provider,
      tools: {...provider.tools, run_command: tools.run_command},
    };
  };

  // Rebuild session so the follow-up turn has direct run_command (keeping bgReq in approvalSessions).
  ctx.threads.invalidate(threadId);

  const fgTarget = 'late-fg-overlap-fg.txt';
  model.call = {
    toolName: 'run_command',
    input: {command: `echo fg-ok > ${fgTarget}`},
  };

  await ctx.startTurn(threadId, {
    text: 'run foreground command',
    attachments: [],
  });

  await waitFor(
    () =>
      events.some(
        e => e.type === 'approval.request' && e.requestId !== bgReq.requestId,
      ),
    'foreground approval.request',
  );

  await waitFor(() => !ctx.threads.running(threadId), 'foreground turn parked');
  const fgReq = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && e.requestId !== bgReq.requestId,
  );

  assert.ok(fgReq);

  // Answer the FOREGROUND card FIRST while the background card is still open.
  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: fgReq.requestId,
    decision: 'approve',
  });

  await waitForFileContent(join(folder, fgTarget), 'fg-ok', 'foreground file');
  await waitFor(
    () =>
      events.filter(e => e.type === 'turn.finished' && e.status === 'completed')
        .length === 2,
    'foreground turn completed after resume',
  );

  // Background card must still be waiting and answerable!
  assert.equal(ctx.threads.status(threadId), 'waiting');

  await client.invoke('sendToThread', threadId, {
    type: 'approval.respond',
    requestId: bgReq.requestId,
    decision: 'approve',
  });

  await waitForFileContent(join(folder, bgTarget), 'bg-ok', 'background file');
  await waitFor(() => ctx.threads.status(threadId) === 'idle', 'status idle');
});

test('approval resolution and script exit while mcp.update write is held stay durable and ordered before lease release', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'MCP hold resolution order',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'MCP hold resolution bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 200; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'try { await sh("echo should-not-run > mcp-hold-res.txt"); } catch {}\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  await s.ctx.threads.flush(thread.id);

  let releaseMcp!: () => void;
  const mcpGate = new Promise<void>(resolve => {
    releaseMcp = resolve;
  });

  let mcpHeld = false;
  t.after(() => releaseMcp());

  const savedSteps: Array<{eventTypes: string[]; release?: string}> = [];
  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread.id) {
      if (
        !mcpHeld &&
        step.entries.some(e => e.events?.some(ev => ev.type === 'mcp.update'))
      ) {
        mcpHeld = true;
        await mcpGate;
      }

      savedSteps.push({
        eventTypes: step.entries.flatMap(e =>
          (e.events ?? []).map(ev => ev.type),
        ),
        release: step.release,
      });
    }

    return origAppend(id, owner, nextSeq, step);
  };

  const mcpPromise = s.ctx.threads.appendMcpUpdate(
    thread.id,
    'mcp-hold-res-key',
    'MCP updated during resolution',
    () => true,
  );

  try {
    await waitFor(() => mcpHeld, 'mcp.update write held');

    // Trigger approval.request while mcp.update write is held.
    writeFileSync(join(s.folder, '.go'), '1');
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'waiting',
      'late approval arrived while mcp.update write is held',
    );

    // Stop the background script (resolving/cancelling its pending approval and firing onBgScript('end'))
    // WHILE mcp.update write is STILL held.
    s.ctx.threads.stopJobs(thread.id);
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'idle',
      'approval resolved and script exited while mcp.update write is still held',
    );

    // Neither approval.request nor approval.resolved may overtake mcp.update in push or eventsSince.
    assert.equal(
      events.some(
        e => e.type === 'approval.request' || e.type === 'approval.resolved',
      ),
      false,
      'approval events must not be pushed while mcp.update is uncommitted',
    );

    const catchUpWhileHeld = await s.ctx.threads.eventsSince(thread.id, -1);
    assert.equal(
      catchUpWhileHeld.events.some(
        e => e.type === 'approval.request' || e.type === 'approval.resolved',
      ),
      false,
      'approval events must not appear in eventsSince while mcp.update is uncommitted',
    );

    // A competing worker at the same place (made eligible by staged unread work) cannot take over while
    // mcp.update and approval.resolved are uncommitted.
    const probeId = 'mcp-hold-probe';
    const place = (await s.ctx.store.runs.run(thread.id))!.place;
    await s.ctx.store.runs.put(
      thread.id,
      {messageId: probeId, body: null},
      place,
    );

    const stolen = await s.ctx.store.runs.take(
      thread.id,
      `${place}:competing-worker`,
      place,
    );

    await s.ctx.store.runs.withdraw(
      thread.id,
      probeId,
      s.ctx.threads.runs.owner(thread.id),
    );

    assert.equal(
      stolen,
      null,
      'competing worker must not take ownership before held mcp.update and approval.resolved commit',
    );
  } finally {
    releaseMcp();
  }

  assert.equal(await mcpPromise, true);
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after mcp.update and approval events commit',
  );

  await s.ctx.threads.flush(thread.id);

  // Every saved step must persist approval.resolved at or before any finish release.
  const finishStepIdx = savedSteps.findIndex(st => st.release === 'finish');
  const resolvedStepIdx = savedSteps.findIndex(st =>
    st.eventTypes.includes('approval.resolved'),
  );

  assert.ok(
    resolvedStepIdx !== -1,
    `expected approval.resolved in saved steps, got ${JSON.stringify(savedSteps)}`,
  );

  assert.ok(
    finishStepIdx === -1 || resolvedStepIdx <= finishStepIdx,
    `lease released before approval.resolved was saved: ${JSON.stringify(savedSteps)}`,
  );

  // Pushed events, eventsSince, and folded storage must all contain mcp.update < approval.request < approval.resolved.
  const pushMcp = events.findIndex(e => e.type === 'mcp.update');
  const pushReq = events.findIndex(e => e.type === 'approval.request');
  const pushRes = events.findIndex(e => e.type === 'approval.resolved');
  assert.ok(
    pushMcp !== -1 && pushReq > pushMcp && pushRes > pushReq,
    `expected mcp.update < approval.request < approval.resolved in push, got [${pushMcp}, ${pushReq}, ${pushRes}]`,
  );

  const folded = await s.ctx.store.loadThread(thread.id);
  const storedMcp = folded.events.findIndex(e => e.type === 'mcp.update');
  const storedReq = folded.events.findIndex(e => e.type === 'approval.request');
  const storedRes = folded.events.findIndex(
    e => e.type === 'approval.resolved',
  );

  assert.ok(
    storedMcp !== -1 && storedReq > storedMcp && storedRes > storedReq,
    `expected mcp.update < approval.request < approval.resolved in storage, got [${storedMcp}, ${storedReq}, ${storedRes}]`,
  );
});

test('rewind keeps earlier turn background script running, stops discarded turn script, and commits cut before releasing lease', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind keeps earlier bg script',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches S0 (retained by rewind(1)).
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Kept earlier bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go0"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go0 never appeared");\n' +
        'await sh("echo kept-s0 > kept-s0.txt");\n' +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2 launches S1 (discarded by rewind(1)).
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Discarded later bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go1"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go1 never appeared");\n' +
        'await sh("echo dropped-s1 > dropped-s1.txt");\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'idle between turns');
  await s.ctx.threads.flush(thread.id);

  const appendLog: Array<{kinds: string[]; release?: string}> = [];
  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread.id) {
      appendLog.push({
        kinds: step.entries.map(e => e.kind),
        release: step.release,
      });
    }

    return origAppend(id, owner, nextSeq, step);
  };

  // Rewind to keep Turn 1 and discard Turn 2.
  await s.ctx.threads.rewind(thread.id, 1);

  // Rewind must commit without releasing ownership while Turn 1's earlier script S0 is still running.
  const rewindIdx = appendLog.findIndex(a => a.kinds.includes('rewind'));
  const finishBeforeRewind = appendLog
    .slice(0, rewindIdx === -1 ? appendLog.length : rewindIdx + 1)
    .some(a => a.release === 'finish');

  assert.notEqual(
    rewindIdx,
    -1,
    'expected rewind entry written via runs.append',
  );

  assert.equal(
    finishBeforeRewind,
    false,
    `rewind must not release lease before/while keeping earlier script: ${JSON.stringify(appendLog)}`,
  );

  assert.notEqual(
    s.ctx.threads.runs.owner(thread.id),
    undefined,
    'owner lease must remain held for kept earlier script S0',
  );

  // A competing worker at the same place (made eligible by staged unread work) cannot steal ownership after rewind
  // while Turn 1's kept script S0 runs.
  const rewindProbeId = 'rewind-kept-probe';
  const rewindPlace = (await s.ctx.store.runs.run(thread.id))!.place;
  await s.ctx.store.runs.put(
    thread.id,
    {messageId: rewindProbeId, body: null},
    rewindPlace,
  );

  const stolenAfterRewind = await s.ctx.store.runs.take(
    thread.id,
    `${rewindPlace}:competing-worker`,
    rewindPlace,
  );

  await s.ctx.store.runs.withdraw(
    thread.id,
    rewindProbeId,
    s.ctx.threads.runs.owner(thread.id),
  );

  assert.equal(
    stolenAfterRewind,
    null,
    'competing worker must not claim the thread while kept earlier script S0 is running',
  );

  // Folded storage must already reflect the rewind (only 1 turn).
  const foldedAfterRewind = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    foldedAfterRewind.events.filter(e => e.type === 'turn.started').length,
    1,
    'storage must durably keep only Turn 1 after rewind',
  );

  // Triggering .go1 must NOT wake discarded S1.
  writeFileSync(join(s.folder, '.go1'), '1');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    events.some(e => e.type === 'approval.request'),
    false,
    'discarded Turn 2 script S1 must not emit approval.request',
  );

  // Triggering .go0 MUST wake kept earlier script S0, and Allow must run its command and release the lease.
  writeFileSync(join(s.folder, '.go0'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'kept Turn 1 script S0 emitted approval.request after rewind',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'kept-s0.txt'),
    'kept-s0',
    'kept earlier script command ran',
  );

  assert.equal(existsSync(join(s.folder, 'dropped-s1.txt')), false);
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released once kept script S0 finishes',
  );

  // Control claim: once S0 finishes and releases the lease, the same eligible competing worker CAN take over.
  const controlProbeId = 'rewind-control-probe';
  await s.ctx.store.runs.put(
    thread.id,
    {messageId: controlProbeId, body: null},
    rewindPlace,
  );

  const controlClaim = await s.ctx.store.runs.take(
    thread.id,
    `${rewindPlace}:competing-worker`,
    rewindPlace,
  );

  assert.notEqual(
    controlClaim,
    null,
    'eligible competing worker control claim must succeed once lease is released',
  );

  if (controlClaim) {
    await s.ctx.store.runs.withdraw(
      thread.id,
      controlProbeId,
      `${rewindPlace}:competing-worker`,
    );
  }

  // Also verify rewind(0) (discarding all turns with a running script) commits rewind BEFORE releasing the lease.
  const thread2 = s.ctx.store.createThread(
    s.project.id,
    'Rewind 0 atomic release',
    s.modelId,
  );

  const events2: CoreEvent[] = [];
  const unsub2 = s.client.on('event', e => {
    if (e.sessionId === thread2.id) events2.push(e);
  });

  t.after(unsub2);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Discarded turn 1 script',
      background: true,
      code:
        'for (let i = 0; i < 300; i++) {\n' +
        '  await new Promise(r => setTimeout(r, 20));\n' +
        '}\n' +
        'return "never";',
    },
  };

  await s.ctx.startTurn(thread2.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events2.some(e => e.type === 'turn.finished'),
    'thread2 turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread2.id), 'thread2 idle');
  await s.ctx.threads.flush(thread2.id);

  const appendLog2: Array<{kinds: string[]; release?: string}> = [];

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread2.id) {
      appendLog2.push({
        kinds: step.entries.map(e => e.kind),
        release: step.release,
      });
    }

    return origAppend(id, owner, nextSeq, step);
  };

  await s.ctx.threads.rewind(thread2.id, 0);

  const rewindIdx2 = appendLog2.findIndex(a => a.kinds.includes('rewind'));
  const finishBeforeRewind2 = appendLog2
    .slice(0, rewindIdx2 === -1 ? appendLog2.length : rewindIdx2)
    .some(a => a.release === 'finish');

  assert.notEqual(rewindIdx2, -1, 'expected rewind entry for rewind(0)');
  assert.equal(
    finishBeforeRewind2,
    false,
    `rewind(0) must not release lease before committing cut: ${JSON.stringify(appendLog2)}`,
  );

  const folded2 = await s.ctx.store.loadThread(thread2.id);
  assert.equal(folded2.events.length, 0, 'rewind(0) must durably clear events');
});

test('a command detached after a network downgrade is stopped on first detach', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'yolo'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'First-detach revocation',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Foreground script pauses before spawning sh(), letting the downgrade happen before the job exists/detaches.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Spawn and detach after downgrade',
      code:
        'await fs.write(".in-script", "1");\n' +
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".downgraded"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .downgraded never appeared");\n' +
        'const r = await sh("sleep 15", {timeoutMs: 150});\n' +
        'return {job: r.job?.id ?? null};',
    },
  };

  await s.ctx.startTurn(thread.id, {
    text: 'spawn after downgrade',
    attachments: [],
  });

  await waitFor(
    () => existsSync(join(s.folder, '.in-script')),
    'foreground script reached pre-spawn barrier',
  );

  // Downgrade while no shell job exists yet; then release the script so sh() spawns and detaches under the old sandbox.
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: thread.id,
    network: 'off',
  });

  writeFileSync(join(s.folder, '.downgraded'), '1');

  await waitFor(
    () => events.some(e => e.type === 'job.updated' && e.state === 'running'),
    'detached job emitted running update',
  );

  const detachedJobId = events.find(
    (e): e is Extract<CoreEvent, {type: 'job.updated'}> =>
      e.type === 'job.updated' && e.state === 'running',
  )?.jobId;

  assert.ok(detachedJobId);

  await waitFor(
    () =>
      events.some(
        e =>
          e.type === 'job.updated' &&
          e.jobId === detachedJobId &&
          e.state !== 'running',
      ),
    'job detached after downgrade must be stopped immediately on first detach',
  );
});

test('cloud placement jobs are not stopped by local network mode changes', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'yolo'});

  // Cloud placement sandboxes do not enforce local network mode; changing local network mode must not kill cloud jobs.
  const cloudThread = s.ctx.store.createThread(
    s.project.id,
    'Cloud placement job',
    s.modelId,
  );

  const cloudEvents: CoreEvent[] = [];
  const unsubCloud = s.client.on('event', e => {
    if (e.sessionId === cloudThread.id) cloudEvents.push(e);
  });

  t.after(unsubCloud);

  const {deps} = s.ctx.threads as unknown as {
    deps: {
      runtime: (...args: unknown[]) => {placement?: string};
    };
  };

  const origRuntime = deps.runtime;

  deps.runtime = (...args: unknown[]) => {
    const rt = origRuntime(...args);
    if (args[1] === cloudThread.id) return {...rt, placement: 'cloud'};

    return rt;
  };

  t.after(() => {
    deps.runtime = origRuntime;
  });

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Cloud detached job',
      code: 'const r = await sh("sleep 15", {timeoutMs: 150}); return {job: r.job?.id ?? null};',
    },
  };

  await s.ctx.startTurn(cloudThread.id, {
    text: 'start cloud job',
    attachments: [],
  });

  await waitFor(
    () =>
      cloudEvents.some(e => e.type === 'job.updated' && e.state === 'running'),
    'cloud detached job running',
  );

  const cloudJobId = cloudEvents.find(
    (e): e is Extract<CoreEvent, {type: 'job.updated'}> =>
      e.type === 'job.updated' && e.state === 'running',
  )?.jobId;

  assert.ok(cloudJobId);

  // Narrowing local network mode must NOT stop a cloud-placement job.
  applySettings(s.ctx, {
    type: 'settings.setThreadAccess',
    threadId: cloudThread.id,
    network: 'off',
  });

  await new Promise(r => setTimeout(r, 120));
  assert.equal(
    cloudEvents.some(
      e =>
        e.type === 'job.updated' &&
        e.jobId === cloudJobId &&
        e.state !== 'running',
    ),
    false,
    'local network mode change must not stop a cloud-placement job',
  );

  s.ctx.threads.stopJobs(cloudThread.id);
});

test('app-wide network downgrade during session history load does not mislabel a full-access sandbox as off', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});
  s.ctx.settings.update({network: 'full'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Mid-construct downgrade',
    s.modelId,
  );

  // Run one initial turn so the thread has persisted history on disk, then clear its cached history & session
  // so Turn 2's session() must call ensureHistory() -> peekHistory().
  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'seed turn', attachments: []});
  await waitFor(() => !s.ctx.threads.running(thread.id), 'seed turn finished');
  await s.ctx.threads.flush(thread.id);
  const liveEntry = (
    s.ctx.threads as unknown as {
      live: Map<string, {history: unknown; session: unknown}>;
    }
  ).live.get(thread.id);

  assert.ok(liveEntry);
  liveEntry.history = null;
  liveEntry.session = null;

  // Force the thread to load history from storage when session() runs on Turn 2.
  const origPeekHistory = s.ctx.store.peekHistory.bind(s.ctx.store);
  let downgradedDuringLoad = false;

  s.ctx.store.peekHistory = async id => {
    const history = await origPeekHistory(id);

    if (id === thread.id && !downgradedDuringLoad) {
      downgradedDuringLoad = true;
      // Downgrade app-wide network AFTER runtime() constructed the sandbox, BEFORE session() finishes awaiting history.
      s.ctx.settings.update({network: 'off'});
      s.ctx.threads.invalidateAll();
    }

    return history;
  };

  t.after(() => {
    s.ctx.store.peekHistory = origPeekHistory;
  });

  const runtimeCalls: string[] = [];
  const {deps} = s.ctx.threads as unknown as {
    deps: {
      runtime: (...args: unknown[]) => unknown;
    };
  };

  const origRuntime = deps.runtime;

  deps.runtime = (...args: unknown[]) => {
    if (args[1] === thread.id)
      runtimeCalls.push(s.ctx.settings.network ?? 'full');

    return origRuntime(...args);
  };

  t.after(() => {
    deps.runtime = origRuntime;
  });

  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'hello', attachments: []});
  await waitFor(() => !s.ctx.threads.running(thread.id), 'turn finished');

  assert.equal(downgradedDuringLoad, true);
  assert.equal(
    runtimeCalls.at(-1),
    'off',
    `expected session() to rebuild with narrowed network 'off' after mid-load downgrade, got runtime calls ${JSON.stringify(runtimeCalls)}`,
  );
});

test('two approval cancellations while mcp.update write is held both commit before lease release', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Two-card MCP hold',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  const makeScript = (idx: number) => ({
    toolName: 'run_script',
    input: {
      title: `Two-card bg script ${idx}`,
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        `try { await sh("echo two-${idx} > two-${idx}.txt"); } catch {}\n` +
        `return "done-${idx}";`,
    },
  });

  s.model.call = makeScript(1);
  await s.ctx.startTurn(thread.id, {text: 'start 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  s.model.call = makeScript(2);
  await s.ctx.startTurn(thread.id, {text: 'start 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  await s.ctx.threads.flush(thread.id);

  let releaseMcp!: () => void;
  const mcpGate = new Promise<void>(resolve => {
    releaseMcp = resolve;
  });

  let mcpHeld = false;
  t.after(() => releaseMcp());

  const savedSteps: Array<{
    resolvedCount: number;
    eventTypes: string[];
    release?: string;
  }> = [];

  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread.id) {
      if (
        !mcpHeld &&
        step.entries.some(e => e.events?.some(ev => ev.type === 'mcp.update'))
      ) {
        mcpHeld = true;
        await mcpGate;
      }

      const eventTypes = step.entries.flatMap(e =>
        (e.events ?? []).map(ev => ev.type),
      );

      savedSteps.push({
        resolvedCount: eventTypes.filter(et => et === 'approval.resolved')
          .length,
        eventTypes,
        release: step.release,
      });

      const res = await origAppend(id, owner, nextSeq, step);

      // As soon as a finish release commits, simulate an eligible competing worker taking over immediately.
      if (step.release === 'finish' && res !== 'inbox-not-empty') {
        const place = (await s.ctx.store.runs.run(thread.id))!.place;
        await s.ctx.store.runs.put(
          thread.id,
          {messageId: 'contender-after-release', body: null},
          place,
        );

        await s.ctx.store.runs.take(
          thread.id,
          `${place}:competing-worker`,
          place,
        );
      }

      return res;
    }

    return origAppend(id, owner, nextSeq, step);
  };

  const mcpPromise = s.ctx.threads.appendMcpUpdate(
    thread.id,
    'two-card-mcp-key',
    'MCP updated with two cards',
    () => true,
  );

  try {
    await waitFor(() => mcpHeld, 'mcp.update write held');

    writeFileSync(join(s.folder, '.go'), '1');
    const liveMap = (
      s.ctx.threads as unknown as {live: Map<string, {asking: Set<string>}>}
    ).live;

    await waitFor(
      () => (liveMap.get(thread.id)?.asking.size ?? 0) === 2,
      'both late approval.request cards arrived while mcp.update write is held',
    );

    // Cancel both cards while mcp.update is still held.
    s.ctx.threads.stopJobs(thread.id);
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'idle',
      'both cards resolved while mcp.update write is held',
    );
  } finally {
    releaseMcp();
  }

  assert.equal(await mcpPromise, true);
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);

  const finishIdx = savedSteps.findIndex(st => st.release === 'finish');
  assert.notEqual(finishIdx, -1, 'expected a finish release');
  const resolvedThroughFinish = savedSteps
    .slice(0, finishIdx + 1)
    .reduce((sum, st) => sum + st.resolvedCount, 0);

  assert.equal(
    resolvedThroughFinish,
    2,
    `both approval.resolved events must commit before finish release; savedSteps=${JSON.stringify(savedSteps)}`,
  );

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.filter(e => e.type === 'approval.resolved').length,
    2,
    'both approval.resolved events must survive competing takeover and reload',
  );
});

test('a late card emitted by a retained script during rewind preparation aborts the edit without partial cut and stays answerable', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind preparation late card',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches retained script S0.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained bg script during rewind prep',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go0"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go0 never appeared");\n' +
        'await sh("echo kept-prep > kept-prep.txt");\n' +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2 finishes normally.
  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'idle');
  await s.ctx.threads.flush(thread.id);

  // Force rewind() to await a cold history read via peekHistory(), during which S0 publishes its late card.
  const liveEntry = (
    s.ctx.threads as unknown as {
      live: Map<string, {history: unknown; session: unknown}>;
    }
  ).live.get(thread.id);

  assert.ok(liveEntry);
  liveEntry.history = null;
  liveEntry.session = null;

  const origPeekHistory = s.ctx.store.peekHistory.bind(s.ctx.store);

  s.ctx.store.peekHistory = async id => {
    const history = await origPeekHistory(id);

    if (id === thread.id) {
      writeFileSync(join(s.folder, '.go0'), '1');
      await waitFor(
        () => events.some(e => e.type === 'approval.request'),
        'S0 published late approval.request during rewind history await',
      );
    }

    return history;
  };

  t.after(() => {
    s.ctx.store.peekHistory = origPeekHistory;
  });

  await assert.rejects(
    () => s.ctx.threads.rewind(thread.id, 1),
    /Wait for the agent to finish before editing/,
    'rewind must reject when a late card arrives during edit preparation',
  );

  // No partial cut: Turn 2 must still exist in memory and storage.
  const liveEvents = await s.ctx.threads.events(thread.id);
  assert.equal(
    liveEvents.filter(e => e.type === 'turn.started').length,
    2,
    'no partial cut in memory when rewind aborts',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);
  assert.equal(s.ctx.threads.status(thread.id), 'waiting');

  // The late card must remain answerable and execute cleanly.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'kept-prep.txt'),
    'kept-prep',
    'retained script command executed after aborted rewind',
  );

  await waitFor(() => s.ctx.threads.status(thread.id) === 'idle', 'idle');
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('a cloud-placement background script launched with local network off still emits and resolves its late approval', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});
  s.ctx.settings.update({network: 'off'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Cloud bg script late approval',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  const {deps} = s.ctx.threads as unknown as {
    deps: {runtime: (...args: unknown[]) => {placement?: string}};
  };

  const origRuntime = deps.runtime;

  deps.runtime = (...args: unknown[]) => {
    const rt = origRuntime(...args);
    if (args[1] === thread.id) return {...rt, placement: 'cloud'};

    return rt;
  };

  t.after(() => {
    deps.runtime = origRuntime;
  });

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Cloud bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go-cloud"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go-cloud never appeared");\n' +
        'await sh("echo cloud-bg-ok > cloud-bg-ok.txt");\n' +
        'return "cloud-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start cloud bg', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  writeFileSync(join(s.folder, '.go-cloud'), '1');

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'cloud bg script emitted late approval.request',
  );

  // Give synchronous cancellation a moment if broken; the card must stay waiting, not auto-cancelled.
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    events.some(e => e.type === 'approval.resolved'),
    false,
    'cloud background script approval must not be cancelled by local network off',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'cloud-bg-ok.txt'),
    'cloud-bg-ok',
    'cloud background script command ran after Allow',
  );

  await waitFor(() => s.ctx.threads.status(thread.id) === 'idle', 'idle');
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('a no-op tail write queued after last-card closure does not strand a deferred lease release', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'No-op tail release',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'No-op tail bg script',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go never appeared");\n' +
        'try { await sh("echo noop-tail > noop-tail.txt"); } catch {}\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'start', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'turn finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'not running');
  await s.ctx.threads.flush(thread.id);

  // Seed a notice key so a duplicate appendMcpUpdate with the same key becomes a no-op tail.
  assert.equal(
    await s.ctx.threads.appendMcpUpdate(
      thread.id,
      'dup-tail-key',
      'First notice',
      () => true,
    ),
    true,
  );

  let releaseHold!: () => void;
  const holdGate = new Promise<void>(resolve => {
    releaseHold = resolve;
  });

  let held = false;
  t.after(() => releaseHold());

  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (
      id === thread.id &&
      !held &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.request'),
      )
    ) {
      held = true;
      await holdGate;
    }

    return origAppend(id, owner, nextSeq, step);
  };

  let dupNoticePromise: Promise<boolean> | undefined;

  try {
    writeFileSync(join(s.folder, '.go'), '1');
    await waitFor(() => held, 'approval.request append held');

    // Cancel the last card and script (queuing answer + end release behind the held request append),
    // then immediately queue a duplicate no-op appendMcpUpdate as the tail of t.writeQueue.
    s.ctx.threads.stopJobs(thread.id);
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'idle',
      'status idle after stopJobs',
    );

    dupNoticePromise = s.ctx.threads.appendMcpUpdate(
      thread.id,
      'dup-tail-key',
      'Duplicate no-op notice',
      () => true,
    );
  } finally {
    releaseHold();
  }

  assert.equal(await dupNoticePromise, true);
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'deferred release must not be stranded by a no-op tail write',
    2_000,
  );

  const runAfter = await s.ctx.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');
});

test('rewind cut does not yield on cached history after its final idle check, and keeps a card opened after outer warm-up answerable', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind non-yielding cut',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches retained script S0.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained bg script non-yielding cut',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go-ny"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go-ny never appeared");\n' +
        'await sh("echo non-yield > non-yield.txt");\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'idle');
  await s.ctx.threads.flush(thread.id);

  // Retire session via invalidate() so t.history holds the retired session's cached history and t.session is null.
  s.ctx.threads.invalidate(thread.id);
  const liveEntry = (
    s.ctx.threads as unknown as {
      live: Map<string, {history: unknown; session: unknown}>;
    }
  ).live.get(thread.id);

  assert.ok(
    liveEntry && liveEntry.history !== null && liveEntry.session === null,
  );

  // Instrument ensureHistory: if rewind() awaits ensureHistory after its final idle/asking check, trigger S0's card
  // during that yield so the test fails if rewind() yields after the check.
  const reg = s.ctx.threads as unknown as {
    ensureHistory: (id: string, live: unknown) => Promise<unknown>;
  };

  const origEnsureHistory = reg.ensureHistory.bind(reg);
  let ensureCalls = 0;

  reg.ensureHistory = async (id, live) => {
    const hist = await origEnsureHistory(id, live);

    if (id === thread.id) {
      ensureCalls++;
      writeFileSync(join(s.folder, '.go-ny'), '1');
      await waitFor(
        () => events.some(e => e.type === 'approval.request'),
        'S0 opened late card during post-check ensureHistory yield',
      );
    }

    return hist;
  };

  t.after(() => {
    reg.ensureHistory = origEnsureHistory;
  });

  await s.ctx.threads.rewind(thread.id, 1);

  assert.equal(
    ensureCalls,
    0,
    'rewind must read already-warmed t.history synchronously without yielding after the final idle check',
  );

  // Retained script S0 must still be able to ask and run after rewind.
  writeFileSync(join(s.folder, '.go-ny'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'retained script S0 emitted late approval.request',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  );

  assert.ok(req);
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'non-yield.txt'),
    'non-yield',
    'retained script ran after non-yielding rewind',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('discarded script events snapshotted while an earlier write blocks queued rewind do not reappear on reload', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind discards queued suffix',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 finishes normally.
  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'turn 1 idle');
  await s.ctx.threads.flush(thread.id);

  // Hold Turn 2's `end` append so rewind(1) queues behind it while status is already idle,
  // and before releasing, discarded Turn 2 script S1 emits approval.request + cancellation (queued AFTER rewind).
  let releaseEnd!: () => void;
  const endGate = new Promise<void>(resolve => {
    releaseEnd = resolve;
  });

  let endHeld = false;
  t.after(() => releaseEnd());

  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (
      id === thread.id &&
      !endHeld &&
      step.entries.some(e => e.kind === 'end')
    ) {
      endHeld = true;
      await endGate;
    }

    return origAppend(id, owner, nextSeq, step);
  };

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Discarded script with late suffix',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go-disc"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go-disc never appeared");\n' +
        'try { await sh("echo disc > disc.txt"); } catch {}\n' +
        'return "disc-done";',
    },
  };

  let rewindPromise: Promise<unknown>;
  let turn2Promise: Promise<unknown>;

  try {
    turn2Promise = s.ctx.startTurn(thread.id, {
      text: 'turn 2',
      attachments: [],
    });

    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 2,
      'turn 2 finished',
    );

    await waitFor(() => !s.ctx.threads.running(thread.id), 'turn 2 idle');
    await waitFor(() => endHeld, 'turn 2 end append held');

    // Queue rewind(1) behind Turn 2's held end append while status is idle.
    rewindPromise = s.ctx.threads.rewind(thread.id, 1);

    // Wait a tick so rewind(1) has entered t.writeQueue behind the held end append, then let discarded S1
    // emit approval.request and immediately cancel it so both events snapshot and queue AFTER rewind(1).
    await new Promise(r => setTimeout(r, 20));
    writeFileSync(join(s.folder, '.go-disc'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'discarded S1 emitted approval.request while end append held',
    );

    s.ctx.threads.stopJobs(thread.id);
    await waitFor(
      () => s.ctx.threads.status(thread.id) === 'idle',
      'discarded S1 cancelled while end append held',
    );
  } finally {
    releaseEnd();
  }

  await rewindPromise;
  await turn2Promise;
  await s.ctx.threads.flush(thread.id);

  const liveAfter = await s.ctx.threads.events(thread.id);
  assert.equal(
    liveAfter.some(
      e => e.type === 'approval.request' || e.type === 'approval.resolved',
    ),
    false,
    'discarded approval events must not remain in live events',
  );

  const foldedAfter = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    foldedAfter.events.some(
      e => e.type === 'approval.request' || e.type === 'approval.resolved',
    ),
    false,
    'discarded approval events must not reappear in folded storage after reload',
  );
});

test('a retained script approved through the inbox while a queued rewind waits commits before executing, empties the inbox, and releases', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Retained script inbox ack across rewind',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches retained script S0.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained script across rewind',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go-ret"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go-ret never appeared");\n' +
        'await sh("echo retained-ok > retained-ok.txt");\n' +
        'return "retained-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'turn 1 idle');
  await s.ctx.threads.flush(thread.id);

  // Hold Turn 2's `end` append AND hold S0's `approval.resolved` append so we can prove no execution before commit.
  let releaseEnd!: () => void;
  const endGate = new Promise<void>(resolve => {
    releaseEnd = resolve;
  });

  let releaseRes!: () => void;
  const resGate = new Promise<void>(resolve => {
    releaseRes = resolve;
  });

  let endHeld = false;
  let resHeld = false;
  t.after(() => {
    releaseEnd();
    releaseRes();
  });

  const origAppend = s.ctx.store.runs.append.bind(s.ctx.store.runs);

  s.ctx.store.runs.append = async (id, owner, nextSeq, step) => {
    if (id === thread.id) {
      if (!endHeld && step.entries.some(e => e.kind === 'end')) {
        endHeld = true;
        await endGate;
      }

      if (
        !resHeld &&
        step.entries.some(e =>
          e.events?.some(ev => ev.type === 'approval.resolved'),
        )
      ) {
        resHeld = true;
        await resGate;
      }
    }

    return origAppend(id, owner, nextSeq, step);
  };

  s.model.call = undefined;
  let rewindPromise: Promise<unknown>;
  let turn2Promise: Promise<unknown>;
  let sendPromise: Promise<unknown> | undefined;

  try {
    try {
      turn2Promise = s.ctx.startTurn(thread.id, {
        text: 'turn 2',
        attachments: [],
      });

      await waitFor(
        () => events.filter(e => e.type === 'turn.finished').length === 2,
        'turn 2 finished',
      );

      await waitFor(() => !s.ctx.threads.running(thread.id), 'turn 2 idle');
      await waitFor(() => endHeld, 'turn 2 end append held');

      // Queue rewind(1) behind Turn 2's held end append while status is idle, and observe its queue registration.
      const liveMap = (
        s.ctx.threads as unknown as {
          live: Map<string, {pendingWrites: number}>;
        }
      ).live;

      const writesBeforeRewind = liveMap.get(thread.id)?.pendingWrites ?? 0;
      rewindPromise = s.ctx.threads.rewind(thread.id, 1);
      await waitFor(
        () => (liveMap.get(thread.id)?.pendingWrites ?? 0) > writesBeforeRewind,
        'rewind(1) registered on t.writeQueue behind held end append',
      );

      // While end append is still held, retained S0 asks and receives a real Allow reply through the inbox.
      writeFileSync(join(s.folder, '.go-ret'), '1');
      await waitFor(
        () => events.some(e => e.type === 'approval.request'),
        'retained S0 emitted approval.request',
      );

      const req = events.find(
        (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
          e.type === 'approval.request',
      );

      assert.ok(req);
      sendPromise = s.client.invoke('sendToThread', thread.id, {
        type: 'approval.respond',
        requestId: req.requestId,
        decision: 'approve',
      });

      await waitFor(
        () => events.some(e => e.type === 'approval.resolved'),
        'retained S0 approval.resolved queued',
      );
    } finally {
      releaseEnd();
    }

    // S0's approval.resolved (persisted atomically in the rewind entry) MUST reach storage (not be dropped by
    // rewind), and S0 must NOT execute before that approval commit finishes.
    await waitFor(
      () => resHeld,
      'retained S0 approval.resolved append reached storage',
      2_000,
    );

    await new Promise(r => setTimeout(r, 60));
    assert.equal(
      existsSync(join(s.folder, 'retained-ok.txt')),
      false,
      'retained script must not execute before its approval.resolved commits',
    );

    releaseRes();
    await rewindPromise;
  } finally {
    releaseEnd();
    releaseRes();
  }

  await sendPromise;
  await turn2Promise;

  await waitForFileContent(
    join(s.folder, 'retained-ok.txt'),
    'retained-ok',
    'retained script executed after durable approval commit',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released with empty inbox after retained script finishes',
    3_000,
  );

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.some(
      e => e.type === 'approval.resolved' && e.approved === true,
    ),
    true,
    'folded storage must retain S0 approval.resolved',
  );

  const runAfter = await s.ctx.store.runs.run(thread.id);
  assert.equal(runAfter?.state, 'idle');
});

test('rewindThread refused by a late background card preserves pre-existing queued messages', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'RewindThread refusal keeps queue',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches retained script S0.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained script for rewindThread refusal',
      background: true,
      code:
        'let ready = false;\n' +
        'for (let i = 0; i < 300; i++) {\n' +
        '  try { await fs.read(".go-q"); ready = true; break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'if (!ready) throw new Error("marker .go-q never appeared");\n' +
        'try { await sh("echo q > q.txt"); } catch {}\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  await waitFor(() => !s.ctx.threads.running(thread.id), 'idle');
  await s.ctx.threads.flush(thread.id);

  // Add a pre-existing queued message before attempting rewindThread.
  s.ctx.queue.add(
    thread.id,
    {text: 'queued before edit', attachments: []},
    {hold: true},
  );

  assert.deepEqual(
    s.ctx.queue.list(thread.id).map(m => m.text),
    ['queued before edit'],
  );

  // Force cold history read during rewindThread so S0 publishes its late card during edit preparation.
  const liveEntry = (
    s.ctx.threads as unknown as {
      live: Map<string, {history: unknown; session: unknown}>;
    }
  ).live.get(thread.id);

  assert.ok(liveEntry);
  liveEntry.history = null;
  liveEntry.session = null;

  const origPeekHistory = s.ctx.store.peekHistory.bind(s.ctx.store);

  s.ctx.store.peekHistory = async id => {
    const history = await origPeekHistory(id);

    if (id === thread.id) {
      writeFileSync(join(s.folder, '.go-q'), '1');
      await waitFor(
        () => events.some(e => e.type === 'approval.request'),
        'S0 published late card during rewindThread preparation',
      );
    }

    return history;
  };

  t.after(() => {
    s.ctx.store.peekHistory = origPeekHistory;
  });

  await assert.rejects(
    () => s.client.invoke('rewindThread', thread.id, 1, 'edited turn 2'),
    /Wait for the agent to finish before editing/,
  );

  // Pre-existing queued message MUST NOT have been deleted by the refused edit!
  assert.deepEqual(
    s.ctx.queue.list(thread.id).map(m => m.text),
    ['queued before edit'],
    'refused rewindThread must preserve pre-existing queued messages',
  );

  s.ctx.threads.stopJobs(thread.id);
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('already-saved approval and Allow for a still-running earlier script survive rewind in folded storage, while a discarded turn reusing the same callId is dropped', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind already-saved + reused callId',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  const waitMarker = (name: string) =>
    `for (let i = 0; i < 400; i++) {\n` +
    `  try { await fs.read(${JSON.stringify(name)}); break; }\n` +
    `  catch (e) {\n` +
    `    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n` +
    `    await new Promise(r => setTimeout(r, 15));\n` +
    `  }\n` +
    `}\n`;

  // Turn 1 launches S0 (retained by rewind(1)), which asks & gets Allow, then stays running until .done0.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained S0 with reused callId',
      background: true,
      code:
        waitMarker('.go0') +
        'await sh("echo s0-saved > s0-saved.txt");\n' +
        waitMarker('.done0') +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2 launches S1 (discarded by rewind(1)), reusing the SAME provider callId from FakeModel!
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Discarded S1 with reused callId',
      background: true,
      code:
        waitMarker('.go1') +
        'try { await sh("echo s1-dropped > s1-dropped.txt"); } catch {}\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // Verify both turns reused the same provider callId.
  const startedCallIds = events
    .filter(
      (e): e is Extract<CoreEvent, {type: 'tool.started'}> =>
        e.type === 'tool.started' && e.tool === 'run_script',
    )
    .map(e => e.callId);

  assert.equal(startedCallIds.length, 2);
  assert.equal(
    startedCallIds[0],
    startedCallIds[1],
    'fixture must exercise reused provider callIds across turns',
  );

  // S0 asks and receives Allow (ALREADY committed to storage BEFORE rewind(1)).
  writeFileSync(join(s.folder, '.go0'), '1');
  await waitFor(
    () => events.filter(e => e.type === 'approval.request').length === 1,
    'S0 approval.request',
  );

  const req0 = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req0.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 's0-saved.txt'),
    's0-saved',
    'S0 command ran after Allow',
  );

  // S1 asks and receives Reject (also committed before rewind(1)).
  writeFileSync(join(s.folder, '.go1'), '1');
  await waitFor(
    () => events.filter(e => e.type === 'approval.request').length === 2,
    'S1 approval.request',
  );

  const req1 = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && e.requestId !== req0.requestId,
  )!;

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req1.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => events.filter(e => e.type === 'approval.resolved').length === 2,
    'S1 approval.resolved',
  );

  await s.ctx.threads.flush(thread.id);

  // Rewind Turn 2 while S0 is still running.
  await s.ctx.threads.rewind(thread.id, 1);
  await s.ctx.threads.flush(thread.id);

  // Folded storage must keep S0's already-saved request + Allow AND drop S1's request + Reject despite shared callId!
  const folded = await s.ctx.store.loadThread(thread.id);
  const foldedReqIds = folded.events
    .filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )
    .map(e => e.requestId);

  const foldedResIds = folded.events
    .filter(
      (e): e is Extract<CoreEvent, {type: 'approval.resolved'}> =>
        e.type === 'approval.resolved',
    )
    .map(e => e.requestId);

  assert.deepEqual(
    foldedReqIds,
    [req0.requestId],
    'folded storage must retain S0 already-saved request and drop discarded S1 request with reused callId',
  );

  assert.deepEqual(
    foldedResIds,
    [req0.requestId],
    'folded storage must retain S0 already-saved Allow and drop discarded S1 Reject with reused callId',
  );

  // Let S0 finish and confirm discardedSeqs is retired once pendingWrites drains to 0.
  writeFileSync(join(s.folder, '.done0'), '1');
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released once S0 finishes',
  );

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<string, {discardedSeqs?: Set<number>}>;
    }
  ).live;

  assert.equal(
    liveMap.get(thread.id)?.discardedSeqs,
    undefined,
    'discardedSeqs index must be retired once pending writes drain',
  );
});

test('cold-reopened thread rewind still preserves an earlier script approval via durable launch origin', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Cold reopen rewind durable origin',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 cold reopen',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-cold"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'await sh("echo cold-ok > cold-ok.txt");\n' +
        'return "done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // S0 asks and gets Allow AFTER Turn 2 finished, then finishes cleanly.
  writeFileSync(join(s.folder, '.go-cold'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'S0 approval.request',
  );

  const req0 = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req0.requestId,
    decision: 'approve',
  });

  await waitForFileContent(join(s.folder, 'cold-ok.txt'), 'cold-ok', 'S0 ran');
  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);

  // Simulate cold reopen / eviction (live map cleared, reloaded from durable storage).
  (s.ctx.threads as unknown as {live: Map<string, unknown>}).live.delete(
    thread.id,
  );

  await s.ctx.threads.rewind(thread.id, 1);
  await s.ctx.threads.flush(thread.id);

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.deepEqual(
    folded.events
      .filter(
        (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
          e.type === 'approval.request',
      )
      .map(e => e.requestId),
    [req0.requestId],
    'cold-reopened rewind must retain S0 approval.request from durable launch origin',
  );

  assert.deepEqual(
    folded.events
      .filter(
        (e): e is Extract<CoreEvent, {type: 'approval.resolved'}> =>
          e.type === 'approval.resolved',
      )
      .map(e => e.requestId),
    [req0.requestId],
    'cold-reopened rewind must retain S0 approval.resolved from durable launch origin',
  );
});

test('joining a shared folder card does not leak background origin to a later distinct-callId foreground approval', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-outside-share-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'hello-outside');
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Reused callId + shared folder join',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.client.on('event', e => {
    if (e.sessionId === thread.id) events.push(e);
  });

  t.after(unsub);

  // Turn 1 launches S0 and Turn 2 launches S1 targeting the same outside folder; S1 opens the shared folder card,
  // S0 joins it, and Turn 3 runs a distinct-callId foreground approval that must not inherit background origin.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Bg script opening outside folder card',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-f0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `try { await fs.read(${JSON.stringify(outsideFile)}); } catch {}\n` +
        'return "f0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2 launches a second background script S1 that will JOIN S0's open outside-folder card without emitting.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Bg script joining shared folder card',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-f1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `try { await fs.read(${JSON.stringify(outsideFile)}); } catch {}\n` +
        'return "f1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // Trigger S1 (Turn 2) FIRST -> opens shared folder card reqBg with Turn 2's launchSeq.
  writeFileSync(join(s.folder, '.go-f1'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'S1 opened shared folder card',
  );

  const reqBg = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.equal(reqBg.background, true);
  const turn1EndSeq = events.find(e => e.type === 'turn.finished')!.seq;
  assert.ok(
    reqBg.backgroundLaunchSeq !== undefined &&
      reqBg.backgroundLaunchSeq > turn1EndSeq,
    'S1 card initially carries Turn 2 launchSeq',
  );

  // Trigger S0 (Turn 1) -> joins S1's existing shared folder card without emitting a duplicate card or leaking
  // askingBgStop to Turn 3's distinct-callId foreground approval.
  const liveJoinMap = (
    s.ctx.threads as unknown as {
      live: Map<string, {approvalWaiters?: Map<string, Set<() => void>>}>;
    }
  ).live;

  writeFileSync(join(s.folder, '.go-f0'), '1');
  await waitFor(
    () =>
      (liveJoinMap.get(thread.id)?.approvalWaiters?.get(reqBg.requestId)
        ?.size ?? 0) >= 2,
    'S0 deterministically observed joining S1 shared folder card',
  );

  assert.equal(
    events.filter(e => e.type === 'approval.request').length,
    1,
    'joining an existing folder card must not emit a duplicate card',
  );

  // Turn 3 runs a FOREGROUND run_script with a DISTINCT provider callId (so reused callId cannot confound askEnd!).
  const origDoStream = s.model.doStream.bind(s.model);
  let nextToolCallId: string | undefined = 'call-fg-distinct';

  s.model.doStream = async opts => {
    const res = await origDoStream(opts);
    const id = nextToolCallId;
    nextToolCallId = undefined;
    if (!id) return res;

    return {
      ...res,
      stream: res.stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            controller.enqueue(
              chunk.type === 'tool-call' ? {...chunk, toolCallId: id} : chunk,
            );
          },
        }),
      ),
    };
  };

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Foreground script with distinct callId',
      code: 'await sh("echo fg-distinct > fg-distinct.txt"); return "fg-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 3 fg', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'approval.request').length === 2,
    'Turn 3 foreground approval.request emitted',
  );

  const reqFg = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request' && e.requestId !== reqBg.requestId,
  )!;

  assert.notEqual(
    reqFg.callId,
    reqBg.callId,
    'fixture must use a distinct provider callId for Turn 3 so reused callId does not confound askEnd',
  );

  assert.equal(
    reqFg.background,
    undefined,
    'joining a shared folder card must NOT leak background: true to a distinct-callId later foreground card',
  );

  assert.equal(
    reqFg.backgroundLaunchSeq,
    undefined,
    'joining a shared folder card must NOT leak backgroundLaunchSeq to an unrelated later foreground card',
  );

  // Reject both cards so Turn 3 completes, then rewind Turn 3: reqBg (joined by Turn 1 S0) stays in folded storage
  // while reqFg (from discarded Turn 3) is NOT carried across the edit.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: reqFg.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 3,
    'Turn 3 finished',
  );

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: reqBg.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);
  await s.ctx.threads.rewind(thread.id, 2);
  await s.ctx.threads.flush(thread.id);

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.some(
      e => e.type === 'approval.request' && e.requestId === reqFg.requestId,
    ),
    false,
    'unrelated Turn 3 foreground approval must not be carried across rewind(2)',
  );

  assert.equal(
    folded.events.some(
      e => e.type === 'approval.request' && e.requestId === reqBg.requestId,
    ),
    true,
    'earlier Turn 1 background approval must remain in folded storage after rewind(2)',
  );
});

test('rewind preserves a shared folder Allow opened by a discarded-turn script when an earlier retained script joined it', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-shared-rewind-'));
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'shared-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared rewind',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: retained background script S0 that will JOIN Turn 2's folder card and write its read result.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained S0 joining shared folder card',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-s0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("s0-result.txt", text.trim());\n' +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  const turn1EndSeq = events.find(e => e.type === 'turn.finished')!.seq;
  await s.ctx.threads.flush(thread.id);

  // Gate Turn 2's turn.finished save AND the later approval.resolved save.
  let holdTurn2End = false;
  let releaseTurn2End: (() => void) | undefined;
  let turn2EndHeld = false;
  let holdApprovalRes = false;
  let releaseApprovalRes: (() => void) | undefined;
  let approvalResHeld = false;
  let approvalResCommitted = false;
  let targetReadEntered = false;
  let readEnteredBeforeCommit = false;

  const liveSession = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
          } | null;
        }
      >;
    }
  ).live.get(thread.id)?.session;

  assert.ok(liveSession, 'Turn 1 session is live');
  const sandbox = liveSession.opts.sandbox;
  const origReadFile = sandbox.readFile.bind(sandbox);

  sandbox.readFile = async filePath => {
    if (filePath === outsideFile) {
      targetReadEntered = true;
      if (!approvalResCommitted) readEnteredBeforeCommit = true;
    }

    return origReadFile(filePath);
  };

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdTurn2End &&
      step.entries.some(e =>
        e.events?.some(
          ev => ev.type === 'turn.finished' && ev.seq > turn1EndSeq,
        ),
      )
    ) {
      holdTurn2End = false;
      turn2EndHeld = true;
      await new Promise<void>(resolve => {
        releaseTurn2End = resolve;
      });
    }

    const isApprovalResWrite =
      id === thread.id &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      );

    if (holdApprovalRes && isApprovalResWrite) {
      holdApprovalRes = false;
      approvalResHeld = true;
      await new Promise<void>(resolve => {
        releaseApprovalRes = resolve;
      });
    }

    const result = await origAppend(id, step);
    if (isApprovalResWrite) approvalResCommitted = true;

    return result;
  };

  t.after(() => {
    releaseTurn2End?.();
    releaseApprovalRes?.();
  });

  try {
    // Turn 2: discarded background script S1 that will OPEN the shared folder card.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Discarded S1 opening shared folder card',
        background: true,
        code:
          'for (let i = 0; i < 400; i++) {\n' +
          '  try { await fs.read(".go-s1"); break; }\n' +
          '  catch (e) {\n' +
          '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
          '    await new Promise(r => setTimeout(r, 15));\n' +
          '  }\n' +
          '}\n' +
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("s1-result.txt", text.trim());\n' +
          'return "s1-done";',
      },
    };

    holdTurn2End = true;
    await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
    await waitFor(() => turn2EndHeld, 'turn 2 turn.finished save held');

    // Queue rewind(1) behind the held Turn 2 save and observe actual queue registration on t.writeQueue.
    const liveMap = (
      s.ctx.threads as unknown as {
        live: Map<
          string,
          {
            pendingWrites: number;
            approvalWaiters?: Map<string, Set<() => void>>;
          }
        >;
      }
    ).live;

    const writesBeforeRewind = liveMap.get(thread.id)?.pendingWrites ?? 0;
    const rewindPromise = s.ctx.threads.rewind(thread.id, 1);
    await waitFor(
      () => (liveMap.get(thread.id)?.pendingWrites ?? 0) > writesBeforeRewind,
      'rewind(1) registered on t.writeQueue behind held Turn 2 save',
    );

    // While Turn 2's save is held and rewind(1) is queued:
    // 1. S1 (discarded turn) opens the shared folder card.
    writeFileSync(join(s.folder, '.go-s1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened shared folder card',
    );

    const reqFolder = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    // 2. S0 (retained Turn 1) joins S1's shared folder card.
    writeFileSync(join(s.folder, '.go-s0'), '1');
    await waitFor(
      () =>
        (liveMap.get(thread.id)?.approvalWaiters?.get(reqFolder.requestId)
          ?.size ?? 0) >= 2,
      'S0 joined S1 shared folder card',
    );

    // 3. Allow arrives via the real inbox path; hold its approval.resolved commit so we prove S0's read waits for it.
    holdApprovalRes = true;
    const sendPromise = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: reqFolder.requestId,
      decision: 'approve',
    });

    await waitFor(
      () =>
        events.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === reqFolder.requestId &&
            e.approved,
        ),
      'approval.resolved emitted',
    );

    // Release Turn 2's save so rewind(1) runs and atomically persists approval.resolved (held by our interceptor).
    releaseTurn2End?.();

    await waitFor(
      () => approvalResHeld,
      'approval.resolved save held during rewind',
    );

    assert.equal(
      approvalResCommitted,
      false,
      'approval.resolved persistence must still be incomplete while held',
    );

    assert.equal(
      targetReadEntered,
      false,
      'retained S0 must not enter sandbox.readFile(outsideFile) before approval.resolved commits',
    );

    releaseApprovalRes?.();
    await rewindPromise;
    await sendPromise;

    await waitForFileContent(
      join(s.folder, 's0-result.txt'),
      'shared-secret',
      'S0 read outside file only after durable Allow committed',
    );

    assert.equal(
      targetReadEntered,
      true,
      'retained S0 must enter sandbox.readFile(outsideFile) after commit',
    );

    assert.equal(
      readEnteredBeforeCommit,
      false,
      'sandbox.readFile(outsideFile) must not be entered before approval.resolved persistence completes',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released after S0 completed',
    );

    await s.ctx.threads.flush(thread.id);

    // Folded storage MUST retain the shared approval.request AND approval.resolved (approved: true),
    // while Turn 2's turn.started is cut!
    const folded = await s.ctx.store.loadThread(thread.id);
    assert.equal(
      folded.events.filter(e => e.type === 'turn.started').length,
      1,
      'Turn 2 must be cut in folded history',
    );

    assert.equal(
      folded.events.some(
        e =>
          e.type === 'approval.request' && e.requestId === reqFolder.requestId,
      ),
      true,
      'shared approval.request relied on by retained S0 must survive rewind in folded storage',
    );

    assert.equal(
      folded.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === reqFolder.requestId &&
          e.approved === true,
      ),
      true,
      'shared approval.resolved relied on by retained S0 must survive rewind in folded storage',
    );

    assert.equal(
      existsSync(join(s.folder, 's1-result.txt')),
      false,
      'discarded S1 must not write its result file after rewind',
    );
  } finally {
    releaseTurn2End?.();
    releaseApprovalRes?.();
  }
});

test('cold-reopened rewind preserves a shared folder Allow when the request committed before the earlier script joined', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-shared-cold-'));
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'cold.txt');
  writeFileSync(outsideFile, 'cold-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared cold reopen',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: earlier script S0 that will join Turn 2's already-committed folder card.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 joining after request commit',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-c0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("c0-result.txt", text.trim());\n' +
        'return "c0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2: later script S1 that opens the shared folder card first.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 opening before S0 joins',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-c1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("c1-result.txt", text.trim());\n' +
        'return "c1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // 1. S1 opens the shared folder card and we flush so approval.request is ALREADY COMMITTED in storage.
  writeFileSync(join(s.folder, '.go-c1'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'S1 opened shared folder card',
  );

  const reqFolder = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  await s.ctx.threads.flush(thread.id);

  // 2. Now S0 (Turn 1) joins the already-committed card.
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<string, {approvalWaiters?: Map<string, Set<() => void>>}>;
    }
  ).live;

  writeFileSync(join(s.folder, '.go-c0'), '1');
  await waitFor(
    () =>
      (liveMap.get(thread.id)?.approvalWaiters?.get(reqFolder.requestId)
        ?.size ?? 0) >= 2,
    'S0 joined already-committed shared folder card',
  );

  // 3. Allow arrives, both scripts finish, and lease releases.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: reqFolder.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'c0-result.txt'),
    'cold-secret',
    'S0 read outside file',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);

  // 4. Cold reopen: evict from live cache so rewind must rely solely on durable events loaded from storage.
  liveMap.delete(thread.id);

  // 5. Rewind to Turn 1 on the cold-reopened thread: the shared request + Allow used by Turn 1's S0 must survive.
  await s.ctx.threads.rewind(thread.id, 1);
  await s.ctx.threads.flush(thread.id);

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.some(
      e => e.type === 'approval.request' && e.requestId === reqFolder.requestId,
    ),
    true,
    'cold-reopened rewind must retain shared approval.request used by Turn 1 S0',
  );

  assert.equal(
    folded.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === reqFolder.requestId &&
        e.approved === true,
    ),
    true,
    'cold-reopened rewind must retain shared approval.resolved used by Turn 1 S0',
  );
});

test('cancelling an earlier waiter before Allow prevents rewind from keeping a discarded-turn shared folder Allow', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-shared-cancel-'));
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'cancel.txt');
  writeFileSync(outsideFile, 'only-turn2');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared cancelled waiter',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: earlier script S0 that will join Turn 2's card and then be cancelled before Allow.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 joining then cancelling',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-x0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("x0-result.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "x0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  const turn1EndSeq = events.find(e => e.type === 'turn.finished')!.seq;

  // Turn 2: later script S1 that opens the shared folder card and is the ONLY waiter left when Allow arrives.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 sole authorized waiter',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-x1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("x1-result.txt", text.trim());\n' +
        'return "x1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // 1. S1 opens the shared folder card.
  writeFileSync(join(s.folder, '.go-x1'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'S1 opened shared folder card',
  );

  const reqFolder = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  // 2. S0 (Turn 1) joins S1's shared folder card.
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          activeBgScripts: Map<() => void, {seq: number}>;
          approvalWaiters?: Map<string, Set<() => void>>;
        }
      >;
    }
  ).live;

  writeFileSync(join(s.folder, '.go-x0'), '1');
  await waitFor(
    () =>
      (liveMap.get(thread.id)?.approvalWaiters?.get(reqFolder.requestId)
        ?.size ?? 0) >= 2,
    'S0 joined S1 shared folder card',
  );

  // 3. Cancel S0 BEFORE Allow arrives, leaving only discarded-turn S1 waiting on the shared card.
  const s0Stop = Array.from(
    liveMap.get(thread.id)!.activeBgScripts.entries(),
  ).find(([, info]) => info.seq <= turn1EndSeq)?.[0];

  assert.ok(s0Stop, 'found Turn 1 S0 stop callback');
  s0Stop();

  await waitFor(
    () => !liveMap.get(thread.id)!.activeBgScripts.has(s0Stop),
    'cancelled S0 stopped before Allow',
  );

  // 4. Allow arrives and authorizes ONLY Turn 2's S1.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: reqFolder.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'x1-result.txt'),
    'only-turn2',
    'S1 completed after Allow',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);

  // 5. Rewind to Turn 1: because S0 cancelled before Allow, this decision authorized only Turn 2 and must be discarded.
  await s.ctx.threads.rewind(thread.id, 1);
  await s.ctx.threads.flush(thread.id);

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.some(
      e => e.type === 'approval.request' && e.requestId === reqFolder.requestId,
    ),
    false,
    'discarded-turn shared approval.request must not be retained after earlier waiter cancelled',
  );

  assert.equal(
    folded.events.some(
      e =>
        e.type === 'approval.resolved' && e.requestId === reqFolder.requestId,
    ),
    false,
    'discarded-turn shared approval.resolved must not be retained after earlier waiter cancelled',
  );

  assert.equal(
    existsSync(join(s.folder, 'x0-result.txt')),
    false,
    'cancelled S0 must not have written its result file',
  );
});

test('shared folder card seals recipients at the answer so a script arriving during commit opens a fresh card instead of joining', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-seal-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'seal.txt');
  writeFileSync(outsideFile, 'seal-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared card sealed at answer',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: earlier script S0 that will ask for outsideFile ONLY AFTER Turn 2's card has already been answered.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 arriving after answer',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-seal0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'await fs.write(".s0-seal-entering", "1");\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("seal0-result.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "seal0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  const turn1EndSeq = events.find(e => e.type === 'turn.finished')!.seq;
  await s.ctx.threads.flush(thread.id);

  let targetReadEntered = false;
  let waitForFolderEntered = 0;
  const sealSession = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
          } | null;
        }
      >;
    }
  ).live.get(thread.id)!.session!;

  const sealSandbox = sealSession.opts.sandbox;
  const origSealRead = sealSandbox.readFile.bind(sealSandbox);

  sealSandbox.readFile = async filePath => {
    if (filePath === outsideFile) targetReadEntered = true;

    return origSealRead(filePath);
  };

  const origSealWait = sealSession.approvals.waitForFolder.bind(
    sealSession.approvals,
  );

  sealSession.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir) waitForFolderEntered++;

    return origSealWait(dir, sig);
  };

  let holdTurn2End = false;
  let releaseTurn2End: (() => void) | undefined;
  let turn2EndHeld = false;
  let holdRes = false;
  let releaseRes: (() => void) | undefined;
  let resHeld = false;

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdTurn2End &&
      step.entries.some(e =>
        e.events?.some(
          ev => ev.type === 'turn.finished' && ev.seq > turn1EndSeq,
        ),
      )
    ) {
      holdTurn2End = false;
      turn2EndHeld = true;
      await new Promise<void>(resolve => {
        releaseTurn2End = resolve;
      });
    }

    if (
      id === thread.id &&
      holdRes &&
      step.entries.some(e => e.messageId !== undefined)
    ) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });
    }

    return origAppend(id, step);
  };

  t.after(() => {
    releaseTurn2End?.();
    releaseRes?.();
  });

  try {
    // Turn 2: later script S1 that opens the first shared folder card.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'S1 opening first card',
        background: true,
        code:
          'for (let i = 0; i < 400; i++) {\n' +
          '  try { await fs.read(".go-seal1"); break; }\n' +
          '  catch (e) {\n' +
          '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
          '    await new Promise(r => setTimeout(r, 15));\n' +
          '  }\n' +
          '}\n' +
          'try {\n' +
          `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          '  await fs.write("seal1-result.txt", text.trim());\n' +
          '} catch {}\n' +
          'return "seal1-done";',
      },
    };

    holdTurn2End = true;
    await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
    await waitFor(() => turn2EndHeld, 'turn 2 turn.finished save held');

    // Queue rewind(1) behind Turn 2's held save and observe actual queue registration.
    const liveMap = (
      s.ctx.threads as unknown as {
        live: Map<string, {pendingWrites: number}>;
      }
    ).live;

    const writesBeforeRewind = liveMap.get(thread.id)?.pendingWrites ?? 0;
    const rewindPromise = s.ctx.threads.rewind(thread.id, 1);
    await waitFor(
      () => (liveMap.get(thread.id)?.pendingWrites ?? 0) > writesBeforeRewind,
      'rewind(1) registered on t.writeQueue behind Turn 2 save',
    );

    // S1 (discarded turn) opens req1 while Turn 2's save and rewind(1) are pending.
    writeFileSync(join(s.folder, '.go-seal1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened first card',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    // Answer req1 (sealing its recipients synchronously at the answer) and hold its reply write.
    holdRes = true;
    const sendPromise = s.client.invoke('sendToThread', thread.id, {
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
            e.approved,
        ),
      'req1 approval.resolved emitted',
    );

    // Trigger retained Turn 1 S0 BEFORE releasing Turn 2's save (while rewind(1) is still queued, S1 is still alive,
    // and req1's save is still pending): observe S0 directly entering waitForFolder(outsideDir) and assert no early
    // prompt or sandbox read.
    const waitsBeforeS0 = waitForFolderEntered;
    writeFileSync(join(s.folder, '.go-seal0'), '1');
    await waitFor(
      () => waitForFolderEntered > waitsBeforeS0,
      'S0 directly entered approvals.waitForFolder while queued cut and req1 save are still held',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'late caller must wait for the sealed card save before opening a fresh prompt (while cut and save are held)',
    );

    assert.equal(
      targetReadEntered,
      false,
      'late caller must not read outsideFile while queued cut and req1 save are held',
    );

    // Release Turn 2's save so rewind(1) runs (stopping S1 and discarding req1), then hold req1's reply write:
    // S0 must STILL wait until req1's reply write finishes before opening a fresh prompt.
    releaseTurn2End?.();
    await rewindPromise;
    await waitFor(() => resHeld, 'req1 reply write held after rewind');

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'late caller must wait for the sealed card save before opening a fresh prompt (even after rewind stopped S1)',
    );

    assert.equal(
      targetReadEntered,
      false,
      'late caller must not read outsideFile while req1 reply write is held',
    );

    // Release req1's reply write: S0 rechecks authorization (one-time Allow left no rule) and opens fresh card req2.
    releaseRes?.();
    await sendPromise;

    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'S0 opened fresh card req2 after sealed req1 save completed',
    );

    const reqs = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

    const req2 = reqs[1]!;
    assert.notEqual(req2.requestId, req1.requestId);
    assert.equal(
      targetReadEntered,
      false,
      'S0 must not reuse discarded req1 Allow; it must wait on its own card req2',
    );

    // Reject req2 so S0 exits cleanly and the lease releases.
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'reject',
    });

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );

    await s.ctx.threads.flush(thread.id);

    const folded = await s.ctx.store.loadThread(thread.id);
    assert.equal(
      folded.events.some(
        e => e.type === 'approval.request' && e.requestId === req1.requestId,
      ),
      false,
      'discarded Turn 2 req1 approval.request must remain absent from folded storage',
    );

    assert.equal(
      folded.events.some(
        e => e.type === 'approval.resolved' && e.requestId === req1.requestId,
      ),
      false,
      'discarded Turn 2 req1 approval.resolved must remain absent from folded storage',
    );

    assert.equal(
      existsSync(join(s.folder, 'seal0-result.txt')),
      false,
      'rejected S0 must not have written seal0-result.txt',
    );
  } finally {
    releaseTurn2End?.();
    releaseRes?.();
  }
});

test('when an earlier background opener cancels leaving only a later foreground waiter, rewind discards the foreground-only Allow', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-shared-fgonly-'));
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'fgonly.txt');
  writeFileSync(outsideFile, 'fg-only-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared fg-only after opener cancels',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: background script S0 opens the shared folder card BEFORE Turn 1 finishes (so approval.request is in
  // the retained prefix `cut.events`), then will be cancelled before Allow.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 opener emitting in retained prefix then cancelling',
      background: true,
      code:
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("fg0-result.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "fg0-done";',
    },
  };

  // Hold Turn 1's second model call until S0 emits reqFolder so reqFolder.seq < turn1EndSeq (retained prefix).
  const origDoStream = s.model.doStream.bind(s.model);
  let turn1Calls = 0;
  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>(resolve => {
    releaseTurn1 = resolve;
  });

  s.model.doStream = async opts => {
    turn1Calls++;
    if (turn1Calls === 2) await turn1Gate;

    return origDoStream(opts);
  };

  t.after(() => releaseTurn1());

  try {
    const turn1Promise = s.ctx.startTurn(thread.id, {
      text: 'turn 1',
      attachments: [],
    });

    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S0 opened shared folder card before Turn 1 finished',
    );

    releaseTurn1();
    await turn1Promise;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 1,
      'turn 1 finished after reqFolder was emitted',
    );
  } finally {
    s.model.doStream = origDoStream;
    releaseTurn1();
  }

  const turn1EndSeq = events.find(e => e.type === 'turn.finished')!.seq;

  const reqFolder = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.ok(
    reqFolder.seq < turn1EndSeq,
    'reqFolder must be inside the retained Turn 1 prefix (seq < turn1EndSeq)',
  );

  assert.ok(
    reqFolder.backgroundLaunchSeq !== undefined &&
      reqFolder.backgroundLaunchSeq <= turn1EndSeq,
    'initial request carries Turn 1 opener launchSeq',
  );

  // 2. Turn 2 runs a FOREGROUND script that joins S0's open shared folder card.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Turn 2 foreground script joining S0 card',
      code:
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("fg2-result.txt", text.trim());\n' +
        'return "fg2-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2 fg', attachments: []});
  await waitFor(
    () => events.some(e => e.type === 'tool.started' && e.seq > reqFolder.seq),
    'Turn 2 foreground tool started',
  );

  // Wait until Turn 2's foreground script has joined folderCards (waiting count === 2).
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            approvals: {folderCards: Map<string, {waiting: number}>};
          } | null;
          activeBgScripts: Map<() => void, {seq: number}>;
        }
      >;
    }
  ).live;

  await waitFor(() => {
    const cards = liveMap.get(thread.id)?.session?.approvals.folderCards;

    return Array.from(cards?.values() ?? []).some(c => c.waiting === 2);
  }, 'Turn 2 foreground waiter joined S0 shared folder card');

  // 3. Cancel S0 BEFORE Allow: only Turn 2's foreground waiter remains on reqFolder!
  const s0Stop = Array.from(
    liveMap.get(thread.id)!.activeBgScripts.entries(),
  ).find(([, info]) => info.seq <= turn1EndSeq)?.[0];

  assert.ok(s0Stop, 'found Turn 1 S0 stop callback');
  s0Stop();

  await waitFor(
    () => !liveMap.get(thread.id)!.activeBgScripts.has(s0Stop),
    'cancelled S0 stopped before Allow',
  );

  // 4. Allow arrives and authorizes ONLY Turn 2's foreground script.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: reqFolder.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'fg2-result.txt'),
    'fg-only-secret',
    'Turn 2 foreground script completed after Allow',
  );

  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'Turn 2 finished',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );

  await s.ctx.threads.flush(thread.id);

  const resolvedEv = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.resolved'}> =>
      e.type === 'approval.resolved' && e.requestId === reqFolder.requestId,
  );

  assert.equal(
    resolvedEv?.backgroundLaunchSeq,
    null,
    'approval.resolved must explicitly record null when all background waiters left before the answer',
  );

  // 5. Cold reopen (evict from live cache) and rewind to Turn 1: because no background recipient remained at Allow,
  // rewind must NOT fall back to approval.request.backgroundLaunchSeq; the foreground-only Allow is discarded while
  // the retained-prefix request stays and receives a closing rejection (`approved: false`).
  liveMap.delete(thread.id);
  await s.ctx.threads.rewind(thread.id, 1);
  await s.ctx.threads.flush(thread.id);

  const folded = await s.ctx.store.loadThread(thread.id);
  assert.equal(
    folded.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === reqFolder.requestId &&
        e.approved === true,
    ),
    false,
    'foreground-only shared Allow after opener cancelled must not be carried across rewind(1)',
  );

  assert.equal(
    folded.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === reqFolder.requestId &&
        e.approved === false,
    ),
    true,
    'retained-prefix approval.request whose opener cancelled must be closed as rejected rather than left as a dead card',
  );

  assert.equal(
    existsSync(join(s.folder, 'fg0-result.txt')),
    false,
    'cancelled S0 must not have written fg0-result.txt',
  );
});

test('late caller waits for a sealed shared folder card save before using a just-remembered Allow rule', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-rem-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'rem.txt');
  writeFileSync(outsideFile, 'remembered-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Shared remembered rule waits on save',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: earlier script S0 that asks for outsideFile AFTER req1 is answered with remember: req1.suggest.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 waiting for remembered rule save',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-rem0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'await fs.write(".s0-rem-entering", "1");\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("rem0-result.txt", text.trim());\n' +
        'return "rem0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2: timely foreground script S1 that opens req1 with a remember suggestion.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 opening timely card for remembered Allow',
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-rem1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("rem1-result.txt", text.trim());\n' +
        'return "rem1-done";',
    },
  };

  const turn2Promise = s.ctx.startTurn(thread.id, {
    text: 'turn 2',
    attachments: [],
  });

  let holdRes = false;
  let releaseRes: (() => void) | undefined;
  let resHeld = false;
  let resCommitted = false;
  let targetReadEntered = false;
  let readEnteredBeforeCommit = false;

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
          } | null;
        }
      >;
    }
  ).live;

  const remSession = liveMap.get(thread.id)!.session!;
  const remSandbox = remSession.opts.sandbox;
  const origRemRead = remSandbox.readFile.bind(remSandbox);

  remSandbox.readFile = async filePath => {
    if (filePath === outsideFile) {
      targetReadEntered = true;
      if (!resCommitted) readEnteredBeforeCommit = true;
    }

    return origRemRead(filePath);
  };

  let remWaitEntered = 0;
  const origRemWait = remSession.approvals.waitForFolder.bind(
    remSession.approvals,
  );

  remSession.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir) remWaitEntered++;

    return origRemWait(dir, sig);
  };

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    const isRes =
      id === thread.id &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      );

    if (holdRes && isRes) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });
    }

    const result = await origAppend(id, step);
    if (isRes) resCommitted = true;

    return result;
  };

  t.after(() => releaseRes?.());

  try {
    writeFileSync(join(s.folder, '.go-rem1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.ok(
      req1.suggest && req1.suggest.length > 0,
      'external folder approval must include a remember rule suggestion',
    );

    holdRes = true;
    const sendPromise = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
      remember: req1.suggest,
    });

    await waitFor(() => resHeld, 'req1 remembered approval.resolved save held');

    // Trigger S0 while req1's save is held: observe S0 directly entering waitForFolder(outsideDir) and assert no
    // early sandbox.readFile or duplicate prompt before commit.
    const remWaitsBeforeS0 = remWaitEntered;
    writeFileSync(join(s.folder, '.go-rem0'), '1');
    await waitFor(
      () => remWaitEntered > remWaitsBeforeS0,
      'S0 directly entered approvals.waitForFolder while remembered Allow save held',
    );

    assert.equal(
      targetReadEntered,
      false,
      'late caller must not use a just-remembered Allow rule before the sealed card save completes',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'no duplicate prompt while waiting on sealed remembered Allow save',
    );

    releaseRes?.();
    await sendPromise;

    // After save completes, S0 rechecks authorization, uses the remembered rule without prompting again, and finishes.
    await waitForFileContent(
      join(s.folder, 'rem0-result.txt'),
      'remembered-secret',
      'S0 read outsideFile using remembered rule after commit',
    );

    await waitForFileContent(
      join(s.folder, 'rem1-result.txt'),
      'remembered-secret',
      'S1 read outsideFile after commit',
    );

    assert.equal(
      readEnteredBeforeCommit,
      false,
      'sandbox.readFile(outsideFile) must not execute before remembered Allow save commits',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'remembered rule must satisfy S0 after save without opening a second prompt',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );

    await turn2Promise;
  } finally {
    releaseRes?.();
  }
});

test('a failed approval save on a sealed shared folder card refuses waiting late callers without pinning folderCards', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-savefail-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'must-not-read');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Sealed save failure refuses late caller',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: S0 will ask for outsideFile while S1's remembered Allow save is held and then fails.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 waiting on failing save',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-sf0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("sf0-result.txt", text.trim());\n' +
        '} catch {\n' +
        '  await fs.write("sf0-refused.txt", "refused");\n' +
        '}\n' +
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-sf0-retry"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text2 = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("sf0-retry-result.txt", text2.trim());\n' +
        '} catch {\n' +
        '  await fs.write("sf0-retry-blocked.txt", "blocked");\n' +
        '}\n' +
        'return "sf0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2: S1 opens req1 for outsideDir.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 opening card whose save fails',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-sf1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("sf1-result.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "sf1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  let holdFail = false;
  let releaseFail: (() => void) | undefined;
  let failHeld = false;
  let targetReadEntered = false;
  let waitEntered = 0;

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
            approvals: {
              folderCards: Map<string, unknown>;
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
          } | null;
        }
      >;
    }
  ).live;

  const sfSession = liveMap.get(thread.id)!.session!;
  const origSfRead = sfSession.opts.sandbox.readFile.bind(
    sfSession.opts.sandbox,
  );

  sfSession.opts.sandbox.readFile = async filePath => {
    if (filePath === outsideFile) targetReadEntered = true;

    return origSfRead(filePath);
  };

  const origSfWait = sfSession.approvals.waitForFolder.bind(
    sfSession.approvals,
  );

  sfSession.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir) waitEntered++;

    return origSfWait(dir, sig);
  };

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdFail &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      )
    ) {
      holdFail = false;
      failHeld = true;
      await new Promise<void>(resolve => {
        releaseFail = resolve;
      });

      // Simulate a storage append failure so ThreadRegistry.saved() rejects!
      throw new Error('simulated approval append failure');
    }

    return origAppend(id, step);
  };

  t.after(() => releaseFail?.());

  try {
    writeFileSync(join(s.folder, '.go-sf1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.equal(
      req1.suggest,
      undefined,
      'late background folder card must be one-time (no remember suggestion)',
    );

    holdFail = true;
    const sendPromise = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
      remember: [
        {decision: 'allow', match: {kind: 'external', directory: outsideDir}},
      ],
    });

    await waitFor(() => failHeld, 'req1 failing approval save held');

    const waitsBeforeS0 = waitEntered;
    writeFileSync(join(s.folder, '.go-sf0'), '1');
    await waitFor(
      () => waitEntered > waitsBeforeS0,
      'S0 entered waitForFolder while failing save held',
    );

    // Fail the approval save: S0 must be refused (NOT read outsideFile via the in-memory remembered rule),
    // and folderCards must be cleaned up (not pinned).
    releaseFail?.();
    await sendPromise;

    await waitForFileContent(
      join(s.folder, 'sf0-refused.txt'),
      'refused',
      'S0 refused after sealed card save failed',
    );

    assert.equal(
      targetReadEntered,
      false,
      'late caller must not read outsideFile when the sealed card save fails',
    );

    assert.equal(
      existsSync(join(s.folder, 'sf0-result.txt')),
      false,
      'late caller must not write result file after failed save',
    );

    assert.equal(
      sfSession.approvals.folderCards.size,
      0,
      'failed sealed card must be removed from folderCards rather than pinned',
    );

    // Retry AFTER cleanup: because the failed approval save must NOT have published the remembered grant,
    // S0's retry cannot authorize from saved rules — it must open a fresh approval card instead of reading.
    writeFileSync(join(s.folder, '.go-sf0-retry'), '1');
    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'retry after failed save must prompt instead of authorizing via a leftover remembered grant',
    );

    assert.equal(
      targetReadEntered,
      false,
      'retry after failed save must still not read outsideFile',
    );

    assert.equal(
      existsSync(join(s.folder, 'sf0-retry-result.txt')),
      false,
      'retry after failed save must not write retry result file',
    );

    const req2 = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )[1]!;

    // Reject the fresh retry card so S0 finishes cleanly.
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'reject',
    });

    await waitForFileContent(
      join(s.folder, 'sf0-retry-blocked.txt'),
      'blocked',
      'S0 retry cleanly blocked after rejecting fresh card',
    );
  } finally {
    writeFileSync(join(s.folder, '.go-sf0-retry'), '1');
    releaseFail?.();
  }
});

test('spawned child session waits for parent sealed folder card on both one-time and remembered Allow paths', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-child-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'child.txt');
  writeFileSync(outsideFile, 'child-secret');

  const outsideDir2 = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-child2-')),
  );

  t.after(() => rmSync(outsideDir2, {recursive: true, force: true}));
  const outsideFile2 = join(outsideDir2, 'child2.txt');
  writeFileSync(outsideFile2, 'child2-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Child session respects parent sealed folder card',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: launch S1 to open a parent folder card for outsideDir.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Parent S1 opening folder card',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-ch1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `await fs.read(${JSON.stringify(outsideFile)});\n` +
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-ch1-exit"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'return "ch1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  let holdRes = false;
  let releaseRes: (() => void) | undefined;
  let resHeld = false;
  let resCommitted = false;

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    const isRes =
      id === thread.id &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      );

    if (holdRes && isRes) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });
    }

    const result = await origAppend(id, step);
    if (isRes) resCommitted = true;

    return result;
  };

  t.after(() => releaseRes?.());

  const liveSession = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {
              sandbox: {readFile: (p: string) => Promise<string>};
            };
            tools: unknown;
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
            spawn: (opts: {
              id: string;
              policy: string;
              maxSteps: number;
              tools: unknown;
              role: {intro: string; howToWork: string};
              history: unknown[];
              firstSeq: number;
              onEvent: () => void;
            }) => unknown;
          } | null;
        }
      >;
    }
  ).live.get(thread.id)!.session!;

  let parentWaits = 0;
  const origParentWait = liveSession.approvals.waitForFolder.bind(
    liveSession.approvals,
  );

  liveSession.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir || dir === outsideDir2) parentWaits++;

    return origParentWait(dir, sig);
  };

  try {
    // Sub-case A: one-time Allow on parent card -> child session must wait on parent's sealed save before prompting.
    writeFileSync(join(s.folder, '.go-ch1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'parent S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    holdRes = true;
    const send1 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
    });

    await waitFor(() => resHeld, 'req1 one-time Allow save held');

    const origCall = s.model.call;
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Child reading outsideFile',
        code: `await fs.read(${JSON.stringify(outsideFile)}); return "child-ok";`,
      },
    };

    const childTools = {
      run_script: (liveSession.tools as Record<string, unknown>).run_script,
    };

    const childHandle = liveSession.spawn({
      id: 'child-1',
      policy: 'auto',
      maxSteps: 5,
      tools: childTools,
      role: {intro: 'Worker', howToWork: 'Read files as asked.'},
      history: [],
      firstSeq: 1000,
      onEvent: () => {},
    }) as {run: (text: string) => Promise<unknown>};

    const waitsBeforeChild1 = parentWaits;
    const childRun1 = childHandle.run('read outside');
    await waitFor(
      () => parentWaits > waitsBeforeChild1,
      'child session entered parent waitForFolder while one-time Allow save held',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'child must not emit a fresh prompt while parent sealed card save is still held',
    );

    // Release parent req1 save: child now rechecks (one-time Allow left no rule) and opens fresh card req2.
    releaseRes?.();
    await send1;

    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'child opened fresh card req2 after parent one-time Allow save completed',
    );

    const req2 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request' && e.requestId !== req1.requestId,
    )!;

    // Reject req2 so child-1 finishes cleanly, then run Sub-case B on a fresh folder `outsideDir2` with a remembered
    // Allow rule so `sandbox.allowFolder(outsideDir)` from Sub-case A cannot mask Sub-case B.
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'reject',
    });

    await childRun1;

    // Sub-case B: child-2a opens req3 for outsideDir2, we answer req3 WITH remember: req3.suggest while holding its
    // save, and child-2b requests outsideFile2 while req3's save is held!
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Child 2a opening card for outsideDir2',
        code: `await fs.read(${JSON.stringify(outsideFile2)}); return "child2a-ok";`,
      },
    };

    const childHandle2a = liveSession.spawn({
      id: 'child-2a',
      policy: 'auto',
      maxSteps: 5,
      tools: childTools,
      role: {intro: 'Worker', howToWork: 'Read files as asked.'},
      history: [],
      firstSeq: 2000,
      onEvent: () => {},
    }) as {run: (text: string) => Promise<unknown>};

    const childRun2a = childHandle2a.run('open outsideDir2 card');
    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 3,
      'child-2a opened req3 for outsideDir2',
    );

    const req3 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request' &&
        e.requestId !== req1.requestId &&
        e.requestId !== req2.requestId,
    )!;

    resHeld = false;
    resCommitted = false;
    holdRes = true;
    const send3 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req3.requestId,
      decision: 'approve',
      remember: req3.suggest,
    });

    await waitFor(() => resHeld, 'req3 remembered Allow save held');

    let child2ReadBeforeCommit = false;
    let child2ReadEntered = false;
    const origChildSandboxRead = liveSession.opts.sandbox.readFile.bind(
      liveSession.opts.sandbox,
    );

    liveSession.opts.sandbox.readFile = async p => {
      if (p === outsideFile2) {
        child2ReadEntered = true;
        if (!resCommitted) child2ReadBeforeCommit = true;
      }

      return origChildSandboxRead(p);
    };

    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Child 2b reading outsideFile2 with remembered rule',
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile2)});\n` +
          'await fs.write("child2b-result.txt", text.trim());\n' +
          'return "child2b-ok";',
      },
    };

    const childHandle2 = liveSession.spawn({
      id: 'child-2b',
      policy: 'auto',
      maxSteps: 5,
      tools: childTools,
      role: {intro: 'Worker', howToWork: 'Read files as asked.'},
      history: [],
      firstSeq: 3000,
      onEvent: () => {},
    }) as {run: (text: string) => Promise<unknown>};

    const waitsBeforeChild2 = parentWaits;
    const childRun2 = childHandle2.run('read outside2 with remembered rule');
    await waitFor(
      () => parentWaits > waitsBeforeChild2,
      'second child entered parent waitForFolder while remembered Allow save held',
    );

    assert.equal(
      child2ReadEntered,
      false,
      'child must not use parent just-remembered Allow rule before parent save completes',
    );

    // Release req3 save: both children finish, child-2b uses remembered rule without opening a 4th card!
    releaseRes?.();
    await send3;
    await childRun2a;
    await childRun2;
    s.model.call = origCall;

    assert.equal(
      child2ReadBeforeCommit,
      false,
      'child sandbox.readFile must not run before parent remembered Allow commits',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      3,
      'child-2b must use remembered rule after save without opening a 4th card',
    );

    await waitForFileContent(
      join(s.folder, 'child2b-result.txt'),
      'child2-secret',
      'child-2b must actually read outsideFile2 after parent remembered Allow commits',
    );
  } finally {
    writeFileSync(join(s.folder, '.go-ch1-exit'), '1');
    releaseRes?.();
  }
});

test('rewind closing a cancelled retained-prefix card while another retained approval write is pending preserves monotonic order in memory and storage', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = mkdtempSync(join(tmpdir(), 'boxy-shared-order-'));
  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'order.txt');
  writeFileSync(outsideFile, 'order-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Rewind close ordered after pending retained approval',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: retained S_keep that will ask R2 later.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Turn 1 retained S_keep asking R2 later',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-ord-keep"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'await sh("printf keep-ok > keep-ok.txt");\n' +
        'return "keep-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1 keep', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2: S0 emits R1 BEFORE Turn 2 finishes (so R1 is in the retained prefix for rewind(2)).
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Turn 2 S0 emitting R1 inside retained prefix',
      background: true,
      code:
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("ord0-result.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "ord0-done";',
    },
  };

  const origDoStream = s.model.doStream.bind(s.model);
  let t2Calls = 0;
  let releaseT2!: () => void;
  const t2Gate = new Promise<void>(resolve => {
    releaseT2 = resolve;
  });

  s.model.doStream = async opts => {
    t2Calls++;
    if (t2Calls === 2) await t2Gate;

    return origDoStream(opts);
  };

  t.after(() => releaseT2());

  try {
    const t2Promise = s.ctx.startTurn(thread.id, {
      text: 'turn 2 opener',
      attachments: [],
    });

    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S0 opened R1 before Turn 2 finished',
    );

    releaseT2();
    await t2Promise;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 2,
      'turn 2 finished after R1 emitted',
    );
  } finally {
    s.model.doStream = origDoStream;
    releaseT2();
  }

  const turn2EndSeq = events.filter(e => e.type === 'turn.finished')[1]!.seq;
  const reqR1 = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.ok(reqR1.seq < turn2EndSeq, 'R1 is inside Turn 2 retained prefix');

  let holdTurn3End = false;
  let releaseTurn3End: (() => void) | undefined;
  let turn3EndHeld = false;
  let holdR2Res = false;
  let releaseR2Res: (() => void) | undefined;
  let r2ResHeld = false;
  let reqR2Id: string | undefined;

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdTurn3End &&
      step.entries.some(e =>
        e.events?.some(
          ev => ev.type === 'turn.finished' && ev.seq > turn2EndSeq,
        ),
      )
    ) {
      holdTurn3End = false;
      turn3EndHeld = true;
      await new Promise<void>(resolve => {
        releaseTurn3End = resolve;
      });
    }

    if (
      id === thread.id &&
      holdR2Res &&
      reqR2Id &&
      step.entries.some(
        e =>
          e.kind === 'answer' &&
          (e.messageId !== undefined ||
            e.events?.some(
              ev => ev.type === 'approval.resolved' && ev.requestId === reqR2Id,
            )),
      )
    ) {
      holdR2Res = false;
      r2ResHeld = true;
      await new Promise<void>(resolve => {
        releaseR2Res = resolve;
      });
    }

    return origAppend(id, step);
  };

  t.after(() => {
    releaseTurn3End?.();
    releaseR2Res?.();
  });

  try {
    // Turn 3 (discarded): foreground script joins R1; cancel S0 before Allow; hold Turn 3's turn.finished save.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Turn 3 foreground joining R1',
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("ord3-result.txt", text.trim());\n' +
          'return "ord3-done";',
      },
    };

    holdTurn3End = true;
    await s.ctx.startTurn(thread.id, {text: 'turn 3 fg', attachments: []});

    const liveMap = (
      s.ctx.threads as unknown as {
        live: Map<
          string,
          {
            pendingWrites: number;
            session: {
              approvals: {folderCards: Map<string, {waiting: number}>};
            } | null;
            activeBgScripts: Map<() => void, {seq: number}>;
          }
        >;
      }
    ).live;

    await waitFor(() => {
      const cards = liveMap.get(thread.id)?.session?.approvals.folderCards;

      return Array.from(cards?.values() ?? []).some(c => c.waiting === 2);
    }, 'Turn 3 foreground waiter joined R1');

    // Cancel S0 (Turn 2 opener) so only Turn 3 foreground waiter remains on R1.
    const turn1EndSeq = events.filter(e => e.type === 'turn.finished')[0]!.seq;
    const s0Stop = Array.from(
      liveMap.get(thread.id)!.activeBgScripts.entries(),
    ).find(
      ([, info]) => info.seq > turn1EndSeq && info.seq <= turn2EndSeq,
    )?.[0];

    assert.ok(s0Stop, 'found Turn 2 S0 stop callback');
    s0Stop();
    await waitFor(
      () => !liveMap.get(thread.id)!.activeBgScripts.has(s0Stop),
      'S0 stopped before R1 Allow',
    );

    // Answer R1 (authorizing only Turn 3 foreground -> backgroundLaunchSeq: null), Turn 3 finishes and holds its save.
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: reqR1.requestId,
      decision: 'approve',
    });

    await waitFor(() => turn3EndHeld, 'Turn 3 turn.finished save held');

    // Queue rewind(2) behind Turn 3's held save and observe queue registration.
    const writesBeforeRewind = liveMap.get(thread.id)?.pendingWrites ?? 0;
    const rewindPromise = s.ctx.threads.rewind(thread.id, 2);
    await waitFor(
      () => (liveMap.get(thread.id)?.pendingWrites ?? 0) > writesBeforeRewind,
      'rewind(2) registered on t.writeQueue',
    );

    // Switch policy to 'ask' so Turn 1's retained S_keep asks R2, and Allow R2 while Turn 3's save is STILL held
    // (so R2's request + Allow are queued BEHIND rewind(2) in t.writeQueue).
    applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});
    writeFileSync(join(s.folder, '.go-ord-keep'), '1');
    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'retained S_keep opened R2',
    );

    const reqR2 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request' && e.requestId !== reqR1.requestId,
    )!;

    reqR2Id = reqR2.requestId;
    holdR2Res = true;
    const sendR2 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: reqR2.requestId,
      decision: 'approve',
    });

    await waitFor(
      () =>
        events.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === reqR2.requestId &&
            e.approved,
        ),
      'R2 approval.resolved emitted',
    );

    // Release Turn 3's save -> rewind(2) runs and atomically persists BOTH retained R2 AND R1's closing rejection
    // in the rewind LogEntry, while R2's queued inbox-ack append is still held behind rewind(2).
    releaseTurn3End?.();
    await rewindPromise;
    await waitFor(
      () => r2ResHeld,
      'R2 post-rewind inbox-ack write held after rewind returned',
    );

    // Immediately when rewind(2) reports success (BEFORE flush and while R2's inbox-ack write is still held),
    // an independent durable read must ALREADY see both R2 and R1's closing rejection in strictly ascending order!
    const immediateDurable = await s.ctx.store.loadThread(thread.id);

    for (let i = 1; i < immediateDurable.events.length; i++) {
      assert.ok(
        immediateDurable.events[i]!.seq > immediateDurable.events[i - 1]!.seq,
        `immediate durable read after rewind must be strictly ascending (${immediateDurable.events[i - 1]!.seq} -> ${immediateDurable.events[i]!.seq})`,
      );
    }

    assert.equal(
      immediateDurable.events.some(
        e => e.type === 'approval.request' && e.requestId === reqR2.requestId,
      ),
      true,
      'immediate durable read after rewind must already include R2 approval.request',
    );

    assert.equal(
      immediateDurable.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === reqR2.requestId &&
          e.approved === true,
      ),
      true,
      'immediate durable read after rewind must already include R2 approval.resolved (approved: true)',
    );

    assert.equal(
      immediateDurable.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === reqR1.requestId &&
          e.approved === false,
      ),
      true,
      'immediate durable read after rewind must already include R1 closing rejection (no partial cut)',
    );

    assert.equal(
      immediateDurable.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === reqR1.requestId &&
          e.approved === true,
      ),
      false,
      'immediate durable read after rewind must discard R1 foreground-only approved: true',
    );

    // Before R2's inbox-ack write commits, S_keep must NOT have executed its command!
    assert.equal(
      existsSync(join(s.folder, 'keep-ok.txt')),
      false,
      'retained S_keep must not execute before R2 Allow write queue settles',
    );

    releaseR2Res?.();
    await sendR2;

    await waitForFileContent(
      join(s.folder, 'keep-ok.txt'),
      'keep-ok',
      'retained S_keep completed after R2 Allow committed',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );

    await s.ctx.threads.flush(thread.id);

    // Verify strictly ascending seq order AND presence of R2 + R1 closure in BOTH live memory and reloaded storage!
    const liveEvents = s.ctx.threads.cachedEvents(thread.id) ?? [];
    const reloaded = await s.ctx.store.loadThread(thread.id);

    for (const [label, list] of [
      ['live', liveEvents],
      ['reloaded', reloaded.events],
    ] as const) {
      for (let i = 1; i < list.length; i++) {
        assert.ok(
          list[i]!.seq > list[i - 1]!.seq,
          `${label} transcript must be strictly ascending in seq (${list[i - 1]!.seq} -> ${list[i]!.seq})`,
        );
      }

      assert.equal(
        list.some(
          e => e.type === 'approval.request' && e.requestId === reqR2.requestId,
        ),
        true,
        `${label} transcript must retain R2 approval.request`,
      );

      assert.equal(
        list.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === reqR2.requestId &&
            e.approved === true,
        ),
        true,
        `${label} transcript must retain R2 approval.resolved (approved: true)`,
      );

      assert.equal(
        list.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === reqR1.requestId &&
            e.approved === true,
        ),
        false,
        `${label} transcript must discard R1 foreground-only approved: true`,
      );

      assert.equal(
        list.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === reqR1.requestId &&
            e.approved === false,
        ),
        true,
        `${label} transcript must include R1 closing rejection`,
      );
    }
  } finally {
    releaseTurn3End?.();
    releaseR2Res?.();
  }
});

test('forking a thread with an open background approval closes the copied card immediately and after reload while keeping the source card answerable', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'ask'});

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Fork source',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1 launches background script that opens an approval after Turn 1 finishes.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Bg script before fork',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-fork"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'await sh("printf fork-ok > fork-ok.txt");\n' +
        'return "fork-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-fork'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'bg approval opened on source thread',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.equal(req.background, true);

  // Turn 2 completes while req is STILL open on the source thread.
  s.model.call = undefined;
  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  // Fork at Turn 2 via the real RPC handler: the copied snapshot includes Turn 1's unresolved approval.request.
  await s.client.invoke('forkThread', thread.id, 2);
  const fork = s.ctx.store.threads.find(th => th.id !== thread.id);

  assert.ok(fork, 'fork thread created');

  // 1. Immediately after forkThread (from seedFork in-memory snapshot), the copied card must already be closed.
  const immediateEvents = s.ctx.threads.cachedEvents(fork.id) ?? [];
  assert.equal(
    immediateEvents.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === req.requestId &&
        e.approved === false,
    ),
    true,
    'fork immediate snapshot must close copied unresolved background approval',
  );

  // 2. After flush + reload from storage, the fork transcript still has the copied card closed.
  await s.ctx.threads.flush(fork.id);
  const reloadedFork = await s.ctx.store.loadThread(fork.id);
  assert.equal(
    reloadedFork.events.some(
      e =>
        e.type === 'approval.resolved' &&
        e.requestId === req.requestId &&
        e.approved === false,
    ),
    true,
    'fork persisted snapshot must keep copied background approval closed after reload',
  );

  // 3. Meanwhile, the source thread's live background card remains answerable and runs its command on Allow.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'approve',
  });

  await waitForFileContent(
    join(s.folder, 'fork-ok.txt'),
    'fork-ok',
    'source thread card remained answerable after fork',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'source lease released',
  );
});

test('synchronous waitForFolder and forwarded shareFolderCard prevent stale rule reads and redundant prompts across sealed saves', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-stale-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'stale.txt');
  writeFileSync(outsideFile, 'stale-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Synchronous waitForFolder and forwarded rule recheck',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 opening timely shared folder card',
      code:
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("stale-s1.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  let holdRes = false;
  let releaseRes: (() => void) | undefined;
  let resHeld = false;
  let resCommitted = false;

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdRes &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      )
    ) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });

      const out = await origAppend(id, step);
      resCommitted = true;

      return out;
    }

    return origAppend(id, step);
  };

  t.after(() => releaseRes?.());

  try {
    const turn1Promise = s.ctx.startTurn(thread.id, {
      text: 'turn 1',
      attachments: [],
    });

    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.ok(req1.suggest?.length, 'req1 has remember suggestion');

    const liveSession = (
      s.ctx.threads as unknown as {
        live: Map<
          string,
          {
            session: {
              opts: {permissions?: {rules: () => readonly unknown[]}};
              approvals: {
                waitForFolder: (
                  dir: string,
                  sig?: AbortSignal,
                ) => Promise<unknown> | null;
                request: (
                  gate: {
                    decision: 'ask';
                    action: {kind: 'external'; path: string; directory: string};
                  },
                  callId: string,
                ) => Promise<{approved: boolean}>;
              };
            } | null;
          }
        >;
      }
    ).live.get(thread.id)!.session!;

    // 1. While req1 is open (not yet sealed), waitForFolder returns synchronous null (no microtask yield).
    assert.equal(
      liveSession.approvals.waitForFolder(outsideDir),
      null,
      'waitForFolder must return synchronous null while card is open so no microtask gap precedes checkRules',
    );

    // 2. Answer timely req1 with remember while holding its durable save: waitForFolder must return a
    // Promise blocking late/forwarded callers until save commits.
    holdRes = true;
    const send1 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
      remember: req1.suggest,
    });

    await waitFor(() => resHeld, 'req1 remembered Allow save held');

    assert.ok(
      liveSession.approvals.waitForFolder(outsideDir) !== null,
      'waitForFolder must return a pending Promise while sealed card save is held',
    );

    // 3. Forwarded admission (as used by spawned child sessions via askApproval -> parent approvals.request ->
    // shareFolderCard) arriving while the card is sealed must wait for the save, then recheck rules and grant
    // without opening a redundant 2nd card.
    let forwardedSettledBeforeCommit = false;
    const forwardedPromise = liveSession.approvals
      .request(
        {
          decision: 'ask',
          action: {kind: 'external', path: outsideFile, directory: outsideDir},
        },
        'forwarded-child-call',
      )
      .then(outcome => {
        if (!resCommitted) forwardedSettledBeforeCommit = true;

        return outcome;
      });

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'forwarded call while card is sealed must not open a 2nd card before save completes',
    );

    let unsubRedundant: (() => void) | undefined;
    const redundantPrompt = new Promise<never>((_, reject) => {
      const check = () => {
        const count = events.filter(e => e.type === 'approval.request').length;

        if (count > 1) {
          reject(
            new assert.AssertionError({
              message:
                'forwarded call must recheck rules after save instead of opening a redundant 2nd card',
              actual: count,
              expected: 1,
            }),
          );
        }
      };

      unsubRedundant = s.ctx.events.subscribe((name, payload) => {
        if (
          name === 'event' &&
          (payload as CoreEvent).sessionId === thread.id &&
          (payload as CoreEvent).type === 'approval.request'
        ) {
          check();
        }
      });

      check();
    });

    releaseRes?.();
    await send1;

    let forwardedOutcome: {approved: boolean};

    try {
      forwardedOutcome = await Promise.race([
        forwardedPromise,
        redundantPrompt,
      ]);
    } finally {
      unsubRedundant?.();
    }

    assert.equal(
      forwardedSettledBeforeCommit,
      false,
      'forwarded call must not resolve before sealed card save commits',
    );

    assert.equal(
      forwardedOutcome.approved,
      true,
      'forwarded call must be approved via the newly saved remembered rule',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'forwarded call must recheck rules after save instead of opening a redundant 2nd card',
    );

    await waitForFileContent(
      join(s.folder, 'stale-s1.txt'),
      'stale-secret',
      'S1 completed after save',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );

    await turn1Promise;
  } finally {
    releaseRes?.();
  }
});

test('a remembered shared folder Allow discarded by rewind does not install a grant when its inbox ack commits', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-discard-rem-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'discard-rem.txt');
  writeFileSync(outsideFile, 'must-not-grant');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Discarded remembered folder Allow',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: retained S0 waits for .go-drem0, then reads outsideFile.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retained S0',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-drem0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        '  await fs.write("drem0-result.txt", text.trim());\n' +
        '} catch {\n' +
        '  await fs.write("drem0-rejected.txt", "rejected");\n' +
        '}\n' +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  const turn1EndSeq = events.filter(e => e.type === 'turn.finished')[0]!.seq;
  await s.ctx.threads.flush(thread.id);

  let targetReadEntered = false;
  let waitEntered = 0;
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          pendingWrites: number;
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
          } | null;
        }
      >;
    }
  ).live;

  const session = liveMap.get(thread.id)!.session!;
  const origRead = session.opts.sandbox.readFile.bind(session.opts.sandbox);

  session.opts.sandbox.readFile = async filePath => {
    if (filePath === outsideFile) targetReadEntered = true;

    return origRead(filePath);
  };

  const origWait = session.approvals.waitForFolder.bind(session.approvals);

  session.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir) waitEntered++;

    return origWait(dir, sig);
  };

  let holdTurn2End = false;
  let releaseTurn2End: (() => void) | undefined;
  let turn2EndHeld = false;
  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdTurn2End &&
      step.entries.some(e =>
        e.events?.some(
          ev => ev.type === 'turn.finished' && ev.seq > turn1EndSeq,
        ),
      )
    ) {
      holdTurn2End = false;
      turn2EndHeld = true;
      await new Promise<void>(resolve => {
        releaseTurn2End = resolve;
      });
    }

    return origAppend(id, step);
  };

  t.after(() => releaseTurn2End?.());

  try {
    // Turn 2: discarded S1 opens req1 for outsideDir.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Discarded S1',
        background: true,
        code:
          'for (let i = 0; i < 400; i++) {\n' +
          '  try { await fs.read(".go-drem1"); break; }\n' +
          '  catch (e) {\n' +
          '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
          '    await new Promise(r => setTimeout(r, 15));\n' +
          '  }\n' +
          '}\n' +
          'try {\n' +
          `  const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          '  await fs.write("drem1-result.txt", text.trim());\n' +
          '} catch {}\n' +
          'return "s1-done";',
      },
    };

    holdTurn2End = true;
    await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
    await waitFor(() => turn2EndHeld, 'turn 2 turn.finished save held');

    const writesBeforeRewind = liveMap.get(thread.id)?.pendingWrites ?? 0;
    const rewindPromise = s.ctx.threads.rewind(thread.id, 1);
    await waitFor(
      () => (liveMap.get(thread.id)?.pendingWrites ?? 0) > writesBeforeRewind,
      'rewind(1) queued behind held turn 2 save',
    );

    writeFileSync(join(s.folder, '.go-drem1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.equal(
      req1.suggest,
      undefined,
      'late background folder card must omit remember suggestions',
    );

    // Answer req1 (even sending an explicit remember payload) while turn 2 save and rewind(1) are still held.
    const send1 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
      remember: [
        {decision: 'allow', match: {kind: 'external', directory: outsideDir}},
      ],
    });

    await waitFor(
      () =>
        events.some(
          e =>
            e.type === 'approval.resolved' &&
            e.requestId === req1.requestId &&
            e.approved,
        ),
      'req1 remembered Allow emitted and sealed',
    );

    // Trigger retained S0 while cut and save are held.
    const waitsBeforeS0 = waitEntered;
    writeFileSync(join(s.folder, '.go-drem0'), '1');
    await waitFor(
      () => waitEntered > waitsBeforeS0,
      'S0 entered waitForFolder while cut and req1 save held',
    );

    // Release Turn 2 save -> rewind(1) discards req1 & its approval.resolved, then inbox ack commits.
    releaseTurn2End?.();
    await rewindPromise;
    await send1;

    // S0 must NOT receive a remembered grant from the discarded answer; it must open a fresh card req2!
    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'S0 must open a fresh approval card instead of using a discarded remembered grant',
    );

    assert.equal(
      targetReadEntered,
      false,
      'retained S0 must not read outsideFile under a discarded remembered grant',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r =>
          r.decision === 'allow' &&
          r.match.kind === 'external' &&
          r.match.directory === outsideDir,
      ),
      false,
      'discarded folder Allow must not leave a saved allow rule in settings',
    );

    const req2 = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )[1]!;

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'reject',
    });

    await waitForFileContent(
      join(s.folder, 'drem0-rejected.txt'),
      'rejected',
      'S0 finished rejected without reading outsideFile',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );
  } finally {
    releaseTurn2End?.();
  }
});

test('late background folder cards are one-time Allow/Reject while timely foreground folder cards still remember rules', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const bgDir = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-onetime-bg-')));
  const fgDir = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-timely-fg-')));

  t.after(() => {
    rmSync(bgDir, {recursive: true, force: true});
    rmSync(fgDir, {recursive: true, force: true});
  });

  const bgFile = join(bgDir, 'bg.txt');
  const fgFile = join(fgDir, 'fg.txt');
  writeFileSync(bgFile, 'bg-secret');
  writeFileSync(fgFile, 'fg-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'One-time late background folder cards vs timely foreground folder cards',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // 1. Late background folder card: no suggest, and even an explicit remember payload is ignored.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Background script asking for bgDir',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-ot-bg"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(bgFile)});\n` +
        'await fs.write("ot-bg.txt", text.trim());\n' +
        'return "bg-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-ot-bg'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'late background folder card opened',
  );

  const bgReq = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.equal(
    bgReq.suggest,
    undefined,
    'late background folder card must omit suggest (one-time Allow/Reject only)',
  );

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: bgReq.requestId,
    decision: 'approve',
    remember: [
      {decision: 'allow', match: {kind: 'external', directory: bgDir}},
    ],
  });

  await waitForFileContent(
    join(s.folder, 'ot-bg.txt'),
    'bg-secret',
    'background script completed one-time Allow',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after background script',
  );

  assert.equal(
    s.ctx.settings.rules.some(
      r => r.match.kind === 'external' && r.match.directory === bgDir,
    ),
    false,
    'late background folder Allow must not save a remembered rule',
  );

  // 2. Timely foreground folder card: still includes suggest and saves the remembered rule.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Timely foreground script asking for fgDir',
      code:
        `const text = await fs.read(${JSON.stringify(fgFile)});\n` +
        'await fs.write("ot-fg.txt", text.trim());\n' +
        'return "fg-done";',
    },
  };

  const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'approval.request').length === 2,
    'timely foreground folder card opened',
  );

  const fgReq = events.filter(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )[1]!;

  assert.ok(
    fgReq.suggest?.length,
    'timely foreground folder card must still include suggest',
  );

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: fgReq.requestId,
    decision: 'approve',
    remember: fgReq.suggest,
  });

  await turn2;
  await waitForFileContent(
    join(s.folder, 'ot-fg.txt'),
    'fg-secret',
    'timely foreground script completed',
  );

  assert.equal(
    s.ctx.settings.rules.some(
      r =>
        r.decision === 'allow' &&
        r.match.kind === 'external' &&
        r.match.directory === fgDir,
    ),
    true,
    'timely foreground folder Always allow must still save its remembered rule',
  );
});

test('stopping an unrelated foreground turn while a background folder approval save is held does not cancel the background script or unseal its card', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-fgstop-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'fgstop.txt');
  writeFileSync(outsideFile, 'fgstop-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Foreground stop does not cancel held bg approval save',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  // Turn 1: S1 opens req1 for outsideDir after Turn 1 ends.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S1 opening req1 before fg turn',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-fgs1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("fgs1-result.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  // Turn 2: S0 (second bg script) waits for .go-fgs0 so it arrives while req1's save is held.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'S0 waiting on sealed req1',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-fgs0"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("fgs0-result.txt", text.trim());\n' +
        'return "s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 2,
    'turn 2 finished',
  );

  let holdRes = false;
  let releaseRes: (() => void) | undefined;
  let resHeld = false;
  let resCommitted = false;
  let readBeforeCommit = false;
  let waitEntered = 0;

  const liveSession = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            opts: {sandbox: {readFile: (path: string) => Promise<string>}};
            approvals: {
              folderCards: Map<string, unknown>;
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
              ) => Promise<unknown> | null;
            };
          } | null;
        }
      >;
    }
  ).live.get(thread.id)!.session!;

  const origRead = liveSession.opts.sandbox.readFile.bind(
    liveSession.opts.sandbox,
  );

  liveSession.opts.sandbox.readFile = async filePath => {
    if (filePath === outsideFile && !resCommitted) readBeforeCommit = true;

    return origRead(filePath);
  };

  const origWait = liveSession.approvals.waitForFolder.bind(
    liveSession.approvals,
  );

  liveSession.approvals.waitForFolder = (dir, sig) => {
    if (dir === outsideDir) waitEntered++;

    return origWait(dir, sig);
  };

  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      id === thread.id &&
      holdRes &&
      step.entries.some(e =>
        e.events?.some(ev => ev.type === 'approval.resolved'),
      )
    ) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });

      const out = await origAppend(id, step);
      resCommitted = true;

      return out;
    }

    return origAppend(id, step);
  };

  t.after(() => releaseRes?.());

  try {
    // 1. S1 opens req1 for outsideDir.
    writeFileSync(join(s.folder, '.go-fgs1'), '1');
    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'S1 opened req1',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.equal(
      req1.suggest,
      undefined,
      'late background folder card is one-time (no remember suggestion)',
    );

    // 2. Start an unrelated Turn 3 foreground script that stays running until stopped.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Unrelated foreground turn 3',
        code:
          'await fs.write("fg3-started.txt", "1");\n' +
          'for (let i = 0; i < 400; i++) {\n' +
          '  await new Promise(r => setTimeout(r, 25));\n' +
          '}\n' +
          'return "fg3-done";',
      },
    };

    const turn3 = s.ctx.startTurn(thread.id, {
      text: 'turn 3 fg',
      attachments: [],
    });

    await waitForFileContent(
      join(s.folder, 'fg3-started.txt'),
      '1',
      'unrelated foreground turn 3 running',
    );

    // 3. Answer req1 (one-time Allow) while holding its approval.resolved append.
    holdRes = true;
    const send1 = s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
    });

    await waitFor(() => resHeld, 'req1 approval.resolved save held');

    // 4. Stop the unrelated foreground Turn 3 while req1's save is STILL held!
    await s.client.invoke('sendToThread', thread.id, {type: 'session.cancel'});
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 3,
      'unrelated foreground turn 3 stopped',
    );

    // Trigger S0 while req1's save is STILL held (after foreground Turn 3 stopped).
    const waitsBeforeS0 = waitEntered;
    writeFileSync(join(s.folder, '.go-fgs0'), '1');
    await waitFor(
      () => waitEntered > waitsBeforeS0,
      'S0 entered waitForFolder while req1 save still held after foreground Stop',
    );

    // Give a short tick to prove neither S1 nor S0 runs or re-prompts before commit.
    await new Promise(r => setTimeout(r, 60));

    assert.equal(
      liveSession.approvals.folderCards.size,
      1,
      'stopping unrelated foreground turn must not delete the still-saving sealed folder card',
    );

    assert.equal(
      events.filter(e => e.type === 'approval.request').length,
      1,
      'S0 must not open an early 2nd card while req1 save is still held',
    );

    assert.equal(
      readBeforeCommit,
      false,
      'neither S1 nor S0 may read outsideFile before req1 save commits',
    );

    // 5. Release req1's save: S1 completes its valid one-time Allow, and S0 (which waited on req1's
    // save) now opens a fresh card req2 (not during the held save!).
    releaseRes?.();
    await send1;
    await turn3;

    await waitForFileContent(
      join(s.folder, 'fgs1-result.txt'),
      'fgstop-secret',
      'S1 completed its valid Allow after commit despite unrelated foreground Stop',
    );

    assert.equal(
      readBeforeCommit,
      false,
      'sandbox.readFile must not run before req1 save committed',
    );

    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'S0 opened fresh card req2 only after req1 save committed',
    );

    const req2 = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )[1]!;

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'fgs0-result.txt'),
      'fgstop-secret',
      'S0 completed after approving fresh card req2',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );
  } finally {
    releaseRes?.();
  }
});

test('in-turn and across-turn background script folder approvals keep Always allow while post-turn late background approval is one-time', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const timelyBgDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-timely-bg-')),
  );

  const acrossBgDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-across-bg-')),
  );

  const lateBgDir = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-late-bg-')));

  t.after(() => {
    rmSync(timelyBgDir, {recursive: true, force: true});
    rmSync(acrossBgDir, {recursive: true, force: true});
    rmSync(lateBgDir, {recursive: true, force: true});
  });

  const timelyFile = join(timelyBgDir, 'timely.txt');
  const acrossFile = join(acrossBgDir, 'across.txt');
  const lateFile = join(lateBgDir, 'late.txt');
  writeFileSync(timelyFile, 'timely-bg-secret');
  writeFileSync(acrossFile, 'across-bg-secret');
  writeFileSync(lateFile, 'late-bg-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Timely in-turn, across-turn, and late post-turn background approvals',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  let releaseTurn1!: () => void;
  const turn1Hold = new Promise<void>(resolve => {
    releaseTurn1 = resolve;
  });

  let releaseTurn2!: () => void;
  const turn2Hold = new Promise<void>(resolve => {
    releaseTurn2 = resolve;
  });

  const origModel = s.model;
  const origStream = origModel.doStream.bind(origModel);
  let streamCall = 0;

  origModel.doStream = async (options: Parameters<typeof origStream>[0]) => {
    const n = ++streamCall;
    if (n === 2) await turn1Hold;
    if (n === 4) await turn2Hold;

    return origStream(options);
  };

  try {
    // 1. Early (in-turn): S1 asks and is answered with Always allow while Turn 1 is still running.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Timely background script S1',
        background: true,
        code:
          `const text = await fs.read(${JSON.stringify(timelyFile)});\n` +
          'await fs.write("timely-bg-out.txt", text.trim());\n' +
          'return "s1-done";',
      },
    };

    const turn1 = s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});

    await waitFor(
      () => events.some(e => e.type === 'approval.request'),
      'timely background script S1 opened folder card during Turn 1',
    );

    assert.equal(
      events.filter(e => e.type === 'turn.finished').length,
      0,
      'Turn 1 must still be running when S1 asks for timely approval',
    );

    const req1 = events.find(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )!;

    assert.ok(
      req1.suggest?.length,
      'in-turn background folder approval must keep suggest (Always allow)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req1.requestId,
      decision: 'approve',
      remember: req1.suggest,
    });

    await waitForFileContent(
      join(s.folder, 'timely-bg-out.txt'),
      'timely-bg-secret',
      'S1 completed after Always allow',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r =>
          r.decision === 'allow' &&
          r.match.kind === 'external' &&
          r.match.directory === timelyBgDir,
      ),
      true,
      'in-turn background Always allow must save a remembered rule',
    );

    releaseTurn1();
    await turn1;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 1,
      'turn 1 finished',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released after Turn 1',
    );

    // 2. Across-turn: S_across opens its folder card during Turn 2 (timely), Turn 2 finishes while the card is
    // still open, and answering Always allow after Turn 2 ends honors the remembered rule and commits durably.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Across-turn background script S_across',
        background: true,
        code:
          `const text = await fs.read(${JSON.stringify(acrossFile)});\n` +
          'await fs.write("across-bg-out.txt", text.trim());\n' +
          'return "s-across-done";',
      },
    };

    const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});

    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 2,
      'across-turn background script opened folder card during Turn 2',
    );

    const reqAcross = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )[1]!;

    assert.ok(
      reqAcross.suggest?.length,
      'across-turn background card opened during Turn 2 must keep suggest (Always allow)',
    );

    releaseTurn2();
    await turn2;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 2,
      'turn 2 finished while across-turn card stays open',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: reqAcross.requestId,
      decision: 'approve',
      remember: reqAcross.suggest,
    });

    await waitForFileContent(
      join(s.folder, 'across-bg-out.txt'),
      'across-bg-secret',
      'across-turn script completed after Always allow post-turn',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r =>
          r.decision === 'allow' &&
          r.match.kind === 'external' &&
          r.match.directory === acrossBgDir,
      ),
      true,
      'across-turn card opened in-turn must still honor Always allow when answered after turn end',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released after across-turn script',
    );

    const storedAcross = await s.ctx.store.loadThread(thread.id);
    assert.ok(
      storedAcross.events.some(
        e =>
          e.type === 'approval.resolved' &&
          e.requestId === reqAcross.requestId &&
          e.approved === true,
      ),
      'across-turn approval.resolved must be persisted in stored thread events',
    );

    // 3. Newly late (post-turn): S2 asks AFTER Turn 3 finishes -> one-time Allow/Reject only.
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Late background script S2',
        background: true,
        code:
          'for (let i = 0; i < 400; i++) {\n' +
          '  try { await fs.read(".go-late-s2"); break; }\n' +
          '  catch (e) {\n' +
          '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
          '    await new Promise(r => setTimeout(r, 15));\n' +
          '  }\n' +
          '}\n' +
          `const text = await fs.read(${JSON.stringify(lateFile)});\n` +
          'await fs.write("late-bg-out.txt", text.trim());\n' +
          'return "s2-done";',
      },
    };

    await s.ctx.startTurn(thread.id, {text: 'turn 3', attachments: []});
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 3,
      'turn 3 finished',
    );

    writeFileSync(join(s.folder, '.go-late-s2'), '1');
    await waitFor(
      () => events.filter(e => e.type === 'approval.request').length === 3,
      'late background script S2 opened folder card after Turn 3',
    );

    const req2 = events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    )[2]!;

    assert.equal(
      req2.suggest,
      undefined,
      'post-turn late background folder card must omit suggest (one-time only)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: req2.requestId,
      decision: 'approve',
      remember: [
        {decision: 'allow', match: {kind: 'external', directory: lateBgDir}},
      ],
    });

    await waitForFileContent(
      join(s.folder, 'late-bg-out.txt'),
      'late-bg-secret',
      'S2 completed one-time Allow',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r => r.match.kind === 'external' && r.match.directory === lateBgDir,
      ),
      false,
      'post-turn late background Allow must not save a remembered rule',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released after S2',
    );
  } finally {
    releaseTurn1();
    releaseTurn2();
  }
});

test('incompatible folder permission choices wait for the active card to settle and recheck access in both opener orders and on opener cancel', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const dirA1 = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-mixed-a1-')));
  const dirA2 = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-mixed-a2-')));
  const dirB1 = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-mixed-b1-')));
  const dirB2 = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-mixed-b2-')));

  t.after(() => {
    rmSync(dirA1, {recursive: true, force: true});
    rmSync(dirA2, {recursive: true, force: true});
    rmSync(dirB1, {recursive: true, force: true});
    rmSync(dirB2, {recursive: true, force: true});
  });

  const fileA1 = join(dirA1, 'a1.txt');
  const fileA2 = join(dirA2, 'a2.txt');
  const fileB1 = join(dirB1, 'b1.txt');
  const fileB2 = join(dirB2, 'b2.txt');
  writeFileSync(fileA1, 'secret-a1');
  writeFileSync(fileA2, 'secret-a2');
  writeFileSync(fileB1, 'secret-b1');
  writeFileSync(fileB2, 'secret-b2');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Incompatible folder permission choices wait and recheck',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  const approvals = () =>
    events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          activeBgScripts: Map<() => void, unknown>;
          session: {
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
                noRemember?: boolean,
              ) => Promise<unknown> | null;
            };
          };
        }
      >;
    }
  ).live;

  const observeWait = (targetDir: string) => {
    let waited = false;
    const flow = liveMap.get(thread.id)!.session.approvals;
    const orig = flow.waitForFolder.bind(flow);

    flow.waitForFolder = (
      dir: string,
      sig?: AbortSignal,
      noRemember?: boolean,
    ) => {
      const res = orig(dir, sig, noRemember);
      if (dir === targetDir && res) waited = true;

      return res;
    };

    return {
      isWaiting: () => waited,
      restore: () => {
        flow.waitForFolder = orig;
      },
    };
  };

  // --- Order A1: rememberable foreground opener + late one-time background waiter; opener Always allow ---
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg waiter A1',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-a1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(fileA1)});\n` +
        'await fs.write("a1-s0.txt", text.trim());\n' +
        'return "a1-s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Foreground rememberable opener A1',
      code:
        `const text = await fs.read(${JSON.stringify(fileA1)});\n` +
        'await fs.write("a1-fg.txt", text.trim());\n' +
        'return "a1-fg-done";',
    },
  };

  const wA1 = observeWait(dirA1);
  const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});

  try {
    await waitFor(
      () => approvals().length === 1,
      'A1 foreground rememberable card opened',
    );

    const cardA1 = approvals()[0]!;
    assert.ok(cardA1.suggest?.length, 'A1 opener must have suggest');

    writeFileSync(join(s.folder, '.go-a1'), '1');
    await waitFor(
      () => wA1.isWaiting(),
      'late bg A1 entered incompatible wait on dirA1',
    );

    assert.equal(
      approvals().length,
      1,
      'late bg waiter must not open a second prompt while rememberable A1 card is open',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: cardA1.requestId,
      decision: 'approve',
      remember: cardA1.suggest,
    });

    await turn2;
    await waitForFileContent(
      join(s.folder, 'a1-s0.txt'),
      'secret-a1',
      'late bg A1 read after remembered Allow without a second prompt',
    );

    assert.equal(
      approvals().length,
      1,
      'late bg A1 must reuse saved Always allow without opening a second card',
    );
  } finally {
    wA1.restore();
  }

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after A1',
  );

  // --- Order A2: rememberable foreground opener cancels while late one-time bg waiter waits ---
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg waiter A2',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-a2"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(fileA2)});\n` +
        'await fs.write("a2-s0.txt", text.trim());\n' +
        'return "a2-s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 3', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 3,
    'turn 3 finished',
  );

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Foreground rememberable opener A2 (cancelled)',
      code:
        `const text = await fs.read(${JSON.stringify(fileA2)});\n` +
        'await fs.write("a2-fg.txt", text.trim());\n' +
        'return "a2-fg-done";',
    },
  };

  const wA2 = observeWait(dirA2);
  const turn4 = s.ctx.startTurn(thread.id, {text: 'turn 4', attachments: []});

  try {
    await waitFor(
      () => approvals().length === 2,
      'A2 foreground rememberable card opened',
    );

    const cardA2 = approvals()[1]!;
    assert.ok(cardA2.suggest?.length, 'A2 opener must have suggest');

    writeFileSync(join(s.folder, '.go-a2'), '1');
    await waitFor(
      () => wA2.isWaiting(),
      'late bg A2 entered incompatible wait on dirA2',
    );

    assert.equal(
      approvals().length,
      2,
      'late bg A2 must wait instead of opening a second prompt',
    );

    await s.client.invoke('sendToThread', thread.id, {type: 'session.cancel'});
    await turn4;

    await waitFor(
      () => approvals().length === 3,
      'late bg A2 opened its own one-time card after opener cancelled',
    );

    const cardA2Late = approvals()[2]!;
    assert.equal(
      cardA2Late.suggest,
      undefined,
      'late bg A2 fresh card after opener cancel must be one-time (no suggest)',
    );

    assert.equal(
      cardA2Late.background,
      true,
      'late bg A2 fresh card must keep background provenance after async wait',
    );

    assert.equal(
      typeof cardA2Late.backgroundLaunchSeq,
      'number',
      'late bg A2 fresh card must keep backgroundLaunchSeq after async wait',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: cardA2Late.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'a2-s0.txt'),
      'secret-a2',
      'late bg A2 completed after approving its own one-time card',
    );
  } finally {
    wA2.restore();
  }

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after A2',
  );

  // --- Order B1: one-time late bg opener + rememberable foreground waiter; opener answered one-time Allow ---
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg opener B1',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-b1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(fileB1)});\n` +
        'await fs.write("b1-s0.txt", text.trim());\n' +
        'return "b1-s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 5', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 5,
    'turn 5 finished',
  );

  writeFileSync(join(s.folder, '.go-b1'), '1');
  await waitFor(() => approvals().length === 4, 'B1 late bg card opened');
  const cardB1 = approvals()[3]!;
  assert.equal(cardB1.suggest, undefined, 'B1 late bg opener must be one-time');

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Foreground rememberable waiter B1',
      code:
        `const text = await fs.read(${JSON.stringify(fileB1)});\n` +
        'await fs.write("b1-fg.txt", text.trim());\n' +
        'return "b1-fg-done";',
    },
  };

  const wB1 = observeWait(dirB1);
  const turn6 = s.ctx.startTurn(thread.id, {text: 'turn 6', attachments: []});

  try {
    await waitFor(
      () => wB1.isWaiting(),
      'foreground B1 entered incompatible wait on dirB1',
    );

    assert.equal(
      approvals().length,
      4,
      'foreground B1 must wait instead of joining or opening a second prompt',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: cardB1.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'b1-s0.txt'),
      'secret-b1',
      'late bg opener B1 completed',
    );

    await waitFor(
      () => approvals().length === 5,
      'foreground B1 opened its own rememberable card after one-time card settled',
    );

    const cardB1Fg = approvals()[4]!;
    assert.ok(
      cardB1Fg.suggest?.length,
      'foreground B1 fresh card must keep suggest (Always allow)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: cardB1Fg.requestId,
      decision: 'approve',
      remember: cardB1Fg.suggest,
    });

    await turn6;
    await waitForFileContent(
      join(s.folder, 'b1-fg.txt'),
      'secret-b1',
      'foreground B1 completed after Always allow',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r =>
          r.decision === 'allow' &&
          r.match.kind === 'external' &&
          r.match.directory === dirB1,
      ),
      true,
      'foreground B1 Always allow must save a remembered rule',
    );
  } finally {
    wB1.restore();
  }

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after B1',
  );

  // --- Order B2: one-time late bg opener cancels while rememberable foreground waiter waits ---
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg opener B2 (cancelled)',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-b2"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        'try {\n' +
        `  const text = await fs.read(${JSON.stringify(fileB2)});\n` +
        '  await fs.write("b2-s0.txt", text.trim());\n' +
        '} catch {}\n' +
        'return "b2-s0-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 7', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 7,
    'turn 7 finished',
  );

  writeFileSync(join(s.folder, '.go-b2'), '1');
  await waitFor(() => approvals().length === 6, 'B2 late bg card opened');
  const cardB2 = approvals()[5]!;
  assert.equal(cardB2.suggest, undefined, 'B2 late bg opener must be one-time');

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Foreground rememberable waiter B2',
      code:
        `const text = await fs.read(${JSON.stringify(fileB2)});\n` +
        'await fs.write("b2-fg.txt", text.trim());\n' +
        'return "b2-fg-done";',
    },
  };

  const wB2 = observeWait(dirB2);
  const turn8 = s.ctx.startTurn(thread.id, {text: 'turn 8', attachments: []});

  try {
    await waitFor(
      () => wB2.isWaiting(),
      'foreground B2 entered incompatible wait on dirB2',
    );

    assert.equal(
      approvals().length,
      6,
      'foreground B2 must wait instead of opening a second prompt',
    );

    // Cancel the late background opener before answer.
    const stopB2 = [...liveMap.get(thread.id)!.activeBgScripts.keys()][0]!;
    stopB2();

    await waitFor(
      () => approvals().length === 7,
      'foreground B2 opened its own rememberable card after one-time opener cancelled',
    );

    const cardB2Fg = approvals()[6]!;
    assert.ok(
      cardB2Fg.suggest?.length,
      'foreground B2 fresh card after opener cancel must keep suggest (Always allow)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: cardB2Fg.requestId,
      decision: 'approve',
      remember: cardB2Fg.suggest,
    });

    await turn8;
    await waitForFileContent(
      join(s.folder, 'b2-fg.txt'),
      'secret-b2',
      'foreground B2 completed after opener cancel + Always allow',
    );
  } finally {
    wB2.restore();
  }

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after B2',
  );
});

test('a background script delayed past its launching turn by an existing folder card re-evaluates late one-time status at admission', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-delayed-late-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'delayed.txt');
  writeFileSync(outsideFile, 'delayed-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Delayed first prompt past launching turn re-evaluates late boundary',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  const approvals = () =>
    events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

  // Turn 1: S1 asks after Turn 1 finishes -> opens one-time card1.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg S1 opener',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-del-s1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("del-s1.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-del-s1'), '1');
  await waitFor(() => approvals().length === 1, 'S1 opened one-time card1');
  const card1 = approvals()[0]!;
  assert.equal(card1.suggest, undefined, 'S1 late card1 must be one-time');

  // Observe waitForFolder on the live session so we know S2 reached authorization during Turn 2.
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
                noRemember?: boolean,
              ) => Promise<unknown> | null;
            };
          };
        }
      >;
    }
  ).live;

  const flow = liveMap.get(thread.id)!.session.approvals;
  const origWait = flow.waitForFolder.bind(flow);
  let s2EnteredWaitDuringTurn2 = false;

  flow.waitForFolder = (
    dir: string,
    sig?: AbortSignal,
    noRemember?: boolean,
  ) => {
    const res = origWait(dir, sig, noRemember);

    if (dir === outsideDir && res && noRemember === false) {
      s2EnteredWaitDuringTurn2 = true;
    }

    return res;
  };

  // Hold Turn 2 open until S2 enters the incompatible wait, then let Turn 2 finish while card1 stays open.
  let releaseTurn2!: () => void;
  const turn2Hold = new Promise<void>(resolve => {
    releaseTurn2 = resolve;
  });

  const origStream = s.model.doStream.bind(s.model);
  let streamCount = 0;

  s.model.doStream = async (options: Parameters<typeof origStream>[0]) => {
    if (++streamCount === 2) await turn2Hold;

    return origStream(options);
  };

  try {
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Delayed bg S2',
        background: true,
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("del-s2.txt", text.trim());\n' +
          'return "s2-done";',
      },
    };

    const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});

    await waitFor(
      () => s2EnteredWaitDuringTurn2,
      'S2 reached incompatible wait while Turn 2 was still running',
    );

    releaseTurn2();
    await turn2;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 2,
      'Turn 2 finished while S2 waited on card1',
    );

    assert.equal(
      approvals().length,
      1,
      'S2 must not open a second prompt while card1 is open',
    );

    // Approve card1 -> S2 wakes up AFTER Turn 2 ended, so its first card MUST be one-time (no suggest).
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card1.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'del-s1.txt'),
      'delayed-secret',
      'S1 completed',
    );

    await waitFor(
      () => approvals().length === 2,
      'S2 opened its first card after Turn 2 ended',
    );

    const card2 = approvals()[1]!;
    assert.equal(
      card2.suggest,
      undefined,
      'S2 first card admitted after Turn 2 ended must omit suggest (one-time only)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card2.requestId,
      decision: 'approve',
      remember: [
        {decision: 'allow', match: {kind: 'external', directory: outsideDir}},
      ],
    });

    await waitForFileContent(
      join(s.folder, 'del-s2.txt'),
      'delayed-secret',
      'S2 completed one-time Allow',
    );

    assert.equal(
      s.ctx.settings.rules.some(
        r => r.match.kind === 'external' && r.match.directory === outsideDir,
      ),
      false,
      'delayed post-turn S2 Allow must not save a standing rule',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );
  } finally {
    releaseTurn2();
    flow.waitForFolder = origWait;
  }
});

test('a benign settings rebuild serializes folder prompts across session generations through the held save', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-cross-gen-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'gen.txt');
  writeFileSync(outsideFile, 'gen-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Cross-session folder admission after settings rebuild',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  const approvals = () =>
    events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

  // Turn 1 (Session 1): late bg S1 opens one-time card1.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Session 1 late bg S1',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-gen-s1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("gen-s1.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-gen-s1'), '1');
  await waitFor(() => approvals().length === 1, 'Session 1 S1 opened card1');
  const card1 = approvals()[0]!;
  assert.equal(card1.suggest, undefined, 'Session 1 card1 must be one-time');

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
                noRemember?: boolean,
              ) => Promise<unknown> | null;
            };
          } | null;
          approvalSessions: Map<string, unknown>;
          activeBgScripts: Map<() => void, unknown>;
          folderCardSessions?: Set<unknown>;
        }
      >;
    }
  ).live;

  const session1 = liveMap.get(thread.id)!.session;

  // Benign settings rebuild (keeps S1 alive and card1 open on Session 1, forces Turn 2 onto Session 2).
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  // Gate card1's approval.resolved append so we prove Session 2 waits through the held save too, including a
  // newcomer arriving AFTER Session 1 disappears from both approvalSessions and activeBgScripts!
  let holdRes = false;
  let resHeld = false;
  let resCommitted = false;
  let releaseRes: (() => void) | undefined;
  const origAppend = s.ctx.threads.runs.append.bind(s.ctx.threads.runs);

  s.ctx.threads.runs.append = async (id, step) => {
    if (
      holdRes &&
      id === thread.id &&
      step.entries.some(en =>
        en.events?.some(
          e =>
            e.type === 'approval.resolved' && e.requestId === card1.requestId,
        ),
      )
    ) {
      holdRes = false;
      resHeld = true;
      await new Promise<void>(resolve => {
        releaseRes = resolve;
      });

      const result = await origAppend(id, step);
      resCommitted = true;

      return result;
    }

    return origAppend(id, step);
  };

  let origWait2:
    | ((
        dir: string,
        sig?: AbortSignal,
        noRemember?: boolean,
      ) => Promise<unknown> | null)
    | undefined;

  let session2Ref:
    | {
        approvals: {
          waitForFolder: (
            dir: string,
            sig?: AbortSignal,
            noRemember?: boolean,
          ) => Promise<unknown> | null;
        };
      }
    | undefined;

  try {
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Session 2 foreground script',
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("gen-s2.txt", text.trim());\n' +
          'return "s2-done";',
      },
    };

    const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});

    await waitFor(
      () =>
        Boolean(liveMap.get(thread.id)?.session) &&
        liveMap.get(thread.id)?.session !== session1,
      'Turn 2 rebuilt a distinct Session 2',
    );

    const session2 = liveMap.get(thread.id)!.session!;
    session2Ref = session2;
    origWait2 = session2.approvals.waitForFolder.bind(session2.approvals);
    let s2BlockedCount = 0;
    let s2Settled = false;
    let s2ReleasedBeforeCommit = false;

    session2.approvals.waitForFolder = (
      dir: string,
      sig?: AbortSignal,
      noRemember?: boolean,
    ) => {
      const res = origWait2!(dir, sig, noRemember);

      if (dir === outsideDir && res) {
        s2BlockedCount++;

        return res.then(r => {
          s2Settled = true;
          if (!resCommitted) s2ReleasedBeforeCommit = true;

          return r;
        });
      }

      return res;
    };

    await waitFor(
      () => s2BlockedCount >= 1,
      'Session 2 actually reached waitForFolder and blocked on Session 1 card1',
    );

    assert.equal(
      approvals().length,
      1,
      'Session 2 must not open a competing folder card while Session 1 card1 is open',
    );

    // Cancel Session 1's last background script while holding card1's approval.resolved save so Session 1 is
    // removed from BOTH approvalSessions AND activeBgScripts while card1 is still sealed and waiting on storage.
    holdRes = true;
    const stopS1 = [...liveMap.get(thread.id)!.activeBgScripts.keys()][0]!;
    stopS1();

    await waitFor(() => resHeld, 'card1 approval.resolved save held');

    await waitFor(
      () =>
        !liveMap.get(thread.id)!.approvalSessions.has(card1.requestId) &&
        liveMap.get(thread.id)!.activeBgScripts.size === 0,
      'Session 1 removed from approvalSessions and activeBgScripts while save is held',
    );

    // A fresh newcomer on Session 2 arriving NOW (after Session 1 left both maps) must STILL see the sealed
    // folder card and stay blocked until the actual storage append completes!
    const newcomerWait = origWait2(outsideDir, undefined, false);
    assert.ok(
      newcomerWait !== null,
      'newcomer on Session 2 must still block on Session 1 sealed folder card after Session 1 left approvalSessions and activeBgScripts',
    );

    let newcomerSettled = false;
    let newcomerReleasedBeforeCommit = false;
    const trackedNewcomer = newcomerWait.then(r => {
      newcomerSettled = true;
      if (!resCommitted) newcomerReleasedBeforeCommit = true;

      return r;
    });

    // Yield while the save gate is still held to prove neither Session 2 nor the newcomer wakes early.
    await new Promise(r => setTimeout(r, 25));

    assert.equal(
      resCommitted,
      false,
      'card1 approval.resolved append must still be uncommitted while gate is held',
    );

    assert.equal(
      s2Settled,
      false,
      'Session 2 must stay blocked while card1 approval.resolved append is held',
    );

    assert.equal(
      newcomerSettled,
      false,
      'newcomer on Session 2 must stay blocked while card1 approval.resolved append is held',
    );

    assert.equal(
      s2ReleasedBeforeCommit,
      false,
      'Session 2 must not wake before Session 1 sealed save commits',
    );

    assert.equal(
      newcomerReleasedBeforeCommit,
      false,
      'newcomer on Session 2 must not wake before Session 1 sealed save commits',
    );

    assert.equal(
      approvals().length,
      1,
      'Session 2 must stay waiting while Session 1 card1 save is held',
    );

    releaseRes?.();
    await trackedNewcomer;

    assert.equal(
      resCommitted,
      true,
      'card1 approval.resolved append must have committed before waits settled',
    );

    assert.equal(
      s2ReleasedBeforeCommit,
      false,
      'Session 2 must not have settled before origAppend completed',
    );

    assert.equal(
      newcomerReleasedBeforeCommit,
      false,
      'newcomer on Session 2 must not have settled before origAppend completed',
    );

    await waitFor(
      () => approvals().length === 2,
      'Session 2 opened its own rememberable card after Session 1 card1 saved',
    );

    const card2 = approvals()[1]!;
    assert.ok(
      card2.suggest?.length,
      'Session 2 foreground card must keep suggest (Always allow)',
    );

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card2.requestId,
      decision: 'approve',
      remember: card2.suggest,
    });

    await turn2;
    await waitForFileContent(
      join(s.folder, 'gen-s2.txt'),
      'gen-secret',
      'Session 2 completed',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );

    assert.equal(
      liveMap.get(thread.id)?.folderCardSessions?.size ?? 0,
      0,
      'folderCardSessions must drop settled sessions without requiring another folder authorization',
    );
  } finally {
    releaseRes?.();
    s.ctx.threads.runs.append = origAppend;
    if (session2Ref && origWait2)
      session2Ref.approvals.waitForFolder = origWait2;
  }
});

test('foreground Stop cancels a newer incompatible waiter without closing an older already-open background card on the same session', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-fgstop-open-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'open.txt');
  writeFileSync(outsideFile, 'open-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Foreground Stop preserves older open background card',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  const approvals = () =>
    events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

  // Turn 1: S1 opens a late one-time card1 on the thread's Session.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg S1 open card',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-fgo-s1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("fgo-s1.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-fgo-s1'), '1');
  await waitFor(() => approvals().length === 1, 'S1 opened card1');
  const card1 = approvals()[0]!;

  // Turn 2 on the SAME Session: foreground script enters incompatible wait on card1.
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
                noRemember?: boolean,
              ) => Promise<unknown> | null;
            };
          };
        }
      >;
    }
  ).live;

  const flow = liveMap.get(thread.id)!.session.approvals;
  const origWait = flow.waitForFolder.bind(flow);
  let fgWaiting = false;

  flow.waitForFolder = (
    dir: string,
    sig?: AbortSignal,
    noRemember?: boolean,
  ) => {
    const res = origWait(dir, sig, noRemember);
    if (dir === outsideDir && res && noRemember === false) fgWaiting = true;

    return res;
  };

  try {
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Foreground incompatible waiter',
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("fgo-fg.txt", text.trim());\n' +
          'return "fg-done";',
      },
    };

    const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
    await waitFor(() => fgWaiting, 'foreground waiter entered waitForFolder');

    // Foreground Stop must cancel Turn 2's waiter WITHOUT closing S1's already-open card1.
    await s.client.invoke('sendToThread', thread.id, {type: 'session.cancel'});
    await turn2;
    await waitFor(
      () => events.filter(e => e.type === 'turn.finished').length === 2,
      'Turn 2 stopped cleanly',
    );

    assert.equal(
      events.some(
        e => e.type === 'approval.resolved' && e.requestId === card1.requestId,
      ),
      false,
      'foreground Stop must not close older already-open background card1',
    );

    // Approving card1 afterward must still complete S1.
    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card1.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'fgo-s1.txt'),
      'open-secret',
      'S1 completed after foreground Stop left card1 answerable',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );
  } finally {
    flow.waitForFolder = origWait;
  }
});

test('waiting behind an incompatible folder card pauses foreground script execution timeout', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-wait-timeout-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'timeout.txt');
  writeFileSync(outsideFile, 'timeout-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Incompatible folder wait pauses script timeout',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  const approvals = () =>
    events.filter(
      (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
        e.type === 'approval.request',
    );

  // Turn 1: late bg S1 opens one-time card1.
  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Late bg S1 holding card1',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-wt-s1"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
        'await fs.write("wt-s1.txt", text.trim());\n' +
        'return "s1-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-wt-s1'), '1');
  await waitFor(() => approvals().length === 1, 'S1 opened card1');
  const card1 = approvals()[0]!;

  // Turn 2: foreground script with a 1000ms execution timeout waits > 1200ms behind card1.
  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            approvals: {
              waitForFolder: (
                dir: string,
                sig?: AbortSignal,
                noRemember?: boolean,
              ) => Promise<unknown> | null;
            };
          };
        }
      >;
    }
  ).live;

  const flow = liveMap.get(thread.id)!.session.approvals;
  const origWait = flow.waitForFolder.bind(flow);
  let fgWaiting = false;

  flow.waitForFolder = (
    dir: string,
    sig?: AbortSignal,
    noRemember?: boolean,
  ) => {
    const res = origWait(dir, sig, noRemember);
    if (dir === outsideDir && res && noRemember === false) fgWaiting = true;

    return res;
  };

  try {
    s.model.call = {
      toolName: 'run_script',
      input: {
        title: 'Short-timeout foreground script',
        timeout_ms: 1000,
        code:
          `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
          'await fs.write("wt-fg.txt", text.trim());\n' +
          'return "fg-done";',
      },
    };

    const turn2 = s.ctx.startTurn(thread.id, {text: 'turn 2', attachments: []});
    await waitFor(() => fgWaiting, 'foreground script entered waitForFolder');

    // Wait longer than timeout_ms (1000ms) while card1 is still open; timeout must stay paused!
    await new Promise(r => setTimeout(r, 1200));

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card1.requestId,
      decision: 'approve',
    });

    await waitForFileContent(
      join(s.folder, 'wt-s1.txt'),
      'timeout-secret',
      'S1 completed',
    );

    await waitFor(
      () => approvals().length === 2,
      'short-timeout foreground script survived 1200ms wait and opened card2',
    );

    const card2 = approvals()[1]!;
    assert.ok(card2.suggest?.length, 'card2 must keep suggest');

    await s.client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card2.requestId,
      decision: 'approve',
    });

    await turn2;
    await waitForFileContent(
      join(s.folder, 'wt-fg.txt'),
      'timeout-secret',
      'short-timeout foreground script completed without timing out',
    );

    await waitFor(
      () => s.ctx.threads.runs.owner(thread.id) === undefined,
      'lease released',
    );
  } finally {
    flow.waitForFolder = origWait;
  }
});

test('foreground-opened shared folder card joined by an in-turn background script emits retainedApprovals on foreground Stop and stays answerable with Always allow', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shared-retained-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'shared.txt');
  writeFileSync(outsideFile, 'shared-retained-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Foreground opener + in-turn bg joiner survives Stop with retainedApprovals',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  let step = 0;
  const origStream = s.model.doStream.bind(s.model);

  s.model.doStream = async (options: Parameters<typeof origStream>[0]) => {
    step++;

    if (step === 1) {
      s.model.call = {
        toolName: 'run_script',
        input: {
          title: 'In-turn bg joiner S1',
          background: true,
          code:
            'for (let i = 0; i < 400; i++) {\n' +
            '  try { await fs.read(".go-ret-s1"); break; }\n' +
            '  catch (e) {\n' +
            '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
            '    await new Promise(r => setTimeout(r, 15));\n' +
            '  }\n' +
            '}\n' +
            `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
            'await fs.write("ret-s1.txt", text.trim());\n' +
            'return "s1-done";',
        },
      };
    } else if (step === 2) {
      s.model.call = {
        toolName: 'run_script',
        input: {
          title: 'Foreground rememberable opener',
          code:
            `const text = await fs.read(${JSON.stringify(outsideFile)});\n` +
            'await fs.write("ret-fg.txt", text.trim());\n' +
            'return "fg-done";',
        },
      };
    } else {
      s.model.call = undefined;
    }

    return origStream(options);
  };

  const turn1 = s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});

  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'foreground opener opened shared folder card',
  );

  const req1 = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  assert.ok(req1.suggest?.length, 'foreground-opened card must have suggest');

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<string, {approvalWaiters?: Map<string, Set<() => void>>}>;
    }
  ).live;

  writeFileSync(join(s.folder, '.go-ret-s1'), '1');
  await waitFor(
    () =>
      (liveMap.get(thread.id)?.approvalWaiters?.get(req1.requestId)?.size ??
        0) >= 1,
    'in-turn bg script S1 joined foreground-opened card req1',
  );

  await s.client.invoke('sendToThread', thread.id, {type: 'session.cancel'});
  await turn1;

  await waitFor(
    () => events.some(e => e.type === 'turn.finished'),
    'Turn 1 finished after Stop',
  );

  const finishEv = events.find(
    (e): e is Extract<CoreEvent, {type: 'turn.finished'}> =>
      e.type === 'turn.finished',
  )!;

  assert.deepEqual(
    finishEv.retainedApprovals,
    [req1.requestId],
    'turn.finished must record retainedApprovals for foreground-opened card with surviving bg waiter',
  );

  await s.ctx.threads.flush(thread.id);
  const storedBeforeAnswer = await s.ctx.store.loadThread(thread.id);
  const storedFinish = storedBeforeAnswer.events.find(
    (e): e is Extract<CoreEvent, {type: 'turn.finished'}> =>
      e.type === 'turn.finished',
  );

  assert.deepEqual(
    storedFinish?.retainedApprovals,
    [req1.requestId],
    'persisted turn.finished must carry retainedApprovals for reload',
  );

  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req1.requestId,
    decision: 'approve',
    remember: req1.suggest,
  });

  await waitForFileContent(
    join(s.folder, 'ret-s1.txt'),
    'shared-retained-secret',
    'in-turn bg script S1 completed after foreground Stop + Always allow',
  );

  assert.equal(
    s.ctx.settings.rules.some(
      r =>
        r.decision === 'allow' &&
        r.match.kind === 'external' &&
        r.match.directory === outsideDir,
    ),
    true,
    'Always allow on retained shared card must save standing rule',
  );

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released',
  );
});

test('host shutdown explicitly stops open background approval scripts instead of leaving them suspended', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-shutdown-bg-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'shut.txt');
  writeFileSync(outsideFile, 'shut-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Host shutdown stops open background script approval',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Background script waiting on approval during shutdown',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-shut"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `await fs.read(${JSON.stringify(outsideFile)});\n` +
        'return "shut-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-shut'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'background script opened approval card',
  );

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: {
            hasActiveFolderCards: () => boolean;
            approvals: {waiting: Map<string, unknown>};
          };
          activeBgScripts: Map<() => void, unknown>;
        }
      >;
    }
  ).live;

  const initialStored = await s.ctx.store.loadThread(thread.id);
  const toolMsg = initialStored.history.find(m => m.role === 'tool');
  const toolPart =
    toolMsg && Array.isArray(toolMsg.content)
      ? toolMsg.content.find(p => p.type === 'tool-result')
      : undefined;

  const toolValue =
    toolPart && 'output' in toolPart && typeof toolPart.output === 'object'
      ? (toolPart.output as {value?: string}).value
      : undefined;

  assert.ok(toolValue, 'background script tool result must be stored');
  const {logFile} = JSON.parse(toolValue) as {logFile?: string};
  assert.ok(logFile, 'background script logFile must be recorded');

  const live = liveMap.get(thread.id)!;
  assert.equal(
    live.activeBgScripts.size,
    1,
    'background script is active before shutdown',
  );

  assert.equal(
    live.session.approvals.waiting.size,
    1,
    'background approval card is waiting before shutdown',
  );

  await s.ctx.threads.shutdown();

  await waitFor(
    () =>
      live.session.approvals.waiting.size === 0 &&
      !live.session.hasActiveFolderCards(),
    'open background approval card and suspended script settled cleanly on host shutdown',
  );

  await waitForScriptDone(logFile);
  const finalLog = JSON.parse(readFileSync(logFile, 'utf8')) as {
    status?: string;
  };

  assert.equal(
    finalLog.status,
    'stopped',
    'background script must reach terminal stopped completion on host shutdown (closing only the card is insufficient)',
  );
});

test('retired session drops from folderCardSessions as soon as its last folder card settles without another folder authorization', async t => {
  const s = await realHost(t);
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  const outsideDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'boxy-folder-index-drop-')),
  );

  t.after(() => rmSync(outsideDir, {recursive: true, force: true}));
  const outsideFile = join(outsideDir, 'drop.txt');
  writeFileSync(outsideFile, 'drop-secret');

  const thread = s.ctx.store.createThread(
    s.project.id,
    'Retired session drops from folderCardSessions on settlement',
    s.modelId,
  );

  const events: CoreEvent[] = [];
  const unsub = s.ctx.events.subscribe((name, payload) => {
    if (name === 'event') {
      const ev = payload as CoreEvent;
      if (ev.sessionId === thread.id) events.push(ev);
    }
  });

  t.after(unsub);

  s.model.call = {
    toolName: 'run_script',
    input: {
      title: 'Retired session folder script',
      background: true,
      code:
        'for (let i = 0; i < 400; i++) {\n' +
        '  try { await fs.read(".go-drop"); break; }\n' +
        '  catch (e) {\n' +
        '    if (!/ENOENT|not found|no such file/i.test(String(e))) throw e;\n' +
        '    await new Promise(r => setTimeout(r, 15));\n' +
        '  }\n' +
        '}\n' +
        `await fs.read(${JSON.stringify(outsideFile)});\n` +
        'return "drop-done";',
    },
  };

  await s.ctx.startTurn(thread.id, {text: 'turn 1', attachments: []});
  await waitFor(
    () => events.filter(e => e.type === 'turn.finished').length === 1,
    'turn 1 finished',
  );

  writeFileSync(join(s.folder, '.go-drop'), '1');
  await waitFor(
    () => events.some(e => e.type === 'approval.request'),
    'Session 1 opened folder card',
  );

  const req = events.find(
    (e): e is Extract<CoreEvent, {type: 'approval.request'}> =>
      e.type === 'approval.request',
  )!;

  const liveMap = (
    s.ctx.threads as unknown as {
      live: Map<
        string,
        {
          session: unknown;
          folderCardSessions?: Set<unknown>;
        }
      >;
    }
  ).live;

  const session1 = liveMap.get(thread.id)!.session;
  assert.equal(
    liveMap.get(thread.id)!.folderCardSessions?.has(session1),
    true,
    'Session 1 is indexed in folderCardSessions while its folder card is open',
  );

  // Benign settings rebuild retires Session 1 without starting any new folder authorization.
  applySettings(s.ctx, {type: 'settings.setPolicy', policy: 'auto'});

  // Settle Session 1's folder card (Reject) with NO subsequent folder authorization on any session.
  await s.client.invoke('sendToThread', thread.id, {
    type: 'approval.respond',
    requestId: req.requestId,
    decision: 'reject',
  });

  await waitFor(
    () => s.ctx.threads.runs.owner(thread.id) === undefined,
    'lease released after retired session card settled',
  );

  assert.equal(
    liveMap.get(thread.id)?.folderCardSessions?.has(session1) ?? false,
    false,
    'retired Session 1 must be removed from folderCardSessions immediately on settlement without a later folder authorization',
  );
});
