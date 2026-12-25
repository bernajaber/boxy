import {findingAnchor} from './anchors';
import type {DiffNote} from './diff-viewer';
import {FindingNote} from './review-view';
import type {ReviewApi} from './use-review';

/** The findings on a file, as notes under the lines they're about. */
export function findingNotes(
  review: Pick<ReviewApi, 'findings' | 'decideFinding'>,
  path: string,
): DiffNote[] {
  return (review.findings?.findings ?? [])
    .filter(f => f.path === path)
    .map(f => ({
      key: findingAnchor(f.id),
      side: 'new' as const,
      line: f.endLine,
      node: (
        <FindingNote
          finding={f}
          onDecide={d => review.decideFinding(f.id, d)}
        />
      ),
    }));
}
