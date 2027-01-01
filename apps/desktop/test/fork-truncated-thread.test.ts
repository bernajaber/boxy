/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, mock, test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {AppState, SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {createElement} from 'react';

import {countFinishedTurns} from '../src/renderer/src/app/finished-turns.ts';
import {
  emptyTranscript,
  type Item,
  reduce,
} from '../src/renderer/src/features/transcript/transcript-reducer.ts';
import {answerHost, load, render, settle, until} from './page.ts';

mock.module('@/features/composer', {
  exports: {toAttachmentInputs: () => []},
});

mock.module('@/features/composer/fresh-worktree', {
  exports: {
    clearFreshWorktree: () => {},
    freshWorktree: () => false,
    setStartThreadsIn: () => {},
  },
});

mock.module('@/features/sidebar/project-places', {
  exports: {homePlacement: () => 'local'},
});

mock.module('@/features/transcript', {
  exports: {emptyTranscript, reduce},
});

mock.module('@/lib/chime', {
  exports: {playChime: () => {}},
});

mock.module('@/lib/notify', {
  exports: {showNotice: () => {}},
});

type UseAppState = (callbacks: {
  onSettingsLoaded: (settings: unknown) => void;
  onSessionShown: (
    info: SessionInfo,
    navigated: boolean,
    replaced: boolean,
  ) => void;
}) => {
  session: SessionInfo | null;
  workspace: AppState | null;
  transcript: {items: readonly Item[]};
  fork: (turns: number) => Promise<boolean>;
};

let useAppState: UseAppState;
const hostCalls: Record<string, unknown> = {
  capabilities: {local: true},
  onAppStateUpdate: undefined,
  getAppStateChanges: undefined,
};

before(async () => {
  answerHost(hostCalls);
  ({useAppState} = await load<{useAppState: UseAppState}>(
    'app/use-app-state.ts',
  ));
});

function makeTurn(
  sessionId: string,
  seqStart: number,
  text: string,
): CoreEvent[] {
  return [
    {
      sessionId,
      seq: seqStart,
      at: seqStart * 10,
      type: 'turn.started',
      text,
    } as CoreEvent,
    {
      sessionId,
      seq: seqStart + 1,
      at: seqStart * 10 + 1,
      type: 'assistant.delta',
      text: `reply:${text}`,
    } as CoreEvent,
    {
      sessionId,
      seq: seqStart + 2,
      at: seqStart * 10 + 2,
      type: 'turn.finished',
      status: 'completed',
      usage: {inputTokens: 1, outputTokens: 1},
      steps: [],
    } as CoreEvent,
  ];
}

function makeSession(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    workspaceId: 'ws-1',
    threadId: 't1',
    modelLabel: 'Fake',
    modelId: 'fake',
    contextWindow: 128_000,
    threadContextLimit: null,
    threadPolicy: null,
    threadNetwork: null,
    threadEffort: null,
    threadFast: null,
    threadSubagentModelId: null,
    threadSubagentEffort: null,
    pricing: null,
    spend: null,
    sandbox: null,
    error: null,
    errorSource: null,
    events: [],
    queued: [],
    ...overrides,
  };
}

function makeWorkspace(activeThreadId: string): AppState {
  return {
    workspaces: [
      {
        id: 'ws-1',
        name: 'demo',
        path: '/tmp/demo',
      },
    ],
    threads: [
      {
        id: 't1',
        workspaceId: 'ws-1',
        title: 'Long archived thread',
        status: 'idle',
        updatedAt: 200,
        archivedAt: 150,
      },
      {
        id: 't2',
        workspaceId: 'ws-1',
        title: 'Uncached short thread',
        status: 'idle',
        updatedAt: 100,
      },
    ],
    activeWorkspaceId: 'ws-1',
    activeThreadId,
    activeWorktreeId: null,
    activePlacement: 'local',
    worktrees: [],
  } as unknown as AppState;
}

test('forking a truncated archived thread includes omittedFinishedTurns in host.forkThread', async () => {
  const forkCalls: Array<{id: string; turns: number}> = [];
  const t1Events = [
    ...makeTurn('t1', 20, 'Third turn'),
    ...makeTurn('t1', 23, 'Fourth turn'),
  ];

  Object.assign(hostCalls, {
    getAppState: async () => makeWorkspace('t1'),
    getSession: async () =>
      makeSession({
        threadId: 't1',
        events: t1Events,
        hasEarlierEvents: true,
        earliestSeq: 20,
        totalEventCount: 50,
        omittedFinishedTurns: 2,
      }),
    getSettings: async () => ({approvalPolicy: 'auto', chime: 'off'}),
    getBotsView: async () => ({
      bots: [],
      runs: {},
      requests: {},
      pendingApprovals: [],
    }),
    forkThread: async (id: string, turns: number) => {
      forkCalls.push({id, turns});
    },
  });

  let latest: ReturnType<UseAppState> | null = null;

  function Probe() {
    latest = useAppState({
      onSettingsLoaded: () => {},
      onSessionShown: () => {},
    });

    return null;
  }

  const view = await render(createElement(Probe));

  try {
    await until(
      () =>
        latest?.session?.threadId === 't1' &&
        latest.transcript.items.filter(i => i.kind === 'turn-end').length === 2,
    );

    const finishedTurns = countFinishedTurns(
      latest!.transcript.items,
      latest!.session?.omittedFinishedTurns,
    );

    assert.equal(finishedTurns, 4);
    await settle(() => latest!.fork(finishedTurns));
    assert.deepEqual(forkCalls, [{id: 't1', turns: 4}]);
  } finally {
    await view.unmount();
  }
});

test('voice fork_thread count includes omittedFinishedTurns even when the loaded tail has 0 finished turns', () => {
  // Tail has 2 finished turns + 3 omitted before the tail -> 5 total finished turns.
  const twoInTail = reduce(emptyTranscript, {
    type: 'load',
    events: [...makeTurn('t1', 30, 'Turn 4'), ...makeTurn('t1', 33, 'Turn 5')],
  });

  assert.equal(countFinishedTurns(twoInTail.items, 3), 5);

  // Tail only has a currently-running turn (0 turn-end items) + 3 omitted finished turns -> still 3 forkable turns.
  const runningTail = reduce(emptyTranscript, {
    type: 'load',
    events: [
      {
        sessionId: 't1',
        seq: 30,
        at: 300,
        type: 'turn.started',
        text: 'Turn 4 in progress',
      } as CoreEvent,
    ],
  });

  assert.equal(countFinishedTurns(runningTail.items, 3), 3);
  assert.equal(countFinishedTurns(runningTail.items, undefined), 0);
});

test('cold-switching away from a truncated thread clears omittedFinishedTurns and tail pagination metadata', async () => {
  const t1Events = [
    ...makeTurn('t1', 20, 'Third turn'),
    ...makeTurn('t1', 23, 'Fourth turn'),
  ];

  const t1Session = makeSession({
    threadId: 't1',
    events: t1Events,
    hasEarlierEvents: true,
    earliestSeq: 20,
    totalEventCount: 50,
    omittedFinishedTurns: 2,
  });

  Object.assign(hostCalls, {
    getAppState: async () => makeWorkspace('t1'),
    getSession: async () => t1Session,
    getSettings: async () => ({
      approvalPolicy: 'auto',
      chime: 'off',
    }),
    getBotsView: async () => ({
      bots: [],
      runs: {},
      requests: {},
      pendingApprovals: [],
    }),
  });

  let latest: ReturnType<UseAppState> | null = null;

  function Probe() {
    latest = useAppState({
      onSettingsLoaded: () => {},
      onSessionShown: () => {},
    });

    return null;
  }

  const view = await render(createElement(Probe));

  try {
    await until(
      () =>
        latest?.workspace?.activeThreadId === 't1' &&
        latest?.session?.threadId === 't1' &&
        latest.session.omittedFinishedTurns === 2,
    );

    // Cold switch to uncached t2 without host pushing t2's session yet, past COLD_BLANK_DELAY_MS (80ms).
    await settle(async () => {
      window.dispatchEvent(
        new window.CustomEvent('n8n-werk:open-thread', {detail: 't2'}),
      );

      await new Promise(resolve => setTimeout(resolve, 150));
    });

    assert.equal(latest!.session?.threadId, 't2');
    assert.equal(latest!.session?.omittedFinishedTurns, undefined);
    assert.equal(latest!.session?.hasEarlierEvents, undefined);
    assert.equal(latest!.session?.earliestSeq, undefined);
    assert.equal(latest!.session?.totalEventCount, undefined);
  } finally {
    await view.unmount();
  }
});

test('app.tsx uses countFinishedTurns for archived fork, voice capabilities, and voice fork_thread', () => {
  const appSource = readFileSync(
    join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'app', 'app.tsx'),
    'utf8',
  );

  // None of the turn-end counters in app.tsx may omit session.omittedFinishedTurns.
  assert.doesNotMatch(
    appSource,
    /transcript\.items\.filter\(\s*item\s*=>\s*item\.kind\s*===\s*'turn-end'\s*,?\s*\)\.length/,
  );

  const calls = appSource.match(/countFinishedTurns\(/g) ?? [];
  assert.equal(
    calls.length,
    3,
    'Expected countFinishedTurns to be used for archived fork, voice totalTurns, and voice fork_thread',
  );
});
