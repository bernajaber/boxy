import type {CSSProperties, PointerEvent as ReactPointerEvent} from 'react';
import {useCallback, useLayoutEffect, useRef, useState} from 'react';

/** How far the pointer moves before a press becomes a drag, so clicks still fold the project. */
const THRESHOLD = 4;
/** How deep into another project's top or bottom edge the dragged header goes before they swap. */
const EDGE = 20;
const SETTLE = 'transform 180ms cubic-bezier(0.2, 0, 0, 1)';

interface Drag {
  id: string;
  from: number;
  to: number;
  dy: number;
  /** The space the dragged project takes: its height plus the gap below it. */
  size: number;
}

/** Draws the element `delta` px off its place, then lets it glide home. */
function glide(el: HTMLElement, delta: number): void {
  el.style.transition = 'none';
  el.style.transform = `translateY(${delta}px)`;
  void el.offsetHeight;
  el.style.transition = SETTLE;
  el.style.transform = '';
}

/**
 * Linear-style reordering for the sidebar's projects: press a header and move, the project lifts and follows the
 * pointer while the others slide out of its way, and on release everything settles into place. The new order shows
 * at once and is saved through `onMove`; Escape cancels. `moveBy` moves one place, for keyboard shortcuts.
 */
export function useProjectSort(
  ids: string[],
  /** Saves the move; `next` is the whole order as shown. A promise that rejects puts the saved order back. */
  onMove: (id: string, index: number, next: string[]) => unknown,
) {
  // The order just dropped, shown until the workspace comes back with a different list (normally this one).
  const [pending, setPending] = useState<{
    order: string[];
    base: string;
  } | null>(null);

  const key = ids.join();
  const order = pending?.base === key ? pending.order : ids;

  const [drag, setDrag] = useState<Drag | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  // Where each project was on screen just before the order changed, to animate from.
  const before = useRef<Map<string, number> | null>(null);

  const snapshot = () => {
    const tops = new Map<string, number>();
    for (const [id, el] of nodes.current)
      tops.set(id, el.getBoundingClientRect().top);
    before.current = tops;
  };

  const commit = useCallback(
    (id: string, to: number) => {
      const from = order.indexOf(id);
      if (from === -1 || to < 0 || to >= order.length || to === from)
        return false;
      snapshot();
      const next = [...order];
      next.splice(from, 1);
      next.splice(to, 0, id);
      const shown = {order: next, base: key};
      setPending(shown);
      // A save that failed gives the order back, unless a later move has replaced it.
      void Promise.resolve(onMove(id, to, next)).catch(() =>
        setPending(p => (p === shown ? null : p)),
      );

      return true;
    },
    [order, key, onMove],
  );

  // FLIP: start each moved project where it was drawn, then let it glide to its new place.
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

  const onPointerDown = (id: string, e: ReactPointerEvent) => {
    if (e.button !== 0 || order.length < 2) return;
    const startY = e.clientY;
    const from = order.indexOf(id);
    if (from === -1 || !nodes.current.has(id)) return;
    let current: Drag | null = null;

    /**
     * Where the dragged project lands, measured from the laid-out positions of mounted rows
     * (virtualized or paginated lists may have unmounted IDs whose slots in `order` stay intact).
     * Measured on every move because the dragged project folds to its header once the drag starts.
     */
    const measure = (dy: number) => {
      const mounted: {index: number; top: number; height: number}[] = [];

      for (let i = 0; i < order.length; i++) {
        const el = nodes.current.get(order[i]!);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const tf = getComputedStyle(el).transform;
        const ty = tf && tf !== 'none' ? new DOMMatrixReadOnly(tf).m42 : 0;

        mounted.push({
          index: i,
          top: rect.top - ty,
          height: rect.height || el.offsetHeight,
        });
      }

      const self = mounted.find(b => b.index === from);
      if (mounted.length < 2 || !self) return {to: from, size: 0};
      const first = mounted[0]!;
      const second = mounted[1]!;
      const step = second.index - first.index;
      const gap =
        step > 0
          ? (second.top - first.top - first.height * step) / step
          : second.top - first.top - first.height;

      const size = self.height + Math.max(0, gap);
      const center = self.top + self.height / 2 + dy;
      let to = from;

      for (const b of mounted) {
        const edge = Math.min(b.height / 2, EDGE);
        if (b.index > from && center > b.top + b.height - edge) to = b.index;
        if (b.index < from && b.index < to && center < b.top + edge)
          to = b.index;
      }

      return {to, size};
    };

    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      if (!current && Math.abs(dy) < THRESHOLD) return;
      if (!current) document.body.style.cursor = 'grabbing';
      current = {id, from, dy, ...measure(dy)};
      setDrag(current);
    };

    const stop = (cancel: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancelDrag);
      window.removeEventListener('keydown', key);
      document.body.style.cursor = '';
      if (!current) return;
      // The press ended a drag, not a click: don't fold the project.
      // The click, if any, comes right after pointerup; drop the guard after it so it can't eat a later click.
      window.addEventListener('click', swallow, {capture: true, once: true});
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      const done = current;
      current = null;

      if (cancel || done.to === done.from) {
        // Glide back from where it was let go.
        snapshot();
        setDrag(null);

        return;
      }

      snapshot();
      setDrag(null);
      commit(done.id, done.to);
    };

    const swallow = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
    };

    const up = () => stop(false);
    const cancelDrag = () => stop(true);

    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') stop(true);
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('keydown', key);
  };

  /** Inline style for a project while a drag is on: the dragged one follows the pointer, others make room. */
  const styleFor = (id: string): CSSProperties | undefined => {
    if (!drag) return undefined;
    if (id === drag.id)
      return {
        transform: `translateY(${drag.dy}px)`,
        transition: 'none',
        zIndex: 20,
      };
    const i = order.indexOf(id);
    let shift = 0;
    if (drag.from < drag.to && i > drag.from && i <= drag.to)
      shift = -drag.size;
    if (drag.to < drag.from && i >= drag.to && i < drag.from) shift = drag.size;

    return {
      transform: shift ? `translateY(${shift}px)` : undefined,
      transition: SETTLE,
    };
  };

  return {
    order,
    dragging: drag?.id ?? null,
    ref: (id: string) => (el: HTMLElement | null) => {
      if (el) nodes.current.set(id, el);
      else nodes.current.delete(id);
    },
    onPointerDown,
    styleFor,
    moveBy: (id: string, by: number) => commit(id, order.indexOf(id) + by),
  };
}
