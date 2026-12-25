import type {ReactNode} from 'react';

import {cn} from '@/lib/utils';

const BUTTON =
  // Quiet caption text on the titles' edge, so it reads as the list's end rather than one more thread. muted-soft is
  // the quietest AA-safe grey (6.7:1 dark, 5.2:1 light). A 24px target whose padding the margin takes back, and the
  // thin ring the thread rows have.
  '-mx-1.5 h-6 cursor-pointer rounded-(--radius-xs) px-1.5 type-caption text-muted-soft hover:text-ink focus-visible:ring-1 focus-visible:ring-focus-ring/50 focus-visible:outline-none focus-visible:ring-inset';

/**
 * The end of a paged sidebar list, in words: "Show 5 more" adds a page, "Show less" goes back to the first one.
 */
export function MoreFewer({
  more,
  fewer,
  onMore,
  onFewer,
  noun = 'threads',
  className,
}: {
  /** How many the next page adds; 0 hides "Show more". */
  more: number;
  /** Whether more than the first page shows. */
  fewer: boolean;
  onMore: () => void;
  onFewer: () => void;
  /** Plural noun used in screen-reader labels (defaults to `"threads"`). */
  noun?: string;
  className?: string;
}): ReactNode {
  if (more <= 0 && !fewer) return null;

  return (
    <div
      data-more-fewer=""
      className={cn('mb-1 flex h-6 items-center gap-1.5', className)}
    >
      {more > 0 && (
        <button
          type="button"
          className={BUTTON}
          aria-label={`Show ${more} more ${noun}`}
          onClick={onMore}
        >
          Show {more} more
        </button>
      )}
      {more > 0 && fewer && (
        <span aria-hidden className="type-caption text-muted-soft">
          ·
        </span>
      )}
      {fewer && (
        <button
          type="button"
          className={BUTTON}
          aria-label={`Show fewer ${noun}`}
          onClick={onFewer}
        >
          Show less
        </button>
      )}
    </div>
  );
}
