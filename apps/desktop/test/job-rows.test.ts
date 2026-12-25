import assert from 'node:assert/strict';
import {test} from 'node:test';

import {groupItems} from '../src/renderer/src/features/transcript/group-items.ts';
import {jobIndex} from '../src/renderer/src/features/transcript/job-refs.ts';
import type {
  Item,
  JobInfo,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

type ToolItem = Extract<Item, {kind: 'tool'}>;

const run = (id: string, job: Partial<JobInfo> & {id: string}): ToolItem => ({
  kind: 'tool',
  id,
  tool: 'run_command',
  input: {command: 'bash ./scripts/fake-build.sh', background: true},
  output: `[${job.id} running in the background]`,
  status: 'ok',
  job: {
    command: 'bash ./scripts/fake-build.sh',
    state: 'running',
    startedAt: 0,
    waiting: false,
    output: '',
    ...job,
  },
});

const call = (
  id: string,
  tool: string,
  input: object,
  rest: Partial<ToolItem> = {},
): ToolItem => ({
  kind: 'tool',
  id,
  tool,
  input,
  output: '',
  status: 'ok',
  ...rest,
});

const rowIds = (items: Item[]) =>
  groupItems(items).flatMap(g =>
    g.kind === 'activity' ? g.items.map(i => i.id) : [g.id],
  );

test("a wait or stop of a command started in the same run of calls shows on that command's row", () => {
  const items: Item[] = [
    run('c1', {id: 'job_aa', state: 'exited', exitCode: 0}),
    call(
      'c2',
      'command_output',
      {job: 'job_aa'},
      {output: '…\n[job_aa exited 0]'},
    ),
    // No id given: its result names the job.
    call('c3', 'command_stop', {}, {output: '…\n[job_aa exited 0]'}),
    call('c4', 'read_file', {path: 'a.ts'}),
  ];

  assert.deepEqual(rowIds(items), ['c1', 'c4']);
});

test('a running wait without an id folds into the job the agent is waiting on', () => {
  const items: Item[] = [
    run('c1', {id: 'job_aa', waiting: true}),
    call('c2', 'command_output', {}, {status: 'running'}),
  ];

  assert.deepEqual(rowIds(items), ['c1']);
  assert.equal(jobIndex(items).waitingId, 'job_aa');
});

test('a failed call, or one for a command started elsewhere, keeps its own row', () => {
  const items: Item[] = [
    run('c1', {id: 'job_aa'}),
    call('c2', 'command_output', {job: 'job_zz'}, {status: 'error'}),
    call('c3', 'command_stop', {job: 'job_bb'}, {output: '[job_bb stopped]'}),
  ];

  assert.deepEqual(rowIds(items), ['c1', 'c2', 'c3']);
  assert.deepEqual(jobIndex(items).byId.get('job_aa'), {
    callId: 'c1',
    command: 'bash ./scripts/fake-build.sh',
    waiting: false,
  });
});
