import type {
  ModEventPayload,
  ModUiSnapshot,
} from '@n8n-werk/protocol/host-api/mods';
import {
  BlocksIcon,
  Code2Icon,
  type LucideIcon,
  SlidersHorizontalIcon,
} from 'lucide-react';
import {
  createContext,
  createElement,
  type CSSProperties,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {host} from '@/lib/host';
import {lucideIcon} from '@/lib/lucide-icons';
import {cn} from '@/lib/utils';

import {keepDismissed} from './mod-banner';

const EMPTY_MOD_UI: ModUiSnapshot = {
  panels: [],
  railPages: [],
  artifacts: [],
  commands: [],
  threadBadges: [],
  threadMenus: [],
  workspaceMenus: [],
  sourceControlMenus: [],
  statusPills: [],
  composerBanners: [],
};

const NONE_DISMISSED: ReadonlySet<string> = new Set();

/** Names that drew something other than the Lucide icon of that name before any Lucide name worked; kept as they were. */
const MOD_ICON_ALIASES: Record<string, LucideIcon> = {
  code: Code2Icon,
  sliders: SlidersHorizontalIcon,
};

export interface ModUiContextValue {
  openBrowserTab?: (
    threadId: string | undefined,
    url: unknown,
  ) => Promise<void>;
  /** Currently active workspace ID in the desktop shell, used to filter workspace-scoped mods. */
  activeWorkspaceId?: string | null;
  snapshot: ModUiSnapshot;
  /** True once the initial modsUiList() call has resolved. */
  loaded: boolean;
  /** Bumps when a mod starts or is reloaded, or its slots change, so open slots draw again. */
  revision: number;
  /** Subscribe to live `ctx.emit(event, data)` pushes for a specific mod. */
  subscribeEvent: (
    modId: string,
    fn: (payload: ModEventPayload) => void,
  ) => () => void;
  refresh: () => Promise<void>;
  /** Composer banners the user closed, by `bannerKey`, until their message changes. */
  dismissedBanners: ReadonlySet<string>;
  dismissBanner: (key: string) => void;
}

export const ModUiContext = createContext<ModUiContextValue>({
  snapshot: EMPTY_MOD_UI,
  loaded: false,
  revision: 0,
  subscribeEvent: () => () => {},
  refresh: async () => {},
  dismissedBanners: NONE_DISMISSED,
  dismissBanner: () => {},
});

export function useModUiContext(): ModUiContextValue {
  return useContext(ModUiContext);
}

/** Whether a mod in the current UI snapshot is enabled for the given workspace. */
export function isModEnabledForWorkspace(
  snapshot: Pick<ModUiSnapshot, 'enabledWorkspaces'>,
  modId: string,
  workspaceId?: string | null,
): boolean {
  const scoped = snapshot.enabledWorkspaces?.[modId];
  if (scoped === undefined) return true;
  if (!workspaceId) return false;

  return scoped.includes(workspaceId);
}

const SAFE_MONO_SVG_URI =
  /^mono:(data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+)$/;

const SAFE_IMAGE_URI =
  /^data:image\/(?:svg\+xml|png|webp);base64,[A-Za-z0-9+/=]+$/;

const customModIconCache = new Map<string, LucideIcon>();
const MAX_CUSTOM_ICON_CACHE = 256;

function makeCustomModIcon(raw: string): LucideIcon | undefined {
  const cached = customModIconCache.get(raw);
  if (cached) return cached;

  const monoMatch = SAFE_MONO_SVG_URI.exec(raw);
  const isMono = Boolean(monoMatch);
  const uri = monoMatch ? monoMatch[1] : SAFE_IMAGE_URI.test(raw) ? raw : null;
  if (!uri) return undefined;

  const CustomModIcon = (({
    size,
    className,
    style,
    color,
    strokeWidth: _strokeWidth,
    absoluteStrokeWidth: _absoluteStrokeWidth,
    ...rest
  }: {
    size?: number | string;
    className?: string;
    style?: CSSProperties;
    color?: string;
    strokeWidth?: number | string;
    absoluteStrokeWidth?: boolean;
    [key: string]: unknown;
  }) => {
    const dim: CSSProperties | undefined =
      size !== undefined ? {width: size, height: size} : undefined;

    if (isMono) {
      return createElement('span', {
        ...rest,
        'aria-hidden': true,
        'data-mod-icon': 'mono',
        className: cn(
          'inline-block shrink-0 bg-current',
          size === undefined && 'h-4 w-4',
          className,
        ),
        style: {
          ...dim,
          ...(color ? {color} : undefined),
          maskImage: `url("${uri}")`,
          WebkitMaskImage: `url("${uri}")`,
          maskRepeat: 'no-repeat',
          WebkitMaskRepeat: 'no-repeat',
          maskPosition: 'center',
          WebkitMaskPosition: 'center',
          maskSize: 'contain',
          WebkitMaskSize: 'contain',
          ...style,
        },
      });
    }

    return createElement('img', {
      ...rest,
      src: uri,
      alt: '',
      'aria-hidden': true,
      'data-mod-icon': 'image',
      draggable: false,
      className: cn(
        'inline-block shrink-0 rounded-[4px] object-contain',
        size === undefined && 'h-4 w-4',
        className,
      ),
      style: {
        ...dim,
        ...style,
      },
    });
  }) as unknown as LucideIcon;

  if (customModIconCache.size >= MAX_CUSTOM_ICON_CACHE) {
    customModIconCache.clear();
  }

  customModIconCache.set(raw, CustomModIcon);

  return CustomModIcon;
}

/**
 * Resolves a mod's icon (either a host-validated custom SVG/PNG/WebP data URI or any
 * Lucide kebab-case icon name) to a renderable icon component; falls back to `BlocksIcon`.
 */
export function modIcon(name?: string): LucideIcon {
  if (!name) return BlocksIcon;
  const trimmed = name.trim();
  if (!trimmed) return BlocksIcon;

  const custom = makeCustomModIcon(trimmed);
  if (custom) return custom;

  const key = trimmed.toLowerCase();

  return (
    (Object.hasOwn(MOD_ICON_ALIASES, key)
      ? MOD_ICON_ALIASES[key]
      : undefined) ??
    lucideIcon(key) ??
    BlocksIcon
  );
}

/** Subscribes to active mod UI contributions and live ctx.emit events from the host. */
export function useModUi(enabled = true): ModUiContextValue {
  const [snapshot, setSnapshot] = useState<ModUiSnapshot>(EMPTY_MOD_UI);
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [dismissedBanners, setDismissedBanners] = useState(NONE_DISMISSED);
  const listenersRef = useRef(
    new Map<string, Set<(payload: ModEventPayload) => void>>(),
  );

  const slotKeyRef = useRef('');

  const slotKey = (snap: ModUiSnapshot) =>
    [
      ...snap.panels.map(
        p => `p:${p.modId}:${p.id}:${p.title}:${p.railPage ?? ''}:${p.version}`,
      ),
      ...snap.railPages.map(
        p =>
          `r:${p.modId}:${p.id}:${p.title}:${p.leftSidebar?.mode ?? ''}:${p.version}`,
      ),
      ...(snap.artifacts ?? []).map(
        a => `a:${a.modId}:${a.id}:${a.title}:${a.version}`,
      ),
      ...Object.entries(snap.enabledWorkspaces ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([modId, ids]) => `w:${modId}:${ids.join(',')}`),
    ].join('|');

  const syncSnapshot = useCallback(
    async (forceBump: boolean) => {
      if (!enabled) return;

      try {
        const next = await host.modsUiList();
        const nextKey = slotKey(next);
        const slotsChanged = nextKey !== slotKeyRef.current;
        slotKeyRef.current = nextKey;
        setSnapshot({...EMPTY_MOD_UI, ...next});
        setDismissedBanners(old =>
          keepDismissed(old, next.composerBanners ?? []),
        );

        setLoaded(true);
        if (forceBump || slotsChanged) setRevision(r => r + 1);
      } catch {
        // Host may not be ready yet; next modsUiChanged event will sync.
      }
    },
    [enabled],
  );

  const refresh = useCallback(() => syncSnapshot(true), [syncSnapshot]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void host
      .modsUiList()
      .then(next => {
        if (!active) return;
        slotKeyRef.current = slotKey(next);
        setSnapshot({...EMPTY_MOD_UI, ...next});
        setLoaded(true);
        setRevision(r => r + 1);
      })
      .catch(() => {
        // Host may not be ready yet; next modsUiChanged event will sync.
      });

    const offUi = host.onModsUiChanged(() => {
      void syncSnapshot(false);
    });

    // Not a reason to draw every panel again: this also fires when one fails, which would only fail again.
    const offMods = host.onModsChanged(() => {
      void syncSnapshot(false);
    });

    const offEvt = host.onModEvent(payload => {
      const set = listenersRef.current.get(payload.modId);
      if (!set) return;
      for (const fn of set) fn(payload);
    });

    return () => {
      active = false;
      offUi();
      offMods();
      offEvt();
      setSnapshot(EMPTY_MOD_UI);
      setLoaded(false);
    };
  }, [enabled, syncSnapshot]);

  const subscribeEvent = useCallback(
    (modId: string, fn: (payload: ModEventPayload) => void) => {
      let set = listenersRef.current.get(modId);

      if (!set) {
        set = new Set();
        listenersRef.current.set(modId, set);
      }

      set.add(fn);

      return () => {
        const cur = listenersRef.current.get(modId);
        if (!cur) return;
        cur.delete(fn);
        if (cur.size === 0) listenersRef.current.delete(modId);
      };
    },
    [],
  );

  const dismissBanner = useCallback(
    (key: string) => setDismissedBanners(old => new Set(old).add(key)),
    [],
  );

  return useMemo(
    () => ({
      snapshot: enabled ? snapshot : EMPTY_MOD_UI,
      loaded: enabled ? loaded : true,
      revision: enabled ? revision : 0,
      subscribeEvent,
      refresh,
      dismissedBanners,
      dismissBanner,
    }),
    [
      enabled,
      snapshot,
      loaded,
      revision,
      subscribeEvent,
      refresh,
      dismissedBanners,
      dismissBanner,
    ],
  );
}
