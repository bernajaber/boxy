import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {
  emptyTranscript,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

let seq = 0;
const ev = (e: object) => ({sessionId: 't1', seq: seq++, ...e}) as CoreEvent;
const done = () =>
  ev({
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 0, outputTokens: 0},
  });

test('turn.finished keeps pending approvals for a background run_script open (even without job.updated) while closing foreground approvals', () => {
  const state = reduce(emptyTranscript, {
    type: 'load',
    events: [
      ev({type: 'turn.started', text: 'start bg'}),
      ev({
        type: 'tool.started',
        callId: 'bg-call',
        tool: 'run_script',
        input: {title: 'bg', background: true, code: 'await sh("echo hi")'},
      }),
      // Real host sequence: background run_script finishes its tool call with no job.updated yet
      // before its first gated sh() requests approval.
      ev({
        type: 'tool.finished',
        callId: 'bg-call',
        tool: 'run_script',
        ok: true,
        summary: 'Started background script',
      }),
      done(),
      ev({
        type: 'approval.request',
        requestId: 'req-bg',
        callId: 'bg-call',
        action: {kind: 'exec', command: 'echo hi'},
      }),
      // Follow-up turn starts, asks a foreground approval, and finishes while bg script still waits.
      ev({type: 'turn.started', text: 'follow up'}),
      ev({
        type: 'tool.started',
        callId: 'fg-call',
        tool: 'run_command',
        input: {command: 'ls'},
      }),
      ev({
        type: 'approval.request',
        requestId: 'req-fg',
        callId: 'fg-call',
        action: {kind: 'exec', command: 'ls'},
      }),
      done(),
    ],
  });

  const bgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-bg',
  );

  const fgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-fg',
  );

  assert.equal(bgApproval?.kind, 'approval');
  assert.equal(bgApproval.status, 'pending');
  assert.equal(fgApproval?.kind, 'approval');
  assert.equal(fgApproval.status, 'rejected');
});

test('turn.finished in a paged tail without the launching tool.started row still keeps background approval pending', () => {
  const state = reduce(emptyTranscript, {
    type: 'load',
    events: [
      // Bounded tail starts at turn 2: turn 1's launching `run_script` tool.started is not present in this page.
      ev({type: 'turn.started', text: 'follow up'}),
      ev({
        type: 'approval.request',
        requestId: 'req-bg-paged',
        callId: 'bg-call-earlier-page',
        background: true,
        action: {kind: 'exec', command: 'echo hi'},
      }),
      ev({
        type: 'tool.started',
        callId: 'fg-call-paged',
        tool: 'run_command',
        input: {command: 'ls'},
      }),
      ev({
        type: 'approval.request',
        requestId: 'req-fg-paged',
        callId: 'fg-call-paged',
        action: {kind: 'exec', command: 'ls'},
      }),
      done(),
    ],
  });

  const bgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-bg-paged',
  );

  const fgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-fg-paged',
  );

  assert.equal(bgApproval?.kind, 'approval');
  assert.equal(bgApproval.status, 'pending');
  assert.equal(fgApproval?.kind, 'approval');
  assert.equal(fgApproval.status, 'rejected');
});

test('interrupted foreground turn reusing an earlier background script callId still closes the foreground approval while keeping the background card pending', () => {
  const state = reduce(emptyTranscript, {
    type: 'load',
    events: [
      {
        type: 'turn.started',
        sessionId: 't-reuse',
        seq: 0,
        text: 'turn 1',
      },
      {
        type: 'tool.started',
        sessionId: 't-reuse',
        seq: 1,
        callId: 'call-1',
        tool: 'run_script',
        input: {title: 'bg', background: true, code: 'await sh("echo hi")'},
      },
      {
        type: 'tool.finished',
        sessionId: 't-reuse',
        seq: 2,
        callId: 'call-1',
        ok: true,
        summary: 'Started background script',
      },
      {
        type: 'job.updated',
        sessionId: 't-reuse',
        seq: 3,
        jobId: 'job-bg-1',
        callId: 'call-1',
        command: 'sleep 30',
        startedAt: 1,
        state: 'running',
      },
      {
        type: 'turn.finished',
        sessionId: 't-reuse',
        seq: 4,
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      },
      {
        type: 'approval.request',
        sessionId: 't-reuse',
        seq: 5,
        requestId: 'req-bg-reuse',
        callId: 'call-1',
        background: true,
        action: {kind: 'exec', command: 'echo bg'},
      },
      {
        type: 'turn.started',
        sessionId: 't-reuse',
        seq: 6,
        text: 'turn 2',
      },
      {
        type: 'tool.started',
        sessionId: 't-reuse',
        seq: 7,
        callId: 'call-1',
        tool: 'run_script',
        input: {title: 'fg', code: 'await sh("echo fg")'},
      },
      {
        type: 'approval.request',
        sessionId: 't-reuse',
        seq: 8,
        requestId: 'req-fg-reuse',
        callId: 'call-1',
        action: {kind: 'exec', command: 'echo fg'},
      },
      {
        type: 'turn.finished',
        sessionId: 't-reuse',
        seq: 9,
        status: 'interrupted',
        usage: {inputTokens: 1, outputTokens: 1},
      },
    ],
  });

  const bgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-bg-reuse',
  );

  const fgApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-fg-reuse',
  );

  assert.equal(bgApproval?.kind, 'approval');
  assert.equal(bgApproval.status, 'pending');
  assert.equal(fgApproval?.kind, 'approval');
  assert.equal(fgApproval.status, 'rejected');
});

test('turn.finished with retainedApprovals preserves a foreground-opened shared folder card and its choices across turns while still rejecting ordinary foreground cards', () => {
  const suggest = [
    {
      decision: 'allow' as const,
      match: {kind: 'external' as const, directory: '/tmp/shared-folder'},
    },
  ];

  const state = reduce(emptyTranscript, {
    type: 'load',
    events: [
      {
        type: 'turn.started',
        sessionId: 't-retained',
        seq: 1,
        text: 'turn 1',
      },
      {
        type: 'tool.started',
        sessionId: 't-retained',
        seq: 2,
        callId: 'call-fg-opener',
        tool: 'run_script',
        input: {
          title: 'fg opener',
          code: 'await fs.read("/tmp/shared-folder/a.txt")',
        },
      },
      {
        type: 'approval.request',
        sessionId: 't-retained',
        seq: 3,
        requestId: 'req-shared-fg',
        callId: 'call-fg-opener',
        action: {
          kind: 'external',
          path: '/tmp/shared-folder/a.txt',
          directory: '/tmp/shared-folder',
        },
        suggest,
      },
      {
        type: 'approval.request',
        sessionId: 't-retained',
        seq: 4,
        requestId: 'req-ordinary-fg',
        callId: 'call-fg-opener',
        action: {kind: 'exec', command: 'echo ordinary'},
      },
      {
        type: 'turn.finished',
        sessionId: 't-retained',
        seq: 5,
        status: 'cancelled',
        retainedApprovals: ['req-shared-fg'],
        usage: {inputTokens: 1, outputTokens: 1},
      },
      {
        type: 'turn.started',
        sessionId: 't-retained',
        seq: 6,
        text: 'turn 2',
      },
      {
        type: 'turn.finished',
        sessionId: 't-retained',
        seq: 7,
        status: 'completed',
        usage: {inputTokens: 1, outputTokens: 1},
      },
    ],
  });

  const sharedApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-shared-fg',
  );

  const ordinaryApproval = state.items.find(
    i => i.kind === 'approval' && i.id === 'req-ordinary-fg',
  );

  assert.equal(sharedApproval?.kind, 'approval');
  assert.equal(sharedApproval.status, 'pending');
  assert.deepEqual(sharedApproval.suggest, suggest);
  assert.equal(ordinaryApproval?.kind, 'approval');
  assert.equal(ordinaryApproval.status, 'rejected');
});

test('prepending an older page with a retained shared approval reconciles later approval.resolved from the tail (and keeps still-open cards pending)', () => {
  const suggest = [
    {
      decision: 'allow' as const,
      match: {kind: 'external' as const, directory: '/tmp/paged-shared'},
    },
  ];

  const page1: CoreEvent[] = [
    {
      type: 'turn.started',
      sessionId: 't-paged-retained',
      seq: 1,
      text: 'turn 1',
    },
    {
      type: 'tool.started',
      sessionId: 't-paged-retained',
      seq: 2,
      callId: 'call-fg-opener',
      tool: 'run_script',
      input: {
        title: 'fg opener',
        code: 'await fs.read("/tmp/paged-shared/a.txt")',
      },
    },
    {
      type: 'approval.request',
      sessionId: 't-paged-retained',
      seq: 3,
      requestId: 'req-shared-resolved',
      callId: 'call-fg-opener',
      action: {
        kind: 'external',
        path: '/tmp/paged-shared/a.txt',
        directory: '/tmp/paged-shared',
      },
      suggest,
    },
    {
      type: 'approval.request',
      sessionId: 't-paged-retained',
      seq: 4,
      requestId: 'req-shared-still-open',
      callId: 'call-fg-opener',
      action: {
        kind: 'external',
        path: '/tmp/paged-shared/b.txt',
        directory: '/tmp/paged-shared',
      },
      suggest,
    },
    {
      type: 'turn.finished',
      sessionId: 't-paged-retained',
      seq: 5,
      status: 'cancelled',
      retainedApprovals: ['req-shared-resolved', 'req-shared-still-open'],
      usage: {inputTokens: 1, outputTokens: 1},
    },
  ];

  const page2: CoreEvent[] = [
    {
      type: 'turn.started',
      sessionId: 't-paged-retained',
      seq: 6,
      text: 'turn 2',
    },
    {
      type: 'turn.finished',
      sessionId: 't-paged-retained',
      seq: 7,
      status: 'completed',
      usage: {inputTokens: 1, outputTokens: 1},
    },
  ];

  const page3: CoreEvent[] = [
    {
      type: 'turn.started',
      sessionId: 't-paged-retained',
      seq: 8,
      text: 'turn 3',
    },
    {
      type: 'approval.resolved',
      sessionId: 't-paged-retained',
      seq: 9,
      requestId: 'req-shared-resolved',
      approved: true,
    },
    {
      type: 'turn.finished',
      sessionId: 't-paged-retained',
      seq: 10,
      status: 'completed',
      usage: {inputTokens: 1, outputTokens: 1},
    },
  ];

  // Full replay baseline
  const full = reduce(emptyTranscript, {
    type: 'load',
    events: [...page1, ...page2, ...page3],
  });

  // Paged reload: load tail (page3), prepend intermediate page2, then prepend page1.
  let paged = reduce(emptyTranscript, {type: 'load', events: page3});
  paged = reduce(paged, {type: 'prepend', events: page2});
  paged = reduce(paged, {type: 'prepend', events: page1});

  const fullResolved = full.items.find(
    i => i.kind === 'approval' && i.id === 'req-shared-resolved',
  );

  const pagedResolved = paged.items.find(
    i => i.kind === 'approval' && i.id === 'req-shared-resolved',
  );

  const fullOpen = full.items.find(
    i => i.kind === 'approval' && i.id === 'req-shared-still-open',
  );

  const pagedOpen = paged.items.find(
    i => i.kind === 'approval' && i.id === 'req-shared-still-open',
  );

  assert.equal(fullResolved?.kind, 'approval');
  assert.equal(fullResolved.status, 'approved');
  assert.equal(pagedResolved?.kind, 'approval');
  assert.equal(
    pagedResolved.status,
    'approved',
    'prepended retained card must reconcile with later approval.resolved from tail instead of reopening as pending',
  );

  assert.equal(fullOpen?.kind, 'approval');
  assert.equal(fullOpen.status, 'pending');
  assert.equal(pagedOpen?.kind, 'approval');
  assert.equal(
    pagedOpen.status,
    'pending',
    'still-open retained card must stay pending and actionable after prepend',
  );

  assert.deepEqual(pagedOpen.suggest, suggest);
  assert.equal(paged.pendingApprovalResolutions, undefined);
});
