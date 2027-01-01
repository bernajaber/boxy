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

test('turn.finished keeps pending approvals for a running background script open while closing foreground approvals', () => {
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
      ev({
        type: 'job.updated',
        callId: 'bg-call',
        jobId: 'job-1',
        command: 'bg',
        state: 'running',
        startedAt: 1,
      }),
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
      // Follow-up turn starts, asks a foreground approval, and finishes while bg job is still running.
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
