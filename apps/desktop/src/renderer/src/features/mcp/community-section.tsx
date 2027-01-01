import type {JSX} from 'react';

import {cn} from '@/lib/utils';

export const COMMUNITY_NOTE =
  'From the public MCP registry · not reviewed by n8n';

export const COMMUNITY_TRUST_NOTE =
  'From the public MCP registry · not reviewed by n8n. Add it only if you trust who published it.';

/** Quiet provenance label for a community (MCP registry) connection on single-server surfaces. */
export function CommunityBadge({className}: {className?: string}): JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-[5px] border border-hairline bg-surface-card px-1.5 py-px text-[10px] leading-[14px] font-medium text-muted-ink',
        className,
      )}
    >
      Community
    </span>
  );
}

/** Header above a separated community connections card or inset group. */
export function CommunitySectionHeader({
  count,
  compact = false,
  className,
}: {
  count?: number;
  /** Compact spacing for narrow dialogs and onboarding cards. */
  compact?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <div
      className={cn(
        'flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5',
        compact ? 'px-1.5' : 'px-1',
        className,
      )}
    >
      <div className="flex items-center gap-1.5">
        <span className="type-caption font-medium text-muted-ink">
          Community
        </span>
        {count !== undefined && (
          <span className="type-caption text-muted-soft tabular-nums">
            {count}
          </span>
        )}
      </div>
      <span className="type-caption text-muted-soft [--text-caption-size:11px]">
        {compact ? 'Public MCP registry · unreviewed' : COMMUNITY_NOTE}
      </span>
    </div>
  );
}
