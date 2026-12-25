import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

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

/** Refuses writes while `refuses` says so, and can't be reached at all while `down`. */
class FailingBackend extends MemoryBackend {
  refuses: (batch: Batch) => boolean = () => false;
  down = false;
  tries = 0;

  override async load(kind: string): Promise<unknown[]> {
    if (this.down) throw new Error('connection refused');

    return super.load(kind);
  }

  override async write(batch: Batch): Promise<void> {
    this.tries++;
    if (this.down) throw new Error('connection refused');
    if (this.refuses(batch)) throw new Error('No space left on device');
    await super.write(batch);
  }

  async items(): Promise<Item[]> {
    return (await super.load('items')) as Item[];
  }
}

/** A store whose clock and retry timer move only by `tick`, on a backend with `ids` saved. */
async function failingStore(t: TestContext, ...ids: string[]) {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  const backend = new FailingBackend();
  const store = await DataStore.open(backend, specs);
  const items = () => store.records<Item>('items');
  items().push(...ids.map(id => ({id, name: id})));
  store.commit();
  await store.flush();

  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    // The memory backend answers in microtasks: all of them have run by now.
    await new Promise(resolve => setImmediate(resolve));
  };

  return {backend, store, items, tick};
}

const names = (items: readonly Item[]) => items.map(i => i.name);

test('a failed write is saved by the next flush, with its additions, edits, deletions and order', async t => {
  const {backend, store, items} = await failingStore(t, 'a', 'b', 'c');
  backend.refuses = () => true;
  const [a, b] = items();
  b!.name = 'b2';
  store.replace('items', [{id: 'd', name: 'd'}, b, a]);
  store.commit();
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['a', 'b', 'c']);

  backend.refuses = () => false;
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['d', 'b2', 'a']);
  assert.equal(items()[1], b, 'callers keep working on the same record');

  const {tries} = backend;
  assert.deepEqual(store.commit(), []);
  await store.flush();
  assert.equal(backend.tries, tries, 'saved once, not again');
});

test('a failed write is tried again on its own, ever later, and soon again after it worked', async t => {
  const {backend, store, items, tick} = await failingStore(t, 'a');
  backend.down = true;
  items()[0]!.name = 'a2';
  store.commit();
  await tick(0);
  await tick(1_000);
  backend.down = false;
  await tick(1_999);
  assert.deepEqual(names(await backend.items()), ['a']);
  await tick(1);
  assert.deepEqual(names(await backend.items()), ['a2']);

  // This time the user's next edit clears it, not a retry.
  backend.down = true;
  items()[0]!.name = 'a3';
  store.commit();
  await tick(0);
  await tick(1_000);
  backend.down = false;
  items()[0]!.name = 'a4';
  store.commit();
  await tick(0);
  assert.deepEqual(names(await backend.items()), ['a4']);

  backend.refuses = () => true;
  items()[0]!.name = 'a5';
  store.commit();
  await tick(0);
  backend.refuses = () => false;
  await tick(1_000);
  assert.deepEqual(names(await backend.items()), ['a5']);
});

test('a backend that is down gets no writes from a retry', async t => {
  const {backend, store, items} = await failingStore(t);
  backend.down = true;
  items().push({id: 'a', name: 'a'}, {id: 'b', name: 'b'});
  store.commit();
  await store.flush();
  const {tries} = backend;
  await store.flush();
  assert.equal(backend.tries, tries);

  backend.down = false;
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['a', 'b']);
});

test('records that the backend always refuses do not hold up the others, of their kind or another', async t => {
  const {backend, store, items} = await failingStore(t, 'a');
  backend.refuses = batch => JSON.stringify(batch).includes('refused');
  items().unshift({id: 'x', name: 'refused'}, {id: 'y', name: 'refused'});
  items().push({id: 'b', name: 'b'});
  store.records<Item>('local').push({id: 'open', name: 'open'});
  store.commit();
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['a', 'b']);
  assert.equal((await backend.load('local')).length, 1);

  const version = await backend.collectionVersion('items');
  await store.flush();
  assert.equal(
    await backend.collectionVersion('items'),
    version,
    'trying them again tells other copies nothing',
  );

  // Once an edit makes them fit to save, they go where the user has them.
  items()[0]!.name = 'x';
  items()[1]!.name = 'y';
  store.commit();
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['x', 'y', 'a', 'b']);
});

test('a new failure is tried again soon, whatever keeps failing beside it', async t => {
  const {backend, store, items, tick} = await failingStore(t, 'a');
  backend.refuses = batch => JSON.stringify(batch).includes('refused');
  items().push({id: 'x', name: 'refused'});
  store.commit();
  await tick(0);
  for (let i = 0; i < 10; i++) await tick(60_000);

  backend.refuses = () => true;
  items()[0]!.name = 'a2';
  store.commit();
  await tick(0);
  backend.refuses = batch => JSON.stringify(batch).includes('refused');
  await tick(1_000);
  assert.deepEqual(names(await backend.items()), ['a2']);
});

test('a write that landed but reported an error does not undo a later edit that failed', async t => {
  const {backend, store, items} = await failingStore(t, 'a');
  const write = backend.write.bind(backend);

  backend.write = async batch => {
    backend.write = write;
    await write(batch);
    throw new Error('Connection terminated');
  };

  items()[0]!.name = 'landed';
  store.commit();
  backend.refuses = batch => JSON.stringify(batch).includes('later');
  items()[0]!.name = 'later';
  store.commit();
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['landed']);

  backend.refuses = () => false;
  await store.flush();
  assert.deepEqual(names(items()), ['later']);
  assert.deepEqual(names(await backend.items()), ['later']);
});

test('a reload keeps unsaved changes, but not over what another copy saved later', async t => {
  const {backend, store, items, tick} = await failingStore(
    t,
    'mine',
    'theirs',
    'gone',
    'back',
  );

  const other = await DataStore.open(backend, specs);
  const changes: string[] = [];
  store.onChange(c => changes.push(...c.map(x => x.id)));

  backend.refuses = () => true;
  const [mine, theirs] = items();
  mine!.name = 'mine 2';
  theirs!.name = 'theirs 2';
  store.replace('items', [{id: 'new', name: 'new'}, mine, theirs]);
  store.commit();
  await tick(1);

  backend.refuses = () => false;
  const others = other.records<Item>('items');
  others[1]!.name = 'theirs 3';
  others[3]!.name = 'back 2';
  other.commit();
  await other.flush();

  backend.refuses = () => true;
  await store.reload('items');
  const expected = ['new', 'mine 2', 'theirs 3', 'back 2'];
  assert.deepEqual(names(items()), expected);
  assert.deepEqual(
    changes,
    ['new', 'mine', 'theirs', 'gone', 'back', 'theirs', 'back'],
    'a retry tells nobody anything new',
  );

  backend.refuses = () => false;
  await store.flush();
  assert.deepEqual(names(await backend.items()), expected);
});

test('a failed edit does not undo an order or a deletion that another copy saved since', async t => {
  const {backend, store, items, tick} = await failingStore(t, 'a', 'b', 'c');
  const other = await DataStore.open(backend, specs);
  backend.refuses = () => true;
  items()[0]!.name = 'a2';
  items()[2]!.name = 'c2';
  store.commit();
  await tick(1);

  backend.refuses = () => false;
  const [a, b] = other.records<Item>('items');
  other.replace('items', [b, a]);
  other.commit();
  await other.flush();

  await store.flush();
  assert.deepEqual(names(await backend.items()), ['b', 'a2']);
  assert.deepEqual(names(items()), ['b', 'a2']);
});

test('a record that was deleted and is added again is saved, though its first write fails', async t => {
  const {backend, store, items} = await failingStore(t, 'a');
  store.replace('items', []);
  store.commit();
  await store.flush();

  backend.refuses = () => true;
  items().push({id: 'a', name: 'again'});
  store.commit();
  await store.flush();
  backend.refuses = () => false;
  await store.flush();
  assert.deepEqual(names(await backend.items()), ['again']);
});

test('a record saved over another copy gets a later revision than theirs', async t => {
  const {backend, store, items, tick} = await failingStore(t, 'a');
  const other = await DataStore.open(backend, specs);
  backend.refuses = () => true;
  items()[0]!.name = 'mine';
  store.commit();
  await tick(0);

  // At the same time as this copy's edit, so neither is the later one.
  backend.refuses = () => false;

  for (const name of ['theirs', 'theirs 2']) {
    other.records<Item>('items')[0]!.name = name;
    other.commit();
  }

  await other.flush();
  await store.flush();
  assert.deepEqual(
    (await backend.items()).map(i => [i.name, i.rev]),
    [['mine', 4]],
  );
});

test('a record that another copy saves while a retry is under way is not overwritten', async t => {
  const {backend, store, items, tick} = await failingStore(t, 'a');
  const other = await DataStore.open(backend, specs);
  backend.refuses = () => true;
  items()[0]!.name = 'mine';
  store.commit();
  await tick(1);

  // The other copy's write lands between the retry's read and its write.
  backend.refuses = () => false;
  const write = backend.write.bind(backend);

  backend.write = async batch => {
    backend.write = write;
    other.records<Item>('items')[0]!.name = 'theirs';
    other.commit();
    await other.flush();
    await write(batch);
  };

  await store.flush();
  assert.deepEqual(names(await backend.items()), ['theirs']);
  await store.flush();
  assert.deepEqual(names(items()), ['theirs']);
});

test('nothing is tried again once the backend is about to close', async t => {
  const {backend, store, items, tick} = await failingStore(t);
  backend.refuses = () => true;
  items().push({id: 'a', name: 'a'});
  store.commit();
  await tick(0);
  store.stopRetrying();
  const {tries} = backend;
  await tick(60_000);
  await store.flush();
  assert.equal(backend.tries, tries);
});

test('a retry that is reading when the backend is about to close writes nothing', async t => {
  const {backend, store, items, tick} = await failingStore(t);
  backend.refuses = () => true;
  items().push({id: 'a', name: 'a'});
  store.commit();
  await tick(0);

  const {tries} = backend;
  const load = backend.load.bind(backend);

  backend.load = async kind => {
    store.stopRetrying();

    return load(kind);
  };

  await store.flush();
  assert.equal(backend.tries, tries);
});

test('retries still waiting when the backend is about to close are dropped, a new save is not', async t => {
  const {backend, store, items, tick} = await failingStore(t);
  backend.refuses = () => true;
  items().push({id: 'a', name: 'a'}, {id: 'b', name: 'b'});
  store.commit();
  await tick(0);

  backend.refuses = () => false;
  const write = backend.write.bind(backend);

  backend.write = async batch => {
    backend.write = write;
    items().push({id: 'c', name: 'c'});
    store.commit();
    store.stopRetrying();
    await write(batch);
  };

  await store.flush();
  assert.deepEqual(names(await backend.items()), ['a', 'c']);
});

test('workspace.json: failed saves are tried again, but not over what another copy saved later', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  const dir = mkdtempSync(join(tmpdir(), 'loop-workspace-file-'));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, {recursive: true, force: true});
  });

  const file = new WorkspaceFile(dir);
  const open = (backend = new WorkspaceFile(dir)) =>
    DataStore.open(backend, [
      {kind: 'projects', scope: 'account', ordered: true},
    ]);

  const mine = await open(file);
  const projects = () => mine.records<Item>('projects');
  mine.replace(
    'projects',
    ['a', 'b', 'c', 'gone'].map(id => ({id, name: id, sources: []})),
  );

  mine.commit();
  await mine.flush();
  const other = await open();
  let mtime = Date.now();

  /** Another copy saves a record, at a time of its own on any file system. */
  const saveElsewhere = async (index: number) => {
    t.mock.timers.tick(1);
    other.records<Item>('projects')[index]!.name = 'theirs';
    other.commit();
    await other.flush();
    utimesSync(file.path, ++mtime, mtime);
  };

  chmodSync(dir, 0o500);
  mine.replace('projects', [
    ...projects().slice(0, 3),
    {id: 'new', name: 'new', sources: []},
  ]);

  for (const p of projects()) p.name = 'mine';
  mine.commit();
  await mine.flush();
  await mine.flush();
  assert.deepEqual(names((await file.load('projects')) as Item[]), [
    'a',
    'b',
    'c',
    'gone',
  ]);

  chmodSync(dir, 0o700);
  await saveElsewhere(1);

  // And once more, between the retry's read and its first write.
  const write = file.write.bind(file);

  file.write = async batch => {
    file.write = write;
    await saveElsewhere(2);
    await write(batch);
  };

  await mine.flush();
  await mine.flush();
  const expected = ['mine', 'theirs', 'theirs', 'mine'];
  assert.deepEqual(names((await open()).records<Item>('projects')), expected);
  assert.deepEqual(names(projects()), expected);
});
