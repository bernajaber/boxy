import assert from 'node:assert/strict';
import {test} from 'node:test';

import {projectProgress, projectScope} from '@n8n-werk/protocol/host-api/types';

test('project progress excludes canceled tickets and tasks and counts completed work', () => {
  const tickets = [{state: 'done'}, {state: 'active'}, {state: 'canceled'}];
  const tasks = [
    {completed: true},
    {completed: false},
    {completed: false, remoteStatus: {type: 'canceled'}},
  ];

  assert.deepEqual(projectProgress(tickets, tasks), {done: 2, total: 4});
  assert.deepEqual(projectProgress([{state: 'canceled'}], []), {
    done: 0,
    total: 0,
  });
});

test('legacy projects are active and archived projects stay out of other scopes', () => {
  assert.equal(projectScope({}), 'active');
  assert.equal(projectScope({status: 'completed'}), 'completed');
  assert.equal(projectScope({status: 'canceled'}), 'completed');
  assert.equal(projectScope({status: 'completed', archivedAt: 1}), 'archived');
});

test('named project rows open the project without a three-level tree', async () => {
  const {readFile} = await import('node:fs/promises');
  const folder = await readFile(
    new URL(
      '../src/renderer/src/features/sidebar/project-folder.tsx',
      import.meta.url,
    ),
    'utf8',
  );

  assert.match(folder, /aria-current=\{active \? 'page' : undefined\}/);
  assert.match(folder, /unassigned && children/);
});

test('the leader falls back to a pinned thread of the same project', async () => {
  const {projectLeadThreadId} =
    await import('@n8n-werk/protocol/host-api/types');

  const threads = [
    {
      id: 'other',
      workspaceId: 'w',
      workspaceGroupId: 'other',
      pinned: true,
      archivedAt: null,
    },
    {
      id: 'leader',
      workspaceId: 'w',
      workspaceGroupId: 'g',
      pinned: true,
      archivedAt: null,
    },
  ];

  assert.equal(projectLeadThreadId('w', {id: 'g'}, threads), 'leader');
  assert.equal(
    projectLeadThreadId('w', {id: 'g', leadThreadId: 'leader'}, threads),
    'leader',
  );
});
