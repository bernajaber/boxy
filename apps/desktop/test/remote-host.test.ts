import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {invokes} from '@n8n-werk/protocol/host-api/ipc';
import type {N8nWerkApi} from '@n8n-werk/protocol/host-api/ipc';

import {host, installHost} from '../src/renderer/src/lib/host.ts';
import {remoteHost} from '../src/renderer/src/lib/remote-host.ts';

test('the web client leaves off an absent trailing argument, which JSON would send as a null the host rejects', async () => {
  const sent: unknown[][] = [];

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    // The event stream stays pending; only calls answer.
    if (url.endsWith('/api/events')) return new Promise(() => {});
    sent.push((JSON.parse(String(init?.body)) as {args: unknown[]}).args);

    return Response.json({ok: true, value: null});
  }) as typeof fetch;

  const api = remoteHost({base: '', token: 't', onUnauthorized: () => {}});
  await api.getFileDiff('thread-1', 'a.txt', 'staged', undefined);

  assert.deepEqual(sent, [['thread-1', 'a.txt', 'staged']]);
  invokes.getFileDiff.args.parse(sent[0]);
  assert.throws(() =>
    invokes.getFileDiff.args.parse(['thread-1', 'a.txt', 'staged', null]),
  );
});

test('an automatic branch log with a pull request target sends a null the host accepts', async () => {
  const sent: unknown[][] = [];

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/events')) return new Promise(() => {});
    sent.push((JSON.parse(String(init?.body)) as {args: unknown[]}).args);

    return Response.json({ok: true, value: null});
  }) as typeof fetch;

  const api = remoteHost({base: '', token: 't', onUnauthorized: () => {}});
  await api.getBranchLog('thread-1', undefined, 'release');

  assert.deepEqual(sent, [['thread-1', null, 'release']]);
  invokes.getBranchLog.args.parse(sent[0]);
});

test('host.onEvent isolates listener errors across event batches and tears down bridge on installHost swap', () => {
  const prevWindow = (globalThis as {window?: unknown}).window;
  const origError = console.error;

  console.error = () => {};

  try {
    (globalThis as unknown as {window?: Record<string, unknown>}).window = {};

    let pushBatch: ((payload: CoreEvent | CoreEvent[]) => void) | undefined;
    let unsubscribed = 0;

    const apiWithBatch = {
      onEventBatch(listener: (payload: CoreEvent | CoreEvent[]) => void) {
        pushBatch = listener;

        return () => {
          unsubscribed++;
        };
      },
    } as unknown as N8nWerkApi;

    installHost(apiWithBatch);

    const seen: string[] = [];
    const lateSeen: string[] = [];
    let lateOff: (() => void) | undefined;

    const off1 = host.onEvent(e => {
      if (!lateOff) {
        // Subscribing mid-dispatch must not receive the currently dispatching event.
        lateOff = host.onEvent(ev => lateSeen.push(ev.type));
      }

      if (e.type === ('a' as CoreEvent['type'])) {
        throw new Error('boom');
      }

      seen.push(`l1:${e.type}`);
    });

    const off2 = host.onEvent(e => {
      seen.push(`l2:${e.type}`);
    });

    pushBatch?.([
      {type: 'a'} as unknown as CoreEvent,
      {type: 'b'} as unknown as CoreEvent,
    ]);

    assert.deepEqual(seen, ['l2:a', 'l1:b', 'l2:b']);
    assert.deepEqual(lateSeen, ['b']);

    off1();
    off2();
    lateOff?.();

    // Swapping to an API without onEventBatch must tear down the old bridge.
    const apiWithoutBatch = {
      onEvent: () => () => {},
    } as unknown as N8nWerkApi;

    installHost(apiWithoutBatch);
    host.onEvent(() => {});
    assert.equal(unsubscribed, 1);
  } finally {
    console.error = origError;

    if (prevWindow === undefined) {
      delete (globalThis as {window?: unknown}).window;
    } else {
      (globalThis as {window?: unknown}).window = prevWindow;
    }
  }
});
