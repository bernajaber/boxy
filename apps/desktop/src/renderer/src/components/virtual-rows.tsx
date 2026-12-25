import {type ReactNode, useLayoutEffect, useRef, useState} from 'react';

import {scrollParent} from './scroll-row-into-view';

/** Rows drawn past each edge of the view, so a fast scroll doesn't show blanks. */
const OVERSCAN = 10;

/**
 * A long list drawn a screenful at a time: only the rows in view, and a few around them, are on the page. It scrolls
 * with whatever scrolls around it, so it can sit under a heading in a sidebar. Every row is `rowHeight` tall.
 */
export function VirtualRows<T>({
  rows,
  rowHeight,
  rowKey,
  renderRow,
}: {
  rows: readonly T[];
  rowHeight: number;
  rowKey: (row: T) => string;
  renderRow: (row: T) => ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  // The rows in view, [first, last); until the list is measured, a tall sidebar's worth.
  const [range, setRange] = useState<readonly [number, number]>([0, 50]);

  useLayoutEffect(() => {
    const list = ref.current;
    if (!list) return;
    const scroller = scrollParent(list);

    const update = () => {
      // How far the list's top is above the top of the view; negative while it starts lower down.
      const above =
        scroller.getBoundingClientRect().top - list.getBoundingClientRect().top;

      const first = Math.max(0, Math.floor(above / rowHeight) - OVERSCAN);
      const last = Math.max(
        first,
        Math.ceil((above + scroller.clientHeight) / rowHeight) + OVERSCAN,
      );

      setRange(prev =>
        prev[0] === first && prev[1] === last ? prev : [first, last],
      );
    };

    // Fires once on observing, then whenever the view, the list, or sibling sections inside the scroller resize.
    const resize = new ResizeObserver(update);
    resize.observe(scroller);
    resize.observe(list);

    const observeScrollerChildren = () => {
      for (const child of scroller.children) resize.observe(child);
    };

    observeScrollerChildren();

    const mutations = new MutationObserver(() => {
      observeScrollerChildren();
      update();
    });

    mutations.observe(scroller, {childList: true});
    let scrollRaf = 0;

    const onScroll = () => {
      if (scrollRaf !== 0) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        update();
      });
    };

    scroller.addEventListener('scroll', onScroll, {passive: true});

    return () => {
      cancelAnimationFrame(scrollRaf);
      resize.disconnect();
      mutations.disconnect();
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [rowHeight]);

  const [first, last] = range;

  return (
    <ul
      ref={ref}
      className="relative m-0 list-none p-0"
      style={{height: rows.length * rowHeight}}
    >
      {rows.slice(first, last).map((row, i) => (
        <li
          key={rowKey(row)}
          aria-setsize={rows.length}
          aria-posinset={first + i + 1}
          className="absolute inset-x-0"
          style={{top: (first + i) * rowHeight, height: rowHeight}}
        >
          {renderRow(row)}
        </li>
      ))}
    </ul>
  );
}
