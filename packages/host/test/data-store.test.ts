import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {Batch} from '../src/data/backend.ts';
import {DataStore} from '../src/data/data-store.ts';
import {MemoryBackend} from '../src/data/memory-backend.ts';
import {RevConflict} from '../src/data/record.ts';
import {WorkspaceFile} from '../src/stores/workspace/workspace-file.ts';

interface Item {
  id: string;
  name: string;
  rev?: number;
  savedAt?: number;
  accountId?: string;
}

const specs = [
  {kind: 'items', scope: 'account', ordered: true},
  {kind: 'local', scope: 'host'},
] as const;

test('a commit saves only the records whose content changed, each at its next revision', async () => {
  const backend = new MemoryBackend();
  const store = await DataStore.open(backend, specs);
  const items = store.records<Item>('items');
  items.push({id: 'a', name: 'A'}, {id: 'b', name: 'B'});

  assert.deepEqual(
    store.commit().map(c => [c.id, c.rev]),
    [
      ['a', 1],
      ['b', 1],
    ],
  );

  assert.equal(items[0]!.accountId, 'local', 'account records get the account');
  assert.equal(
    (store.records<{accountId?: string}>('local')[0] ?? {}).accountId,
    undefined,
  );

  items[1]!.name = 'B2';
  assert.deepEqual(store.commit(), [{kind: 'items', id: 'b', rev: 2}]);
  assert.deepEqual(store.commit(), [], 'nothing changed, nothing saved');
  await store.flush();
  assert.equal(backend.writes, 2);

  const reopened = await DataStore.open(backend, specs);
  assert.deepEqual(
    reopened.records<Item>('items').map(i => [i.id, i.name, i.rev]),
    [
      ['a', 'A', 1],
      ['b', 'B2', 2],
    ],
  );
});

test('order is saved when it changes, and deletions are logged', async () => {
  const backend = new MemoryBackend();
  const store = await DataStore.open(backend, specs);
  store.records<Item>('items').push({id: 'a', name: 'A'}, {id: 'b', name: 'B'});
  store.commit();

  store.replace('items', [...store.records<Item>('items')].reverse());
  assert.deepEqual(
    store.commit(),
    [{kind: 'items', id: '*', rev: 0, reordered: true}],
    'a move changes no record, only the order',
  );

  await store.flush();

  assert.deepEqual(
    (await DataStore.open(backend, specs))
      .records<Item>('items')
      .map(i => i.id),
    ['b', 'a'],
  );

  store.replace(
    'items',
    store.records<Item>('items').filter(i => i.id !== 'a'),
  );

  assert.deepEqual(store.commit(), [
    {kind: 'items', id: 'a', rev: 0, deleted: true},
  ]);

  await store.flush();

  assert.deepEqual(
    (await DataStore.open(backend, specs))
      .records<Item>('items')
      .map(i => i.id),
    ['b'],
  );
});

test('two writers adding to an ordered collection preserve each other without write.order deleting concurrent rows', async () => {
  const backend = new MemoryBackend();
  const writerA = await DataStore.open(backend, specs);
  writerA.records<Item>('items').push({id: 'a', name: 'A'});
  writerA.commit();
  await writerA.flush();

  const writerB = await DataStore.open(backend, specs);
  writerB.records<Item>('items').push({id: 'b', name: 'B'});
  writerB.commit();
  await writerB.flush();

  // Writer A hasn't reloaded 'b' yet; adding 'c' emits write.order: ['a', 'c'].
  writerA.records<Item>('items').push({id: 'c', name: 'C'});
  writerA.commit();
  await writerA.flush();

  const reloaded = await DataStore.open(backend, specs);
  assert.deepEqual(
    reloaded
      .records<Item>('items')
      .map(i => i.id)
      .sort(),
    ['a', 'b', 'c'],
  );
});

test('a write that names an old revision is refused', async () => {
  const store = await DataStore.open(new MemoryBackend(), specs);
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  store.expectRev('items', 'a', 1);
  assert.throws(() => store.expectRev('items', 'a', 0), RevConflict);
  assert.throws(() => store.expectRev('items', 'gone', 1), /is gone/);
});

test('readers follow changes from a cursor, and start over when it is from another run or too old', async () => {
  const backend = new MemoryBackend();
  const store = await DataStore.open(backend, specs);
  const start = store.cursor;
  const seen: string[] = [];
  store.onChange(changes => seen.push(...changes.map(c => c.id)));
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  store.records<Item>('items')[0]!.name = 'A2';
  store.commit();

  const since = store.changesSince(start);
  assert.equal(since.reset, false);
  assert.deepEqual(since.changes, [{kind: 'items', id: 'a', rev: 2}]);
  assert.deepEqual(seen, ['a', 'a']);
  assert.deepEqual(store.changesSince(since.cursor).changes, []);

  const other = await DataStore.open(backend, specs);
  assert.equal(other.changesSince(since.cursor).reset, true);
  assert.equal(store.changesSince(null).reset, true);

  for (let i = 0; i < 2100; i++) {
    store.records<Item>('items')[0]!.name = `A${i}`;
    store.commit();
  }

  assert.equal(store.changesSince(since.cursor).reset, true);
});

test('a commit made while a reload reads the backend is kept, not replaced by the older read', async () => {
  const backend = new MemoryBackend();
  const store = await DataStore.open(backend, specs);
  const load = backend.load.bind(backend);
  let reading!: () => void;
  const started = new Promise<void>(resolve => {
    reading = resolve;
  });

  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });

  // Only the first read is held back, so the reload's read is older than the commit below.
  backend.load = async kind => {
    const rows = await load(kind);
    backend.load = load;
    reading();
    await gate;

    return rows;
  };

  const reloaded = store.reload('items');
  await started;
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  release();
  await reloaded;

  assert.deepEqual(
    store.records<Item>('items').map(i => i.id),
    ['a'],
  );
});

test('batch coalesces commits into one write and can wait for an after-promise before persisting', async () => {
  const backend = new MemoryBackend();
  const store = await DataStore.open(backend, specs);
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });

  store.batch(
    () => {
      store.records<Item>('items').push({id: 'a', name: 'A'});
      store.commit();
      store.records<Item>('local').push({id: 'sel', name: 'S'});
      store.commit();
    },
    {after: () => gate},
  );

  // Let microtasks drain: the backend write must not run before `gate` resolves.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(backend.writes, 0, 'persistence waits for after-promise');

  release();
  await store.flush();
  assert.equal(backend.writes, 1, 'both commits coalesced into one write');
});

/** Refuses the next `failures` writes, as a full disk does. */
class FailingBackend extends MemoryBackend {
  failures = 0;

  override async write(batch: Batch): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('could not extend file: No space left on device');
    }

    await super.write(batch);
  }
}

test('a failed write is saved by the next flush, with its additions, edits, deletions and order', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);
  store
    .records<Item>('items')
    .push({id: 'a', name: 'A'}, {id: 'b', name: 'B'}, {id: 'c', name: 'C'});

  store.commit();
  await store.flush();

  backend.failures = 1;
  const [a, b] = store.records<Item>('items');
  b!.name = 'B2';
  store.replace('items', [{id: 'd', name: 'D'}, b, a]);
  store.commit();
  await store.flush();

  const reopened = await DataStore.open(backend, specs);
  assert.deepEqual(
    reopened.records<Item>('items').map(i => [i.id, i.name]),
    [
      ['d', 'D'],
      ['b', 'B2'],
      ['a', 'A'],
    ],
  );

  const writes = backend.writes;
  assert.deepEqual(store.commit(), [], 'saved once, not again');
  await store.flush();
  assert.equal(backend.writes, writes);
});

test('a failed write is retried without another commit, until it goes through', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({apis: ['setTimeout']});
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);

  backend.failures = 2;
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  await settle();
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(await backend.load('items'), []);
  t.mock.timers.tick(2_000);
  await settle();
  assert.equal((await backend.load('items')).length, 1);
});

test('a later change to a record whose write failed is kept', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);

  backend.failures = 1;
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  store.records<Item>('items')[0]!.name = 'A2';
  store.commit();
  await store.flush();

  const reopened = await DataStore.open(backend, specs);
  assert.deepEqual(
    reopened.records<Item>('items').map(i => i.name),
    ['A2'],
  );
});

test('a reload does not lose what a failed write left out', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);

  backend.failures = 1;
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  await new Promise(resolve => setImmediate(resolve));
  await store.reload('items');

  assert.deepEqual(
    store.records<Item>('items').map(i => i.name),
    ['A'],
  );

  store.stopRetrying();
});

test('a reload keeps unsaved changes while writes still fail, but not over a newer one', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);
  store
    .records<Item>('items')
    .push(
      {id: 'mine', name: 'M'},
      {id: 'theirs', name: 'T'},
      {id: 'gone', name: 'G'},
    );

  store.commit();
  await store.flush();

  const changes: string[] = [];
  store.onChange(c => changes.push(...c.map(x => x.id)));
  backend.failures = Infinity;
  const [mine, theirs] = store.records<Item>('items');
  mine!.name = 'M2';
  theirs!.name = 'T2';
  store.replace('items', [{id: 'new', name: 'N'}, mine, theirs]);
  store.commit();
  await store.flush();

  // Another host saves the same record meanwhile.
  await MemoryBackend.prototype.write.call(backend, {
    items: {put: [{id: 'theirs', name: 'T3', rev: 2}], delete: []},
  });

  await store.reload('items');
  const names = () => store.records<Item>('items').map(i => i.name);
  assert.deepEqual(names(), ['N', 'M2', 'T3']);
  assert.deepEqual(
    changes,
    ['new', 'mine', 'theirs', 'gone', 'theirs'],
    'retries tell nobody anything new',
  );

  backend.failures = 0;
  await store.flush();
  const reopened = await DataStore.open(backend, specs);
  assert.deepEqual(
    reopened.records<Item>('items').map(i => [i.name, i.rev]),
    [
      ['N', 1],
      ['M2', 2],
      ['T3', 2],
    ],
  );
});

test('a record the backend always refuses does not hold up the others', async t => {
  t.mock.method(console, 'error', () => {});

  class PickyBackend extends MemoryBackend {
    override async write(batch: Batch): Promise<void> {
      if (JSON.stringify(batch).includes('refused')) throw new Error('refused');
      await super.write(batch);
    }
  }

  const backend = new PickyBackend();
  const store = await DataStore.open(backend, specs);
  store
    .records<Item>('items')
    .push({id: 'bad', name: 'refused'}, {id: 'same-batch', name: 'ok'});

  store.commit();
  store.records<Item>('items').push({id: 'later', name: 'ok'});
  store.commit();
  await store.flush();
  store.stopRetrying();

  assert.deepEqual(
    ((await backend.load('items')) as Item[]).map(i => i.id).sort(),
    ['later', 'same-batch'],
  );
});

test('a retry stops early when the backend is down, and starts elsewhere the next time', async t => {
  t.mock.method(console, 'error', () => {});
  const tried: string[] = [];

  class DownBackend extends MemoryBackend {
    down = false;

    override async write(batch: Batch): Promise<void> {
      const ids = batch.items!.put.map(r => (r as Item).id);

      if (this.down) {
        tried.push(ids.join());
        throw new Error('down');
      }

      await super.write(batch);
    }
  }

  const backend = new DownBackend();
  const store = await DataStore.open(backend, specs);
  backend.down = true;
  for (const id of ['a', 'b', 'c', 'd', 'e'])
    store.records<Item>('items').push({id, name: id});
  store.commit();
  await store.flush();
  await store.flush();
  assert.deepEqual(tried, ['a,b,c,d,e', 'a', 'b', 'c', 'd']);

  backend.down = false;
  await store.flush();
  assert.deepEqual(
    ((await backend.load('items')) as Item[]).map(i => i.id),
    ['a', 'b', 'c', 'd', 'e'],
    'in their own order, not the order they were saved in',
  );
});

test('a failed change to a record without a revision does not replace a newer one', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend({
    items: [{id: 'old', name: 'O'} as Item, {id: 'gone', name: 'G'} as Item],
  });

  const store = await DataStore.open(backend, specs);
  store.replace('items', [{id: 'old', name: 'mine'}]);
  backend.failures = Infinity;
  store.commit();
  await store.flush();
  await store.reload('items');
  assert.deepEqual(
    store.records<Item>('items').map(i => i.name),
    ['mine'],
    'the edit and the deletion both survive a reload',
  );

  await MemoryBackend.prototype.write.call(backend, {
    items: {put: [{id: 'old', name: 'theirs', rev: 1}], delete: []},
  });

  backend.failures = 0;
  await store.flush();
  assert.deepEqual(
    ((await backend.load('items')) as Item[]).map(i => i.name),
    ['theirs'],
  );
});

test('workspace.json is not read back as saved when its write failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-workspace-file-'));

  try {
    const file = new WorkspaceFile(dir);
    const put = (id: string) =>
      file.write({
        projects: {put: [{id, name: id, sources: [], rev: 1}], delete: []},
      });

    await put('saved');
    chmodSync(dir, 0o500);
    await assert.rejects(put('lost'));
    chmodSync(dir, 0o700);
    assert.deepEqual(
      (await file.load('projects')).map(p => (p as Item).id),
      ['saved'],
    );
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, {recursive: true, force: true});
  }
});

test('an order saved while a new record is not is saved again once it is', async t => {
  t.mock.method(console, 'error', () => {});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);
  const item = (id: string): Item => ({id, name: id});
  store.records<Item>('items').push(item('a'), item('b'));
  store.commit();
  await store.flush();

  backend.failures = 1;
  store.replace('items', [item('first'), ...store.records<Item>('items')]);
  store.commit();
  store.records<Item>('items').push(item('last'));
  store.commit();
  await store.flush();

  assert.deepEqual(
    ((await backend.load('items')) as Item[]).map(i => i.id),
    ['first', 'a', 'b', 'last'],
  );
});

test('a write that landed is not tried again when only its version is unknown', async () => {
  class NoVersionBackend extends MemoryBackend {
    override async collectionVersion(kind: string): Promise<number> {
      if (this.writes > 0) throw new Error('offline');

      return super.collectionVersion(kind);
    }
  }

  const backend = new NoVersionBackend();
  const store = await DataStore.open(backend, specs);
  store.records<Item>('items').push({id: 'a', name: 'A'});
  store.commit();
  await store.flush();
  await store.flush();
  assert.equal(backend.writes, 1);
});
