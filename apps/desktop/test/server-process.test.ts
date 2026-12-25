import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mock, test, type TestContext} from 'node:test';

import type {WebContents} from 'electron';

/** The server's process as Electron hands it to main; the test says when it reports and when it dies. */
class FakeChild extends EventEmitter {
  postMessage(): void {}

  push(name: string, payload?: unknown): void {
    this.emit('message', {t: 'push', name, payload});
  }
}

let children: FakeChild[] = [];

mock.module('electron', {
  exports: {
    app: {isPackaged: false, getVersion: () => '0.0.0'},
    MessageChannelMain: class {
      port1 = {};
      port2 = {};
    },
    utilityProcess: {
      fork: () => {
        const child = new FakeChild();
        children.push(child);

        return child;
      },
    },
  },
});

/** Long enough for a reloaded page to ask for its port and get an answer. */
const settled = async () => {
  for (let i = 0; i < 3; i++)
    await new Promise(resolve => setImmediate(resolve));
};

/** A running server and one window, which asks for its port each time its page loads, as the preload does. */
async function setup(t: TestContext) {
  const {ServerProcess} = await import('../src/main/server-process');
  t.mock.timers.enable({apis: ['setTimeout']});
  children = [];
  const seen: string[] = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    postMessage: (_channel: string, message: {error: string} | null) =>
      void seen.push(message ? `error: ${message.error}` : 'port'),
  }) as unknown as WebContents;

  const server = new ServerProcess(
    {shell: {}} as never,
    () => {
      seen.push('reload');
      setImmediate(() => void server.connect(contents));
    },
    () => {},
  );

  const child = () => children.at(-1)!;

  return {
    seen,
    server,
    started: () => children.length,
    load: () => void server.connect(contents),
    ready: async () => {
      child().push('ready');
      await settled();
    },
    crash: async (error?: string) => {
      if (error) child().push('startError', error);
      child().emit('exit', 1);
      await settled();
    },
    /** Lets the wait before the next restart pass. */
    restart: async () => {
      const before = children.length;
      t.mock.timers.tick(15_000);
      await settled();
      assert.equal(children.length, before + 1);
    },
  };
}

test('a window whose server crashes and cannot start again is told why', async t => {
  const {seen, server, load, ready, crash, restart} = await setup(t);
  void server.start({} as never);
  load();
  await ready();
  assert.deepEqual(seen, ['port']);

  await crash();
  assert.deepEqual(seen, ['port']);
  await restart();
  await crash('No space left on device');
  assert.deepEqual(seen, ['port', 'reload', 'error: No space left on device']);

  // It stays on that screen until a restart works.
  seen.length = 0;
  await restart();
  await crash('No space left on device');
  assert.deepEqual(seen, []);
  await restart();
  await ready();
  assert.deepEqual(seen, ['reload', 'port']);
});

test('Retry starts the server at once, and the page gets a port even if it stopped waiting', async t => {
  const {seen, server, load, ready, crash, restart, started} = await setup(t);
  void server.start({} as never);
  load();
  await ready();
  await crash();
  await restart();
  await crash('No space left on device');

  seen.length = 0;
  const before = started();
  load();
  assert.equal(started(), before + 1);
  // Killed before it could say why: the last known cause still stands.
  await crash();
  assert.ok(seen.length > 0);
  assert.ok(seen.every(s => s === 'error: No space left on device'));

  seen.length = 0;
  load();
  await ready();
  // The page may have given up by now, so it is loaded again too.
  assert.equal(seen[0], 'reload');
  assert.equal(seen.at(-1), 'port');
});

test('a server that crashes once is replaced and the page reloads', async t => {
  const {seen, server, load, ready, crash, restart} = await setup(t);
  void server.start({} as never);
  load();
  await ready();

  for (let i = 0; i < 3; i++) {
    seen.length = 0;
    await crash();
    assert.deepEqual(seen, []);
    await restart();
    await ready();
    assert.deepEqual(seen, ['reload', 'port']);
  }
});

test('a first launch that keeps failing shows the cause to the waiting window', async t => {
  const {seen, server, load, crash, restart} = await setup(t);
  void server.start({} as never);
  load();
  await crash('No space left on device');
  assert.deepEqual(seen, []);
  await restart();
  await crash('No space left on device');
  assert.deepEqual(seen, ['error: No space left on device']);
});
