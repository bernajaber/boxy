import assert from 'node:assert/strict';
import {test} from 'node:test';

import {AppContext} from '../src/app-context.ts';

test('concurrent startTurn calls reject the second without releasing the active turn lease', async () => {
  let resolveLease!: (ok: boolean) => void;
  let acquireCalls = 0;
  let releaseCalls = 0;
  let handleCalls = 0;
  let running = false;

  const session = {
    get running() {
      return running;
    },
    handle() {
      handleCalls++;
      running = true;

      return new Promise<void>(() => {
        // Keep turn running while we assert lease state.
      });
    },
    cancel() {},
  };

  const fakeCtx = {
    __proto__: AppContext.prototype,
    startingTurns: new Set<string>(),
    stops: new Map<string, AbortController>(),
    gitQueue: {check: () => {}},
    turnLeases: new Map<string, ReturnType<typeof setInterval>>(),
    pendingTurnTokens: new Map<string, number>(),
    activeTurns: new Map<string, unknown>(),
    activeToolCalls: new Map<string, unknown>(),
    nextTurnToken: 0,
    threads: {
      running: () => running,
      recoverTurn: async () => {},
      session: async () => session,
      liveSession: () => session,
    },
    store: {
      acquireThreadLease: () => {
        acquireCalls++;

        return new Promise<boolean>(resolve => {
          resolveLease = resolve;
        });
      },
      releaseThreadLease: async () => {
        releaseCalls++;
      },
      thread: () => ({id: 't1', modelId: undefined, archivedAt: undefined}),
    },
    telemetry: {captureError: () => {}},
    ensureCatalogForModel: async () => {},
    usage: {ensureImported: async () => {}},
    broadcastWorkspace: () => {},
    cleanupTurnToolCalls: () => {},
    releaseTurnLease: async () => {
      releaseCalls++;
    },
  };

  const startTurn = AppContext.prototype.startTurn.bind(
    fakeCtx as unknown as AppContext,
  );

  const isStartingTurn = AppContext.prototype.isStartingTurn.bind(
    fakeCtx as unknown as AppContext,
  );

  const first = startTurn('t1', {text: 'routine 1', attachments: []});
  assert.equal(isStartingTurn('t1'), true);

  await assert.rejects(
    () => startTurn('t1', {text: 'routine 2', attachments: []}),
    /The agent is still working/,
  );

  assert.equal(acquireCalls, 1, 'second call must not acquire the lease');
  assert.equal(
    releaseCalls,
    0,
    'rejected second call must not release the active lease',
  );

  resolveLease(true);
  await first;

  assert.equal(isStartingTurn('t1'), false);
  assert.equal(handleCalls, 1);
  assert.equal(releaseCalls, 0);

  const timer = fakeCtx.turnLeases.get('t1');
  if (timer) clearInterval(timer);
});

test('a refused turn is still starting until its lease is back', async () => {
  let released!: () => void;
  const fakeCtx = {
    __proto__: AppContext.prototype,
    startingTurns: new Set<string>(),
    stops: new Map<string, AbortController>(),
    gitQueue: {check: () => {}},
    threads: {
      running: () => false,
      recoverTurn: async () => {},
      session: () => Promise.reject(new Error('No models are enabled.')),
    },
    store: {
      acquireThreadLease: async () => true,
      releaseThreadLease: () =>
        new Promise<void>(resolve => (released = resolve)),
      thread: () => ({id: 't1'}),
    },
    ensureCatalogForModel: async () => {},
    usage: {ensureImported: async () => {}},
  } as unknown as AppContext;

  const refused = fakeCtx.startTurn('t1', {text: 'one', attachments: []});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fakeCtx.isStartingTurn('t1'), true);
  released();
  await assert.rejects(refused, /No models are enabled/);
  assert.equal(fakeCtx.isStartingTurn('t1'), false);
});
