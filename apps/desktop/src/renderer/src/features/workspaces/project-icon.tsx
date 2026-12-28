import {LUCIDE_ICON_NAMES} from '@n8n-werk/protocol/host-api/icons';
import {
  MAX_WORKSPACE_IMAGE_CHARS,
  WORKSPACE_COLORS,
  WORKSPACE_ICON_RASTER_SIZE,
  type WorkspaceColor,
  type WorkspaceIcon,
} from '@n8n-werk/protocol/host-api/types';
import type {WorkspaceGlyphId} from '@n8n-werk/protocol/host-api/workspace-icons';
import {
  Anchor,
  BookOpen,
  Bot,
  Box,
  Brain,
  Briefcase,
  Bug,
  Camera,
  Cloud,
  Code,
  Compass,
  Cpu,
  Database,
  Feather,
  Flame,
  FlaskConical,
  Gamepad2,
  Gem,
  Globe,
  Heart,
  Image as ImageIcon,
  LayoutDashboard,
  Leaf,
  Lock,
  type LucideIcon,
  Music,
  Package,
  Palette,
  PenTool,
  Puzzle,
  Rocket,
  Search as SearchIcon,
  Server,
  ShoppingCart,
  Shuffle,
  Smartphone,
  Sparkles,
  Star,
  Target,
  Terminal,
  Trash2,
  Upload as UploadIcon,
  Users,
  Wrench,
  Zap,
} from 'lucide-react';
import {
  createElement,
  type DragEvent,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {StackIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {LUCIDE_ICON_TAGS} from '@/lib/lucide-icon-tags';
import {lucideIcon} from '@/lib/lucide-icons';
import {keyHint} from '@/lib/shortcut-labels';
import {moveTabFocus} from '@/lib/tab-keys';
import {cn} from '@/lib/utils';

/** Fixed hues, like Linear's, so a project keeps its color across themes. */
const COLOR_HEX: Record<WorkspaceColor, string> = {
  red: '#d9534f',
  orange: '#e0803a',
  yellow: '#d4a72c',
  lime: '#8fb43a',
  green: '#3fa36b',
  mint: '#5cc8a8',
  teal: '#1f9fb5',
  sky: '#4aa3e8',
  blue: '#5e6ad2',
  navy: '#34489a',
  purple: '#9b6ddb',
  pink: '#d6559b',
  /** The soft pink of the Boxy icon tile. */
  blush: '#f2a0b4',
  brown: '#9a6a45',
  gray: '#8a8f98',
  white: '#ffffff',
};

/** Colors too pale for white on top: a tile of one gets a dark glyph, and white also gets an outline. */
const LIGHT_COLORS = new Set<WorkspaceColor>(['blush', 'white']);
/** Dark glyph on a pale tile; the outline keeps a white tile or swatch visible on light surfaces. */
const ON_LIGHT = '#2b2622';
const HAIRLINE = 'inset 0 0 0 1px rgb(0 0 0 / 0.14)';

type GlyphComponent = LucideIcon | typeof StackIcon;

/** The first icon set, one drawing per id the protocol lists; stored ids keep these drawings even where a Lucide icon has the same name. */
const GLYPHS: Record<WorkspaceGlyphId, GlyphComponent> = {
  stack: StackIcon,
  box: Box,
  package: Package,
  rocket: Rocket,
  code: Code,
  terminal: Terminal,
  globe: Globe,
  server: Server,
  database: Database,
  cloud: Cloud,
  cpu: Cpu,
  smartphone: Smartphone,
  layout: LayoutDashboard,
  bot: Bot,
  brain: Brain,
  sparkles: Sparkles,
  zap: Zap,
  bug: Bug,
  wrench: Wrench,
  puzzle: Puzzle,
  flask: FlaskConical,
  book: BookOpen,
  pen: PenTool,
  palette: Palette,
  camera: Camera,
  music: Music,
  gamepad: Gamepad2,
  cart: ShoppingCart,
  briefcase: Briefcase,
  users: Users,
  target: Target,
  compass: Compass,
  anchor: Anchor,
  lock: Lock,
  heart: Heart,
  star: Star,
  flame: Flame,
  leaf: Leaf,
  feather: Feather,
  gem: Gem,
};

/** Search keywords per glyph so searching by concept (e.g. "ai", "api", "mobile") finds matching icons. */
const GLYPH_KEYWORDS: Record<WorkspaceGlyphId, string> = {
  stack: 'layers project default workspace',
  box: 'package cube container',
  package: 'npm bundle library module',
  rocket: 'launch ship deploy release',
  code: 'dev software engineering repo',
  terminal: 'cli shell bash console',
  globe: 'web internet site domain',
  server: 'backend api host infra',
  database: 'sql data storage postgres',
  cloud: 'infra aws gcp hosting',
  cpu: 'hardware ai compute chip',
  smartphone: 'mobile ios android app',
  layout: 'ui dashboard frontend',
  bot: 'agent ai automation',
  brain: 'memory intelligence llm',
  sparkles: 'ai magic assistant',
  zap: 'fast bolt energy automation',
  bug: 'debug issue fix qa',
  wrench: 'tools settings maintenance',
  puzzle: 'plugin extension integration',
  flask: 'lab experiment test research',
  book: 'docs wiki knowledge',
  pen: 'design write content',
  palette: 'theme brand color art',
  camera: 'media photo video',
  music: 'audio sound voice',
  gamepad: 'game play fun',
  cart: 'shop store billing commerce',
  briefcase: 'work business enterprise',
  users: 'team people org community',
  target: 'goal growth marketing',
  compass: 'explore nav strategy',
  anchor: 'stable core platform',
  lock: 'auth security privacy',
  heart: 'love health wellness',
  star: 'favorite highlight',
  flame: 'hot inference trending',
  leaf: 'eco green sustainability',
  feather: 'light blog writing',
  gem: 'ruby craft quality',
};

/** The drawing for a stored glyph id: the first set's, else the Lucide icon of that name (an emoji has none). */
const glyphComponent = (id: string): GlyphComponent | undefined => {
  const key = id.trim().toLowerCase();

  return Object.hasOwn(GLYPHS, key)
    ? GLYPHS[key as WorkspaceGlyphId]
    : lucideIcon(key);
};

interface GlyphOption {
  id: string;
  /** For one of the first set, the Lucide name it draws (`flask` is `flask-conical`), so that name finds it too. */
  lucideName?: string;
  Icon: GlyphComponent;
  /** The name as words, then its keywords and Lucide's search words, lowercased for search. */
  words: string;
}

/**
 * What the picker offers: the first set (with its keywords) leading, then every other Lucide icon. A Lucide icon one of
 * the first set already draws (book-open is `book`) isn't offered twice; its search words go to that first-set icon.
 */
const GLYPH_OPTIONS: GlyphOption[] = (() => {
  const first = Object.entries(GLYPHS) as [WorkspaceGlyphId, GlyphComponent][];
  const lucideNameOf = new Map<GlyphComponent, string>();

  for (const name of LUCIDE_ICON_NAMES) {
    const Icon = lucideIcon(name);
    if (Icon && !lucideNameOf.has(Icon)) lucideNameOf.set(Icon, name);
  }

  const drawn = new Set<GlyphComponent>(first.map(([, Icon]) => Icon));
  const options: GlyphOption[] = first.map(([id, Icon]) => {
    const lucideName = lucideNameOf.get(Icon);
    const tags = lucideName ? (LUCIDE_ICON_TAGS[lucideName] ?? '') : '';

    return {
      id,
      lucideName,
      Icon,
      words: `${id} ${GLYPH_KEYWORDS[id]} ${tags}`.toLowerCase(),
    };
  });

  for (const name of LUCIDE_ICON_NAMES) {
    const Icon = lucideIcon(name);
    if (!Icon || Object.hasOwn(GLYPHS, name) || drawn.has(Icon)) continue;
    drawn.add(Icon);
    options.push({
      id: name,
      Icon,
      words: `${name.replaceAll('-', ' ')} ${LUCIDE_ICON_TAGS[name] ?? ''}`,
    });
  }

  return options;
})();

/**
 * 0 for an exact name, 1 for a name starting with `q`, 2 for one containing it, 3 for a keyword starting with it,
 * else -1. Keywords match only at a word's start, so "cat" finds cat icons and not "communication".
 */
function matchRank(option: GlyphOption, q: string): number {
  const names = [option.id, option.lucideName ?? ''].map(n =>
    n.replaceAll('-', ' '),
  );

  if (names.includes(q)) return 0;
  if (names.some(n => n && n.startsWith(q))) return 1;
  if (names.some(n => n.includes(q))) return 2;

  return ` ${option.words}`.includes(` ${q}`) ? 3 : -1;
}

/**
 * The options matching `needle`, best first: an exact name, then names starting with it, then names containing it,
 * then keyword matches (Lucide's search words, so "delete" finds trash). Spaces and hyphens match each other, so
 * "git branch" finds git-branch.
 */
function searchGlyphs(needle: string): GlyphOption[] {
  const q = needle
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, ' ');

  if (!q) return GLYPH_OPTIONS;

  const ranked: [number, GlyphOption][] = [];

  for (const option of GLYPH_OPTIONS) {
    const rank = matchRank(option, q);
    if (rank >= 0) ranked.push([rank, option]);
  }

  return ranked.sort((a, b) => a[0] - b[0]).map(([, option]) => option);
}

/** How many icons the grid draws at first, and adds each time it's scrolled near its end (12 rows of 8). */
const GLYPH_PAGE = 96;

const colorOf = (color: string | undefined) =>
  COLOR_HEX[color as WorkspaceColor] ?? COLOR_HEX.gray;

/** How much of a background tile the icon inside it fills. */
const TILE_INSET = 0.72;

/**
 * A project's icon: its picked glyph or emoji in its color, or the muted stack icon when none was picked.
 * With `background`, it sits on a rounded tile of its color instead, the glyph drawn in white (dark on pale tiles).
 * `className` styles only the default icon, e.g. to brighten it for the active project.
 */
export function ProjectGlyph({
  icon,
  size = 14,
  className,
}: {
  icon: WorkspaceIcon | undefined;
  size?: number;
  className?: string;
}) {
  if (!icon)
    return <StackIcon size={size} className={cn('shrink-0', className)} />;
  if (icon.background)
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center"
        style={{
          width: size,
          height: size,
          borderRadius: size * 0.25,
          backgroundColor: colorOf(icon.color),
          boxShadow: icon.color === 'white' ? HAIRLINE : undefined,
        }}
      >
        <GlyphMark icon={icon} size={Math.round(size * TILE_INSET)} onTile />
      </span>
    );

  return <GlyphMark icon={icon} size={size} />;
}

/**
 * A project's icon on an elevated neutral tile with a hairline border and a luminous glyph, for the app rail and mobile
 * workspace rows. An uploaded image fills the tile instead; a project with no icon gets the muted stack. When `active`,
 * the tile highlights with a crisp border tinted by its color (or an outer ink ring for uploaded images).
 */
export function ProjectTile({
  icon,
  size = 26,
  active = false,
  className,
}: {
  icon: WorkspaceIcon | undefined;
  size?: number;
  active?: boolean;
  className?: string;
}) {
  const color = colorOf(icon?.color);
  // Mix toward --color-ink so glyphs brighten on dark tiles (--color-ink is white) and deepen on light tiles.
  const glyphColor =
    icon?.color === 'white'
      ? 'var(--color-ink)'
      : `color-mix(in srgb, ${color} 82%, var(--color-ink))`;

  const style = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.28),
  };

  if (icon?.image)
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 overflow-hidden transition-shadow duration-(--duration-fast) ease-(--ease-out)',
          active && 'ring-2 ring-ink/45 ring-offset-2 ring-offset-floor',
          className,
        )}
        style={{
          ...style,
          boxShadow: active ? undefined : 'var(--shadow-card-edge)',
        }}
      >
        <img
          src={icon.image}
          alt=""
          draggable={false}
          className="size-full object-cover"
        />
      </span>
    );

  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-surface transition-[background-color,box-shadow] duration-(--duration-fast) ease-(--ease-out)',
        className,
      )}
      style={{
        ...style,
        backgroundColor: active
          ? 'color-mix(in oklab, var(--color-surface), var(--color-ink) 5%)'
          : undefined,
        boxShadow: active
          ? `inset 0 0 0 1.25px color-mix(in srgb, ${glyphColor} 70%, transparent), var(--shadow-sm)`
          : 'inset 0 0 0 1px var(--color-hairline), var(--shadow-sm)',
        color: glyphColor,
      }}
    >
      {icon ? (
        <GlyphMark
          icon={icon}
          size={Math.round(size * 0.58)}
          colorOverride={glyphColor}
          strokeWidth={2.1}
        />
      ) : (
        <StackIcon
          size={Math.round(size * 0.58)}
          className="shrink-0 text-muted-ink"
        />
      )}
    </span>
  );
}

/** The image, glyph or emoji alone; on a tile, glyphs contrast with the tile so they read on the color. */
function GlyphMark({
  icon,
  size,
  onTile = false,
  colorOverride,
  strokeWidth,
}: {
  icon: WorkspaceIcon;
  size: number;
  onTile?: boolean;
  colorOverride?: string;
  strokeWidth?: number;
}) {
  if (icon.image)
    return (
      <img
        src={icon.image}
        alt=""
        aria-hidden="true"
        draggable={false}
        className="shrink-0 rounded-[3px] object-contain"
        style={{width: size, height: size}}
      />
    );
  // An emoji has no drawing and shows as text. A name with none (an icon Lucide dropped) shows the stack, not its letters.
  const glyph =
    glyphComponent(icon.glyph) ??
    (/^[a-z0-9-]+$/i.test(icon.glyph) ? StackIcon : undefined);

  if (glyph)
    // Drawn like a Lucide icon; the stack takes the same props.
    return createElement(glyph as LucideIcon, {
      size,
      strokeWidth: strokeWidth ?? (onTile ? 2.25 : 2),
      className: 'shrink-0',
      style: {
        color:
          colorOverride ??
          (!onTile
            ? colorOf(icon.color)
            : LIGHT_COLORS.has(icon.color)
              ? ON_LIGHT
              : '#ffffff'),
      },
    });

  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center leading-none"
      style={{width: size, height: size, fontSize: size * 0.95}}
    >
      {icon.glyph}
    </span>
  );
}

/** The first emoji in what was typed, or null when there is none. */
function firstEmoji(text: string): string | null {
  for (const {segment} of new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  }).segment(text)) {
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(segment))
      return segment;
  }

  return null;
}

const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
];

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * An uploaded file as a small data URL: SVGs as they are, other images scaled down to a PNG.
 * SVGs are only ever shown through <img>, where their scripts don't run.
 */
async function iconImage(file: File): Promise<string> {
  if (!IMAGE_TYPES.includes(file.type))
    throw new Error('Use a PNG, JPEG, WebP, GIF or SVG.');

  if (file.type === 'image/svg+xml') {
    const url = await readAsDataUrl(file);
    if (url.length > MAX_WORKSPACE_IMAGE_CHARS)
      throw new Error('That SVG is too large; keep it under 150 KB.');

    return url;
  }

  const bitmap = await createImageBitmap(file);
  const scale = Math.min(
    1,
    WORKSPACE_ICON_RASTER_SIZE / Math.max(bitmap.width, bitmap.height),
  );

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error("Couldn't read that image.");
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const url = canvas.toDataURL('image/png');
  if (url.length > MAX_WORKSPACE_IMAGE_CHARS)
    throw new Error('That image is too large to save as a workspace icon.');

  return url;
}

/** A tile showing the project's icon that opens a tabbed picker: searchable icons & emoji, or image upload dropzone. */
export function WorkspaceIconPicker({
  value,
  onChange,
}: {
  value: WorkspaceIcon | null;
  /** Null goes back to the default icon. */
  onChange: (icon: WorkspaceIcon | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'icon' | 'image'>(
    value?.image ? 'image' : 'icon',
  );

  const [query, setQuery] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const color: WorkspaceColor = value?.color ?? 'gray';
  const needle = useDeferredValue(query);
  const glyphs = useMemo(() => searchGlyphs(needle), [needle]);
  // ~1,900 icons is too many to draw at once, so the grid grows as it's scrolled.
  // A new search starts again from the first page.
  const [page, setPage] = useState({needle, shown: GLYPH_PAGE});
  const shown = page.needle === needle ? page.shown : GLYPH_PAGE;
  const grid = useRef<HTMLDivElement>(null);
  const selectedGlyph =
    !value?.image && value?.glyph ? glyphComponent(value.glyph) : undefined;

  useEffect(() => {
    grid.current?.scrollTo({top: 0});
  }, [needle]);

  const glyphPreviewColor =
    color === 'white'
      ? 'var(--color-ink)'
      : `color-mix(in srgb, ${COLOR_HEX[color]} 82%, var(--color-ink))`;

  const handleImageFile = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      setUploadError(null);
      iconImage(file)
        .then(image =>
          onChange({
            glyph: value?.glyph ?? 'stack',
            color,
            image,
          }),
        )
        .catch((err: Error) => setUploadError(err.message));
    },
    [color, onChange, value?.glyph],
  );

  // Support ⌘V image paste anywhere while the popover is open on the Upload image tab.
  useEffect(() => {
    if (!open || tab !== 'image') return;

    const onWindowPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find(i =>
        i.type.startsWith('image/'),
      );

      if (!item) return;
      e.preventDefault();
      handleImageFile(item.getAsFile() ?? undefined);
    };

    window.addEventListener('paste', onWindowPaste);

    return () => window.removeEventListener('paste', onWindowPaste);
  }, [open, tab, handleImageFile]);

  const onDropFile = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    handleImageFile(e.dataTransfer.files[0]);
  };

  const shuffle = () => {
    const ids = Object.keys(GLYPHS) as WorkspaceGlyphId[];
    const randomGlyph = ids[Math.floor(Math.random() * ids.length)]!;
    // Pick from the vibrant hues (exclude gray and white at the end of WORKSPACE_COLORS).
    const vividColors = WORKSPACE_COLORS.filter(
      c => c !== 'gray' && c !== 'white',
    );

    const randomColor =
      vividColors[Math.floor(Math.random() * vividColors.length)]!;

    onChange({glyph: randomGlyph, color: randomColor});
  };

  return (
    <Popover
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);

        if (nextOpen) {
          setUploadError(null);
          setQuery('');
          setPage({needle: '', shown: GLYPH_PAGE});
          setTab(value?.image ? 'image' : 'icon');
        }
      }}
    >
      {/* Outside the popup, so a pick still lands if the popup closes while the file dialog is open. */}
      <input
        ref={fileInput}
        type="file"
        accept={IMAGE_TYPES.join(',')}
        className="hidden"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = '';
          handleImageFile(file);
        }}
      />
      <PopoverTrigger
        render={
          <button
            type="button"
            title="Change workspace icon"
            aria-label="Change workspace icon"
            onDragOver={e => e.preventDefault()}
            onDrop={onDropFile}
            className="group relative flex cursor-pointer items-center justify-center rounded-[10px] transition-transform duration-(--duration-fast) ease-(--ease-out) hover:scale-[1.04] focus-visible:outline-2 focus-visible:outline-focus-ring"
          />
        }
      >
        <ProjectTile icon={value ?? undefined} size={32} />
      </PopoverTrigger>
      <PopoverContent
        aria-label="Workspace icon"
        align="start"
        sideOffset={8}
        className="w-[332px] gap-0 p-0"
      >
        <div className="flex flex-col gap-3 p-3">
          <div
            role="tablist"
            tabIndex={-1}
            onKeyDown={moveTabFocus}
            aria-label="Icon type"
            className="flex items-center gap-1 rounded-lg bg-floor p-1"
          >
            <button
              type="button"
              role="tab"
              tabIndex={tab === 'icon' ? 0 : -1}
              aria-selected={tab === 'icon'}
              onClick={() => setTab('icon')}
              className={cn(
                'flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md py-1.5 text-[12px] font-medium transition-colors duration-(--duration-fast)',
                tab === 'icon'
                  ? 'bg-selected text-ink shadow-(--shadow-sm)'
                  : 'text-muted-soft hover:text-ink',
              )}
            >
              <Sparkles size={13} />
              Icon &amp; Emoji
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={tab === 'image' ? 0 : -1}
              aria-selected={tab === 'image'}
              onClick={() => setTab('image')}
              className={cn(
                'flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md py-1.5 text-[12px] font-medium transition-colors duration-(--duration-fast)',
                tab === 'image'
                  ? 'bg-selected text-ink shadow-(--shadow-sm)'
                  : 'text-muted-soft hover:text-ink',
              )}
            >
              <ImageIcon size={13} />
              Upload image
            </button>
          </div>

          {tab === 'icon' ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <SearchIcon
                    size={13}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
                  />
                  <Input
                    autoFocus
                    value={query}
                    placeholder="Search icons or paste emoji…"
                    aria-label="Search icons or paste emoji"
                    className="h-8 pl-7.5"
                    onChange={e => {
                      const picked = firstEmoji(e.target.value);

                      if (picked) {
                        onChange({glyph: picked, color});
                        setQuery('');

                        return;
                      }

                      setQuery(e.target.value);
                      // Back to the first page, or clearing a search would draw every icon scrolled to before.
                      setPage({needle: e.target.value, shown: GLYPH_PAGE});
                    }}
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  title="Random icon & color"
                  aria-label="Random icon and color"
                  className="size-8 shrink-0 text-muted-ink"
                  onClick={shuffle}
                >
                  <Shuffle size={13} />
                </Button>
              </div>

              <div className="grid grid-cols-8 justify-items-center gap-y-2">
                {WORKSPACE_COLORS.map(c => (
                  <button
                    key={c}
                    type="button"
                    title={c[0]!.toUpperCase() + c.slice(1)}
                    aria-label={`${c} color`}
                    aria-pressed={color === c}
                    className={cn(
                      'size-4.5 cursor-pointer rounded-full ring-offset-2 ring-offset-popover transition-[box-shadow,scale] duration-(--duration-fast) hover:scale-110 aria-pressed:ring-[1.5px]',
                      c === 'white' && 'border border-black/15',
                    )}
                    style={{
                      backgroundColor: COLOR_HEX[c],
                      ['--tw-ring-color' as string]:
                        c === 'white' ? COLOR_HEX.gray : COLOR_HEX[c],
                    }}
                    onClick={() =>
                      onChange({
                        glyph: value?.glyph ?? 'stack',
                        color: c,
                      })
                    }
                  />
                ))}
              </div>

              <div
                ref={grid}
                className="grid max-h-[184px] grid-cols-8 gap-1 overflow-y-auto pr-0.5"
                onScroll={e => {
                  const el = e.currentTarget;
                  if (
                    shown < glyphs.length &&
                    el.scrollTop + el.clientHeight > el.scrollHeight - 120
                  )
                    setPage({needle, shown: shown + GLYPH_PAGE});
                }}
              >
                {glyphs.length === 0 && (
                  <p className="col-span-8 py-6 text-center type-caption text-muted-soft">
                    No icons match. Paste an emoji or switch to Upload image.
                  </p>
                )}
                {glyphs.slice(0, shown).map(({id, Icon: Glyph}) => {
                  // By drawing, so a saved `flask-conical` or `home` marks the `flask` or `house` button.
                  const selected = Glyph === selectedGlyph;

                  return (
                    <button
                      key={id}
                      type="button"
                      title={id}
                      aria-label={`${id} icon`}
                      aria-pressed={selected}
                      className={cn(
                        'flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors duration-(--duration-fast) hover:bg-floor-hover',
                        selected && 'bg-selected ring-1 ring-ink/30',
                      )}
                      onClick={() => onChange({glyph: id, color})}
                    >
                      <Glyph
                        size={15}
                        strokeWidth={2.1}
                        style={{color: glyphPreviewColor}}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInput.current?.click()}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInput.current?.click();
                  }
                }}
                onDragOver={e => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDropFile}
                className={cn(
                  'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-5 text-center transition-colors duration-(--duration-fast) outline-none focus-visible:outline-2 focus-visible:outline-focus-ring',
                  dragging
                    ? 'border-ink bg-selected'
                    : 'border-hairline-strong bg-floor/50 hover:bg-floor-hover',
                )}
              >
                {value?.image ? (
                  <>
                    <ProjectTile icon={value} size={44} />
                    <div className="text-[12px] font-medium text-ink">
                      Drop or click to replace
                    </div>
                    <div className="text-[11px] text-muted-soft">
                      PNG, SVG, WebP, or GIF · or paste {keyHint('V')}
                    </div>
                  </>
                ) : (
                  <>
                    <span className="flex size-8 items-center justify-center rounded-lg bg-surface text-muted-ink shadow-(--shadow-card-edge)">
                      <UploadIcon size={15} />
                    </span>
                    <div className="text-[12px] font-medium text-ink">
                      Drop an image, click to browse, or paste {keyHint('V')}
                    </div>
                    <div className="text-[11px] text-balance text-muted-soft">
                      PNG, SVG, WebP, or GIF, scaled to a crisp square tile
                    </div>
                  </>
                )}
              </div>

              {uploadError && (
                <p className="type-caption text-error-ink">{uploadError}</p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-hairline px-2 py-2">
          {value?.image ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-ink"
              onClick={() =>
                onChange({
                  glyph: value.glyph,
                  color,
                })
              }
            >
              <Trash2 size={12} />
              Remove image
            </Button>
          ) : (
            <span />
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={value === null}
            onClick={() => onChange(null)}
          >
            Reset
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
