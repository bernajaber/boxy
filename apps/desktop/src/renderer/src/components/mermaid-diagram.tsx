import {MinusIcon, PlusIcon} from 'lucide-react';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {MERMAID_TEXT_CSS} from '@/lib/mermaid';

// `all: initial` drops what the reply or document around it would pass down; the box rules match the app's reset,
// which applies where Mermaid measured the labels.
const SHADOW_CSS = `
:host{all:initial;display:block;${MERMAID_TEXT_CSS}user-select:none;-webkit-user-select:none}
*,::before,::after{box-sizing:border-box;margin:0;padding:0}
svg{display:block;margin:auto}
`;

interface Size {
  width: number;
  height: number;
}

/**
 * A drawn diagram. It sits in a shadow root: Mermaid's styles and ids stay out of the app, and its labels stay out of
 * selections, quotes and copies of the text around it (which use the block's source instead).
 */
export function MermaidDiagram({
  svg,
  width,
  onSize,
}: {
  svg: string;
  /** Shown this wide, in CSS px; otherwise at its own size, shrunk to fit. */
  width?: number;
  onSize?: (size: Size) => void;
}) {
  const host = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({mode: 'open'});
    // Mermaid sanitized it (securityLevel: strict), and the page's CSP runs no inline script.
    root.innerHTML = `<style>${SHADOW_CSS}</style>${svg}`;
    const box = root.querySelector('svg')?.viewBox.baseVal;
    if (box?.width && box.height)
      onSize?.({width: box.width, height: box.height});

    // A link in a diagram opens like any other: through the main process, in the browser.
    const open = (e: Event) => {
      const link = e.target instanceof Element && e.target.closest('a');
      if (!link) return;
      e.preventDefault();
      const url =
        link.getAttribute('href') ?? link.getAttribute('xlink:href') ?? '';

      if (/^https?:/i.test(url)) window.open(url, '_blank', 'noreferrer');
    };

    root.addEventListener('click', open);

    return () => root.removeEventListener('click', open);
  }, [svg, onSize]);

  useLayoutEffect(() => {
    const drawn = host.current?.shadowRoot?.querySelector('svg');
    if (!drawn) return;
    const natural = drawn.viewBox.baseVal?.width;
    drawn.style.height = 'auto';
    drawn.style.width = width ? `${width}px` : '100%';
    drawn.style.maxWidth = width || !natural ? 'none' : `${natural}px`;
    drawn.style.maxHeight = width ? 'none' : '480px';
  }, [svg, width]);

  return <div ref={host} role="img" aria-label="Mermaid diagram" />;
}

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
/** A small diagram isn't blown up past this to fill the window. */
const MAX_FIT = 2;
const STEP = 1.25;
const PADDING = 24;

/** The diagram in a window-sized dialog: fitted at first, then zoomed with the buttons, keys or a pinch, and dragged. */
export function MermaidDialog({
  svg,
  open,
  onOpenChange,
}: {
  svg: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        flush
        initialFocus={viewportRef}
        className="h-[calc(100dvh-4rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-[calc(100%-4rem)]"
      >
        <ZoomableDiagram svg={svg} viewportRef={viewportRef} />
      </DialogContent>
    </Dialog>
  );
}

function ZoomableDiagram({
  svg,
  viewportRef,
}: {
  svg: string;
  viewportRef: RefObject<HTMLDivElement | null>;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [room, setRoom] = useState<Size | null>(null);
  /** Null while fitted to the window. */
  const [zoom, setZoom] = useState<number | null>(null);
  /** The point to hold still through a zoom: where it is in the viewport, and on the scaled content at the old zoom. */
  const hold = useRef<{x: number; y: number; left: number; top: number}>(null);
  const drag = useRef<{x: number; y: number}>(null);

  const fit =
    size && room
      ? Math.min(
          MAX_FIT,
          (room.width - PADDING * 2) / size.width,
          (room.height - PADDING * 2) / size.height,
        )
      : 1;

  const scale = Math.max(MIN_ZOOM, zoom ?? fit);

  const zoomBy = useCallback(
    (factor: number, at?: {x: number; y: number}) => {
      const viewport = viewportRef.current;
      const content = contentRef.current;
      if (!viewport || !content) return;
      const x = at?.x ?? viewport.clientWidth / 2;
      const y = at?.y ?? viewport.clientHeight / 2;
      const box = content.getBoundingClientRect();
      const frame = viewport.getBoundingClientRect();
      hold.current = {
        x,
        y,
        left: (x - (box.left - frame.left)) / box.width,
        top: (y - (box.top - frame.top)) / box.height,
      };

      setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale * factor)));
    },
    [scale, viewportRef],
  );

  useLayoutEffect(() => {
    const point = hold.current;
    hold.current = null;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || !point) return;
    const box = content.getBoundingClientRect();
    const frame = viewport.getBoundingClientRect();
    viewport.scrollLeft +=
      box.left - frame.left + point.left * box.width - point.x;

    viewport.scrollTop +=
      box.top - frame.top + point.top * box.height - point.y;
  }, [scale, viewportRef]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    // The border box: scrollbars that come and go with the zoom mustn't change what fits.
    const observer = new ResizeObserver(() =>
      setRoom({width: viewport.offsetWidth, height: viewport.offsetHeight}),
    );

    observer.observe(viewport);

    return () => observer.disconnect();
  }, [viewportRef]);

  // Not onWheel: React's listener is passive, so it couldn't stop a pinch from zooming the whole window.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const wheel = (e: WheelEvent) => {
      // A trackpad pinch arrives as a wheel with ctrlKey.
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const frame = viewport.getBoundingClientRect();
      const delta = Math.max(-50, Math.min(50, e.deltaY));
      zoomBy(Math.exp(-delta / 100), {
        x: e.clientX - frame.left,
        y: e.clientY - frame.top,
      });
    };

    viewport.addEventListener('wheel', wheel, {passive: false});

    return () => viewport.removeEventListener('wheel', wheel);
  }, [zoomBy, viewportRef]);

  return (
    <div
      className="contents"
      onKeyDown={e => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === '+' || e.key === '=') zoomBy(STEP);
        else if (e.key === '-') zoomBy(1 / STEP);
        else if (e.key === '0') setZoom(null);
        else return;
        e.preventDefault();
      }}
    >
      <DialogHeader className="flex-row items-center gap-1 border-b border-hairline-soft in-data-flush:py-4.5 in-data-flush:ps-5 in-data-flush:pe-12">
        <DialogTitle className="flex-1">Diagram</DialogTitle>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Zoom out"
          disabled={scale <= MIN_ZOOM}
          onClick={() => zoomBy(1 / STEP)}
        >
          <MinusIcon />
        </Button>
        <span
          aria-live="polite"
          className="w-11 text-center type-caption text-muted-ink tabular-nums"
        >
          {Math.round(scale * 100)}%
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Zoom in"
          disabled={scale >= MAX_ZOOM}
          onClick={() => zoomBy(STEP)}
        >
          <PlusIcon />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={zoom === null}
          onClick={() => setZoom(null)}
        >
          Fit
        </Button>
      </DialogHeader>
      <div
        ref={viewportRef}
        role="region"
        aria-label="Diagram, scrollable"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable, so the arrow keys scroll it.
        tabIndex={0}
        className="cursor-grab touch-none overflow-auto bg-code-bg outline-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring active:cursor-grabbing"
        onPointerDown={e => {
          if (e.button === 0) drag.current = {x: e.clientX, y: e.clientY};
        }}
        onPointerMove={e => {
          const from = drag.current;
          if (!from) return;
          const dx = e.clientX - from.x;
          const dy = e.clientY - from.y;

          // Captured once it moves, not on press: a plain click must still reach a link in the diagram.
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
            if (Math.hypot(dx, dy) < 4) return;
            e.currentTarget.setPointerCapture(e.pointerId);
          }

          e.currentTarget.scrollLeft -= dx;
          e.currentTarget.scrollTop -= dy;
          drag.current = {x: e.clientX, y: e.clientY};
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onPointerLeave={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId))
            drag.current = null;
        }}
      >
        <div className="grid min-h-full w-max min-w-full place-items-center p-6">
          <div ref={contentRef}>
            <MermaidDiagram
              svg={svg}
              width={size ? size.width * scale : undefined}
              onSize={setSize}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
