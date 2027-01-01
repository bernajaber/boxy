import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {
  effectiveThreadGroupBy,
  getThreadGroupBy,
  setThreadGroupBy,
  telemetryThreadGroupBy,
} from '../src/renderer/src/lib/thread-group-by';
import {loadViewState} from '../src/renderer/src/lib/view-state';

describe('effectiveThreadGroupBy', () => {
  it('allows place, status (when connected), and pr on git workspaces', () => {
    assert.equal(
      effectiveThreadGroupBy('place', {isGit: true, issuesConnected: true}),
      'place',
    );

    assert.equal(
      effectiveThreadGroupBy('status', {isGit: true, issuesConnected: true}),
      'status',
    );

    assert.equal(
      effectiveThreadGroupBy('status', {isGit: true, issuesConnected: false}),
      'place',
    );

    assert.equal(
      effectiveThreadGroupBy('pr', {isGit: true, issuesConnected: true}),
      'pr',
    );

    assert.equal(
      effectiveThreadGroupBy('pr', {isGit: true, issuesConnected: false}),
      'pr',
    );
  });

  it('disallows pr on non-git workspaces and keeps place (Threads) and status (when connected)', () => {
    assert.equal(
      effectiveThreadGroupBy('place', {isGit: false, issuesConnected: true}),
      'place',
    );

    assert.equal(
      effectiveThreadGroupBy('pr', {isGit: false, issuesConnected: true}),
      'place',
    );

    assert.equal(
      effectiveThreadGroupBy('pr', {isGit: false, issuesConnected: false}),
      'place',
    );

    assert.equal(
      effectiveThreadGroupBy('status', {isGit: false, issuesConnected: true}),
      'status',
    );

    assert.equal(
      effectiveThreadGroupBy('status', {isGit: false, issuesConnected: false}),
      'place',
    );
  });
});

describe('telemetryThreadGroupBy', () => {
  it('maps effective grouping modes to readable telemetry labels', () => {
    assert.equal(telemetryThreadGroupBy('place', true), 'worktree');
    assert.equal(telemetryThreadGroupBy('place', false), 'threads');
    assert.equal(telemetryThreadGroupBy('status', true), 'issue_status');
    assert.equal(telemetryThreadGroupBy('status', false), 'issue_status');
    assert.equal(telemetryThreadGroupBy('pr', true), 'pr_status');
  });
});

describe('per-workspace thread grouping', () => {
  it('keeps grouping separate per workspace, honors legacy fallback, persists and syncs across windows', async () => {
    let saved: unknown;
    let push: (event: {key: string; value: unknown}) => void = () =>
      assert.fail('not subscribed');

    const storage = new Map<string, string>([
      ['rokura:thread-group-by', 'status'],
    ]);

    const prevWindow = (globalThis as {window?: unknown}).window;
    const prevStorage = (globalThis as {localStorage?: unknown}).localStorage;

    (globalThis as {localStorage?: unknown}).localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
    };

    (globalThis as {window?: unknown}).window = {
      n8nWerk: {
        getViewState: async () => ({
          copiedFromWindow: true,
          threadGroupBy: {
            p1: 'pr',
            p2: 'invalid-mode',
            '': 'status',
          },
        }),
        setViewState: async (key: string, value: unknown) => {
          assert.equal(key, 'threadGroupBy');
          saved = value;
        },
        onViewStateChanged: (fn: typeof push) => {
          push = fn;
        },
      },
    };

    try {
      await loadViewState();

      // Restores valid workspace choice; unset or invalid entries fall back to legacy global choice.
      assert.equal(getThreadGroupBy('p1'), 'pr');
      assert.equal(getThreadGroupBy('p2'), 'status');
      assert.equal(getThreadGroupBy('p3'), 'status');
      assert.equal(getThreadGroupBy(''), 'place');

      // Setting a workspace to 'place' overrides legacy fallback for that workspace only.
      setThreadGroupBy('p2', 'place');
      await delay(5);
      assert.equal(getThreadGroupBy('p1'), 'pr');
      assert.equal(getThreadGroupBy('p2'), 'place');
      assert.equal(getThreadGroupBy('p3'), 'status');
      assert.deepEqual(saved, {p1: 'pr', p2: 'place'});

      // Changing p1 does not affect p2.
      setThreadGroupBy('p1', 'status');
      await delay(5);
      assert.equal(getThreadGroupBy('p1'), 'status');
      assert.equal(getThreadGroupBy('p2'), 'place');
      assert.deepEqual(saved, {p1: 'status', p2: 'place'});

      // Syncs updates from another window and handles invalid payloads safely.
      push({key: 'threadGroupBy', value: {p1: 'place', p2: 'pr'}});
      assert.equal(getThreadGroupBy('p1'), 'place');
      assert.equal(getThreadGroupBy('p2'), 'pr');

      storage.delete('rokura:thread-group-by');
      push({key: 'threadGroupBy', value: 'bad'});
      assert.equal(getThreadGroupBy('p1'), 'place');
      assert.equal(getThreadGroupBy('p2'), 'place');
    } finally {
      (globalThis as {window?: unknown}).window = prevWindow;
      (globalThis as {localStorage?: unknown}).localStorage = prevStorage;
    }
  });
});
