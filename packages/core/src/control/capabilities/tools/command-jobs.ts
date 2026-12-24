import {shortCommand} from '@n8n-werk/protocol';
import {z} from 'zod';

import {
  clock,
  describeJobs,
  type Job,
  type Jobs,
  jobEnding,
  QUIET_MS,
} from '../../../execution/jobs.ts';
import {toolFromDef, type RunContext} from './define-tool.ts';
import {settleStopped} from './run-command.ts';

/** Longest a single `command_output` call waits; it waits this long unless told otherwise. */
const MAX_WAIT_MS = 600_000;
/** Most output one read hands the model whole; beyond it, the ends and the log file's path. */
const READ_CHARS = 20_000;

const NO_JOBS =
  "Background commands aren't available here, so there are no jobs to check.";

const jobInput = z
  .string()
  .min(1)
  .optional()
  .describe(
    'The job id run_command returned. Leave it out when only one command is running',
  );

/**
 * The job a call names, or without an id, the only one running. With none running, `command_output` takes the one
 * started last, so a wait just after it ended still reads how it ended.
 */
function findJob(
  jobs: Jobs | undefined,
  id: string | undefined,
  orLatest: boolean,
): {jobs: Jobs; job: Job} {
  if (!jobs) throw new Error(NO_JOBS);
  const running = jobs.running();

  if (id === undefined) {
    if (running.length === 1) return {jobs, job: running[0]!};

    if (running.length > 1)
      throw new Error(
        `${running.length} commands are running; say which with job:\n${describeJobs(running)}`,
      );

    const latest = orLatest ? jobs.latest() : undefined;
    if (latest) return {jobs, job: latest};

    throw new Error('No commands are running in the background.');
  }

  const job = jobs.get(id);
  if (job) return {jobs, job};
  const lost = jobs.lost(id);
  if (lost)
    throw new Error(
      `${id} (\`${lost.command}\`) ended when Boxy closed.${lost.logFile ? ` What it printed is in ${lost.logFile}.` : ''}`,
    );

  throw new Error(
    `No job "${id}". ${
      running.length
        ? `Running:\n${describeJobs(running)}`
        : 'No commands are running in the background.'
    }\nA job's id is in the result of the run_command that started it, so wait for that result before using it.`,
  );
}

function newOutput(job: Job): string {
  const text = job.read();

  return text.trim() ? text : '(no new output)';
}

export const commandOutput = toolFromDef({
  description:
    'Wait for a background command (started with run_command background: true) and read what it printed since ' +
    `you last read. Waits until the command ends (at most ${clock(MAX_WAIT_MS)} per call), and returns early when ` +
    'it has printed nothing for 2 minutes (it may be stuck on a prompt: commands get no input) or when the user ' +
    'sends a message. Wait once rather than checking on it: the user watches its output live. Use instead of sleep.',
  schema: z.object({
    job: jobInput,
    wait_ms: z
      .number()
      .int()
      .min(0)
      .max(MAX_WAIT_MS)
      .optional()
      .describe(
        "Wait at most this long, when you have other work to do meanwhile; 0 reads what's new without waiting",
      ),
  }),
  async run({job: id, wait_ms}, ctx: RunContext) {
    const {jobs, job} = findJob(ctx.jobs, id, true);
    const {signal} = ctx;
    const ms = wait_ms ?? MAX_WAIT_MS;
    let why: string;

    if (job.running && ms > 0) {
      jobs.update(job, {waiting: true});
      const r = await job.wait(ms, signal);
      if (job.running) jobs.update(job, {waiting: false});
      why =
        r === 'quiet'
          ? `It's still running but has printed nothing for ${clock(QUIET_MS)}; it may be waiting for input it can't get.`
          : r === 'woken'
            ? 'Stopped waiting because the user sent a message. Address and reply to their message first instead of immediately waiting on this job again.'
            : r === 'aborted'
              ? 'Stopped waiting because the turn was stopped. The command keeps running.'
              : '';
    } else why = '';

    // The agent has now seen how it ended, so it isn't told again at the next step.
    if (!job.running) job.reported = true;
    const output = newOutput(job);
    const state = job.running
      ? `[${job.id} still running, for ${clock(Date.now() - job.startedAt)}]`
      : `[${job.id} ${jobEnding(job)}]`;

    const stoppedNote =
      job.stoppedBy === 'user'
        ? "\nThe user stopped it: don't restart it unless they ask."
        : '';

    const name = shortCommand(job.command);

    return {
      ok: true,
      output: `${output}\n\n${state}${why ? `\n${why}` : ''}${stoppedNote}`,
      summary: job.running
        ? `${name} still running`
        : `${name} ${jobEnding(job)}`,
      meta: {spill: {preview: 'ends', maxChars: READ_CHARS}},
    };
  },
});

export const commandStop = toolFromDef({
  description:
    'Stop a background command and everything it started, e.g. a dev server once you are done with it. Returns ' +
    'the last of its output. Use this, never kill or pkill, for commands you started in the background.',
  schema: z.object({job: jobInput}),
  async run({job: id}, {jobs: all}: RunContext) {
    const {job} = findJob(all, id, false);

    if (job.running) {
      job.stop('agent');
      await settleStopped(job);
    }

    job.reported = true;
    const output = newOutput(job);

    return {
      ok: true,
      output: `${output}\n\n[${job.id} ${jobEnding(job)}]`,
      summary: `${shortCommand(job.command)} ${jobEnding(job)}`,
      meta: {spill: {preview: 'ends', maxChars: READ_CHARS}},
    };
  },
});
