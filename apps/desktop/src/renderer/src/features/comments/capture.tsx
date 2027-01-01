/**
 * Select text anywhere a thread shows (a reply, your message, a bot's message, a tool's output, a card, a file in a
 * side tab), then Quote it into the composer's tray or Comment on it in a box at the selection. It also keeps the
 * transcript's highlights in step with the thread's quotes.
 */
import {
  CheckIcon,
  CopyIcon,
  MessageSquarePlusIcon,
  TextQuoteIcon,
} from 'lucide-react';
import {useCallback, useEffect, useRef, useState, useLayoutEffect} from 'react';
import {createPortal} from 'react-dom';

import {Button} from '@/components/ui/button';
import {focusChatComposer} from '@/lib/focus';
import {keyHint} from '@/lib/shortcut-labels';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {COMMENT_BOX} from './comment-box';
import {CommentEditor} from './comment-editor';
import {CommentPin, CommentPinStack} from './comment-pin';
import {
  anyAnchored,
  keepRange,
  quoteAt,
  type QuoteMarker,
  refresh,
  setActiveHighlight,
  setDraftRange,
  syncHighlights,
  visibleQuoteMarkers,
} from './highlights';
import {
  OFFERS_SELECTION,
  type OfferedSelection,
  onOfferedSelection,
  type QuoteSource,
  registerSelectionQuoteActions,
} from './offer';
import {
  type Box,
  clipBox,
  clippingAncestors,
  COMMENT_BOX_SIZE,
  PILL_SIZE,
  placeCommentBox,
  placePill,
  visibleBounds,
} from './position';
import {copyReplySelection, expandRangeFilePaths} from './reply-copy';
import {sourceOf} from './sources';
import {
  trayItems,
  trayUi,
  useThreadComments,
  useTrayUi,
} from './thread-comments';

/** A selection the pill or box is for: text in the page (with its range) or one a terminal or editor offered. */
interface Picked {
  rect: () => DOMRect;
  anchorEl?: Element;
  text: string;
  source: QuoteSource;
  range?: Range;
  clear: () => void;
}

type State =
  | (Picked & {
      mode: 'pill' | 'comment';
      threadId: string | null;
      fallbackRect?: Box;
    })
  | null;

const OURS = '[data-quote-ui]';

const isOurs = (t: EventTarget | null) =>
  t instanceof Element && t.closest(OURS) !== null;

function visibleSelection(picked: Picked): {rect: Box; bounds: Box} | null {
  if (
    picked.range &&
    (!picked.range.startContainer.isConnected ||
      !picked.range.endContainer.isConnected)
  )
    return null;

  if (picked.anchorEl && !picked.anchorEl.isConnected) return null;

  let anchor = picked.anchorEl;

  if (!anchor && picked.range) {
    const c = picked.range.commonAncestorContainer;
    anchor = c instanceof Element ? c : (c.parentElement ?? undefined);
  }

  const raw = picked.rect();
  if (raw.width <= 0 || raw.height <= 0) return null;
  const bounds = visibleBounds(clippingAncestors(anchor), {
    width: window.innerWidth,
    height: window.innerHeight,
  });

  if (!bounds) return null;
  const rect = clipBox(raw, bounds);

  return rect ? {rect, bounds} : null;
}

function fromDom(): Picked | null {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0).cloneRange();
  const source = sourceOf(range);
  if (!source) return null;

  const raw = range.toString();
  const picked: Picked = {
    rect: () => range.getBoundingClientRect(),
    text: expandRangeFilePaths(range, raw),
    source,
    range,
    clear: () => getSelection()?.removeAllRanges(),
  };

  return visibleSelection(picked) ? picked : null;
}

export function QuoteCapture() {
  const review = useThreadComments();
  const [state, setState] = useState<State>(null);
  const [, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [markers, setMarkers] = useState<QuoteMarker[]>([]);
  const {hover, flash} = useTrayUi();
  const quotes = review?.quotes;
  const threadId = review?.threadId ?? null;
  // Switching threads leaves any previous selection detached from the DOM.
  const active = state && state.threadId === threadId ? state : null;

  const stateRef = useRef(active);
  const reviewRef = useRef(review);
  const lastContextPickedRef = useRef<Picked | null>(null);
  useLayoutEffect(() => {
    stateRef.current = active;
    reviewRef.current = review;
  });

  useEffect(() => {
    setDraftRange(null);
    lastContextPickedRef.current = null;
  }, [threadId]);

  // Keep the active CSS highlight synced with whichever quote is hovered in either the transcript or the tray.
  useEffect(() => {
    setActiveHighlight(hover);
  }, [hover]);

  // The highlights and left-margin pins follow the thread's quotes, and the transcript: a row re-rendering or scrolling
  // into what's loaded has its quotes found again.
  useEffect(() => {
    syncHighlights(quotes ?? []);

    if (!anyAnchored()) {
      trayUi.setHover(null);

      return;
    }

    let frame = 0;

    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;

        if (layoutDirty) {
          layoutDirty = false;
          watchLayout();
        }

        refresh();
        const next = visibleQuoteMarkers();
        setMarkers(prev =>
          prev.length === next.length &&
          prev.every(
            (m, i) =>
              m.id === next[i]?.id &&
              m.top === next[i]?.top &&
              m.left === next[i]?.left,
          )
            ? prev
            : next,
        );
      });
    };

    // Track layout shifts (e.g. expanding/collapsing disclosures or tool groups above a quoted message)
    // that change element positions without scrolling or mutating the quoted node itself.
    const resizeObserver = new ResizeObserver(schedule);
    const observed = new WeakSet<Element>();
    let layoutDirty = true;

    const watchLayout = () => {
      for (const item of document.querySelectorAll('[data-quote-item]')) {
        const container = item.parentElement;

        if (container && !observed.has(container)) {
          observed.add(container);
          resizeObserver.observe(container);
        }
      }
    };

    schedule();

    const onMutate = () => {
      layoutDirty = true;
      schedule();
    };

    const layoutObserver = new MutationObserver(onMutate);
    layoutObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'class',
        'style',
        'hidden',
        'aria-hidden',
        'data-state',
      ],
    });

    let moveFrame = 0;
    let moveX = 0;
    let moveY = 0;

    const onMove = (e: MouseEvent) => {
      if (isOurs(e.target)) {
        if (moveFrame !== 0) {
          cancelAnimationFrame(moveFrame);
          moveFrame = 0;
        }

        return;
      }

      moveX = e.clientX;
      moveY = e.clientY;
      if (moveFrame !== 0) return;
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0;
        trayUi.setHover(quoteAt(moveX, moveY));
      });
    };

    document.addEventListener('scroll', schedule, true);
    document.addEventListener('transitionend', schedule, true);
    window.addEventListener('resize', schedule);
    document.addEventListener('mousemove', onMove, {passive: true});

    return () => {
      layoutObserver.disconnect();
      resizeObserver.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(moveFrame);
      document.removeEventListener('scroll', schedule, true);
      document.removeEventListener('transitionend', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('mousemove', onMove);
      setActiveHighlight(null);
    };
  }, [quotes]);

  const close = useCallback(() => {
    setDraftRange(null);
    setState(null);
  }, []);

  const add = useCallback((picked: Picked, comment: string) => {
    const r = reviewRef.current;
    if (!r) return;
    const made = r.addQuote({...picked.source, comment});
    if (picked.range) keepRange(made.id, picked.range);
  }, []);

  const quote = useCallback(() => {
    const s = stateRef.current;
    if (!s) return;
    add(s, '');
    s.clear();
    setState(null);
    focusChatComposer();
  }, [add]);

  // Copies exactly what was selected; the selection stays, the pill says so, then steps aside.
  const copyTimer = useRef(0);
  const flashCopied = useCallback(() => {
    setCopied(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
      setState(s => (s?.mode === 'pill' ? null : s));
    }, 900);
  }, []);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const copy = useCallback(() => {
    const s = stateRef.current;
    if (!s) return;
    // The pill keeps the selection, so use the same copy event as ⌘C for replies.
    if (s.source.kind === 'reply' && s.range && document.execCommand('copy'))
      return;
    void navigator.clipboard.writeText(s.text).catch(() => {});
    flashCopied();
  }, [flashCopied]);

  const comment = useCallback(() => {
    const s = stateRef.current;
    if (!s) return;
    if (s.range) setDraftRange(s.range);
    const fallbackRect = visibleSelection(s)?.rect ?? s.fallbackRect;
    const next: State = {...s, mode: 'comment', fallbackRect};
    stateRef.current = next;
    setState(next);
    s.clear();
  }, []);

  useEffect(() => {
    return registerSelectionQuoteActions(() => {
      const r = reviewRef.current;
      if (!r) return null;
      const domPicked = fromDom();
      const fallback = lastContextPickedRef.current;
      const picked =
        domPicked ?? (fallback && visibleSelection(fallback) ? fallback : null);

      if (!picked) return null;

      return {
        quote: () => {
          add(picked, '');
          picked.clear();
          lastContextPickedRef.current = null;
          setState(null);
          focusChatComposer();
        },
        comment: () => {
          if (picked.range) setDraftRange(picked.range);
          const fallbackRect = visibleSelection(picked)?.rect;
          const next: State = {
            ...picked,
            mode: 'comment',
            threadId: r.threadId,
            fallbackRect,
          };

          lastContextPickedRef.current = null;
          stateRef.current = next;
          setState(next);
          picked.clear();
        },
      };
    });
  }, [add]);

  useEffect(() => {
    const show = (picked: Picked | null) => {
      if (stateRef.current?.mode === 'comment') return;
      setCopied(false);
      const r = reviewRef.current;
      setState(
        picked && r ? {...picked, mode: 'pill', threadId: r.threadId} : null,
      );
    };

    const offOffers = onOfferedSelection((offer: OfferedSelection) =>
      show(offer),
    );

    // Any context click (right-click, or Ctrl+click on macOS) dismisses the pill and yields to the context menu
    // (either a custom menu or the native default one). Cleared on each press.
    let sawContext = false;

    const onContext = () => {
      sawContext = true;

      if (stateRef.current?.mode === 'pill') {
        lastContextPickedRef.current = stateRef.current;
        setState(null);
      }
    };

    const onUp = (e: MouseEvent) => {
      if (isOurs(e.target)) return;
      // Only a primary-button gesture opens the selection pill; right-click and Ctrl+click belong to context menus.
      if (e.button !== 0 || sawContext) return;
      // A terminal or editor offers its own selection.
      if (
        e.target instanceof Element &&
        e.target.closest(`[${OFFERS_SELECTION}]`)
      )
        return;
      // After the click has settled the selection.
      setTimeout(() => {
        if (sawContext) return;
        show(fromDom());
      });
    };

    const onDown = (e: MouseEvent) => {
      sawContext = false;
      if (e.button === 0) lastContextPickedRef.current = null;
      if (isOurs(e.target)) return;
      if (stateRef.current?.mode === 'pill') setState(null);
    };

    const onSelectionChange = () => {
      const s = stateRef.current;
      if (s?.mode !== 'pill' || !s.range) return;
      const sel = getSelection();
      if (!sel || sel.isCollapsed)
        setState(cur => (cur?.mode === 'pill' ? null : cur));
    };

    // A click on a highlight points out its quote in the tray.
    const onClick = (e: MouseEvent) => {
      if (isOurs(e.target) || !reviewRef.current) return;
      if (getSelection()?.isCollapsed === false) return;
      const id = quoteAt(e.clientX, e.clientY);
      if (id) trayUi.point(id);
    };

    const onKey = (e: KeyboardEvent) => {
      if (stateRef.current?.mode !== 'pill') return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      // A view-only terminal keeps focus in its hidden textarea; an editor's own typing is left alone.
      const typing =
        t &&
        (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName)) &&
        !t.closest('[data-quote-terminal]');

      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

      if (isShortcut('quote-selection', e)) {
        e.preventDefault();
        quote();
      } else if (isShortcut('comment-selection', e)) {
        e.preventDefault();
        comment();
      } else if (e.key === 'Escape') setState(null);
    };

    const onCopy = (event: ClipboardEvent) => {
      copyReplySelection(event);
      if (stateRef.current?.mode === 'pill') flashCopied();
    };

    // Keep the pill and box on their selection while the page scrolls.
    let frame = 0;

    const onScroll = () => {
      if (!stateRef.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setTick(n => n + 1));
    };

    document.addEventListener('contextmenu', onContext);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    document.addEventListener('copy', onCopy);

    return () => {
      offOffers();
      cancelAnimationFrame(frame);
      document.removeEventListener('contextmenu', onContext);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      document.removeEventListener('copy', onCopy);
    };
  }, [quote, comment, flashCopied]);

  // Nowhere to put a quote without a thread (a new thread's page).
  if (!review) return null;

  const items = trayItems(review);
  const indexById = new Map(items.map((item, i) => [item.id, i + 1]));
  const quoteById = new Map(review.quotes.map(q => [q.id, q]));

  const activeMarkers = quotes?.length ? markers : [];
  const clusters = groupMarkers(activeMarkers, indexById, quoteById);
  const marginPins =
    clusters.length > 0 &&
    clusters.map(cluster =>
      cluster.items.length === 1 ? (
        <SingleMarginPin
          key={cluster.items[0]!.id}
          item={cluster.items[0]!}
          top={cluster.top}
          left={cluster.left}
          linked={
            hover === cluster.items[0]!.id || flash === cluster.items[0]!.id
          }
        />
      ) : (
        <MarginPinCluster
          key={cluster.items.map(i => i.id).join('-')}
          items={cluster.items}
          top={cluster.top}
          left={cluster.left}
          hover={hover}
          flash={flash}
        />
      ),
    );

  let overlay: React.ReactNode = null;

  if (active) {
    const live = visibleSelection(active);
    const rect =
      active.mode === 'pill' && !live
        ? null
        : (live?.rect ?? active.fallbackRect);

    if (rect) {
      overlay =
        active.mode === 'pill' ? (
          <Pill
            rect={rect}
            bounds={live?.bounds}
            copied={copied}
            onQuote={quote}
            onComment={comment}
            onCopy={copy}
          />
        ) : (
          <CommentBox
            rect={rect}
            bounds={live?.bounds}
            source={active.source}
            onCancel={close}
            onSave={text => {
              add(active, text);
              close();
              focusChatComposer();
            }}
          />
        );
    }
  }

  if (!marginPins && !overlay) return null;

  return createPortal(
    <>
      {marginPins}
      {overlay}
    </>,
    document.body,
  );
}

interface PinItem {
  id: string;
  n: number;
  title: string;
}

interface PinCluster {
  top: number;
  left: number;
  items: PinItem[];
}

function groupMarkers(
  markers: QuoteMarker[],
  indexById: Map<string, number>,
  quoteById: Map<string, {comment: string; quote: string}>,
): PinCluster[] {
  const resolved = markers
    .map(m => {
      const n = indexById.get(m.id);
      const q = quoteById.get(m.id);
      if (!n || !q) return null;

      return {
        id: m.id,
        n,
        title: q.comment || q.quote,
        top: m.top,
        left: m.left,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.top - b.top || a.n - b.n);

  const clusters: PinCluster[] = [];

  for (const m of resolved) {
    const existing = clusters.find(
      c => Math.abs(c.top - m.top) <= 16 && Math.abs(c.left - m.left) <= 6,
    );

    if (existing) {
      existing.items.push({id: m.id, n: m.n, title: m.title});
    } else {
      clusters.push({
        top: m.top,
        left: m.left,
        items: [{id: m.id, n: m.n, title: m.title}],
      });
    }
  }

  for (const c of clusters) c.items.sort((a, b) => a.n - b.n);

  return clusters;
}

function SingleMarginPin({
  item,
  top,
  left,
  linked,
}: {
  item: PinItem;
  top: number;
  left: number;
  linked: boolean;
}) {
  return (
    <button
      type="button"
      data-quote-ui
      aria-label={`Comment #${item.n}`}
      title={item.title}
      style={{top, left}}
      className="fixed z-20 -translate-y-1/2 cursor-pointer"
      onMouseEnter={() => trayUi.setHover(item.id)}
      onMouseLeave={() => trayUi.setHover(null)}
      onClick={() => trayUi.point(item.id)}
    >
      <CommentPin n={item.n} active={linked} size="xs" />
    </button>
  );
}

function MarginPinCluster({
  items,
  top,
  left,
  hover,
  flash,
}: {
  items: PinItem[];
  top: number;
  left: number;
  hover: string | null;
  flash: string | null;
}) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const open = hovered || pinned;
  const linkedItem = items.find(i => i.id === hover || i.id === flash);
  const front = linkedItem ?? items[0]!;

  useEffect(() => {
    if (!pinned) return;

    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setPinned(false);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinned(false);
    };

    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);

    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pinned]);

  return (
    <div
      ref={rootRef}
      data-quote-ui
      data-quote-cluster
      style={{top, left}}
      className={cn('fixed -translate-y-1/2', open ? 'z-30' : 'z-20')}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => {
        setHovered(false);
        trayUi.setHover(null);
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${items.length} comments on this line`}
        title={`${items.length} comments (#${items.map(i => i.n).join(', #')})`}
        className="block cursor-pointer"
        onClick={() => setPinned(p => !p)}
      >
        <CommentPinStack
          n={front.n}
          count={items.length}
          active={Boolean(linkedItem)}
        />
      </button>
      {open && (
        <div className="absolute top-full left-0 pt-1.5">
          <div className="w-[248px] max-w-[calc(100vw-24px)] animate-in overflow-hidden rounded-[10px] border border-hairline bg-surface p-1 shadow-(--shadow-md) duration-100 fade-in-0 zoom-in-95">
            {items.map(item => {
              const linked = hover === item.id || flash === item.id;

              return (
                <button
                  key={item.id}
                  type="button"
                  aria-label={`Comment #${item.n}`}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-1.5 py-1 text-left transition-colors duration-100',
                    linked ? 'bg-floor-hover' : 'hover:bg-floor-hover/70',
                  )}
                  onMouseEnter={() => trayUi.setHover(item.id)}
                  onMouseLeave={() => trayUi.setHover(null)}
                  onClick={() => {
                    trayUi.point(item.id);
                    setPinned(false);
                    setHovered(false);
                  }}
                >
                  <CommentPin n={item.n} active={linked} size="xs" />
                  <span className="min-w-0 flex-1 truncate type-caption text-ink">
                    {item.title}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

const KEY = 'ml-1 font-sans text-[11px] font-normal text-muted-soft';

function Pill({
  rect,
  bounds,
  copied,
  onQuote,
  onComment,
  onCopy,
}: {
  rect: Box;
  bounds?: Box | null;
  copied: boolean;
  onQuote: () => void;
  onComment: () => void;
  onCopy: () => void;
}) {
  const pos = placePill(
    rect,
    {
      width: window.innerWidth,
      height: window.innerHeight,
    },
    PILL_SIZE,
    bounds,
  );

  return (
    <div
      data-quote-ui
      // Keeps the selection: a primary press on the pill would otherwise clear it before the click.
      onMouseDown={e => {
        if (e.button === 0) e.preventDefault();
      }}
      style={{
        top: pos.top,
        left: pos.left,
        width: PILL_SIZE.width,
      }}
      className="fixed z-50 flex animate-in items-center gap-0.5 rounded-full border border-hairline bg-surface p-0.5 shadow-(--shadow-md) duration-100 fade-in-0 zoom-in-95"
    >
      <Button
        variant="ghost"
        size="sm"
        className="flex-1 rounded-full text-ink"
        onClick={onQuote}
      >
        <TextQuoteIcon className="text-muted-ink" />
        Quote
        <kbd className={KEY}>Q</kbd>
      </Button>
      <span className="h-4 w-px bg-hairline" aria-hidden />
      <Button
        variant="ghost"
        size="sm"
        className="flex-1 rounded-full text-ink"
        onClick={onComment}
      >
        <MessageSquarePlusIcon className="text-muted-ink" />
        Comment
        <kbd className={KEY}>C</kbd>
      </Button>
      <span className="h-4 w-px bg-hairline" aria-hidden />
      <Button
        variant="ghost"
        size="sm"
        className="flex-1 rounded-full text-ink"
        onClick={onCopy}
      >
        {copied ? (
          <CheckIcon className="text-muted-ink" />
        ) : (
          <CopyIcon className="text-muted-ink" />
        )}
        {copied ? 'Copied' : 'Copy'}
        {!copied && <kbd className={KEY}>{keyHint('C')}</kbd>}
      </Button>
    </div>
  );
}

function CommentBox({
  rect,
  bounds,
  source,
  onSave,
  onCancel,
}: {
  rect: Box;
  bounds?: Box | null;
  source: QuoteSource;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const pos = placeCommentBox(
    rect,
    {
      width: window.innerWidth,
      height: window.innerHeight,
    },
    COMMENT_BOX_SIZE,
    bounds,
  );

  return (
    <div
      data-quote-ui
      style={{
        left: pos.left,
        width: COMMENT_BOX_SIZE.width,
        ...(pos.top !== undefined ? {top: pos.top} : {bottom: pos.bottom}),
      }}
      className={cn(
        'fixed z-50 animate-in duration-100 fade-in-0',
        COMMENT_BOX,
      )}
    >
      <CommentEditor
        quote={source.quote}
        code={source.code}
        onSave={onSave}
        onCancel={onCancel}
      />
    </div>
  );
}
