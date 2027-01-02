import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';

import type {AppContext} from '../src/app-context.ts';
import {HostEvents} from '../src/events.ts';
import {scriptsHandlers} from '../src/handlers/scripts-handlers.ts';
import {ScriptRunner} from '../src/scripts/script-runner.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();

  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition.');
    }

    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('scriptsHandlers creates, updates, runs, stops, and deletes scripts and hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-scripts-test-'));
  const workDir = mkdtempSync(join(tmpdir(), 'loop-scripts-cwd-'));
  const store = await WorkspaceStore.open(null, dir);
  const events = new HostEvents();
  const changed: string[] = [];
  events.subscribe((name, payload) => {
    if (name === 'scriptsChanged') {
      changed.push((payload as {workspaceId: string}).workspaceId);
    }
  });

  const project = store.createWorkspace({
    name: 'Test Project',
    sources: [{kind: 'folder', path: workDir}],
  });

  const place: Place = {
    workspaceId: project.id,
    worktreeId: null,
    placement: 'local',
  };

  const runner = new ScriptRunner(store, workspaceId =>
    events.push('scriptsChanged', {workspaceId}),
  );

  const ctx = {store, scripts: runner, events} as unknown as AppContext;
  const handlers = scriptsHandlers(ctx);

  try {
    const script = await handlers.createScript(project.id, {
      name: 'Greet',
      command: 'echo hello-scripts',
    });

    assert.equal(script.name, 'Greet');

    await handlers.updateScript(project.id, {
      id: script.id,
      command: 'echo updated-hello',
    });

    await handlers.runScript(place, {id: script.id, kind: 'script'});
    await waitFor(
      () => runner.runsForPlace(place)[script.id]?.status === 'succeeded',
    );

    const view = await handlers.listScripts(place);
    assert.equal(view.scripts.length, 1);
    assert.equal(view.runs[script.id]?.status, 'succeeded');
    assert.ok(view.runs[script.id]?.output.includes('updated-hello'));

    // Long-running script can be stopped.
    const longScript = await handlers.createScript(project.id, {
      name: 'Sleeper',
      command: 'sleep 30',
    });

    await handlers.runScript(place, {id: longScript.id, kind: 'script'});
    assert.equal(runner.runsForPlace(place)[longScript.id]?.status, 'running');
    const stopped = await handlers.stopScript(place, {
      id: longScript.id,
      kind: 'script',
    });

    assert.equal(stopped, true);
    assert.equal(runner.runsForPlace(place)[longScript.id]?.status, 'stopped');

    // Hook CRUD + lifecycle trigger execution.
    const hook = await handlers.createHook(project.id, {
      trigger: 'worktree:archive',
      command: 'echo archive-hook-ran',
      enabled: true,
    });

    const disabledHook = await handlers.createHook(project.id, {
      trigger: 'worktree:archive',
      command: 'echo should-not-run',
      enabled: false,
    });

    await runner.runHooksForTrigger(place, 'worktree:archive');
    const afterHooks = runner.runsForPlace(place);
    assert.equal(afterHooks[hook.id]?.status, 'succeeded');
    assert.ok(afterHooks[hook.id]?.output.includes('archive-hook-ran'));
    assert.equal(afterHooks[disabledHook.id], undefined);

    await handlers.updateHook(project.id, {id: disabledHook.id, enabled: true});
    await handlers.deleteHook(project.id, hook.id);
    await handlers.deleteScript(project.id, script.id);
    await handlers.deleteScript(project.id, longScript.id);

    // New triggers + hook environment variables.
    const commitHook = await handlers.createHook(project.id, {
      trigger: 'git:commit',
      command:
        'echo "trigger=$LOOP_HOOK_TRIGGER hash=$LOOP_COMMIT_HASH branch=$LOOP_COMMIT_BRANCH"',
      enabled: true,
    });

    await runner.runHooksForTrigger(place, 'git:commit', {
      LOOP_COMMIT_HASH: 'abc1234',
      LOOP_COMMIT_BRANCH: 'main',
    });

    await waitFor(
      () => runner.runsForPlace(place)[commitHook.id]?.status === 'succeeded',
    );

    const commitOutput =
      runner.runsForPlace(place)[commitHook.id]?.output ?? [];

    assert.ok(
      commitOutput.some(l =>
        l.includes('trigger=git:commit hash=abc1234 branch=main'),
      ),
      `Expected hook env output, got: ${commitOutput.join('\n')}`,
    );

    await handlers.deleteHook(project.id, commitHook.id);

    const finalView = await handlers.listScripts(place);
    assert.equal(finalView.scripts.length, 0);
    assert.equal(finalView.hooks.length, 1);
    assert.equal(finalView.hooks[0]?.enabled, true);
    assert.ok(changed.includes(project.id));

    // Unbounded single-line output without newlines is capped.
    const hugeScript = await handlers.createScript(project.id, {
      name: 'HugeLine',
      command: `node -e "process.stdout.write('x'.repeat(2_000_000))"`,
    });

    await handlers.runScript(place, {id: hugeScript.id, kind: 'script'});
    await waitFor(
      () => runner.runsForPlace(place)[hugeScript.id]?.status === 'succeeded',
    );

    const hugeOutput = runner.runsForPlace(place)[hugeScript.id]?.output ?? [];
    const totalChars = hugeOutput.reduce((sum, l) => sum + l.length, 0);
    assert.ok(
      totalChars < 10_000,
      `Expected capped output, got ${totalChars} chars`,
    );

    assert.ok(
      hugeOutput.some(l => l.endsWith('… [truncated]')),
      'Expected truncated suffix on oversized line',
    );

    // Deleting/stopping a project stops running scripts and clears their run state.
    const orphanScript = await handlers.createScript(project.id, {
      name: 'Orphan',
      command: 'sleep 30',
    });

    await handlers.runScript(place, {id: orphanScript.id, kind: 'script'});
    assert.equal(
      runner.runsForPlace(place)[orphanScript.id]?.status,
      'running',
    );

    runner.stopProject(project.id);
    assert.deepEqual(runner.runsForPlace(place), {});
  } finally {
    runner.shutdown();
    await store.flush();
    rmSync(dir, {recursive: true, force: true});
    rmSync(workDir, {recursive: true, force: true});
  }
});

test('runHooksForTrigger queues burst events FIFO without killing in-flight hook runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-scripts-burst-'));
  const workDir = mkdtempSync(join(tmpdir(), 'loop-scripts-burst-cwd-'));
  const logFile = join(workDir, 'burst.log');
  const store = await WorkspaceStore.open(null, dir);
  const events = new HostEvents();

  const project = store.createWorkspace({
    name: 'Burst Project',
    sources: [{kind: 'folder', path: workDir}],
  });

  const place: Place = {
    workspaceId: project.id,
    worktreeId: null,
    placement: 'local',
  };

  const runner = new ScriptRunner(store, workspaceId =>
    events.push('scriptsChanged', {workspaceId}),
  );

  const ctx = {store, scripts: runner, events} as unknown as AppContext;
  const handlers = scriptsHandlers(ctx);

  try {
    const hook = await handlers.createHook(project.id, {
      trigger: 'thread:archive',
      command: `sleep 0.15 && echo "$LOOP_THREAD_ID" >> '${logFile}'`,
      enabled: true,
    });

    void runner.runHooksForTrigger(place, 'thread:archive', {
      LOOP_THREAD_ID: 'thread-1',
    });

    void runner.runHooksForTrigger(place, 'thread:archive', {
      LOOP_THREAD_ID: 'thread-2',
    });

    void runner.runHooksForTrigger(place, 'thread:archive', {
      LOOP_THREAD_ID: 'thread-3',
    });

    await waitFor(() => {
      try {
        const lines = readFileSync(logFile, 'utf8').trim().split('\n');

        return lines.length === 3;
      } catch {
        return false;
      }
    });

    await waitFor(
      () => runner.runsForPlace(place)[hook.id]?.status === 'succeeded',
    );

    const lines = readFileSync(logFile, 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['thread-1', 'thread-2', 'thread-3']);

    // Event-driven hook arriving during a manual hook run drains once the manual run finishes.
    const manualRun = await handlers.runScript(place, {
      id: hook.id,
      kind: 'hook',
    });

    assert.equal(manualRun.status, 'running');

    void runner.runHooksForTrigger(place, 'thread:archive', {
      LOOP_THREAD_ID: 'after-manual',
    });

    await waitFor(() => {
      try {
        return readFileSync(logFile, 'utf8').includes('after-manual');
      } catch {
        return false;
      }
    });

    await waitFor(
      () => runner.runsForPlace(place)[hook.id]?.status === 'succeeded',
    );
  } finally {
    runner.shutdown();
    await store.flush();
    rmSync(dir, {recursive: true, force: true});
    rmSync(workDir, {recursive: true, force: true});
  }
});

/** A runner over one project folder, with what a test needs to run a command in it. */
async function scriptSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'loop-scripts-stop-'));
  const store = await WorkspaceStore.open(null, join(dir, 'data'));
  const project = store.createWorkspace({
    name: 'Stop Project',
    sources: [{kind: 'folder', path: dir}],
  });

  const place: Place = {
    workspaceId: project.id,
    worktreeId: null,
    placement: 'local',
  };

  const runner = new ScriptRunner(store, () => {});
  const {createScript} = scriptsHandlers({
    store,
    scripts: runner,
    events: new HostEvents(),
  } as unknown as AppContext);

  return {
    dir,
    runner,
    place,
    async start(command: string) {
      const {id} = await createScript(project.id, {name: 'Script', command});
      runner.run(place, {id, kind: 'script'});

      return {id, state: () => runner.runsForPlace(place)[id]!};
    },
    async cleanup() {
      runner.shutdown();
      await store.flush();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

for (const [title, trap] of [
  ['a server its finished shell left running', ''],
  ['one that ignores SIGTERM', "trap '' TERM; "],
] as const) {
  test(`stopping a script ends ${title}`, async () => {
    const s = await scriptSetup();

    try {
      const script = await s.start(
        `(${trap}while :; do sleep 0.1; done) & echo "pids $$ $!"`,
      );

      const pids = () =>
        /^pids (\d+) (\d+)$/m.exec(script.state().output.join('\n'));

      await waitFor(() => pids() !== null);
      const [shell, server] = pids()!.slice(1).map(Number);
      await waitFor(() => !alive(shell!));
      assert.equal(script.state().status, 'running');

      try {
        assert.equal(s.runner.stop(s.place, script.id), true);
        await waitFor(() => !alive(server!));
      } finally {
        if (alive(server!)) process.kill(server!, 'SIGKILL');
      }
    } finally {
      await s.cleanup();
    }
  });
}

test('script output keeps characters split between two reads whole', async () => {
  const s = await scriptSetup();

  try {
    // Three bytes each, so no power-of-two read ends between two of them.
    const line = '€'.repeat(1000);
    writeFileSync(join(s.dir, 'euro.txt'), `${line}\n`.repeat(400));
    const script = await s.start('cat euro.txt');
    await waitFor(() => script.state().status === 'succeeded');
    assert.doesNotMatch(script.state().output.join('\n'), /\uFFFD/);
  } finally {
    await s.cleanup();
  }
});

test('worktree:create hook blocks until child exits on stop() or timeout, and stops writes', async () => {
  const {existsSync, readFileSync} = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'loop-create-hook-'));

  try {
    const store = await WorkspaceStore.open(null, join(dir, 'data'));
    const project = store.createWorkspace({
      name: 'Hook Project',
      sources: [{kind: 'folder', path: dir}],
    });

    store.addWorktree(project.id, {
      id: 'wt-1',
      createdAt: Date.now(),
      repos: [{repoRoot: dir, path: dir, branch: 'feat/x', baseBranch: 'main'}],
    });

    const place: Place = {
      workspaceId: project.id,
      worktreeId: 'wt-1',
      placement: 'local',
    };

    const runner = new ScriptRunner(store, () => {});
    const marker = join(dir, 'ticks.log');
    const hook = store.addWorkspaceHook(project.id, {
      trigger: 'worktree:create',
      command: `"${process.execPath}" -e "const fs=require('node:fs'); console.log('installing deps'); setInterval(() => fs.appendFileSync(process.env.MARKER, 'x'), 25);"`,
    });

    let settled = false;
    const pending = runner
      .runHooksForTrigger(place, 'worktree:create', {MARKER: marker})
      .then(r => {
        settled = true;

        return r;
      });

    await waitFor(
      () =>
        runner.runningCreateHooks(project.id).length === 1 &&
        existsSync(marker) &&
        readFileSync(marker, 'utf8').length > 0,
    );

    assert.equal(
      settled,
      false,
      'worktree:create promise must remain pending while hook is actively writing',
    );

    const active = runner.runningCreateHooks(project.id);
    assert.equal(active[0]!.worktreeId, 'wt-1');
    assert.equal(active[0]!.worktreeName, 'feat/x');
    assert.equal(active[0]!.hookId, hook.id);

    assert.equal(runner.stop(place, hook.id), true);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.status, 'stopped');
    assert.equal(runner.runningCreateHooks(project.id).length, 0);

    // Confirm the stopped child actually exited and cannot keep writing after cancellation resolves.
    const sizeAfterStop = readFileSync(marker, 'utf8').length;
    assert.ok(
      sizeAfterStop > 0,
      'child must have written at least once before stop',
    );

    await new Promise(r => setTimeout(r, 120));
    const sizeLater = readFileSync(marker, 'utf8').length;
    assert.equal(
      sizeLater,
      sizeAfterStop,
      'cancelled hook child must stop writing before bootstrap resolves',
    );

    // Timeout must kill the hook, wait for exit, stop writes on an independent marker, and return timed-out.
    const marker2 = join(dir, 'ticks-timeout.log');
    const timedOutPromise = runner.runHooksForTrigger(
      place,
      'worktree:create',
      {MARKER: marker2},
      {timeoutMs: 1_000},
    );

    await waitFor(
      () => existsSync(marker2) && readFileSync(marker2, 'utf8').length > 0,
    );

    const timedOut = await timedOutPromise;
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, 'timed-out');
    assert.equal(runner.runningCreateHooks(project.id).length, 0);
    const sizeAfterTimeout = readFileSync(marker2, 'utf8').length;
    assert.ok(
      sizeAfterTimeout > 0,
      'timed-out hook must have started writing before deadline',
    );

    await new Promise(r => setTimeout(r, 120));
    assert.equal(
      readFileSync(marker2, 'utf8').length,
      sizeAfterTimeout,
      'timed-out hook child must stop writing before bootstrap resolves',
    );

    runner.shutdown();
    await store.flush();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test(
  'manual rerun does not clear setupError while a displaced retiring create hook is still running (POSIX signal)',
  {skip: process.platform === 'win32'},
  async () => {
    const {existsSync} = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'loop-retiring-hook-'));

    try {
      const store = await WorkspaceStore.open(null, join(dir, 'data'));
      const project = store.createWorkspace({
        name: 'Retiring Hook Project',
        sources: [{kind: 'folder', path: dir}],
      });

      store.addWorktree(project.id, {
        id: 'wt-retire',
        createdAt: Date.now(),
        repos: [
          {repoRoot: dir, path: dir, branch: 'feat/r', baseBranch: 'main'},
        ],
        setupError: 'Worktree setup failed.',
      });

      const place: Place = {
        workspaceId: project.id,
        worktreeId: 'wt-retire',
        placement: 'local',
      };

      const runner = new ScriptRunner(store, () => {});
      const startedFile = join(dir, 'first-started');
      const releaseFile = join(dir, 'release-first');
      const exitedFile = join(dir, 'first-exited');
      const slowHookScript = join(dir, 'slow-hook.mjs');

      writeFileSync(
        slowHookScript,
        [
          "import {existsSync, writeFileSync} from 'node:fs';",
          `const started = ${JSON.stringify(startedFile)};`,
          `const release = ${JSON.stringify(releaseFile)};`,
          `const exited = ${JSON.stringify(exitedFile)};`,
          'if (!existsSync(started)) {',
          "  process.on('SIGTERM', () => {",
          '    const poll = setInterval(() => {',
          '      if (existsSync(release)) {',
          '        clearInterval(poll);',
          "        writeFileSync(exited, '1');",
          '        process.exit(0);',
          '      }',
          '    }, 10);',
          '    setTimeout(() => process.exit(0), 5000).unref();',
          '  });',
          "  writeFileSync(started, '1');",
          '  setInterval(() => {}, 1000);',
          '} else {',
          '  process.exit(0);',
          '}',
        ].join('\n'),
      );

      const hook = store.addWorkspaceHook(project.id, {
        trigger: 'worktree:create',
        command: `"${process.execPath}" "${slowHookScript}"`,
      });

      runner.run(place, {id: hook.id, kind: 'hook'});
      await waitFor(() => existsSync(startedFile));

      runner.run(place, {id: hook.id, kind: 'hook'});
      await waitFor(
        () => runner.runsForPlace(place)[hook.id]?.status === 'succeeded',
      );

      assert.equal(existsSync(exitedFile), false);
      assert.ok(
        store.workspace(project.id)?.worktrees?.[0]?.setupError,
        'setupError must remain set while displaced retiring child is still exiting',
      );

      assert.equal(
        runner.runningCreateHooks(project.id).length,
        1,
        'runningCreateHooks must still report retiring create hook until it exits',
      );

      writeFileSync(releaseFile, '1');
      await waitFor(() => existsSync(exitedFile));
      await waitFor(
        () =>
          store.workspace(project.id)?.worktrees?.[0]?.setupError === undefined,
      );

      assert.equal(runner.runningCreateHooks(project.id).length, 0);

      runner.shutdown();
      await store.flush();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  },
);

test('retiring create hook blocks setup readiness across platforms while retiring normal script does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-retiring-portable-'));

  try {
    const store = await WorkspaceStore.open(null, join(dir, 'data'));
    const project = store.createWorkspace({
      name: 'Portable Retiring Project',
      sources: [{kind: 'folder', path: dir}],
    });

    store.addWorktree(project.id, {
      id: 'wt-retire-p',
      createdAt: Date.now(),
      repos: [{repoRoot: dir, path: dir, branch: 'feat/p', baseBranch: 'main'}],
      setupError: 'Worktree setup failed.',
    });

    const place: Place = {
      workspaceId: project.id,
      worktreeId: 'wt-retire-p',
      placement: 'local',
    };

    const runner = new ScriptRunner(store, () => {});
    const hook = store.addWorkspaceHook(project.id, {
      trigger: 'worktree:create',
      command: `"${process.execPath}" -e "process.exit(0)"`,
    });

    // Simulate a controllable retiring create-hook entry (portable across Windows where taskkill /T /F cannot be caught).
    const retiringMap = (
      runner as unknown as {
        retiring: Map<
          string,
          Set<{
            place: Place;
            state: {
              id: string;
              kind: 'hook' | 'script';
              name: string;
              status: string;
              output: string[];
              startedAt: number;
            };
            trigger?: string;
            done: Promise<void>;
          }>
        >;
      }
    ).retiring;

    const retireKey = `${project.id}:wt-retire-p::${hook.id}`;
    let finishRetiring: (() => void) | undefined;
    const retiringEntry = {
      place,
      state: {
        id: hook.id,
        kind: 'hook' as const,
        name: hook.command,
        status: 'stopping',
        output: [],
        startedAt: Date.now(),
      },
      trigger: 'worktree:create',
      done: new Promise<void>(resolve => {
        finishRetiring = resolve;
      }),
    };

    retiringMap.set(retireKey, new Set([retiringEntry]));

    runner.run(place, {id: hook.id, kind: 'hook'});
    await waitFor(
      () => runner.runsForPlace(place)[hook.id]?.status === 'succeeded',
    );

    assert.equal(
      runner.isCreateSetupComplete(place),
      false,
      'retiring create hook must keep setup incomplete',
    );

    assert.equal(runner.runningCreateHooks(project.id).length, 1);
    assert.ok(store.workspace(project.id)?.worktrees?.[0]?.setupError);

    retiringMap.get(retireKey)?.delete(retiringEntry);
    finishRetiring?.();
    const normalKey = `${project.id}:wt-retire-p::normal-script`;
    const normalEntry = {
      place,
      state: {
        id: 'normal-script',
        kind: 'script' as const,
        name: 'Dev server',
        status: 'stopping',
        output: [],
        startedAt: Date.now(),
      },
      done: new Promise<void>(() => {}),
    };

    retiringMap.set(normalKey, new Set([normalEntry]));
    assert.equal(
      runner.isCreateSetupComplete(place),
      true,
      'an unrelated retiring normal script must not block worktree:create setup readiness',
    );

    retiringMap.delete(retireKey);
    retiringMap.delete(normalKey);
    runner.shutdown();
    await store.flush();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
