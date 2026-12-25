import {
  printedCommit,
  runsGit,
  type ShellStep,
  shellSteps,
} from './shell-steps';
import type {Item} from './transcript-reducer';

/** What became of a conflict-resolution request, read from the agent's git calls after it. */
export interface ResolveOutcome {
  status: 'pending' | 'resolved' | 'aborted' | 'failed';
  operation?: 'merge' | 'rebase';
  /** The short commit hash git printed when finishing a merge, e.g. "a3f9c1e". */
  hash?: string;
}

/** For each conflict-resolution request in `items`, by its id, what the agent's calls up to the next user message did. */
export function resolveOutcomes(items: Item[]): Map<string, ResolveOutcome> {
  const outcomes = new Map<string, ResolveOutcome>();
  let current: ResolveOutcome | null = null;

  for (const item of items) {
    if (item.kind === 'user') {
      // A message steered into the turn doesn't end the request it's working on.
      if (item.steered) continue;
      current =
        item.intent?.kind === 'resolve'
          ? {
              status: 'pending',
              ...(item.intent.operation
                ? {operation: item.intent.operation}
                : {}),
            }
          : null;

      if (current) outcomes.set(item.id, current);
      continue;
    }

    if (!current || item.kind !== 'tool') continue;
    for (const step of shellSteps(item)) follow(current, step);
  }

  return outcomes;
}

function follow(current: ResolveOutcome, {command, output, status}: ShellStep) {
  if (!current.operation) {
    if (runsGit(command, 'rebase') || /rebase in progress/i.test(output)) {
      current.operation = 'rebase';
    } else if (
      runsGit(command, 'merge') ||
      /still merging|fix conflicts and run "git commit"/i.test(output)
    ) {
      current.operation = 'merge';
    }
  }

  for (const operation of ['merge', 'rebase'] as const)
    if (runsGit(command, `${operation}\\s+--abort`)) {
      current.operation = operation;
      if (status === 'ok') current.status = 'aborted';

      return;
    }

  const continued = runsGit(command, 'rebase\\s+--(?:continue|skip)');
  if (continued) current.operation = 'rebase';
  else if (runsGit(command, 'merge\\s+--continue')) current.operation = 'merge';
  else if (
    !runsGit(command, 'commit') ||
    // A commit is only a step of a rebase; continuing is what finishes it.
    (current.operation === 'rebase' && current.status !== 'aborted')
  )
    return;

  // The rebase went on and stopped at the next commit's conflicts.
  if (continued && /\bCONFLICT\b/.test(output)) return;
  const made = continued ? undefined : printedCommit(output);

  if (made || status === 'ok') {
    current.status = 'resolved';
    if (made) current.hash = made.hash;
  } else if (status === 'failed' && current.status !== 'resolved') {
    current.status = 'failed';
  }
}
