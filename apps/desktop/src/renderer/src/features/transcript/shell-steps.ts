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
        // Without an exit code it moved to the background. Of a script's jobs, the call keeps only the last.
        if (status === 'ok' && exitCode === undefined)
          return {
            command: subject,
            ...jobResult(
              isSame(item.job?.command, subject) ? item.job : undefined,
            ),
          };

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

  // Without one it was killed, or the thread was saved before it was kept: the summary has it then.
  const exitCode =
    item.exitCode ?? / → exit code (\S+)$/.exec(item.summary ?? '')?.[1] ?? 0;

  return [
    {
      command,
      output: item.output,
      status:
        item.status === 'running'
          ? 'unknown'
          : item.status === 'ok' && Number(exitCode) === 0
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

/** Whether `command` is the one a script's step names, which may be cut. */
const isSame = (command: string | undefined, subject: string): boolean =>
  cut(subject)
    ? !!command?.startsWith(subject.slice(0, -1))
    : command === subject;

/**
 * How `git <subcommand>` (with one of `flags`, when given) went in a shell command, undefined when the command doesn't
 * run it. The shell's exit code is that of all it ran: `unknown` when that says nothing about git's own, as in
 * `git commit … | tail`.
 */
export function gitResult(
  {command, output, status}: ShellStep,
  subcommand: string,
  ...flags: string[]
): ShellStep['status'] | undefined {
  // Commands at even places, what joins them at odd ones.
  const parts = withoutText(command)
    .split(/(&&|\|\||[;|&\n])/)
    .map((part, i) => (i % 2 ? part : part.replace(/^[\s({]+|[\s)}]+$/g, '')));

  while (parts.length > 1 && !parts.at(-1) && parts.at(-2) !== '&')
    parts.length -= 2;

  let args: string[] = [];
  const at = parts.findLastIndex((part, i) => {
    if (i % 2) return false;
    const [name, ...rest] = gitWords(part);
    args = rest;

    return (
      name === subcommand &&
      (!flags.length || flags.some(flag => rest.includes(flag))) &&
      !rest.includes('--dry-run') &&
      !(name === 'push' && rest.includes('-n'))
    );
  });

  if (at === -1) return undefined;
  const joins = parts.filter((_, i) => i % 2 === 1);
  const before = joins.slice(0, at / 2);
  const after = joins.slice(at / 2);
  const chained = after.every(join => join === '&&');
  const more = cut(command);

  if (status === 'ok')
    return chained && !more && !before.includes('||') ? 'ok' : 'unknown';

  // It may be a later command that failed, when git was quiet or what it printed wasn't all kept.
  if (status === 'failed' && (more || after.length > 0)) {
    const quiet = args.some(arg => /^(?:-[a-z]*q[a-z]*|--quiet)$/.test(arg));

    return chained && !quiet && output && !cut(output) ? 'failed' : 'unknown';
  }

  return status;
}

/** The git subcommand a single command runs and what comes after it; empty when it runs something else. */
function gitWords(command: string): string[] {
  const words = command.split(/\s+/);
  let i = words.findIndex(
    word => !/^(?:env|time|then|do|else|\w+=.*)$/.test(word),
  );

  if (words[i] !== 'git') return [];
  i++;
  while (words[i]?.startsWith('-'))
    i += /^(?:-[Cc]|--git-dir|--work-tree)$/.test(words[i]!) ? 2 : 1;

  return words.slice(i);
}

/** Whether a command, or what it printed, wasn't kept whole. */
export const cut = (text: string): boolean =>
  /(?:…|\[(?:output )?truncated[^\]]*\])$|\[\.\.\. \d+ (?:earlier )?characters omitted/.test(
    text,
  );

/** A shell command with its quoted text, comments, here-documents and redirections taken out: what's left is what it runs. */
const withoutText = (command: string): string =>
  command
    .replace(/\\\n/g, ' ')
    .replace(/<<-?\s*(['"]?)(\w+)\b\1([^\n]*)\n[\s\S]*?(?:\n\s*\2\b|$)/g, '$3')
    .replace(
      /\\.|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<![^\s;&|(])#[^\n]*|['"][\s\S]*$/g,
      text => (text.startsWith('#') ? '' : "''"),
    )
    .replace(/\d*>&\d|&>/g, ' ');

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
