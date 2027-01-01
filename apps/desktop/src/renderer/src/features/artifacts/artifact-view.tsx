import {
  isPreviewMessageSource,
  pageFrameUrl,
  type PreviewMessage,
  type PreviewPage,
  previewThumbUrl,
  previewUrl,
} from '@n8n-werk/protocol/host-api/preview';
import {cn} from 'cn';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  FrameIcon,
  LayersIcon,
  Maximize2Icon,
  MinusIcon,
  MonitorIcon,
  PlusIcon,
  RotateCwSquareIcon,
  SmartphoneIcon,
  SparklesIcon,
  SplitIcon,
  SquareIcon,
  TabletIcon,
  XIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {MobileSheet} from '@/features/mobile/mobile-sheet';
import {
  SidebarBackFooter,
  SidebarFrame,
  SidebarNav,
  SidebarScroll,
  SidebarSection,
  SidebarTop,
} from '@/features/sidebar';
import {focusPaneElement} from '@/lib/focus';
import {useLatest} from '@/lib/hooks';
import {local, previewSrc} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {
  dismissNotice,
  type NoticeOptions,
  notify,
  showNotice,
} from '@/lib/notify';
import {
  type PreviewErrorFrame as FrameOf,
  previewErrorKey as fixKey,
  previewErrorMessage as fixText,
} from '@/lib/preview-error-message';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {useIsMobile} from '@/lib/use-is-mobile';

import {CodeGuideView} from './code-guide-view';
import {CommentLayer} from './comment-layer';
import {ThreadView} from './comment-thread';
import {CommentsBar, CommentsMenu} from './comments-summary';
import {useArtifacts} from './context';
import {
  type Artifact,
  type ArtifactAt,
  type ArtifactVersion,
  choiceText,
  latest,
  versionAt,
} from './model';
import {useColorMode, usePageMessages} from './page-frame';
import {ArtifactIcon, IconButton, KindTag, Thumb} from './parts';
import {usePageComments} from './use-page-comments';
import {
  clampViewport,
  isRotatableViewport,
  isViewportSizing,
  MAX_ZOOM,
  MIN_VIEWPORT_HEIGHT,
  MIN_VIEWPORT_WIDTH,
  MIN_ZOOM,
  nextZoom,
  type PresetId,
  resolveViewport,
  rotateViewport,
  setViewportOrientation,
  VIEWPORT_PRESET_SPECS,
  viewportLabel,
  viewportOrientation,
  type ViewportSizing,
} from './viewport';

let errorNotices = 0;

/**
 * A page's error as a notice, top right, with one action: Fix it sends the error to the assistant, or queues it while a
 * turn runs. Then it says so, until the next version replaces this frame, which takes the notice away. Renders nothing
 * itself.
 */
function ErrorNotice({
  error,
  of,
  onDismiss,
}: {
  error: string;
  of?: FrameOf;
  onDismiss: () => void;
}) {
  const {fix} = useArtifacts();
  const [details, setDetails] = useState(false);
  const [sent, setSent] = useState(false);
  const key = of ? fixKey(of) : null;
  const queued = !!(fix && key && fix.queued(key));
  // Sent while idle: the assistant is on it. Sent while busy and since taken out of the queue: offer it again.
  const fixing = sent && !queued && fix?.busy;

  const dismiss = useRef(onDismiss);
  useLayoutEffect(() => {
    dismiss.current = onDismiss;
  });

  // One notice per mount; taken away (not dismissed by the user) when the frame goes.
  const notice = useRef<{id: string; gone: boolean} | null>(null);

  useEffect(() => {
    const own = {id: `artifact-error-${++errorNotices}`, gone: false};
    notice.current = own;

    return () => {
      own.gone = true;
      dismissNotice(own.id);
    };
  }, []);

  let content: Omit<NoticeOptions, 'id' | 'onDismiss'>;

  if (queued && key && fix) {
    content = {
      tone: 'done',
      title: 'Fix queued',
      lines: ['Sends after the current response'],
      actions: [
        {
          label: 'Undo',
          onClick: () => {
            fix.unqueue(key);
            setSent(false);
          },
        },
      ],
    };
  } else if (fixing) {
    content = {
      tone: 'busy',
      title: 'Assistant is fixing this',
      lines: [
        of
          ? `A new version of ${of.title} will appear in its tab`
          : 'A new version will appear in its tab',
      ],
    };
  } else {
    content = {
      tone: 'error',
      title: of ? `${of.title} hit an error` : 'This page hit an error',
      code: error,
      codeOpen: details,
      actions: [
        {
          label: (
            <>
              Details
              <ChevronDownIcon
                className={cn('transition-transform', details && 'rotate-180')}
              />
            </>
          ),
          expanded: details,
          onClick: () => setDetails(d => !d),
        },
        ...(fix && key && of
          ? [
              {
                primary: true,
                label: (
                  <>
                    {!fix.busy && <SparklesIcon />}
                    {fix.busy ? 'Queue fix' : 'Fix it'}
                  </>
                ),
                onClick: () => {
                  fix.send(fixText(of, error), key);
                  setSent(true);
                },
              },
            ]
          : []),
      ],
    };
  }

  // Shown, then updated in place as the fix goes along.
  useEffect(() => {
    const own = notice.current;
    if (!own || own.gone) return;
    showNotice({
      ...content,
      id: own.id,
      sticky: true,
      onDismiss: () => {
        if (!own.gone) dismiss.current();
      },
    });
  });

  return null;
}

const VIEWPORT_STORAGE_KEY = 'rokura.artifactViewport';
const MAX_STORED_THREADS = 100;

function readViewportMap(): Map<string, ViewportSizing> {
  try {
    const raw = localStorage.getItem(VIEWPORT_STORAGE_KEY);
    if (raw === null) return new Map();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return new Map();

    return new Map(
      Object.entries(parsed).flatMap(([k, v]) =>
        isViewportSizing(v) ? [[k, v] as const] : [],
      ),
    );
  } catch {
    return new Map();
  }
}

function readThreadViewport(threadId: string | null): ViewportSizing {
  if (!threadId) return {kind: 'auto'};

  return readViewportMap().get(threadId) ?? {kind: 'auto'};
}

function writeThreadViewport(threadId: string | null, next: ViewportSizing) {
  if (!threadId) return;

  try {
    const map = readViewportMap();
    map.delete(threadId);
    if (next.kind !== 'auto') map.set(threadId, next);
    const kept = [...map].slice(-MAX_STORED_THREADS);

    if (kept.length === 0) localStorage.removeItem(VIEWPORT_STORAGE_KEY);
    else {
      localStorage.setItem(
        VIEWPORT_STORAGE_KEY,
        JSON.stringify(Object.fromEntries(kept)),
      );
    }
  } catch {
    // Ignore storage errors (e.g. private mode or quota).
  }
}

const PRESET_ICONS: Record<PresetId, ReactNode> = {
  desktop: <MonitorIcon size={13} />,
  tablet: <TabletIcon size={13} />,
  mobile: <SmartphoneIcon size={13} />,
};

const RESIZE_EDGES: {
  dx: -1 | 0 | 1;
  dy: -1 | 0 | 1;
  label: string;
  className: string;
  grip?: 'vertical' | 'horizontal';
}[] = [
  {
    dx: -1,
    dy: 0,
    label: 'Resize preview width',
    className:
      'group/edge inset-y-3 -left-2 z-10 w-3 cursor-ew-resize items-center justify-center',
    grip: 'vertical',
  },
  {
    dx: 1,
    dy: 0,
    label: 'Resize preview width',
    className:
      'group/edge inset-y-3 -right-2 z-10 w-3 cursor-ew-resize items-center justify-center',
    grip: 'vertical',
  },
  {
    dx: 0,
    dy: -1,
    label: 'Resize preview height',
    className:
      'group/edge inset-x-3 -top-2 z-10 h-3 cursor-ns-resize items-center justify-center',
    grip: 'horizontal',
  },
  {
    dx: 0,
    dy: 1,
    label: 'Resize preview height',
    className:
      'group/edge inset-x-3 -bottom-2 z-10 h-3 cursor-ns-resize items-center justify-center',
    grip: 'horizontal',
  },
  {
    dx: -1,
    dy: -1,
    label: 'Resize preview corner',
    className: '-top-2 -left-2 z-20 size-4 cursor-nwse-resize',
  },
  {
    dx: 1,
    dy: -1,
    label: 'Resize preview corner',
    className: '-top-2 -right-2 z-20 size-4 cursor-nesw-resize',
  },
  {
    dx: -1,
    dy: 1,
    label: 'Resize preview corner',
    className: '-bottom-2 -left-2 z-20 size-4 cursor-nesw-resize',
  },
  {
    dx: 1,
    dy: 1,
    label: 'Resize preview corner',
    className: '-right-2 -bottom-2 z-20 size-4 cursor-nwse-resize',
  },
];

function ResizeHandles({
  onStart,
  onReset,
}: {
  onStart: (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => (e: React.PointerEvent) => void;
  onReset: () => void;
}) {
  return (
    <>
      {RESIZE_EDGES.map(edge => (
        <div
          key={`${edge.dx},${edge.dy}`}
          aria-label={edge.label}
          onPointerDown={onStart(edge.dx, edge.dy)}
          onDoubleClick={onReset}
          className={cn('absolute flex touch-none', edge.className)}
        >
          {edge.grip && (
            <div
              className={cn(
                'rounded-full bg-ink/15 transition-all group-hover/edge:bg-ink/45',
                edge.grip === 'vertical'
                  ? 'h-9 w-[3px] group-hover/edge:h-14'
                  : 'h-[3px] w-9 group-hover/edge:w-14',
              )}
            />
          )}
        </div>
      ))}
    </>
  );
}

/**
 * A live page laid out at its viewport size (default desktop/page width, fill, or user-dragged) and scaled to fit or
 * to the user's zoom, with drag handles on its edges and corners to resize the viewport.
 */
function FitFrame({
  src,
  page,
  kit,
  of,
  interactive = true,
  zoom = null,
  viewport = {kind: 'auto'},
  onViewport,
  onZoom,
  onFitScale,
  layer,
}: {
  src: string;
  page: PreviewPage;
  /** On the design kit: no background of its own, and it follows the app's light or dark mode. */
  kit?: boolean;
  /** Which artifact this is, for Fix it; absent shows the error without it. */
  of?: FrameOf;
  interactive?: boolean;
  /** Explicit scale multiplier, or null to fit inside the available box (never scaling above 100%). */
  zoom?: number | null;
  viewport?: ViewportSizing;
  onViewport?: (next: ViewportSizing) => void;
  onZoom?: (next: number | null) => void;
  onFitScale?: (scale: number) => void;
  /** Drawn over the page at its scale, e.g. comment pins: given the scale and the page's viewport. */
  layer?: (scale: number, width: number, height: number) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const mode = useColorMode();
  usePageMessages(frame);
  const [size, setSize] = useState({w: 0, h: 0});
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize({w: el.clientWidth, h: el.clientHeight});
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return;
      const msg = e.data as PreviewMessage;
      if (isPreviewMessageSource(msg?.source) && msg.type === 'error')
        setError(msg.message);
    };

    window.addEventListener('message', onMessage);

    return () => window.removeEventListener('message', onMessage);
  }, []);

  const {width, height} = resolveViewport(viewport, page, size);
  const fitScale =
    size.w > 0 && size.h > 0 ? Math.min(1, size.w / width, size.h / height) : 0;

  const scale = fitScale > 0 ? (zoom ?? fitScale) : 0;

  useEffect(() => {
    if (fitScale > 0) onFitScale?.(fitScale);
  }, [fitScale, onFitScale]);

  const scaledW = width * scale;
  const scaledH = height * scale;
  const overflows = scaledW > size.w + 0.5 || scaledH > size.h + 0.5;

  const startResize =
    (dxSign: -1 | 0 | 1, dySign: -1 | 0 | 1) => (e: React.PointerEvent) => {
      if (!onViewport || scale <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget as HTMLElement;
      target.setPointerCapture(e.pointerId);
      // Lock the scale for the drag so pulling an edge wider than the tab grows the card instead of auto-shrinking it.
      const dragScale = scale;
      if (zoom === null) onZoom?.(dragScale);
      const startX = e.clientX;
      const startY = e.clientY;
      const startW = width;
      const startH = height;
      // When the card is centered, dragging one edge changes both sides equally so the pointer stays on the edge.
      const factor = overflows ? 1 : 2;
      // Keep drag-resizing inside the visible tab so pulling an edge can't push the preview off-screen.
      const maxW = Math.max(MIN_VIEWPORT_WIDTH, Math.floor(size.w / dragScale));
      const maxH = Math.max(
        MIN_VIEWPORT_HEIGHT,
        Math.floor(size.h / dragScale),
      );

      setDragging(true);

      const onMove = (ev: PointerEvent) => {
        const nextW = dxSign
          ? startW + ((ev.clientX - startX) * dxSign * factor) / dragScale
          : startW;

        const nextH = dySign
          ? startH + ((ev.clientY - startY) * dySign * factor) / dragScale
          : startH;

        onViewport({
          kind: 'custom',
          ...clampViewport(nextW, nextH, maxW, maxH),
        });
      };

      const onEnd = () => {
        setDragging(false);
        target.removeEventListener('pointermove', onMove);
        target.removeEventListener('pointerup', onEnd);
        target.removeEventListener('pointercancel', onEnd);
      };

      target.addEventListener('pointermove', onMove);
      target.addEventListener('pointerup', onEnd);
      target.addEventListener('pointercancel', onEnd);
    };

  const canResize = interactive && Boolean(onViewport);

  return (
    <div
      ref={box}
      className={cn(
        'relative size-full',
        overflows ? 'overflow-auto' : 'overflow-visible',
      )}
    >
      {scale > 0 && (
        <div
          className="relative flex min-h-full min-w-full items-center justify-center"
          style={{
            width: Math.max(size.w, scaledW),
            height: Math.max(size.h, scaledH),
          }}
        >
          <div
            className="relative shrink-0"
            style={{width: scaledW, height: scaledH}}
          >
            <div className="size-full overflow-hidden rounded-[10px] bg-surface shadow-(--shadow-md) ring-1 ring-hairline-soft">
              <iframe
                // Remount on a mode switch: a src that differs only in its #mode hash doesn't reload the page, and its
                // diagrams bake their colours in when drawn.
                key={kit ? mode : undefined}
                ref={frame}
                title={page.label}
                src={kit ? pageFrameUrl(src, {mode}) : src}
                // No allow-same-origin: the page gets an opaque origin, so it can't touch the app or other artifacts.
                sandbox="allow-scripts allow-forms"
                className="block border-0"
                style={{
                  width,
                  height,
                  transform: `scale(${scale})`,
                  transformOrigin: '0 0',
                  pointerEvents: interactive && !dragging ? 'auto' : 'none',
                  colorScheme: mode,
                }}
              />
            </div>

            {layer?.(scale, width, height)}

            {canResize && (
              <ResizeHandles
                onStart={startResize}
                onReset={() => {
                  onViewport?.({kind: 'auto'});
                  onZoom?.(null);
                }}
              />
            )}

            {dragging && (
              <div className="pointer-events-none absolute top-3 left-1/2 z-30 -translate-x-1/2 rounded-full border border-hairline bg-surface/95 px-2.5 py-0.5 type-caption font-medium text-ink tabular-nums shadow-(--shadow-md)">
                {Math.round(width)} × {Math.round(height)}
              </div>
            )}
          </div>
        </div>
      )}
      {error && !dismissed && (
        <ErrorNotice
          error={error}
          of={of}
          onDismiss={() => setDismissed(true)}
        />
      )}
    </div>
  );
}

type Mode = 'single' | 'compare';

const MODES: {value: Mode; label: string; icon: ReactNode}[] = [
  {value: 'single', label: 'Single', icon: <SquareIcon size={12} />},
  {value: 'compare', label: 'Compare', icon: <SplitIcon size={12} />},
];

/** Two pages over each other, the base one revealed up to a handle the user drags. */
function SliderCompare({
  shown,
  base,
  zoom,
  viewport,
  onFitScale,
}: {
  shown: {src: string; page: PreviewPage; kit?: boolean};
  base: {src: string; page: PreviewPage; kit?: boolean};
  zoom?: number | null;
  viewport?: ViewportSizing;
  onFitScale?: (scale: number) => void;
}) {
  const [pos, setPos] = useState(50);
  const area = useRef<HTMLDivElement>(null);

  const drag = (e: React.PointerEvent) => {
    const r = area.current?.getBoundingClientRect();
    if (r)
      setPos(
        Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)),
      );
  };

  const tag =
    'pointer-events-none absolute top-2 rounded-full bg-surface/90 px-2 type-caption leading-5 text-ink shadow-(--shadow-sm)';

  return (
    <div ref={area} className="relative size-full select-none">
      <div className="absolute inset-0">
        <FitFrame
          {...shown}
          interactive={false}
          zoom={zoom}
          viewport={viewport}
          onFitScale={onFitScale}
        />
      </div>
      <div
        className="absolute inset-0"
        style={{clipPath: `inset(0 ${100 - pos}% 0 0)`}}
      >
        <FitFrame
          {...base}
          interactive={false}
          zoom={zoom}
          viewport={viewport}
        />
      </div>
      <div className={cn(tag, 'left-2')}>{base.page.label}</div>
      <div className={cn(tag, 'right-2')}>{shown.page.label}</div>
      <div
        role="slider"
        aria-label="Compare"
        aria-valuenow={Math.round(pos)}
        tabIndex={0}
        className="absolute inset-y-0 w-6 -translate-x-1/2 cursor-ew-resize touch-none outline-none"
        style={{left: `${pos}%`}}
        onPointerDown={e => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag(e);
        }}
        onPointerMove={e => e.buttons && drag(e)}
        onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.stopPropagation();
          setPos(p =>
            Math.max(0, Math.min(100, p + (e.key === 'ArrowLeft' ? -5 : 5))),
          );
        }}
      >
        <div className="mx-auto h-full w-0.5 bg-ink/70" />
        <div className="absolute top-1/2 left-1/2 flex size-7 -translate-1/2 items-center justify-center rounded-full bg-surface text-ink shadow-(--shadow-md) ring-1 ring-hairline">
          <SplitIcon size={13} />
        </div>
      </div>
    </div>
  );
}

/**
 * The tab's side panel, laid out like the app's settings navigation: how to view the pages, then every version's
 * pages as thumbnails, newest first, and the Choose button for the one shown.
 */
function VersionsPanel({
  threadId,
  artifact,
  v,
  index,
  mode,
  onMode,
  baseIndex,
  onBaseIndex,
  onPick,
  onDraft,
  onBack,
  showBack = true,
}: {
  threadId: string;
  artifact: Artifact;
  v: ArtifactVersion;
  index: number;
  mode: Mode;
  onMode: (mode: Mode) => void;
  baseIndex: number;
  onBaseIndex: (index: number) => void;
  onPick: (n: number, page: number) => void;
  onDraft?: (text: string) => void;
  onBack: () => void;
  showBack?: boolean;
}) {
  const page = v.pages[index]!;
  const several = v.pages.length > 1;
  const comparing = several && mode === 'compare';
  const versions = artifact.versions;

  return (
    <>
      <SidebarScroll>
        {several && (
          <>
            <SidebarSection>View</SidebarSection>
            <div className="flex flex-col gap-2 px-1">
              <div className="grid grid-cols-2 rounded-(--radius-sm) bg-surface-card p-0.5">
                {MODES.map(m => (
                  <button
                    key={m.value}
                    type="button"
                    aria-pressed={m.value === mode}
                    onClick={() => onMode(m.value)}
                    className={cn(
                      'flex cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--radius-sm)-2px)] type-small leading-7 transition-colors [&_svg]:text-current',
                      m.value === mode
                        ? 'bg-surface font-medium text-ink shadow-(--shadow-sm)'
                        : 'text-muted-ink hover:text-ink',
                    )}
                  >
                    {m.icon}
                    {m.label}
                  </button>
                ))}
              </div>
              {comparing && (
                <div className="flex flex-col gap-1">
                  <span className="px-1 type-caption text-muted-ink">
                    Against
                  </span>
                  <Select
                    value={String(baseIndex)}
                    onValueChange={x => x != null && onBaseIndex(Number(x))}
                    items={v.pages.map((p, i) => ({
                      value: String(i),
                      label: p.label,
                    }))}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full bg-surface type-small"
                      aria-label="Compare against"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {v.pages.map((p, i) => (
                        <SelectItem key={p.file} value={String(i)}>
                          {p.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          </>
        )}

        {versions.toReversed().map(x => (
          <section key={x.callId}>
            <SidebarSection className="flex items-center gap-1.5">
              {versions.length > 1 ? (
                <>
                  <span className="shrink-0 text-ink">v{x.n}</span>
                  {x.title !== v.title && (
                    <span className="min-w-0 truncate">{x.title}</span>
                  )}
                </>
              ) : (
                'Versions'
              )}
            </SidebarSection>
            <div className="flex flex-col gap-2 px-1">
              {x.kind === 'code-guide' && (
                <SidebarNav onClick={() => onPick(x.n, 0)}>
                  <ArtifactIcon kind="code-guide" />
                  {x.title}
                </SidebarNav>
              )}
              {x.pages.map((p, i) => {
                const active = x.n === v.n && i === index;
                const base =
                  comparing && x.n === v.n && i === baseIndex && !active;

                return (
                  <button
                    key={p.file}
                    type="button"
                    aria-current={active}
                    onClick={() => onPick(x.n, i)}
                    className={cn(
                      'group/thumb flex cursor-pointer flex-col gap-1.5 rounded-(--radius-sm) p-1.5 text-left transition-colors',
                      active
                        ? 'bg-surface shadow-(--shadow-sm) ring-1 ring-hairline'
                        : 'hover:bg-floor-hover',
                    )}
                  >
                    <Thumb
                      src={previewSrc(previewThumbUrl(threadId, x.callId, p))}
                      pageSrc={previewSrc(
                        previewUrl(threadId, x.callId, p.file),
                      )}
                      label={p.label}
                      width={p.width}
                      className={cn(
                        'max-h-40',
                        !active && 'opacity-80 group-hover/thumb:opacity-100',
                      )}
                    />
                    <span className="flex items-center gap-1.5 px-0.5">
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate type-small',
                          active ? 'font-medium text-ink' : 'text-body-strong',
                        )}
                      >
                        {p.label}
                      </span>
                      {base && (
                        <span className="shrink-0 rounded-full bg-surface-card px-1.5 type-caption leading-5 text-muted-ink">
                          Against
                        </span>
                      )}
                      {x.n === v.n && several && i < 9 && (
                        <kbd className="shrink-0 font-sans type-caption text-muted-soft">
                          {i + 1}
                        </kbd>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </SidebarScroll>
      {several && onDraft && (
        <div className="shrink-0 border-t border-hairline-soft p-3">
          {/* A quiet surface button: the highlighted thumbnail already says which version this is. */}
          <button
            type="button"
            title={`Choose ${page.label}`}
            onClick={() => {
              onDraft(choiceText(page, v, versions.length));
              onBack();
            }}
            className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-(--radius-sm) border border-hairline-soft bg-surface type-small font-medium text-ink shadow-(--shadow-sm) transition-colors hover:bg-[linear-gradient(var(--color-floor-hover),var(--color-floor-hover))]"
          >
            <CheckIcon size={13} className="shrink-0 text-muted-ink" />
            <span className="truncate">Choose this version</span>
          </button>
        </div>
      )}
      {showBack && <SidebarBackFooter label="Back to chat" onClick={onBack} />}
    </>
  );
}

/**
 * An artifact's tab: one page of one version, full size. Pages of the version flip with the arrow keys or 1–9 and
 * compare with a slider; a side panel, over the app's sidebar when it's open, reaches every version. A tab that
 * follows the newest version moves to each new one as the assistant shows it.
 */
interface ArtifactViewProps {
  artifact: Artifact;
  at: ArtifactAt;
  /** The tab is in front; only then does its panel take the sidebar. */
  active: boolean;
  /** It has the keyboard too: with the thread area split, a tab in front of another pane doesn't. */
  focused: boolean;
  /** Where the versions panel goes, over the app's sidebar; null puts it at the view's left edge. */
  sidebarHost: HTMLElement | null;
  onMove: (at: ArtifactAt) => void;
  /** Brings the conversation to the front, leaving the tab open. */
  onBack: () => void;
  onClose: () => void;
}

export function ArtifactView(props: ArtifactViewProps) {
  const version = versionAt(props.artifact, props.at.n);

  return version.kind === 'code-guide' ? (
    <CodeGuideView {...props} version={version} />
  ) : (
    <PageArtifactView {...props} />
  );
}

function ViewportMenu({
  viewport,
  page,
  zoom,
  effectiveZoom,
  onViewport,
  onZoom,
  onZoomStep,
}: {
  viewport: ViewportSizing;
  page: PreviewPage;
  zoom: number | null;
  effectiveZoom: number;
  onViewport: (next: ViewportSizing) => void;
  onZoom: (next: number | null) => void;
  onZoomStep: (dir: 1 | -1) => void;
}) {
  const [open, setOpen] = useState(false);
  const zoomPercent = Math.round(effectiveZoom * 100);
  const canZoomOut = effectiveZoom > MIN_ZOOM + 0.005;
  const canZoomIn = effectiveZoom < MAX_ZOOM - 0.005;
  const isAuto = viewport.kind === 'auto';
  const isFill = viewport.kind === 'fill';
  const canRotate = isRotatableViewport(viewport);
  const orientation = viewportOrientation(viewport);

  const label = viewportLabel(viewport, page);
  const showZoom = zoom !== null || Math.abs(effectiveZoom - 1) > 0.005;
  const hasCustom = !isAuto || zoom !== null;

  const choose = (next: ViewportSizing) => {
    onViewport(next);
    onZoom(null);
    setOpen(false);
  };

  const rotate = () => {
    if (!canRotate) return;
    onViewport(rotateViewport(viewport));
    onZoom(null);
  };

  const setOrientation = (next: 'portrait' | 'landscape') => {
    if (!canRotate) return;
    const updated = setViewportOrientation(viewport, next);
    if (updated === viewport) return;
    onViewport(updated);
    onZoom(null);
  };

  return (
    <div className="flex items-center gap-1">
      {canRotate && (
        <IconButton
          label={
            orientation === 'landscape'
              ? 'Rotate to portrait'
              : 'Rotate to landscape'
          }
          onClick={rotate}
          className="size-7 border border-hairline-soft bg-surface hover:bg-floor-hover"
        >
          <RotateCwSquareIcon
            size={14}
            className={cn(
              'transition-transform duration-150',
              orientation === 'landscape' && 'rotate-90',
            )}
          />
        </IconButton>
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={`Preview size and zoom ${label}${showZoom ? ' · ' + zoomPercent + '%' : ''}`}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-hairline-soft bg-surface px-2.5 type-caption text-ink tabular-nums transition-colors hover:bg-floor-hover"
        >
          <span>{label}</span>
          {showZoom && (
            <>
              <span className="text-muted-soft">·</span>
              <span className="text-muted-ink">{zoomPercent}%</span>
            </>
          )}
          <ChevronDownIcon size={12} className="text-muted-ink" />
        </PopoverTrigger>
        <PopoverContent
          aria-label="Preview size and zoom"
          align="end"
          className="w-56 gap-1 p-1.5"
        >
          <div className="flex flex-col">
            <button
              type="button"
              onClick={() => choose({kind: 'auto'})}
              className="flex h-7 cursor-pointer items-center gap-2 rounded-(--radius-sm) px-2 type-small text-ink transition-colors hover:bg-floor-hover"
            >
              <FrameIcon size={13} className="shrink-0 text-muted-ink" />
              <span className="flex-1 text-left">Fit</span>
              {page.width && (
                <span className="type-caption text-muted-soft tabular-nums">
                  {page.width}px
                </span>
              )}
              {isAuto && <CheckIcon size={13} className="shrink-0 text-ink" />}
            </button>
            <button
              type="button"
              onClick={() => choose({kind: 'fill'})}
              className="flex h-7 cursor-pointer items-center gap-2 rounded-(--radius-sm) px-2 type-small text-ink transition-colors hover:bg-floor-hover"
            >
              <Maximize2Icon size={13} className="shrink-0 text-muted-ink" />
              <span className="flex-1 text-left">Fill window</span>
              {isFill && <CheckIcon size={13} className="shrink-0 text-ink" />}
            </button>
            {VIEWPORT_PRESET_SPECS.map(preset => {
              const active =
                viewport.kind === 'preset' && viewport.id === preset.id;

              const shownWidth = active ? viewport.width : preset.width;
              const shownHeight = active ? viewport.height : preset.height;
              const rotated =
                active && preset.rotatable && orientation === 'landscape';

              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() =>
                    choose({
                      kind: 'preset',
                      id: preset.id,
                      width: shownWidth,
                      height: shownHeight,
                    })
                  }
                  className="flex h-7 cursor-pointer items-center gap-2 rounded-(--radius-sm) px-2 type-small text-ink transition-colors hover:bg-floor-hover"
                >
                  <span
                    className={cn(
                      'shrink-0 text-muted-ink transition-transform duration-150',
                      rotated && 'rotate-90',
                    )}
                  >
                    {PRESET_ICONS[preset.id]}
                  </span>
                  <span className="flex-1 text-left">{preset.label}</span>
                  <span className="type-caption text-muted-soft tabular-nums">
                    {shownWidth}×{shownHeight}
                  </span>
                  {active && (
                    <CheckIcon size={13} className="shrink-0 text-ink" />
                  )}
                </button>
              );
            })}
          </div>

          {canRotate && (
            <>
              <div className="my-0.5 h-px bg-hairline-soft" />
              <div className="flex items-center justify-between px-2 py-0.5">
                <span className="type-caption text-muted-ink">Orientation</span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-pressed={orientation === 'portrait'}
                    onClick={() => setOrientation('portrait')}
                    className={cn(
                      'cursor-pointer rounded-(--radius-sm) px-2 py-0.5 type-caption transition-colors',
                      orientation === 'portrait'
                        ? 'bg-floor-hover font-medium text-ink'
                        : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
                    )}
                  >
                    Portrait
                  </button>
                  <button
                    type="button"
                    aria-pressed={orientation === 'landscape'}
                    onClick={() => setOrientation('landscape')}
                    className={cn(
                      'cursor-pointer rounded-(--radius-sm) px-2 py-0.5 type-caption transition-colors',
                      orientation === 'landscape'
                        ? 'bg-floor-hover font-medium text-ink'
                        : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
                    )}
                  >
                    Landscape
                  </button>
                </div>
              </div>
            </>
          )}

          <div className="my-0.5 h-px bg-hairline-soft" />

          <div className="flex items-center justify-between px-2 py-0.5">
            <span className="type-caption text-muted-ink">Zoom</span>
            <div className="flex items-center gap-0.5">
              <IconButton
                label="Zoom out"
                disabled={!canZoomOut}
                onClick={() => onZoomStep(-1)}
                className="size-6"
              >
                <MinusIcon size={13} />
              </IconButton>
              <button
                type="button"
                aria-label={
                  zoom === null ? 'Actual size (100%)' : 'Reset zoom to fit'
                }
                onClick={() => onZoom(zoom === null ? 1 : null)}
                className="w-11 cursor-pointer rounded-(--radius-sm) py-0.5 text-center type-caption text-ink tabular-nums transition-colors hover:bg-floor-hover"
              >
                {zoomPercent}%
              </button>
              <IconButton
                label="Zoom in"
                disabled={!canZoomIn}
                onClick={() => onZoomStep(1)}
                className="size-6"
              >
                <PlusIcon size={13} />
              </IconButton>
            </div>
          </div>

          {hasCustom && (
            <>
              <div className="my-0.5 h-px bg-hairline-soft" />
              <button
                type="button"
                onClick={() => choose({kind: 'auto'})}
                className="flex h-7 cursor-pointer items-center justify-between rounded-(--radius-sm) px-2 type-small text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
              >
                <span>Reset</span>
                <span className="type-caption text-muted-soft">
                  {shortcutHint('zoom-reset')}
                </span>
              </button>
            </>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function PageArtifactView({
  artifact,
  at,
  active,
  focused,
  sidebarHost,
  onMove,
  onBack,
  onClose,
}: ArtifactViewProps) {
  const {threadId, onDraft} = useArtifacts();
  const isMobile = useIsMobile();
  const [versionsOpen, setVersionsOpen] = useState(false);
  const v = versionAt(artifact, at.n);
  const index = Math.min(at.page, v.pages.length - 1);
  const page = v.pages[index]!;
  const several = v.pages.length > 1;
  const versions = artifact.versions.length;
  const [mode, setMode] = useState<Mode>('single');
  const [baseIndex, setBaseIndex] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const [viewport, setViewportState] = useState<ViewportSizing>(() =>
    readThreadViewport(threadId),
  );

  const [lastThreadId, setLastThreadId] = useState(threadId);

  if (threadId !== lastThreadId) {
    setLastThreadId(threadId);
    setViewportState(readThreadViewport(threadId));
    setZoom(null);
  }

  const setViewport = (next: ViewportSizing) => {
    setViewportState(next);
    writeThreadViewport(threadId, next);
  };

  const basePage = v.pages[Math.min(baseIndex, v.pages.length - 1)]!;
  const comparing = several && mode === 'compare';

  // Comments pinned on this page of the artifact, whichever version they were made on.
  const comments = usePageComments({
    group: artifact.group,
    page: page.file,
    pageLabel: v.pages.length > 1 ? page.label : undefined,
    title: v.title,
    version: v.n,
    enabled: !isMobile && !comparing,
  });

  // An open thread whose pin this version has no place for, or whose element is hidden now, shows in the panel.
  const lostComment = comments.threads.find(t => {
    const place = comments.places.get(t.id);

    return (
      t.id === comments.activeId &&
      (place?.found === false || place?.hidden === true)
    );
  });

  // Escape closes the open comment first, then leaves comment mode, then leaves the tab.
  const escape = () => {
    if (!comments.escape()) onBack();
  };

  const effectiveZoom = zoom ?? fitScale;
  const stepZoom = (dir: 1 | -1) => setZoom(nextZoom(effectiveZoom, dir));

  const resetView = () => {
    setZoom(null);
    setViewport({kind: 'auto'});
  };

  const stepZoomRef = useLatest(stepZoom);
  const resetViewRef = useLatest(resetView);

  const root = useRef<HTMLDivElement>(null);
  // Unless something in the tab has it already: a press in the page's frame is what brought the focus here.
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement))
      focusPaneElement(root.current);
  }, [focused]);

  const api = local();
  // Saving writes the page shown as one HTML file; on desktop it opens a native dialog, on web it downloads directly.
  const save = threadId
    ? async () => {
        const suggested = several ? `${v.title} - ${page.label}` : v.title;

        try {
          if (api) {
            const path = await api.savePage(
              threadId,
              v.callId,
              page.file,
              suggested,
            );

            if (path) notify('Saved page');
          } else {
            const res = await fetch(
              previewSrc(previewUrl(threadId, v.callId, page.file)),
            );

            if (!res.ok)
              throw new Error(`the page didn't load (${res.status})`);
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = /\.html?$/i.test(suggested)
              ? suggested
              : `${suggested}.html`;

            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            notify('Saved page');
          }
        } catch (err) {
          notify(`Couldn't save the page: ${ipcErrorMessage(err)}`, 'error');
        }
      }
    : undefined;

  // Once the page has focus its keys stay in its frame; it passes Escape, Cmd+S, zoom keys/pinch and right-clicks on.

  const saveRef = useLatest(save);
  const escapeRef = useLatest(escape);
  useEffect(() => {
    if (!active) return;

    const onMessage = (e: MessageEvent) => {
      const msg = e.data as PreviewMessage;
      if (!isPreviewMessageSource(msg?.source)) return;
      const frames = root.current?.querySelectorAll('iframe') ?? [];
      const from = [...frames].find(f => f.contentWindow === e.source);
      if (!from) return;

      if (msg.type === 'escape') escapeRef.current();
      else if (msg.type === 'save') void saveRef.current?.();
      else if (msg.type === 'zoom') {
        if (msg.dir === 'in') stepZoomRef.current(1);
        else if (msg.dir === 'out') stepZoomRef.current(-1);
        else resetViewRef.current();
      } else if (msg.type === 'contextmenu' && saveRef.current) {
        // The frame is drawn scaled: its point in the app is its box's corner plus the point at that scale.
        const box = from.getBoundingClientRect();
        const scale = from.offsetWidth ? box.width / from.offsetWidth : 1;
        from.parentElement?.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + msg.x * scale,
            clientY: box.top + msg.y * scale,
          }),
        );
      }
    };

    window.addEventListener('message', onMessage);

    return () => window.removeEventListener('message', onMessage);
  }, [active, escapeRef, resetViewRef, saveRef, stepZoomRef]);

  // Trackpad pinch-to-zoom over the canvas area outside the iframe.
  useEffect(() => {
    const el = root.current;
    if (!active || !el) return;
    let pinch = 0;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      pinch += e.deltaY;

      if (Math.abs(pinch) >= 24) {
        stepZoomRef.current(pinch < 0 ? 1 : -1);
        pinch = 0;
      }
    };

    el.addEventListener('wheel', onWheel, {passive: false});

    return () => el.removeEventListener('wheel', onWheel);
  }, [active, stepZoomRef]);

  if (!threadId) return null;

  const frame = (p: PreviewPage) => ({
    src: previewSrc(previewUrl(threadId, v.callId, p.file)),
    page: p,
    kit: v.kind !== 'code-guide' && v.inline,
  });

  // Picking the newest version follows it again; picking an older one pins it.
  const pick = (n: number, page: number) =>
    onMove({
      group: artifact.group,
      n: n === latest(artifact).n ? null : n,
      page,
    });

  const go = (p: number) => onMove({...at, page: p});
  const flip = (d: number) => go((index + d + v.pages.length) % v.pages.length);

  const handleModKey = (e: React.KeyboardEvent): boolean => {
    if (isShortcut('save-file', e)) {
      if (save) void save();

      return true;
    }

    if (isShortcut('zoom-in', e)) {
      stepZoom(1);

      return true;
    }

    if (isShortcut('zoom-out', e)) {
      stepZoom(-1);

      return true;
    }

    if (isShortcut('zoom-reset', e)) {
      resetView();

      return true;
    }

    return false;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys in the panel's picker are its own, even through the portal.
    if (
      e.target instanceof Element &&
      e.target.closest('[role="listbox"],[role="option"],[role="combobox"]')
    )
      return;

    if (handleModKey(e)) {
      e.preventDefault();

      return;
    }

    if (e.key === 'Escape') escape();
    else if (isShortcut('artefact-comment', e) && comments.canComment)
      comments.toggleCommenting();
    else if (isShortcut('artefact-next-page', e) && several) flip(1);
    else if (isShortcut('artefact-prev-page', e) && several) flip(-1);
    else if (isShortcut('artefact-page', e) && Number(e.key) <= v.pages.length)
      go(Number(e.key) - 1);
    else return;
    e.preventDefault();
  };

  const panel = (
    <VersionsPanel
      threadId={threadId}
      artifact={artifact}
      v={v}
      index={index}
      mode={mode}
      onMode={setMode}
      baseIndex={Math.min(baseIndex, v.pages.length - 1)}
      onBaseIndex={setBaseIndex}
      onPick={(next, chosen) => {
        pick(next, chosen);
        if (isMobile) setVersionsOpen(false);
      }}
      onDraft={
        onDraft
          ? text => {
              onDraft(text);
              if (isMobile) setVersionsOpen(false);
            }
          : undefined
      }
      onBack={() => {
        if (isMobile) setVersionsOpen(false);
        onBack();
      }}
      showBack={!isMobile}
    />
  );

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="tabpanel"
      aria-label={v.title}
      onKeyDown={onKeyDown}
      className="absolute inset-0 flex bg-surface-soft outline-none"
    >
      {/* Shown even for one page with no other versions, so every artifact looks the same when opened. */}
      {!isMobile &&
        (sidebarHost ? (
          active &&
          createPortal(
            <SidebarFrame className="animate-in duration-150 fade-in-0">
              <SidebarTop title={v.title} />
              {panel}
            </SidebarFrame>,
            sidebarHost,
          )
        ) : (
          // The app's sidebar is hidden: the panel takes the view's left edge instead.
          <aside className="flex w-[248px] shrink-0 flex-col border-r border-hairline-soft pt-3 [background:var(--color-canvas)]">
            {panel}
          </aside>
        ))}
      {isMobile && (
        <MobileSheet
          open={versionsOpen}
          onClose={() => setVersionsOpen(false)}
          title={v.title}
          subtitle={
            several
              ? `v${v.n} · ${v.pages.length} options`
              : versions > 1
                ? `v${v.n} of ${versions}`
                : 'Preview'
          }
          tall
        >
          <div className="flex min-h-0 flex-1 flex-col pt-2">{panel}</div>
        </MobileSheet>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-3 py-2 sm:gap-3 sm:px-4">
          {isMobile && (
            <IconButton
              label="Back to chat"
              onClick={onBack}
              className="size-7"
            >
              <ChevronLeftIcon size={16} />
            </IconButton>
          )}
          <ArtifactIcon kind={v.kind} className="shrink-0 text-muted-ink" />
          <span className="min-w-0 truncate type-small font-medium text-ink">
            {v.title}
          </span>
          {!isMobile && <KindTag kind={v.kind} />}
          {!isMobile && (
            <span className="shrink-0 type-caption text-muted-ink">
              {versions > 1 && `v${v.n}`}
              {versions > 1 && at.n !== null && ` of ${versions}`}
              {versions > 1 && several && ' · '}
              {several && page.label}
            </span>
          )}
          <span className="flex-1" />
          {isMobile && (
            <button
              type="button"
              onClick={() => setVersionsOpen(true)}
              className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-surface px-2 type-caption font-medium text-ink"
            >
              <LayersIcon size={12} className="text-muted-ink" />
              {several ? page.label : `v${v.n}`}
            </button>
          )}
          {comments.canComment && (
            <CommentsMenu
              commenting={comments.commenting}
              onToggleCommenting={comments.toggleCommenting}
              threads={comments.threads}
              places={comments.places}
              version={v.n}
              activeId={comments.activeId}
              progress={comments.progress}
              onActive={comments.show}
              showResolved={comments.showResolved}
              onToggleShowResolved={comments.toggleShowResolved}
              onSendOne={t => void comments.sendOne(t)}
              onSendAll={() => void comments.sendUnsent()}
              detail={
                lostComment && (
                  <ThreadView
                    t={lostComment}
                    found={false}
                    progress={comments.progress(lostComment)}
                    onReply={(text, now) =>
                      void comments.reply(lostComment, text, now)
                    }
                    onStatus={st => comments.setStatus(lostComment, st)}
                    onDelete={() => comments.remove(lostComment)}
                    onClose={() => comments.setActiveId(null)}
                  />
                )
              }
            />
          )}
          <ViewportMenu
            viewport={viewport}
            page={page}
            zoom={zoom}
            effectiveZoom={effectiveZoom}
            onViewport={setViewport}
            onZoom={setZoom}
            onZoomStep={stepZoom}
          />
          <IconButton label="Close tab" onClick={onClose} className="size-7">
            <XIcon size={15} />
          </IconButton>
        </div>

        <SaveMenu save={save}>
          <div
            className={cn(
              'relative min-h-0 flex-1 pt-1 pb-3 sm:pb-4',
              several && mode === 'single' ? 'px-2 sm:px-10' : 'px-2 sm:px-4',
            )}
          >
            {several && mode === 'single' && (
              <>
                <IconButton
                  label="Previous version"
                  onClick={() => flip(-1)}
                  className="absolute top-1/2 left-1.5 z-10 size-7 -translate-y-1/2 bg-surface shadow-(--shadow-md)"
                >
                  <ChevronLeftIcon size={16} />
                </IconButton>
                <IconButton
                  label="Next version"
                  onClick={() => flip(1)}
                  className="absolute top-1/2 right-1.5 z-10 size-7 -translate-y-1/2 bg-surface shadow-(--shadow-md)"
                >
                  <ChevronRightIcon size={16} />
                </IconButton>
              </>
            )}
            {comparing ? (
              <SliderCompare
                key={`${basePage.file}-${page.file}`}
                shown={frame(page)}
                base={frame(basePage)}
                zoom={zoom}
                viewport={viewport}
                onFitScale={setFitScale}
              />
            ) : (
              <FitFrame
                key={`${v.callId}-${page.file}`}
                {...frame(page)}
                zoom={zoom}
                viewport={viewport}
                onViewport={setViewport}
                onZoom={setZoom}
                onFitScale={setFitScale}
                layer={
                  comments.canComment
                    ? (scale, width, height) => (
                        <CommentLayer
                          scale={scale}
                          width={width}
                          height={height}
                          commenting={comments.commenting}
                          showResolved={comments.showResolved}
                          threads={comments.threads}
                          draft={comments.draft}
                          activeId={comments.activeId}
                          progress={comments.progress}
                          reveal={comments.reveal}
                          onPick={comments.pick}
                          onPlaces={comments.setPlaces}
                          onActive={comments.setActiveId}
                          onCancelDraft={comments.cancelDraft}
                          onAdd={(text, now) => void comments.add(text, now)}
                          onReply={(t, text, now) =>
                            void comments.reply(t, text, now)
                          }
                          onStatus={comments.setStatus}
                          onDelete={comments.remove}
                        />
                      )
                    : undefined
                }
                of={{
                  title: v.title,
                  n: v.n,
                  label: several ? page.label : undefined,
                }}
              />
            )}
            {comments.canComment && (
              <CommentsBar
                working={comments.working}
                waiting={comments.waiting}
                unsent={comments.unsent.length}
                onSend={() => void comments.sendUnsent()}
              />
            )}
          </div>
        </SaveMenu>
      </div>
    </div>
  );
}

/** Right-clicking the page, or around it, offers to save it; the page's own right-clicks arrive from its frame. */
function SaveMenu({
  save,
  children,
}: {
  save?: () => Promise<void>;
  children: React.ReactElement;
}) {
  if (!save) return children;

  return (
    <ContextMenu>
      <ContextMenuTrigger render={children} />
      <ContextMenuContent>
        <ContextMenuItem onClick={() => void save()}>
          <DownloadIcon />
          Save page as…
          <span className="ml-auto pl-4 text-xs tracking-widest text-muted-ink">
            {shortcutHint('save-file')}
          </span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
