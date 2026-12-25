import {
  cut,
  gitResult,
  printedCommit,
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

function follow(current: ResolveOutcome, step: ShellStep) {
  const {output} = step;

  if (!current.operation) {
    // A rebase commits on no branch.
    if (
      gitResult(step, 'rebase') ||
      /rebase in progress|^\[detached HEAD /im.test(output)
    ) {
      current.operation = 'rebase';
    } else if (
      gitResult(step, 'merge') ||
      /still merging|fix conflicts and run "git commit"/i.test(output)
    ) {
      current.operation = 'merge';
    }
  }

  for (const operation of ['merge', 'rebase'] as const) {
    const aborted = gitResult(step, operation, '--abort');
    if (!aborted) continue;
    current.operation = operation;
    if (aborted === 'ok') current.status = 'aborted';

    return;
  }

  const continued = gitResult(step, 'rebase', '--continue', '--skip');
  const finished =
    (continued || cut(step.command)) &&
    /Successfully rebased and updated/.test(output);

  if (continued || finished) {
    current.operation = 'rebase';
    if (continued === 'ok' || finished) current.status = 'resolved';
    // Stopped at the next commit's conflicts, it isn't over.
    else if (
      continued === 'failed' &&
      current.status !== 'resolved' &&
      !/^CONFLICT /m.test(output)
    )
      current.status = 'failed';

    return;
  }

  const ran =
    gitResult(step, 'commit') ?? gitResult(step, 'merge', '--continue');

  const made = ran || cut(step.command) ? printedCommit(output) : undefined;
  const merged = made ? 'ok' : ran;

  // A commit is only a step of a rebase: continuing is what finishes it, unless it was given up for a merge.
  if (
    !merged ||
    (current.operation === 'rebase' && current.status !== 'aborted')
  )
    return;

  if (merged === 'ok') {
    current.status = 'resolved';
    current.operation &&= 'merge';
    if (made) current.hash = made.hash;
  } else if (merged === 'failed' && current.status !== 'resolved') {
    current.status = 'failed';
  }
}
