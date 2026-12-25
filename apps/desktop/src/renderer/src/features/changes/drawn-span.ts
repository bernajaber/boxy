export interface Extent {
  top: number;
  bottom: number;
}

/**
 * The part of a diff `full` px tall that its editor covers, in px from the diff's top: the window, which starts at
 * `viewTop`, with at least two windows' height either side, so scrolling reaches lines that are already drawn. It moves
 * in half-window steps rather than on every scroll, and reaches as far as anything in `held`. A diff that fits in that
 * is covered whole.
 */
export function drawnSpan(
  full: number,
  viewTop: number,
  viewHeight: number,
  held: readonly Extent[] = [],
): {top: number; height: number} {
  const step = Math.ceil(viewHeight / 2);
  const size = 5 * viewHeight + step;
  if (full <= size) return {top: 0, height: full};

  let top = Math.floor((viewTop - 2 * viewHeight) / step) * step;
  top = Math.max(0, Math.min(top, full - size));
  let bottom = top + size;

  for (const h of held) {
    top = Math.max(0, Math.min(top, Math.floor(h.top)));
    bottom = Math.min(full, Math.max(bottom, Math.ceil(h.bottom)));
  }

  return {top, height: bottom - top};
}
