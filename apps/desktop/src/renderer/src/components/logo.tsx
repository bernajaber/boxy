import {cn} from '@/lib/utils';

import {MascotArt} from './mascot-art';

/** Boxy's logo: the mascot, an open box with a face. `size` is its px height and width. */
export function Logo({
  size = 28,
  className,
}: {
  size?: number;
  /** Kept for callers; the mascot doesn't animate. */
  animated?: boolean;
  className?: string;
}) {
  return (
    <svg
      role="img"
      aria-label="Boxy"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
    >
      <MascotArt />
    </svg>
  );
}
