import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEventInput} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {builtinTools} from '../../src/control/capabilities/tools/registry.ts';
import {runCommandTool} from '../../src/control/capabilities/tools/run-command.ts';
import {forModel, Jobs} from '../../src/execution/jobs.ts';
import {Session} from '../../src/index.ts';
import {
  buildContext,
  renderReminder,
  stateOf,
} from '../../src/intelligence/context/context-block.ts';
import {jobNotes} from '../../src/intelligence/context/job-notes.ts';
import {callsStep, textStep} from '../helpers.ts';

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-jobs-'));
  const sandbox = new LocalSandbox({root: dir, isolation: 'none'});
  const jobs = new Jobs();
  const events: CoreEventInput[] = [];
  jobs.onEvent = e => events.push(e);
  let n = 0;
  const ctx = (signal = AbortSignal.timeout(30_000)) => ({
    sandbox,
    signal,
    onOutput: () => {},
    callId: `call_${n++}`,
    jobs,
  });

  return {sandbox, jobs, events, ctx};
}

const run = builtinTools.run_command!.run;
const output = builtinTools.command_output!.run;
const stop = builtinTools.command_stop!.run;

const jobId = (text: string) => /job (job_[0-9a-f]+)/.exec(text)![1]!;

test('a background command returns its job id at once, and command_output waits for it to end', async () => {
  const {jobs, events, ctx} = setup();
  const started = await run(
    {command: 'echo first; sleep 2; echo second; exit 3', background: true},
    ctx(),
  );

  assert.match(started.output, /^Started as job job_/);
  assert.match(started.output, /first/);
  const id = jobId(started.output);
  assert.ok(jobs.get(id)?.running);

  const done = await output({job: id, wait_ms: 10_000}, ctx());
  assert.match(done.output, /second/);
  assert.doesNotMatch(
    done.output,
    /first/,
    'only what is new since the last read',
  );

  assert.match(done.output, /exited 3 after/);

  // Its output after the call returned went to the thread, and its states were reported.
  assert.ok(
    events.some(e => e.type === 'tool.output' && e.chunk.includes('second')),
  );

  const states = events.flatMap(e =>
    e.type === 'job.updated' ? [e.state] : [],
  );

  assert.equal(states[0], 'running');
  assert.equal(states.at(-1), 'exited');
});

test('a foreground command that outlasts its limit keeps running as a job instead of being killed', async () => {
  const {jobs, ctx} = setup();
  const r = await run({command: 'sleep 30', timeout_ms: 1000}, ctx());

  assert.ok(r.ok);
  assert.match(
    r.output,
    /Still running after 0:01, so it keeps running as job/,
  );

  const id = jobId(r.output);
  assert.ok(jobs.get(id)?.running);

  const stopped = await stop({job: id}, ctx());
  assert.match(stopped.output, /was stopped after/);
  assert.equal(jobs.get(id)?.running, false);
});

test("a short foreground command doesn't become a job", async () => {
  const {jobs, ctx} = setup();
  const r = await run({command: 'echo hi'}, ctx());

  assert.match(r.output, /^hi\n+\[exit code 0\]$/);
  assert.equal(jobs.running().length, 0);
});

test('stopping the turn stops a foreground command but not a background one', async () => {
  const {jobs, ctx} = setup();
  const bg = await run({command: 'sleep 30', background: true}, ctx());
  const id = jobId(bg.output);

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  const fg = await run({command: 'sleep 30'}, ctx(abort.signal));

  assert.equal(fg.ok, false);
  assert.match(fg.output, /\[stopped\]$/);
  assert.ok(jobs.get(id)?.running);
  jobs.stopAll();
  await jobs.get(id)!.done;
});

test('a wait returns early when the user sends a message', async () => {
  const {jobs, ctx} = setup();
  const id = jobId(
    (await run({command: 'sleep 30', background: true}, ctx())).output,
  );

  setTimeout(() => jobs.wake(), 200);
  const at = Date.now();
  const r = await output({job: id, wait_ms: 20_000}, ctx());

  assert.ok(Date.now() - at < 5000);
  assert.match(r.output, /user sent a message/);
  jobs.stopAll();
});

test('a foreground command moves to the background when the user steers, so the agent reads the message now', async () => {
  const {jobs, ctx} = setup();
  setTimeout(() => jobs.wake(), 300);
  const at = Date.now();
  const r = await run({command: 'sleep 30', timeout_ms: 60_000}, ctx());

  assert.ok(Date.now() - at < 5000);
  assert.ok(r.ok);
  assert.match(
    r.output,
    /The user sent a message while it ran, so it keeps running as job/,
  );

  assert.doesNotMatch(
    r.output,
    /Wait for it once with command_output/,
    'a woken command does not nudge the model to immediately call command_output before replying',
  );

  assert.ok(jobs.get(jobId(r.output))?.running);
  jobs.stopAll();
});

test('a foreground command started with a message already waiting gets only a moment before moving to the background', async () => {
  const {jobs, ctx} = setup();
  const steered = {...ctx(), steered: () => true};

  const quick = await run({command: 'echo hi'}, steered);
  assert.match(quick.output, /^hi\n+\[exit code 0\]$/);

  const at = Date.now();
  const slow = await run({command: 'sleep 30', timeout_ms: 60_000}, steered);
  assert.ok(Date.now() - at < 5000);
  assert.match(slow.output, /The user sent a message while it ran/);
  jobs.stopAll();
});

test('a job the user stopped is reported once, at the next turn', async () => {
  const {jobs, ctx} = setup();
  const id = jobId(
    (await run({command: 'echo out; sleep 30', background: true}, ctx()))
      .output,
  );

  assert.ok(jobs.stop(id, 'user'));
  await jobs.get(id)!.done;
  const notes = jobNotes(jobs);
  const note = await notes.check({moment: 'turn'});

  assert.match(note!.text, /was stopped by the user/);
  assert.match(note!.text, /Don't restart/);
  assert.equal(await notes.check({moment: 'step'}), undefined);
});

test('a thread runs at most four jobs at once', async () => {
  const {jobs, ctx} = setup();
  for (let i = 0; i < 4; i++)
    await run({command: 'sleep 30', background: true}, ctx());

  await assert.rejects(
    run({command: 'sleep 30', background: true}, ctx()),
    /already running in the background/,
  );

  jobs.stopAll();
});

/** The shell prints its pid and ends; the server it leaves holds the output open, so the job runs until that ends. */
const LEFTOVER = 'sleep 30 & echo "shell=$$"';

async function shellEnded(output: string): Promise<void> {
  const pid = Number(/shell=(\d+)/.exec(output)![1]);

  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }

    await new Promise(r => setTimeout(r, 10));
  }
}

test('command_stop ends servers whose shells have finished, which frees their places', async () => {
  const {jobs, ctx} = setup();
  const started = [];
  for (let i = 0; i < 4; i++)
    started.push(await run({command: LEFTOVER, background: true}, ctx()));

  for (const r of started) {
    await shellEnded(r.output);
    const stopped = await stop({job: jobId(r.output)}, ctx());
    assert.match(stopped.output, /was stopped after/);
    assert.equal(jobs.get(jobId(r.output))!.running, false);
  }

  const fifth = await run({command: 'echo hi', background: true}, ctx());
  assert.match(fifth.output, /hi/);
});

test('stopping the turn ends a server whose shell has finished', async () => {
  const {sandbox, jobs} = setup();
  let cancelled: Promise<void> | undefined;
  const session: Session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        callsStep(['run_command', {command: LEFTOVER}, 'c1']),
        textStep('done'),
      ],
    }),
    sandbox,
    policy: 'yolo',
    jobs,
    onEvent: e => {
      if (e.type !== 'tool.output' || cancelled) return;
      cancelled = shellEnded(e.chunk).then(() => session.cancel());
    },
  });

  await session.run('start the server');
  assert.ok(cancelled);
  assert.equal(jobs.running().length, 0);
});

test('without jobs, background commands are refused rather than run in the foreground', async () => {
  const {sandbox} = setup();
  await assert.rejects(
    run(
      {command: 'echo hi', background: true},
      {sandbox, signal: AbortSignal.timeout(5000), onOutput: () => {}},
    ),
    /can't run in the background here/,
  );
});

test('without an id, the tools use the only running job, and name every job when there are several', async () => {
  const {jobs, ctx} = setup();
  await run({command: 'echo one; sleep 1', background: true}, ctx());

  // One running: no id needed, and the wait lasts until it ends without being told how long.
  const done = await output({}, ctx());
  assert.match(done.output, /one/);
  assert.match(done.output, /exited 0 after/);
  assert.match(done.summary!, /^sleep 1 exited 0 after 0:0\d$/);

  // None running: a wait reads the one that ran last; a stop has nothing to stop.
  assert.match((await output({}, ctx())).output, /exited 0 after/);
  await assert.rejects(stop({}, ctx()), /No commands are running/);

  await run({command: 'sleep 30', background: true}, ctx());
  await run({command: 'pnpm --version; sleep 30', background: true}, ctx());
  await assert.rejects(
    output({wait_ms: 0}, ctx()),
    /2 commands are running; say which with job:\n- job_\w+: `sleep 30` \(since \d\d:\d\d\)\n- job_\w+: `pnpm --version; sleep 30`/,
  );

  jobs.stopAll();
});

test('a wrong id is told which jobs are running, and to wait for the id first', async () => {
  const {jobs, ctx} = setup();
  await run({command: 'sleep 30', background: true}, ctx());

  await assert.rejects(
    output({job: 'job_nope'}, ctx()),
    /No job "job_nope". Running:\n- job_\w+: `sleep 30`.*\nA job's id is in the result of the run_command/s,
  );

  jobs.stopAll();
});

test('summaries name the command, not the job id', async () => {
  const {jobs, ctx} = setup();
  const started = await run(
    {command: 'sh -c "sleep 30" # ./scripts/serve.sh', background: true},
    ctx(),
  );

  assert.match(started.summary!, /running in the background$/);
  assert.doesNotMatch(started.summary!, /job_/);

  const r = await stop({}, ctx());
  assert.doesNotMatch(r.summary!, /job_/);
  assert.match(r.summary!, /was stopped after/);
  jobs.stopAll();
});

test('the context lists running jobs while there are any, and says when there are none left', async () => {
  const {sandbox, jobs, ctx} = setup();
  const context = () =>
    buildContext(
      {sandbox, policy: 'yolo', jobs: jobs.running()},
      {snapshots: false},
    );

  const none = await context();
  assert.ok(!none.some(s => s.title === 'Background commands'));

  await run({command: 'sleep 30', background: true}, ctx());
  const one = await context();
  const reminder = renderReminder(stateOf(none), one);
  assert.match(
    reminder!,
    /# Background commands\n.*command_stop\.\n- job_\w+: `sleep 30` \(since \d\d:\d\d\)/,
  );

  // Nothing about it changes while it runs, so it isn't told again.
  assert.equal(renderReminder(stateOf(one), await context()), undefined);

  jobs.stopAll();
  await jobs.latest()!.done;
  assert.match(
    renderReminder(stateOf(one), await context())!,
    /Background commands/,
  );
});

test('the model reads output without colours, with progress lines at their last state', () => {
  assert.equal(
    forModel('\x1b[32mok\x1b[0m\n10%\r50%\r100%\ndone\r\n'),
    'ok\n100%\ndone\n',
  );
});

test('runCommandTool omits background parameter and job instructions when background is false', () => {
  const withBg = runCommandTool({background: true}).spec;
  const withoutBg = runCommandTool({background: false}).spec;

  const withProps = (
    withBg.inputSchema as unknown as {shape: Record<string, unknown>}
  ).shape;

  const withoutProps = (
    withoutBg.inputSchema as unknown as {shape: Record<string, unknown>}
  ).shape;

  assert.ok('background' in withProps);
  assert.match(withBg.description, /background: true/);
  assert.match(withBg.description, /command_output/);

  assert.ok(!('background' in withoutProps));
  assert.doesNotMatch(
    withoutBg.description,
    /background|command_output|command_stop|nohup|job id/,
  );
});

test('Session exposes background command tools only when jobs and sandbox.longRunning are both available', async () => {
  const runToolsFor = async (opts: {jobs?: Jobs; longRunning?: boolean}) => {
    const {sandbox} = setup();
    const targetSandbox =
      opts.longRunning === false
        ? Object.assign(
            Object.create(Object.getPrototypeOf(sandbox)),
            sandbox,
            {
              longRunning: false,
            },
          )
        : sandbox;

    const model = new MockLanguageModelV4({doStream: [textStep('done')]});
    const session = new Session({
      id: 'thread-bg',
      model,
      sandbox: targetSandbox,
      onEvent: () => {},
      ...(opts.jobs ? {jobs: opts.jobs} : {}),
    });

    await session.handle({type: 'session.message', text: 'hi'});

    return model.doStreamCalls[0]!.tools!;
  };

  const withJobs = await runToolsFor({jobs: new Jobs(), longRunning: true});
  const withoutJobs = await runToolsFor({longRunning: true});
  const nonLongRunning = await runToolsFor({
    jobs: new Jobs(),
    longRunning: false,
  });

  const names = (list: typeof withJobs) => list.map(t => t.name);

  const runCmd = (list: typeof withJobs) => {
    const tool = list.find(t => t.name === 'run_command');
    assert.ok(tool && tool.type === 'function');

    return tool;
  };

  assert.ok(names(withJobs).includes('command_output'));
  assert.ok(names(withJobs).includes('command_stop'));
  assert.ok(
    'background' in
      (runCmd(withJobs).inputSchema as {properties: Record<string, unknown>})
        .properties,
  );

  for (const list of [withoutJobs, nonLongRunning]) {
    assert.ok(!names(list).includes('command_output'));
    assert.ok(!names(list).includes('command_stop'));
    const tool = runCmd(list);
    assert.ok(
      !(
        'background' in
        (tool.inputSchema as {properties: Record<string, unknown>}).properties
      ),
    );

    assert.doesNotMatch(
      tool.description ?? '',
      /background: true|command_output/,
    );
  }
});

test('foreground commands still run when four background jobs are active, and timing out stops cleanly instead of exceeding the cap', async () => {
  const {jobs, ctx} = setup();

  try {
    for (let i = 0; i < 4; i++) {
      await run({command: 'sleep 30', background: true}, ctx());
    }

    assert.equal(jobs.runningBackground().length, 4);

    // A short foreground command succeeds without being blocked by the 4 background jobs.
    const quick = await run({command: 'echo still-works'}, ctx());
    assert.equal(quick.ok, true, quick.output);
    assert.match(quick.output, /still-works/);

    // A foreground command that times out when the cap is full is stopped instead of leaking a 5th job.
    const slow = await run({command: 'sleep 30', timeout_ms: 1000}, ctx());
    assert.equal(slow.ok, false);
    assert.match(slow.output, /Timed out after/);
    assert.match(
      slow.output,
      /4 commands are already running in the background/,
    );

    assert.match(slow.output, /command_stop/);
    assert.equal(jobs.runningBackground().length, 4);

    // In script mode, the same cap error names bg.stop / bg.wait instead of command_stop.
    const scriptRun = runCommandTool({background: false, scriptMode: true}).run;
    const slowScript = await scriptRun(
      {command: 'sleep 30', timeout_ms: 1000},
      ctx(),
    );

    assert.equal(slowScript.ok, false);
    assert.ok(slowScript.output.includes('bg.stop(id)'));
    assert.doesNotMatch(slowScript.output, /command_stop/);
    assert.equal(jobs.runningBackground().length, 4);
  } finally {
    jobs.stopAll();
  }
});

test('jobNotes and buildContext use script-mode tool names when scriptMode / hasRunScript is true', async () => {
  const {sandbox, jobs, ctx} = setup();

  try {
    const started = await run(
      {command: 'echo hi; sleep 30', background: true},
      ctx(),
    );

    const id = jobId(started.output);

    const sections = await buildContext(
      {sandbox, policy: 'auto', hasRunScript: true, jobs: jobs.running()},
      {snapshots: false},
    );

    const jobsSection = sections.find(s => s.title === 'Background commands');
    assert.ok(jobsSection);
    assert.ok(jobsSection.body.includes('bg.wait(id)'));
    assert.ok(jobsSection.body.includes('bg.stop(id)'));
    assert.doesNotMatch(jobsSection.body, /command_output|command_stop/);

    assert.ok(jobs.stop(id, 'agent'));
    await jobs.get(id)!.done;

    let loaded = false;
    const noteSource = jobNotes(jobs, () => loaded);
    loaded = true;
    const note = await noteSource.check({moment: 'step'});
    assert.ok(note);
    assert.ok(note.text.includes(`bg.status("${id}")`));
    assert.ok(note.text.includes('fs.read('));
    assert.doesNotMatch(note.text, /command_output/);
  } finally {
    jobs.stopAll();
  }
});

test('user steer does not kill a foreground command when the background job cap is already full', async () => {
  const {jobs, ctx} = setup();

  try {
    for (let i = 0; i < 4; i++) {
      const started = await run({command: 'sleep 30', background: true}, ctx());

      assert.equal(started.ok, true, started.output);
    }

    assert.equal(jobs.runningBackground().length, 4);

    // A user message arrives while a foreground build is running at the cap: it should keep running and finish
    // instead of waking early and being killed at the background limit.
    setTimeout(() => jobs.wake(), 150);
    const fg = await run(
      {command: 'sleep 0.5 && echo finished-at-cap', timeout_ms: 5000},
      ctx(),
    );

    assert.equal(fg.ok, true, fg.output);
    assert.match(fg.output, /finished-at-cap/);
    assert.equal(jobs.runningBackground().length, 4);
  } finally {
    jobs.stopAll();
  }
});
