import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {createHost} from '../src/create-host.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {WORKSPACE_THREAD_CAP, workspaceView} from '../src/views/workspace.ts';
import {testEnv} from './host-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'workspace-cap-'));
after(() => rmSync(dir, {recursive: true, force: true}));

test('archived threads never take the place of live ones in the workspace', async () => {
  const host = await createHost({
    env: testEnv(dir),
    loadCatalog: false,
    storage: memoryStorage(),
  });

  try {
    const {context: ctx} = host;
    const {store} = ctx;
    const open = store.createWorkspace({name: 'Open', sources: []});
    const other = store.createWorkspace({name: 'Other', sources: []});
    store.setActive(open.id, null);

    const live = store.createThread(other.id, 'Live, long ago');
    store.updateThread(live.id, {updatedAt: 1});

    const archived: string[] = [];

    store.batch(() => {
      for (let i = 0; i < WORKSPACE_THREAD_CAP + 5; i++) {
        const {id} = store.createThread(i % 2 ? open.id : other.id, `Old ${i}`);
        // Every reason that puts a live thread first.
        store.updateThread(id, {
          archivedAt: 1,
          updatedAt: 10 + i,
          unread: i % 3 === 0,
          failed: i % 5 === 0,
        });

        archived.push(id);
      }
    });

    let view = workspaceView(ctx);
    assert.equal(view.threads.length, WORKSPACE_THREAD_CAP);
    assert.ok(view.threads.some(t => t.id === live.id));
    assert.equal(view.totalThreadCount, WORKSPACE_THREAD_CAP + 6);

    // The newest of the archived ones fill what's left, whatever workspace they're in.
    const sent = new Set(view.threads.map(t => t.id));
    assert.deepEqual(
      archived.filter(id => !sent.has(id)),
      archived.slice(0, 6),
    );

    // Except the one that's open, which is always there.
    store.setActive(other.id, archived[0]!);
    view = workspaceView(ctx);
    assert.ok(view.threads.some(t => t.id === archived[0]));
    assert.ok(view.threads.some(t => t.id === live.id));
  } finally {
    await host.dispose();
  }
});
