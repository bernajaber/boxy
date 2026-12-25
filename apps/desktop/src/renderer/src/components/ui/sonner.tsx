import {ChevronDownIcon, XIcon} from 'lucide-react';
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';

import {Notice, type NoticeProps} from '@/components/ui/notice';
import {
  dismissAllNotices,
  dismissNotice,
  setNoticesPaused,
  useNotices,
} from '@/lib/notify';
import {cn} from '@/lib/utils';

const GAP = 8;
const PEEK_STEP = 8;
const MAX_PEEK = 2;
const COLLAPSE_DELAY = 180;

function isSmallNotice(
  props: Omit<NoticeProps, 'onDismiss' | 'paused' | 'revision'>,
): boolean {
  return (
    (!props.lines || props.lines.length === 0) &&
    (!props.conflicts || props.conflicts.length === 0) &&
    !props.code &&
    (!props.actions || props.actions.length === 0)
  );
}

/**
 * The app's notices, top right, newest on top. When 2 or more are open they group into a compact deck
 * and fan out on hover, pausing their countdown timers and revealing a Clear all action.
 */
export function Toaster() {
  const items = useNotices();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const leaveTimer = useRef<number | null>(null);
  const [sizes, setSizes] = useState<
    Record<string, {height: number; width: number}>
  >({});
  const nodeMap = useRef(new Map<string, HTMLDivElement>());

  const expanded = paused && items.length > 1;

  const cancelLeave = () => {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const handleEnter = () => {
    cancelLeave();
    setHovered(true);
  };

  const handleLeave = () => {
    cancelLeave();
    leaveTimer.current = window.setTimeout(() => {
      setHovered(false);
    }, COLLAPSE_DELAY);
  };

  useEffect(() => {
    setNoticesPaused(paused && items.length > 0);
  }, [paused, items.length]);

  useEffect(() => {
    if (items.length === 0) {
      setHovered(false);
      setFocused(false);
    }
  }, [items.length]);

  useEffect(
    () => () => {
      cancelLeave();
      setNoticesPaused(false);
    },
    [],
  );

  const measureAll = useCallback(() => {
    setSizes(prev => {
      let changed = false;
      const next: Record<string, {height: number; width: number}> = {};

      for (const item of items) {
        const key = String(item.id);
        const el = nodeMap.current.get(key);
        if (!el) continue;
        const height = Math.ceil(el.offsetHeight);
        const width = Math.ceil(el.offsetWidth);
        next[key] = {height, width};
        if (prev[key]?.height !== height || prev[key]?.width !== width) {
          changed = true;
        }
      }

      if (!changed && Object.keys(prev).length === Object.keys(next).length) {
        return prev;
      }

      return next;
    });
  }, [items]);

  useLayoutEffect(() => {
    measureAll();
    const ro = new ResizeObserver(measureAll);
    for (const el of nodeMap.current.values()) ro.observe(el);

    return () => ro.disconnect();
  }, [items, measureAll]);

  if (items.length === 0) return null;

  const front = items[0]!;
  const frontKey = String(front.id);
  const frontSize = sizes[frontKey] ?? {height: 44, width: 320};
  const frontIsSmall = isSmallNotice(front.props);
  const visibleBack = Math.min(items.length - 1, MAX_PEEK);

  const yOffsets: number[] = [];
  let accY = 0;
  for (const item of items) {
    yOffsets.push(accY);
    const h = sizes[String(item.id)]?.height ?? 56;
    accY += h + GAP;
  }
  const expandedHeight = Math.max(0, accY - GAP);
  const collapsedHeight = frontSize.height + visibleBack * PEEK_STEP;

  return (
    <div
      data-sonner-toaster
      role="region"
      aria-label="Notifications"
      className="pointer-events-none fixed top-4 right-4 z-[9999] flex flex-col items-end wco:top-12"
    >
      <div
        onFocus={() => setFocused(true)}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setFocused(false);
        }}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        className="pointer-events-auto flex flex-col items-end select-none"
      >
        {/* Top utility bar: visible when expanded with 2+ notifications */}
        <div
          className={cn(
            'flex items-center justify-end gap-2 overflow-hidden transition-all duration-200 ease-out [-webkit-app-region:no-drag]',
            expanded ? 'mb-2 max-h-8 opacity-100' : 'mb-0 max-h-0 opacity-0',
          )}
        >
          <span className="text-[11px] font-medium text-muted-soft tabular-nums">
            {items.length} notifications
          </span>
          <button
            type="button"
            tabIndex={expanded ? 0 : -1}
            onClick={dismissAllNotices}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-hairline bg-surface-card px-2.5 text-[11px] font-medium text-muted-ink shadow-sm transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <XIcon size={10} />
            <span>Clear all</span>
          </button>
        </div>

        {/* Stack stage */}
        <div
          className="relative w-[25rem] max-w-[calc(100vw-2rem)] transition-[height] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{height: expanded ? expandedHeight : collapsedHeight}}
        >
          {items.map((item, i) => {
            const key = String(item.id);
            const isFront = i === 0;
            const isPeeking = !expanded && i > 0 && i <= MAX_PEEK;
            const isHidden = !expanded && i > MAX_PEEK;

            const translateY = expanded
              ? yOffsets[i]!
              : isHidden
                ? (MAX_PEEK + 1) * PEEK_STEP
                : i * PEEK_STEP;

            const scale = expanded
              ? 1
              : isFront
                ? 1
                : isPeeking
                  ? 1 - i * 0.04
                  : 0.88;

            const opacity = expanded
              ? 1
              : isFront
                ? 1
                : i === 1
                  ? 0.72
                  : i === 2
                    ? 0.42
                    : 0;

            const clampedStyle =
              !expanded && !isFront
                ? {
                    maxHeight: frontSize.height,
                    maxWidth: frontSize.width,
                    overflow: 'hidden' as const,
                    borderRadius: frontIsSmall ? '1.125rem' : '0.75rem',
                  }
                : undefined;

            return (
              <div
                key={key}
                data-sonner-toast
                style={{
                  position: 'absolute',
                  top: 0,
                  right: 0,
                  zIndex: Math.max(1, 40 - i),
                  transform: `translateY(${translateY}px) scale(${scale})`,
                  transformOrigin: 'top right',
                  opacity,
                  pointerEvents: expanded || isFront ? 'auto' : 'none',
                  transition:
                    'transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease, max-height 240ms ease, max-width 240ms ease',
                  ...clampedStyle,
                }}
              >
                <div
                  ref={el => {
                    if (el) nodeMap.current.set(key, el);
                    else nodeMap.current.delete(key);
                  }}
                  className="w-fit"
                >
                  <Notice
                    {...item.props}
                    paused={paused}
                    revision={item.revision}
                    onDismiss={() => dismissNotice(item.id)}
                  />
                </div>
              </div>
            );
          })}
        </div>

        {/* Collapsed indicator pill when 2+ notifications are grouped */}
        {items.length > 1 && (
          <div
            className={cn(
              'mt-1.5 flex items-center gap-1 rounded-full border border-hairline bg-surface-card/95 px-2.5 py-0.5 text-[11px] font-medium text-muted-ink shadow-sm transition-all duration-200 [-webkit-app-region:no-drag]',
              expanded
                ? 'pointer-events-none -translate-y-1 opacity-0'
                : 'opacity-100',
            )}
          >
            <span className="tabular-nums">+{items.length - 1} more</span>
            <ChevronDownIcon size={11} className="text-muted-soft" />
          </div>
        )}
      </div>
    </div>
  );
}
