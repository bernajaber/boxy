import {displayText} from '@n8n-werk/protocol';
import {z} from 'zod';

import {clock, type Job} from '../../../execution/jobs.ts';
import {
  decideExec,
  decideOutsideSandbox,
  execRefusal,
} from '../../policy/approval-policy.ts';
import {toolFromDef} from './define-tool.ts';

/** Most of a command's output kept in memory to save; beyond it, the saved file has the sandbox's head and tail. */
const MAX_KEPT_CHARS = 16 * 1024 * 1024;
/** How long a foreground command runs when the call gives no limit; the sandbox's own default. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a stopped command gets to finish closing before the turn stops waiting on it. */
const STOP_GRACE_MS = 3_000;

/**
 * Waits for a stopped job to finish closing, at most `STOP_GRACE_MS`. `done` waits for the output pipes to close, which
 * a daemon the command left behind can hold open forever, so a stop gives up waiting after a moment rather than hang.
 */
export async function settleStopped(job: Job): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    job.done,
    new Promise<void>(r => (timer = setTimeout(r, STOP_GRACE_MS))),
  ]);

  clearTimeout(timer);
}

/** How long a background start waits before returning, to report a command that fails right away. */
const START_GRACE_MS = 1500;

/** Told to the model when it detaches a command itself, where it could have run it as a job. */
const DETACH_HINT =
  '[Next time, run long commands with background: true instead of nohup or &: the app keeps them, streams their ' +
  'output to the user and can stop them, and command_output waits for them without sleep.]';

const SCRIPT_DETACH_HINT =
  '[Next time, avoid detaching with nohup or &: sh() automatically keeps long commands running as background jobs, ' +
  'streams their output to the user, and bg.wait(job) / bg.stop(job) manage them without sleep.]';

const DETACHES = /\bnohup\b|&\s*(?:$|;|disown)|\bsetsid\b/m;

/** Told to the model when a sandboxed command failed and its output looks like the sandbox refused it. */
const DENIED_HINT =
  '[The sandbox may have blocked this: commands can only write inside the workspace and temp folders, and never to ' +
  "git's config, hooks and worktree list (make a branch from a remote one with --no-track), nor on Linux to anything " +
  "in .git. They can't reach Boxy's own keys, database and running app (as the boxy command does) either. If the " +
  'command needs to write elsewhere (a CLI writing its logs, config or sign-in under your home folder) or to change ' +
  'those, run it again with outside_sandbox: true and a justification.]';

/** For every tool that runs commands: a change made in the shell skips the diff the user reviews. */
export const NO_SHELL_EDITS =
  "Don't change the workspace's files with shell commands: no sed -i, no scripts that rewrite files, no redirects or heredocs.";

const BASE_DESCRIPTION =
  'Run a shell command and return its combined stdout/stderr and exit code. ' +
  'Use for builds, tests, linters, git and package managers. Commands are non-interactive. ' +
  NO_SHELL_EDITS;

const BACKGROUND_DESCRIPTION =
  '\nLong-running commands (dev servers, releases, long builds or test runs): pass background: true. The command keeps ' +
  'running after the call returns its job id, the user sees its output live, and command_output waits for it or ' +
  'reads what it printed. Never detach commands yourself with nohup or & and poll a log with sleep. A foreground ' +
  'command still running at timeout_ms becomes a background job instead of being killed.';

const commonFields = (background: boolean) => ({
  command: z.string().min(1),
  description: displayText(80)
    .optional()
    .describe(
      background
        ? 'A few plain words, shown to the user while it runs and on approval prompts, on what the command does, e.g. "Preview server on port 8000" ' +
            'or "Running the desktop tests". Give one with background: true.'
        : 'A few plain words, shown to the user while it runs and on approval prompts, on what the command does, e.g. "Running the desktop tests".',
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      'Workspace directory to run in (default: the first workspace folder)',
    ),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(600_000)
    .optional()
    .describe(
      background
        ? 'How long to wait for it (default 120000). A command still running then keeps running as a job.'
        : 'How long to wait for it (default 120000).',
    ),
  outside_sandbox: z
    .boolean()
    .optional()
    .describe(
      "Run without the sandbox, with the user's full permissions. Only after the sandbox blocked the command, " +
        'e.g. it failed writing outside the workspace; the user may be asked first.',
    ),
  justification: displayText(300)
    .optional()
    .describe(
      'With outside_sandbox: one short sentence, shown to the user, on why the command needs it.',
    ),
});

/**
 * Creates the `run_command` tool with a schema and description that match whether background jobs are available.
 * When `background` is false, the `background` parameter and job-control instructions are omitted.
 */
export function runCommandTool({
  background,
  scriptMode = false,
  waitHint = id =>
    ` The user watches its output live. Wait for it once with command_output (job: "${id}"); stop it with command_stop when you're done with it.`,
}: {
  background: boolean;
  /** True when invoked via `run_script`'s `sh()`, so hints and cap errors reference `bg.*` instead of `command_*`. */
  scriptMode?: boolean;
  /** Told to the model when a command keeps running as a job: how to wait for it and stop it where this tool runs. */
  waitHint?: (jobId: string) => string;
}) {
  const schema = background
    ? z.object({
        ...commonFields(true),
        background: z
          .boolean()
          .optional()
          .describe(
            'Start it and return its job id right away, leaving it running. Check on it with command_output; stop it with command_stop.',
          ),
      })
    : z.object(commonFields(false));

  return toolFromDef({
    description: background
      ? `${BASE_DESCRIPTION}${BACKGROUND_DESCRIPTION}`
      : BASE_DESCRIPTION,
    schema,
    async approval(
      {command, description, outside_sandbox, justification},
      {policy, workspace},
    ) {
      const summary = description?.trim() || undefined;

      if (workspace.canEscalate && (outside_sandbox || policy === 'yolo')) {
        return {
          decision: decideOutsideSandbox(policy),
          action: {
            kind: 'exec',
            command,
            ...(summary && {summary}),
            outsideSandbox: true,
            ...(justification && {reason: justification}),
          },
        };
      }

      const decision = decideExec(policy, command);

      return {
        decision,
        action: {
          kind: 'exec',
          command,
          ...(summary && {summary}),
          // Unasked under these policies means it was judged to only read; "auto" lets it write to the workspace.
          ...(decision === 'allow' &&
            (policy === 'read-only' || policy === 'ask') && {readOnly: true}),
        },
        ...(decision === 'deny' && {refusal: execRefusal(command)}),
      };
    },
    paths: ({cwd}) => (cwd ? [cwd] : []),
    async run(
      input,
      {sandbox, signal, onOutput, callId, jobs, steered, approved},
    ) {
      const {command, cwd, timeout_ms, outside_sandbox} = input;
      const runInBackground =
        'background' in input ? input.background : undefined;

      const promoted =
        approved?.kind === 'exec' && Boolean(approved.outsideSandbox);

      const unsandboxed = Boolean(
        (outside_sandbox || promoted) && sandbox.canEscalate,
      );

      const readOnly = approved?.kind === 'exec' && approved.readOnly;

      const hint =
        DETACHES.test(command) && jobs
          ? `\n${scriptMode ? SCRIPT_DETACH_HINT : DETACH_HINT}`
          : '';

      if (jobs) {
        const job = jobs.start(sandbox, {
          callId: callId ?? '',
          command,
          cwd,
          unsandboxed,
          readOnly,
          background: Boolean(runInBackground),
          scriptMode,
          onOutput,
        });

        // A message the agent hasn't read yet shouldn't wait behind a long command: one that doesn't end at once moves
        // to the background, like at its timeout, so the agent reads the message now — unless no background slot is
        // free, in which case we keep waiting until it finishes or hits its real timeout instead of killing it early.
        const baseLimit = timeout_ms ?? DEFAULT_TIMEOUT_MS;
        const canDetachOnWake = !runInBackground && !jobs.atBackgroundLimit();
        const unread = canDetachOnWake && Boolean(steered?.());
        const startedAt = Date.now();
        let limit = runInBackground || unread ? START_GRACE_MS : baseLimit;

        // The user steering while it runs wakes classic run_command, as it does command_output; run_script's sh()
        // opts out so a mid-turn message doesn't detach a command mid-script while the script carries on without it.
        let ended = await job.wait(limit, signal, {
          quiet: false,
          wake: !scriptMode && canDetachOnWake,
        });

        // If a user message woke the wait after background slots filled up, continue waiting for the remaining
        // budget without further wakes instead of stopping the foreground command at the limit.
        if (ended === 'woken' && !runInBackground && jobs.atBackgroundLimit()) {
          const remaining = baseLimit - (Date.now() - startedAt);

          if (remaining > 0) {
            limit = baseLimit;
            ended = await job.wait(remaining, signal, {
              quiet: false,
              wake: false,
            });
          }
        }

        const woken = !runInBackground && (unread || ended === 'woken');

        if (ended === 'aborted') {
          // Stopping the turn stops a command the turn is waiting on; one already in the background keeps running.
          job.stop();
          await settleStopped(job);

          if (job.running || !job.result)
            return {
              ok: false,
              output: `${job.read() || '(no output)'}\n\n[stopped]`,
              summary: `\`${command}\`${unsandboxed ? ' (outside the sandbox)' : ''} → stopped`,
            };
        }

        if (job.running) {
          // Don't exceed the thread's background-job cap when a foreground command times out: stop it cleanly and
          // tell the model which background jobs are holding the slots.
          if (!runInBackground && jobs.atBackgroundLimit()) {
            job.stop();
            await settleStopped(job);
            const so = job.read();

            return {
              ok: false,
              output: `Timed out after ${clock(limit)} and could not move to the background because ${jobs.backgroundLimitMessage(scriptMode)}${
                so.trim() ? `\n\nOutput so far:\n${so}` : ''
              }`,
              summary: `\`${command}\`${unsandboxed ? ' (outside the sandbox)' : ''} → timed out`,
            };
          }

          job.detach();
          const so = job.read();
          const why = runInBackground
            ? `Started as job ${job.id}.`
            : woken
              ? `The user sent a message while it ran, so it keeps running as job ${job.id} (output goes to ${job.logFile}). Address and reply to their message first instead of immediately waiting on this job again.`
              : `Still running after ${clock(limit)}, so it keeps running as job ${job.id}.`;

          const followUp = woken
            ? ''
            : `${waitHint(job.id)} All of its output goes to ${job.logFile}.`;

          return {
            ok: true,
            output: `${why}${followUp}${
              so.trim() ? `\n\nOutput so far:\n${so}` : ''
            }`,
            summary: `\`${command}\`${unsandboxed ? ' (outside the sandbox)' : ''} → running in the background`,
            meta: {spill: {preview: 'ends'}, job: job.id},
          };
        }

        const r = job.result!;
        const status =
          ended === 'aborted' ? 'stopped' : `exit code ${r.exitCode}`;

        const whole = r.truncated && job.whole ? job.whole : r.output;
        const denied =
          r.sandboxDenied && sandbox.canEscalate ? `\n${DENIED_HINT}` : '';

        return {
          ok: ended !== 'aborted',
          output: `${whole || '(no output)'}\n\n[${status}]${denied}${hint}`,
          summary: `\`${command}\`${unsandboxed ? ' (outside the sandbox)' : ''} → ${status}`,
          meta: {
            ...(ended !== 'aborted' &&
              r.exitCode != null && {exitCode: r.exitCode}),
            spill: {preview: 'ends', ...(r.truncated ? {force: true} : {})},
          },
        };
      }

      if (runInBackground)
        throw new Error(
          "Commands can't run in the background here; run it in the foreground with a timeout_ms that fits it.",
        );

      // The sandbox keeps only the start and end of a long output; keep all of it here, so it can be saved whole.
      let full = '';
      let overflow = false;

      const onChunk = (chunk: string) => {
        onOutput(chunk);
        if (full.length + chunk.length <= MAX_KEPT_CHARS) full += chunk;
        else overflow = true;
      };

      const r = await sandbox.exec(command, {
        cwd,
        timeoutMs: timeout_ms,
        signal,
        onChunk,
        ...(unsandboxed && {unsandboxed}),
        ...(readOnly && {readOnly}),
      });

      const status = r.timedOut ? 'timed out' : `exit code ${r.exitCode}`;
      const whole = r.truncated && !overflow && full ? full : r.output;
      const denied =
        r.sandboxDenied && sandbox.canEscalate ? `\n${DENIED_HINT}` : '';

      const output = `${whole || '(no output)'}\n\n[${status}]${denied}`;

      // The call fails only if it couldn't run the command to the end; the command's own exit code is its result.
      return {
        ok: !r.timedOut,
        output,
        summary: `\`${command}\`${unsandboxed ? ' (outside the sandbox)' : ''} → ${status}`,
        meta: {
          ...(!r.timedOut && r.exitCode != null && {exitCode: r.exitCode}),
          spill: {preview: 'ends', ...(r.truncated ? {force: true} : {})},
        },
      };
    },
  });
}

export const runCommand = runCommandTool({background: true});
