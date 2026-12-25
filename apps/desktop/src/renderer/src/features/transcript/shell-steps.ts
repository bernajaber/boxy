import type {Item, JobInfo} from './transcript-reducer';

/** A shell command the agent ran, and how the command itself ended: a tool call is `ok` whatever its command exits with. */
export interface ShellStep {
  /** Cut at its end, with a "…", when it's a long one from a script. */
  command: string;
  output: string;
  /** `unknown` while it runs, and when nothing says how it ended. */
  status: 'ok' | 'failed' | 'unknown';
}

/** The shell commands a tool call ran, in order: `run_command`'s own, or each `sh()` of a `run_script`. */
export function shellSteps(item: Extract<Item, {kind: 'tool'}>): ShellStep[] {
  if (item.tool === 'run_script')
    return (item.scriptSteps ?? [])
      .filter(step => step.tool === 'run_command')
      .map(({subject, status, exitCode, output = ''}) => {
        // Without an exit code it moved to the background, where the call's job follows it.
        if (status === 'ok' && exitCode === undefined)
          return {command: subject, ...jobResult(item.job)};

        return {
          command: subject,
          output,
          status:
            status === 'ok'
              ? 'ok'
              : status === 'running'
                ? 'unknown'
                : 'failed',
        };
      });

  if (item.tool !== 'run_command') return [];
  const command = (item.input as {command?: unknown} | undefined)?.command;
  if (typeof command !== 'string') return [];
  if (item.job) return [{command, ...jobResult(item.job)}];

  return [
    {
      command,
      output: item.output,
      status:
        item.status === 'running'
          ? 'unknown'
          : item.status === 'ok' && !item.exitCode
            ? 'ok'
            : 'failed',
    },
  ];
}

function jobResult(job?: JobInfo): Pick<ShellStep, 'output' | 'status'> {
  const output = job?.output ?? '';
  if (!job || job.state === 'running' || job.state === 'ended')
    return {output, status: 'unknown'};

  return {output, status: job.exitCode === 0 ? 'ok' : 'failed'};
}

/** Whether a shell command runs `git <subcommand>`, also with git's own options before it (`git -C app commit`). */
export function runsGit(command: string, subcommand: string): boolean {
  return new RegExp(
    String.raw`\bgit\s+(?:(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|-\S+)\s+)*${subcommand}(?![\w-])`,
  ).test(command);
}

/** The commit git says it made, from the line it prints for one: `[main a3f9c1e] Fix the header`. */
export function printedCommit(
  output: string,
): {hash: string; subject: string} | undefined {
  const line =
    /^\[(?:detached HEAD|[^\]\s]+)(?: \([^)]*\))? ([0-9a-f]{7,})\] (.*)$/m.exec(
      output,
    );

  return line ? {hash: line[1]!, subject: line[2]!} : undefined;
}
