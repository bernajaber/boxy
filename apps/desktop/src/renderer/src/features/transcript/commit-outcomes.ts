import {cut, gitResult, printedCommit, shellSteps} from './shell-steps';
import type {Item} from './transcript-reducer';

/** What became of a commit request, read from the agent's `git commit` and `git push` calls after it. */
export interface CommitOutcome {
  status: 'pending' | 'committed' | 'failed';
  message?: string;
  /** The short hash git printed, e.g. "a3f9c1e". */
  hash?: string;
  pushed?: boolean;
}

/** For each commit request in `items`, by its id, what the agent's calls up to the next user message did with it. */
export function commitOutcomes(items: Item[]): Map<string, CommitOutcome> {
  const outcomes = new Map<string, CommitOutcome>();
  let current: CommitOutcome | null = null;
  let request = '';

  for (const item of items) {
    if (item.kind === 'user') {
      // A message steered into the turn doesn't end the request it's working on.
      if (item.steered) continue;
      current = item.intent?.kind === 'commit' ? {status: 'pending'} : null;
      request = item.id;
      if (current) outcomes.set(request, current);
      continue;
    }

    if (!current || item.kind !== 'tool') continue;

    for (const step of shellSteps(item)) {
      const ran = gitResult(step, 'commit');
      // With one printed it committed, whatever came after it in the same command (`git commit … && git push`).
      const made =
        ran || cut(step.command) ? printedCommit(step.output) : undefined;

      const result = made ? 'ok' : ran;
      const message = result && messageOf(step.command, made?.subject);

      if (result === 'ok') {
        current = {
          status: 'committed',
          ...(message && {message}),
          ...(made && {hash: made.hash}),
        };

        outcomes.set(request, current);
      } else if (result && current.status !== 'committed') {
        if (message) current.message = message;
        if (result === 'failed') current.status = 'failed';
      }

      const push = gitResult(step, 'push');
      if (
        push === 'ok' ||
        ((push || cut(step.command)) && printedPush(step.output))
      )
        current.pushed = true;
    }
  }

  return outcomes;
}

/** Whether git says it moved a branch on the remote (`1a2b3c4..a3f9c1e  main -> main`), and refused none. */
function printedPush(output: string): boolean {
  // A pull lists branches the same way, under "From".
  const sent = output
    .split(/^(?=(?:To|From) )/m)
    .filter(part => part.startsWith('To '))
    .join('');

  return /^ [ *+] \S.* -> /m.test(sent) && !/^ ! /m.test(sent);
}

/** A commit's message: as the command has it, unless git printed another subject for it (a file's, a variable's). */
function messageOf(command: string, subject?: string): string | undefined {
  const written = cut(command) ? undefined : commitMessage(command);

  return subject && !written?.startsWith(subject) ? subject : written;
}

/** The message a `git commit` command sets: its `-m` parts joined as git joins them, or a heredoc's text. */
function commitMessage(command: string): string | undefined {
  const heredoc = command.match(/<<-?\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\s*\1\b/);
  if (heredoc) return heredoc[2]!.trim();
  const parts: string[] = [];
  const re =
    /(?:^|\s)(?:-m|--message)(?:\s+|=)("((?:[^"\\]|\\.)*)"|'((?:[^']|'\\'')*)'|(\S+))/g;

  for (const m of command.matchAll(re)) {
    const text =
      m[2] !== undefined
        ? m[2].replace(/\\(["\\$`])/g, '$1')
        : (m[3]?.replaceAll("'\\''", "'") ?? m[4] ?? '');

    parts.push(text.trim());
  }

  return parts.length ? parts.join('\n\n') : undefined;
}
