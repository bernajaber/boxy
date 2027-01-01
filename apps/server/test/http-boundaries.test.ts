import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';

import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
} from '@n8n-werk/protocol/host-api/wire';

import {createHttpServer} from '../src/http';

test('closing a response before authentication completes does not subscribe', async () => {
  let release!: (value: unknown) => void;
  const reached = new Promise(resolve => {
    release = resolve;
  });

  let subscriptions = 0;
  const server = createHttpServer({
    gate: {
      refusal: 'No',
      routes: async () => false,
      reach: () => reached as never,
    },
  });

  const req = Object.assign(new EventEmitter(), {
    url: '/api/events',
    method: 'GET',
    headers: {[API_VERSION_HEADER]: String(HOST_API_VERSION)},
  });

  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write() {},
    end() {},
  });

  server.emit('request', req, res);
  await new Promise(resolve => setImmediate(resolve));
  res.destroyed = true;
  res.emit('close');
  release({
    events: {
      subscribe() {
        subscriptions++;

        return () => {};
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subscriptions, 0);
});

test('static requests reject unsupported methods and files outside the web root', async () => {
  const {mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync} =
    await import('node:fs');

  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {Writable} = await import('node:stream');
  const dir = mkdtempSync(join(tmpdir(), 'boxy-web-'));
  const web = join(dir, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), 'home');
  writeFileSync(join(dir, 'private.txt'), 'private');
  symlinkSync(join(dir, 'private.txt'), join(web, 'linked.txt'));
  const server = createHttpServer({
    webDir: web,
    gate: {refusal: 'No', routes: async () => false, reach: () => undefined},
  });

  const request = async (url: string, method: string) => {
    const req = Object.assign(new EventEmitter(), {url, method, headers: {}});
    let status = 0;
    const res = Object.assign(
      new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
      {
        writeHead(code: number) {
          status = code;

          return this;
        },
      },
    );

    const done = new Promise<void>(resolve => res.on('finish', resolve));
    server.emit('request', req, res);
    await done;

    return status;
  };

  try {
    assert.equal(await request('/index.html', 'GET'), 200);
    assert.equal(await request('/linked.txt', 'GET'), 404);
    assert.equal(await request('/index.html', 'POST'), 405);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('closing a sync event response before session lookup does not subscribe', async () => {
  const {accountGate} = await import('../src/account-gate');
  const {SYNC_EVENTS_PATH} = await import('@n8n-werk/host');
  let release!: (value: unknown) => void;
  const pending = new Promise(resolve => {
    release = resolve;
  });

  let subscriptions = 0;
  const directory = {authenticate: () => pending};
  const hosts = {
    subscribeChanges() {
      subscriptions++;

      return () => {};
    },
  };

  const gate = accountGate(directory as never, hosts as never, {} as never);
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    headers: {},
    url: SYNC_EVENTS_PATH,
  });

  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write() {},
    end() {},
  });

  const result = gate.routes(req as never, res as never, SYNC_EVENTS_PATH);
  res.destroyed = true;
  res.emit('close');
  release({accountId: 'test'});
  assert.equal(await result, true);
  assert.equal(subscriptions, 0);
});

test('closing both stream sides cleans up one subscription once', async () => {
  let removed = 0;
  const events = {
    subscribe() {
      return () => {
        removed++;
      };
    },
  };

  const server = createHttpServer({
    gate: {
      refusal: 'No',
      routes: async () => false,
      reach: () => ({events}) as never,
    },
  });

  const req = Object.assign(new EventEmitter(), {
    url: '/api/events',
    method: 'GET',
    headers: {[API_VERSION_HEADER]: String(HOST_API_VERSION)},
  });

  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write() {},
    end() {},
  });

  server.emit('request', req, res);
  await new Promise(resolve => setImmediate(resolve));
  req.emit('close');
  res.emit('close');
  assert.equal(removed, 1);
});

test('closed cloud stream responses do not start a command or terminal', async () => {
  const {accountGate} = await import('../src/account-gate');
  const {CLOUD_PROVIDER_EXEC_STREAM_PATH, CLOUD_PROVIDER_PTY_OPEN_PATH} =
    await import('@n8n-werk/sandbox');

  let started = 0;
  const hosts = {
    cloudProviderExecStream() {
      started++;
    },
    openCloudPty() {
      started++;
    },
  };

  const gate = accountGate(
    {authenticate: async () => ({accountId: 'test'})} as never,
    hosts as never,
    {} as never,
  );

  for (const [path, body] of [
    [CLOUD_PROVIDER_EXEC_STREAM_PATH, {id: 'test', command: 'ignored'}],
    [CLOUD_PROVIDER_PTY_OPEN_PATH, {id: 'test', cwd: '/', cols: 80, rows: 24}],
  ] as const) {
    for (const initiallyClosed of [true, false]) {
      const res = Object.assign(new EventEmitter(), {
        destroyed: initiallyClosed,
        writableEnded: false,
        writeHead() {},
        write() {},
        end() {},
      });

      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: path,
        headers: {'content-type': 'application/json'},
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(body));
          res.destroyed = true;
        },
      });

      assert.equal(await gate.routes(req as never, res as never, path), true);
    }
  }

  assert.equal(started, 0);
});
