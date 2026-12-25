import type {ThreadTopic} from '@n8n-werk/protocol/host-api/types';
import {SearchIcon, XIcon} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

const EMPTY_TOPICS: readonly ThreadTopic[] = [];

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;

  while (node && node !== document.body) {
    const style = getComputedStyle(node);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') return node;
    node = node.parentElement;
  }

  return null;
}

/** The pane box the transcript is drawn in: hidden and inert while another tab is in front of it. */
function findPaneHost(el: HTMLElement | null): HTMLElement | null {
  return el?.closest<HTMLElement>('[data-pane-content]') ?? null;
}

function dayKey(ts: number): string {
  const d = new Date(ts);

  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function TopicRail({
  threadId,
  topics,
  endEl,
  onJump,
}: {
  threadId: string | null;
  topics: readonly ThreadTopic[] | undefined;
  endEl: HTMLElement | null;
  onJump: (turnIndex: number) => void;
}): React.JSX.Element | null {
  const list = topics ?? EMPTY_TOPICS;
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  const [activeId, setActiveId] = useState<string | null>(
    () => list.at(-1)?.id ?? null,
  );

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [lastIdx, setLastIdx] = useState<number>(0);
  const [proximities, setProximities] = useState<number[]>([]);
  const [pillY, setPillY] = useState<number>(0);
  const [railHovered, setRailHovered] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [anchor, setAnchor] = useState<{
    right: number;
    top: number;
    /** The tallest the rail and its search card can be, centred on `top`, without leaving the pane box. */
    room: number;
  } | null>(null);

  if (prevThreadId !== threadId) {
    setPrevThreadId(threadId);
    setActiveId(list.at(-1)?.id ?? null);
    setHoveredIdx(null);
    setProximities([]);
    setRailHovered(false);
    setSearchOpen(false);
    setQuery('');
  }

  const inputRef = useRef<HTMLInputElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const tickRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const leaveTimer = useRef<number | null>(null);

  // Drawn inside the transcript's pane box rather than over the whole window, so it hides with the conversation when
  // a diff or another tab is in front of it, instead of floating over that tab and pulling the user back to the chat.
  const host = findPaneHost(endEl);

  // Track the transcript scroll container's bounds so the rail hugs the transcript pane even with split panels open.
  useEffect(() => {
    if (!threadId || list.length < 2) return;

    const scroller = findScrollContainer(endEl);
    if (!scroller) return;
    const paneHost = findPaneHost(endEl);

    const update = () => {
      const r = scroller.getBoundingClientRect();

      if (r.width < 320 || r.height < 160) {
        setAnchor(null);

        return;
      }

      // Relative to the pane box when there is one, else to the window.
      const box = paneHost?.getBoundingClientRect() ?? {
        top: 0,
        right: window.innerWidth,
        height: window.innerHeight,
      };

      const top = r.top - box.top + r.height / 2;

      setAnchor({
        right: Math.max(8, box.right - r.right + 10),
        top,
        room: 2 * Math.min(top, box.height - top) - 16,
      });
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(scroller);
    window.addEventListener('resize', update);

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [threadId, endEl, list.length]);

  // Scroll-spy: highlight the latest topic whose turn has crossed the upper-middle threshold of the transcript pane.
  useEffect(() => {
    if (!threadId || list.length < 2) return;
    const scroller = findScrollContainer(endEl);
    const parent = endEl?.parentElement;
    if (!scroller || !parent) return;

    const compute = () => {
      const paneRect = scroller.getBoundingClientRect();
      const threshold = paneRect.top + paneRect.height * 0.58;
      const rows = parent.querySelectorAll<HTMLElement>(':scope > [data-turn]');

      let lowestMountedTurn = Infinity;
      const turnTop = new Map<number, number>();

      for (const row of rows) {
        const idx = Number(row.dataset.turn);
        if (Number.isNaN(idx)) continue;
        if (idx < lowestMountedTurn) lowestMountedTurn = idx;
        turnTop.set(idx, row.getBoundingClientRect().top);
      }

      let currentId: string | null = null;

      for (const cp of list) {
        const top = turnTop.get(cp.turnIndex);

        if (top !== undefined) {
          if (top <= threshold) currentId = cp.id;
        } else if (cp.turnIndex < lowestMountedTurn) {
          // Earlier turn is collapsed above the mounted window, so it's already above the threshold.
          currentId = cp.id;
        }
      }

      setActiveId(currentId ?? list[0]?.id ?? null);
    };

    compute();
    let raf = 0;

    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        compute();
      });
    };

    scroller.addEventListener('scroll', onScroll, {passive: true});
    window.addEventListener('resize', onScroll);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      scroller.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [threadId, endEl, list]);

  useEffect(() => {
    if (!searchOpen) return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSearchOpen(false);
        setQuery('');
      }
    };

    const onDown = (e: MouseEvent) => {
      if (cardRef.current?.contains(e.target as Node)) return;
      setSearchOpen(false);
      setQuery('');
    };

    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [searchOpen]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const newestFirst = [...list].reverse();
    if (!q) return newestFirst;

    return newestFirst.filter(cp => cp.label.toLowerCase().includes(q));
  }, [list, query]);

  if (!threadId || list.length < 2 || !anchor) return null;

  const shownCp = list[hoveredIdx ?? lastIdx] ?? list.at(-1);
  if (!shownCp) return null;

  const handleJump = (cp: ThreadTopic) => {
    setActiveId(cp.id);
    setSearchOpen(false);
    setQuery('');
    onJump(cp.turnIndex);
  };

  const cancelLeave = () => {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const handleRailPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    cancelLeave();
    const railRect = railRef.current?.getBoundingClientRect();
    if (!railRect) return;
    const y = e.clientY;
    setRailHovered(true);

    let bestIdx = 0;
    let bestDist = Infinity;
    let bestCenterY = 0;
    const nextProximities: number[] = [];

    for (let i = 0; i < list.length; i++) {
      const btn = tickRefs.current[i];

      if (!btn) {
        nextProximities.push(0);
        continue;
      }

      const r = btn.getBoundingClientRect();
      const centerY = r.top + r.height / 2;
      const d = Math.abs(y - centerY);
      nextProximities.push(Math.exp(-(d * d) / (2 * 20 * 20)));

      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
        bestCenterY = centerY - railRect.top;
      }
    }

    setHoveredIdx(bestIdx);
    setLastIdx(bestIdx);
    setProximities(nextProximities);
    setPillY(bestCenterY);
  };

  const handleRailPointerLeave = () => {
    cancelLeave();
    leaveTimer.current = window.setTimeout(() => {
      setRailHovered(false);
      setHoveredIdx(null);
      setProximities([]);
    }, 90);
  };

  const pillVisible = hoveredIdx !== null && !searchOpen;

  return createPortal(
    <div
      ref={cardRef}
      data-topic-rail
      onPointerEnter={() => {
        cancelLeave();
        setRailHovered(true);
      }}
      onPointerLeave={handleRailPointerLeave}
      style={{right: anchor.right, top: anchor.top}}
      className={cn(
        'z-30 flex -translate-y-1/2 items-center max-md:hidden',
        host ? 'absolute' : 'fixed',
      )}
    >
      {searchOpen && (
        <div className="mr-3 w-[252px] rounded-[10px] border border-hairline/70 bg-surface/94 p-2 shadow-(--shadow-lg) backdrop-blur-md">
          <div className="relative mb-1.5">
            <SearchIcon
              size={11}
              className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-soft"
            />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Jump to topic..."
              className="w-full rounded-[6px] bg-canvas/70 py-1 pr-6 pl-6 text-[11.5px] text-ink placeholder:text-muted-soft focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer text-muted-soft hover:text-ink"
              >
                <XIcon size={10} />
              </button>
            )}
          </div>
          {/* Capped to the pane, not just the window: in a short split pane a taller card would run under the
              pane strip and the pane above, out of reach. 52px is the search field and the card's padding. */}
          <div
            style={{
              maxHeight: `min(300px, 48vh, ${Math.max(64, anchor.room - 52)}px)`,
            }}
            className="space-y-0.5 overflow-y-auto"
          >
            {filtered.length === 0 ? (
              <div className="py-3 text-center text-[11px] text-muted-soft">
                No matching topics
              </div>
            ) : (
              filtered.map(cp => {
                const isActive = cp.id === activeId;

                return (
                  <button
                    key={cp.id}
                    type="button"
                    onClick={() => handleJump(cp)}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left text-[11.5px] transition-colors',
                      isActive
                        ? 'bg-floor-hover font-medium text-ink'
                        : 'text-muted-ink hover:bg-floor-hover/70 hover:text-ink',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{cp.label}</span>
                    <span className="shrink-0 text-[10px] text-muted-soft tabular-nums">
                      {relativeTime(cp.createdAt)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      <div className="flex flex-col items-end">
        <nav
          ref={railRef}
          aria-label="Thread topics"
          onPointerMove={handleRailPointerMove}
          className="relative flex flex-col items-end py-2 pr-0.5 pl-5 select-none"
        >
          <div
            aria-hidden={!pillVisible}
            style={{
              transform: `translate3d(${pillVisible ? 0 : 6}px, ${pillY}px, 0) translateY(-50%)`,
              transition:
                'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease',
            }}
            className={cn(
              'pointer-events-none absolute top-0 right-8 flex items-center gap-2 rounded-full border border-hairline/65 bg-surface/94 px-2.5 py-1 whitespace-nowrap shadow-(--shadow-md) backdrop-blur-md',
              pillVisible ? 'opacity-100' : 'opacity-0',
            )}
          >
            <span className="max-w-[240px] truncate text-[11.5px] font-medium text-ink">
              {shownCp.label}
            </span>
            <span className="text-[10px] text-muted-soft tabular-nums">
              {relativeTime(shownCp.createdAt)}
            </span>
          </div>

          {list.map((cp, idx) => {
            const isActive = cp.id === activeId;
            const prev = idx > 0 ? list[idx - 1] : undefined;
            const newGroup =
              prev !== undefined &&
              dayKey(cp.createdAt) !== dayKey(prev.createdAt);

            const proximity = proximities[idx] ?? 0;
            const baseWidth = isActive ? 16 : 8;
            const widthPx =
              Math.round((baseWidth + proximity * (22 - baseWidth)) * 10) / 10;

            const heightPx = isActive || proximity > 0.65 ? 2 : 1.5;
            const opacity = isActive
              ? 0.88 + proximity * 0.12
              : 0.34 + proximity * 0.62;

            return (
              <button
                key={cp.id}
                ref={el => {
                  tickRefs.current[idx] = el;
                }}
                type="button"
                aria-label={cp.label}
                onClick={e => {
                  e.stopPropagation();
                  handleJump(cp);
                }}
                className={cn(
                  'flex cursor-pointer items-center justify-end py-[3.5px] pl-3 outline-none',
                  newGroup && 'mt-2',
                )}
              >
                <span
                  style={{
                    width: `${widthPx}px`,
                    height: `${heightPx}px`,
                    opacity,
                    transition:
                      'width 140ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease, height 140ms ease',
                  }}
                  className="block rounded-full bg-ink"
                />
              </button>
            );
          })}
        </nav>

        <button
          type="button"
          aria-label="Filter topics"
          title="Filter topics"
          onClick={() => setSearchOpen(v => !v)}
          className={cn(
            'mt-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-muted-soft transition-all duration-200 hover:bg-floor-hover hover:text-ink',
            railHovered || searchOpen
              ? 'translate-y-0 opacity-100'
              : 'pointer-events-none translate-y-1 opacity-0',
          )}
        >
          <SearchIcon size={10} />
        </button>
      </div>
    </div>,
    host ?? document.body,
  );
}
