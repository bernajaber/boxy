import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  type BotDropTarget,
  computeDropTarget,
  descendantIdsOf,
  type FlatBotNode,
  siblingCountOf,
} from './bot-tree';

const THRESHOLD = 4;
const SETTLE = 'transform 180ms cubic-bezier(0.2, 0, 0, 1)';
const INDENT_PX = 20;
const HORIZONTAL_SLOP = 56;
const TOP_SLOP = 28;
const BOTTOM_SLOP = 80;
const AUTO_EXPAND_MS = 500;
const AUTO_SCROLL_EDGE = 32;
const AUTO_SCROLL_MAX_PX = 8;

export interface BotTreeDrag {
  id: string;
  x: number;
  y: number;
  drop: BotDropTarget | null;
  descendants: ReadonlySet<string>;
}

/** Draws the element `delta` px off its place, then lets it glide home (FLIP). */
function glide(el: HTMLElement, delta: number): void {
  el.style.transition = 'none';
  el.style.transform = `translateY(${delta}px)`;
  void el.offsetHeight;
  el.style.transition = SETTLE;
  el.style.transform = '';
}

export function useBotTreeDnd(
  bots: readonly Bot[],
  rows: readonly FlatBotNode[],
  onMove: (id: string, index: number, parentId: string | null) => void,
  options?: {
    maxDepth?: number;
    /** Every bot, when `bots` is a filtered list, so hidden reports count towards the depth limit. */
    allBots?: readonly Bot[];
    onExpand?: (id: string) => void;
    onDragChange?: (id: string | null) => void;
    boundsContainer?: () => HTMLElement | null;
    scrollContainer?: () => HTMLElement | null;
  },
): {
  drag: BotTreeDrag | null;
  ref: (id: string) => (node: HTMLElement | null) => void;
  slotRef: (node: HTMLElement | null) => void;
  onPointerDown: (id: string, event: ReactPointerEvent) => void;
  moveBy: (row: FlatBotNode, by: number) => void;
} {
  const [drag, setDrag] = useState<BotTreeDrag | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const slotNode = useRef<HTMLElement | null>(null);
  const lastDrop = useRef<BotDropTarget | null>(null);
  const before = useRef<Map<string, number> | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const latest = useRef({
    bots,
    rows,
    onMove,
    maxDepth: options?.maxDepth,
    allBots: options?.allBots,
    onExpand: options?.onExpand,
    onDragChange: options?.onDragChange,
    boundsContainer: options?.boundsContainer,
    scrollContainer: options?.scrollContainer,
  });

  useEffect(() => {
    latest.current = {
      bots,
      rows,
      onMove,
      maxDepth: options?.maxDepth,
      allBots: options?.allBots,
      onExpand: options?.onExpand,
      onDragChange: options?.onDragChange,
      boundsContainer: options?.boundsContainer,
      scrollContainer: options?.scrollContainer,
    };
  }, [
    bots,
    rows,
    onMove,
    options?.maxDepth,
    options?.allBots,
    options?.onExpand,
    options?.onDragChange,
    options?.boundsContainer,
    options?.scrollContainer,
  ]);

  useEffect(() => () => cancel.current?.(), []);

  const snapshot = () => {
    const tops = new Map<string, number>();

    for (const [id, el] of nodes.current) {
      tops.set(id, el.getBoundingClientRect().top);
    }

    before.current = tops;
  };

  // FLIP: start each moved bot where it was drawn, then glide to its new place.
  useLayoutEffect(() => {
    const tops = before.current;
    if (!tops) return;
    before.current = null;

    for (const [id, el] of nodes.current) {
      const was = tops.get(id);
      if (was === undefined) continue;
      const delta = was - el.getBoundingClientRect().top;
      if (delta) glide(el, delta);
    }
  });

  function resolveDrop(
    id: string,
    x: number,
    y: number,
    descendants: ReadonlySet<string>,
  ): BotDropTarget | null {
    const {
      bots: all,
      rows: allVisible,
      maxDepth: limit,
      allBots: everyBot,
      boundsContainer,
      scrollContainer,
    } = latest.current;

    const container =
      boundsContainer?.() ??
      scrollContainer?.() ??
      nodes.current.get(id)?.parentElement;

    const scrollEl = scrollContainer?.() ?? container;

    const bounds = container?.getBoundingClientRect();
    const scrollBounds = scrollEl?.getBoundingClientRect();
    const top =
      bounds && scrollBounds
        ? Math.max(bounds.top, scrollBounds.top)
        : bounds?.top;

    const bottom =
      bounds && scrollBounds
        ? Math.min(bounds.bottom, scrollBounds.bottom)
        : bounds?.bottom;

    if (
      !bounds ||
      top === undefined ||
      bottom === undefined ||
      x < bounds.left - HORIZONTAL_SLOP ||
      x > bounds.right + HORIZONTAL_SLOP ||
      y < top - TOP_SLOP ||
      y > bottom + BOTTOM_SLOP
    ) {
      return null;
    }

    const projectedDepth = Math.max(
      0,
      Math.floor((x - bounds.left - 8) / INDENT_PX),
    );

    const prev = lastDrop.current;
    const slotRect = slotNode.current?.getBoundingClientRect();

    if (
      prev &&
      (prev.kind === 'before' || prev.kind === 'after') &&
      slotRect &&
      y >= slotRect.top &&
      y <= slotRect.bottom
    ) {
      if (prev.kind === 'after' && prev.targetId) {
        const anchorRow = allVisible.find(r => r.bot.id === prev.targetId);

        if (anchorRow) {
          const updated = computeDropTarget(all, id, anchorRow, 0.9, limit, {
            projectedDepth,
            rows: allVisible,
            all: everyBot,
          });

          return updated.noop ? null : updated;
        }
      }

      return prev;
    }

    for (const row of allVisible) {
      const rect = nodes.current.get(row.bot.id)?.getBoundingClientRect();
      if (!rect || y > rect.bottom) continue;

      if (row.bot.id === id || descendants.has(row.bot.id)) return null;

      const ratio = Math.max(
        0,
        Math.min(1, (y - rect.top) / Math.max(1, rect.height)),
      );

      const target = computeDropTarget(all, id, row, ratio, limit, {
        projectedDepth,
        rows: allVisible,
        all: everyBot,
      });

      return target.noop ? null : target;
    }

    const index = siblingCountOf(all, null, id);
    const dragged = all.find(bot => bot.id === id);
    const alreadyLastTopLevel =
      dragged &&
      !dragged.parentId &&
      all.filter(b => !b.parentId).at(-1)?.id === id;

    if (alreadyLastTopLevel) return null;

    return {
      targetId: null,
      kind: 'top-level-end',
      parentId: null,
      index,
      depth: 0,
      valid: true,
    };
  }

  function onPointerDown(id: string, event: ReactPointerEvent) {
    if (event.button !== 0 || bots.length < 2 || cancel.current) return;
    const {clientX, clientY, pointerId} = event;
    let active = false;
    let cancelled = false;
    let lastX = clientX;
    let lastY = clientY;
    let expandTimer: ReturnType<typeof setTimeout> | null = null;
    let expandTargetId: string | null = null;
    let scrollRaf: number | null = null;
    const cursor = document.body.style.cursor;
    const descendants = descendantIdsOf(latest.current.bots, id);

    function clearExpand() {
      if (expandTimer) {
        clearTimeout(expandTimer);
        expandTimer = null;
      }

      expandTargetId = null;
    }

    function stopAutoScroll() {
      if (scrollRaf !== null) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = null;
      }
    }

    function updateHover(x: number, y: number) {
      const drop = resolveDrop(id, x, y, descendants);
      lastDrop.current = drop;
      document.body.style.cursor =
        drop && !drop.valid ? 'not-allowed' : 'grabbing';

      setDrag({id, x, y, drop, descendants});

      const hoverRow =
        drop?.valid && drop.kind === 'into' && drop.targetId
          ? latest.current.rows.find(r => r.bot.id === drop.targetId)
          : undefined;

      if (hoverRow?.collapsed) {
        if (expandTargetId !== hoverRow.bot.id) {
          clearExpand();
          expandTargetId = hoverRow.bot.id;
          expandTimer = setTimeout(() => {
            expandTimer = null;
            latest.current.onExpand?.(hoverRow.bot.id);
          }, AUTO_EXPAND_MS);
        }
      } else {
        clearExpand();
      }
    }

    function tickScroll() {
      scrollRaf = null;
      if (!active || cancelled) return;
      const container = latest.current.scrollContainer?.();
      if (!container || container.scrollHeight <= container.clientHeight)
        return;

      const rect = container.getBoundingClientRect();
      let delta = 0;

      if (lastY < rect.top + AUTO_SCROLL_EDGE && lastY >= rect.top - TOP_SLOP) {
        const strength = Math.min(
          1,
          (rect.top + AUTO_SCROLL_EDGE - lastY) / AUTO_SCROLL_EDGE,
        );

        delta = -Math.ceil(strength * AUTO_SCROLL_MAX_PX);
      } else if (
        lastY > rect.bottom - AUTO_SCROLL_EDGE &&
        lastY <= rect.bottom + BOTTOM_SLOP
      ) {
        const strength = Math.min(
          1,
          (lastY - (rect.bottom - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE,
        );

        delta = Math.ceil(strength * AUTO_SCROLL_MAX_PX);
      }

      if (delta !== 0) {
        const prev = container.scrollTop;
        container.scrollTop += delta;

        if (container.scrollTop !== prev) {
          updateHover(lastX, lastY);
        }

        scrollRaf = requestAnimationFrame(tickScroll);
      }
    }

    function move(e: PointerEvent) {
      if (cancelled || pointerId !== e.pointerId) return;
      lastX = e.clientX;
      lastY = e.clientY;

      if (!active && Math.hypot(lastX - clientX, lastY - clientY) < THRESHOLD) {
        return;
      }

      if (!active) {
        active = true;
        latest.current.onDragChange?.(id);
      }

      updateHover(lastX, lastY);
      if (scrollRaf === null) scrollRaf = requestAnimationFrame(tickScroll);
    }

    function cleanup() {
      lastDrop.current = null;
      clearExpand();
      stopAutoScroll();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancelDrag);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', key, true);
      cancel.current = null;

      if (active) {
        document.body.style.cursor = cursor;
        latest.current.onDragChange?.(null);
      }
    }

    function cancelDrag() {
      cleanup();
      if (!active) return;
      setDrag(null);
    }

    function up(e: PointerEvent) {
      if (pointerId !== e.pointerId) return;
      // Before the cleanup, which forgets the drop shown: inside its slot, that is the one meant.
      const drop =
        active && !cancelled
          ? resolveDrop(id, e.clientX, e.clientY, descendants)
          : null;

      cleanup();
      if (!active) return;

      const swallow = (click: MouseEvent) => {
        click.stopPropagation();
        click.preventDefault();
      };

      window.addEventListener('click', swallow, {once: true, capture: true});
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);

      if (drop?.valid && !drop.noop) {
        snapshot();
        setDrag(null);
        latest.current.onMove(id, drop.index, drop.parentId);
      } else {
        setDrag(null);
      }
    }

    function key(e: KeyboardEvent) {
      if (e.key !== 'Escape' || !active) return;
      e.preventDefault();
      e.stopPropagation();
      cancelled = true;
      clearExpand();
      stopAutoScroll();
      document.body.style.cursor = cursor;
      latest.current.onDragChange?.(null);
      setDrag(null);
    }

    cancel.current = cancelDrag;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', key, true);
  }

  return {
    drag,
    ref: (id: string) => (node: HTMLElement | null) => {
      if (node) nodes.current.set(id, node);
      else nodes.current.delete(id);
    },
    slotRef: (node: HTMLElement | null) => {
      slotNode.current = node;
    },
    onPointerDown,
    moveBy(row: FlatBotNode, by: number) {
      const index = row.siblingIndex + by;

      if (index >= 0 && index < row.siblingCount) {
        snapshot();
        onMove(row.bot.id, index, row.parentId);
      }
    },
  };
}
