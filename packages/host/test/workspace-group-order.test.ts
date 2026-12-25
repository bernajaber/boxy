import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const group = (id: string, name: string) => ({
  id,
  name,
  description: '',
  notes: '',
  issueIds: [],
  linearProjectIds: [],
  worktreeIds: [],
});

test("reordering a workspace's projects stores the order, with unknown ids ignored and unlisted projects last", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-group-order-'));
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), featureFlags: {projects: true}},
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: dir}],
  });

  const id = ctx.store.activeProjectId;
  assert.ok(id);
  // Default is stored too once it has notes; it is not one of the projects that move.
  ctx.store.saveWorkspaceGroup(id, {
    ...group('default', 'Default'),
    notes: 'n',
  });

  for (const g of ['a', 'b', 'c'])
    await handlers.saveWorkspaceGroup(id, group(g, g.toUpperCase()), 'create');

  const ids = () => ctx.store.project(id)!.groups!.map(g => g.id);
  assert.deepEqual(ids(), ['default', 'a', 'b', 'c']);

  await handlers.reorderWorkspaceGroups(id, ['c', 'a', 'b']);
  assert.deepEqual(ids(), ['default', 'c', 'a', 'b']);
  // Clients get the projects in the new order.
  assert.deepEqual(
    ctx
      .workspace()
      .projects.find(p => p.id === id)
      ?.groups?.map(g => g.id),
    ['default', 'c', 'a', 'b'],
  );

  // An id that isn't a project, Default and a repeat change nothing; a project left out follows the listed ones.
  await handlers.reorderWorkspaceGroups(id, ['b', 'gone', 'default', 'b', 'c']);
  assert.deepEqual(ids(), ['default', 'b', 'c', 'a']);

  await assert.rejects(
    async () => handlers.reorderWorkspaceGroups('missing', ['a']),
    /not found/i,
  );

  host.dispose();
});
