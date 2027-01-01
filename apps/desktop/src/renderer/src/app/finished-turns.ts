import type {Item} from '../features/transcript/transcript-reducer';

/**
 * Total completed turns in a thread, including finished turns omitted before the loaded tail window.
 * Passing this count to `host.forkThread(id, turns)` preserves the entire conversation rather than
 * truncating to only the turns currently loaded in the tail.
 */
export function countFinishedTurns(
  items: readonly Pick<Item, 'kind'>[],
  omittedFinishedTurns?: number,
): number {
  return (
    items.filter(item => item.kind === 'turn-end').length +
    (omittedFinishedTurns ?? 0)
  );
}
