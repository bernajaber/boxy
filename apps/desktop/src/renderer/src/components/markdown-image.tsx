import {ImageOffIcon} from 'lucide-react';
import {type JSX, useEffect, useRef, useState} from 'react';
import type {ExtraProps} from 'react-markdown';

import {useArtifacts} from '@/features/artifacts/context';
import {WithSplitMenu} from '@/features/panes';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {hrefPath, type MarkdownBase, resolveMarkdownPaths} from './file-paths';

type CachedImage =
  | {status: 'loaded'; url: string; path: string}
  | {status: 'error'; reason?: string};

/** Bounded LRU of workspace images read for Markdown previews, avoiding repeat local/cloud reads on re-renders. */
const MAX_CACHED_IMAGES = 64;
const imageCache = new Map<string, CachedImage>();
const inflight = new Map<string, Promise<CachedImage>>();

function getCached(key: string): CachedImage | undefined {
  const hit = imageCache.get(key);
  if (!hit) return undefined;
  imageCache.delete(key);
  imageCache.set(key, hit);

  return hit;
}

function setCached(key: string, value: CachedImage): void {
  imageCache.delete(key);
  imageCache.set(key, value);

  if (imageCache.size > MAX_CACHED_IMAGES) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
}

async function fetchWorkspaceImage(
  key: string,
  candidates: string[],
): Promise<CachedImage> {
  const cached = getCached(key);
  if (cached) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const req = (async (): Promise<CachedImage> => {
    let reason: string | undefined;

    for (const candidate of candidates) {
      try {
        const artifact = await host.readFile(candidate);

        if (artifact.type === 'image') {
          const result: CachedImage = {
            status: 'loaded',
            url: artifact.url,
            path: candidate,
          };

          setCached(key, result);

          return result;
        }

        if (artifact.type === 'unsupported') reason = artifact.reason;
      } catch {
        // Try the next candidate path.
      }
    }

    const result: CachedImage = {status: 'error', reason};
    setCached(key, result);

    return result;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, req);

  return req;
}

/**
 * Renders an `<img>` inside Markdown. External URLs load directly; relative and local paths resolve against the
 * Markdown file's directory (when known) and load through `host.readFile`, working identically for local and cloud
 * workspaces.
 */
export function MarkdownImage({
  node: _node,
  src,
  alt,
  className,
  base,
  ...props
}: JSX.IntrinsicElements['img'] &
  ExtraProps & {base?: MarkdownBase}): JSX.Element | null {
  if (!src) return null;

  const localRaw = hrefPath(src);

  if (!localRaw) {
    return (
      <img
        {...props}
        src={src}
        alt={alt ?? ''}
        loading="lazy"
        className={cn(
          'my-2 block max-w-full rounded-[6px] border border-hairline-soft bg-surface',
          className,
        )}
      />
    );
  }

  const candidates = resolveMarkdownPaths(localRaw, base);
  const candidatesKey = candidates.join('\0');
  const cacheKey = `${base?.cacheKey ?? ''}\0${candidatesKey}`;

  return (
    <WorkspaceImage
      key={candidatesKey}
      {...props}
      rawPath={localRaw}
      candidatesKey={candidatesKey}
      cacheKey={cacheKey}
      alt={alt}
      className={className}
    />
  );
}

function WorkspaceImage({
  rawPath,
  candidatesKey,
  cacheKey,
  alt,
  className,
  onClick,
  title,
  ...props
}: Omit<JSX.IntrinsicElements['img'], 'src'> & {
  rawPath: string;
  candidatesKey: string;
  cacheKey: string;
}) {
  const {openFile, canSplit} = useArtifacts();

  const [state, setState] = useState<{
    key: string;
    result: CachedImage | 'pending';
  }>(() => ({
    key: cacheKey,
    result: !candidatesKey
      ? {status: 'error'}
      : (getCached(cacheKey) ?? 'pending'),
  }));

  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );

  const placeholderRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (visible || state.result !== 'pending') return;
    const el = placeholderRef.current;

    if (!el || typeof IntersectionObserver === 'undefined') {
      const frame = requestAnimationFrame(() => setVisible(true));

      return () => cancelAnimationFrame(frame);
    }

    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      {rootMargin: '400px'},
    );

    observer.observe(el);

    return () => observer.disconnect();
  }, [visible, state.result]);

  useEffect(() => {
    if (!candidatesKey) return;
    if (state.key === cacheKey && state.result !== 'pending') return;
    if (state.result === 'pending' && !visible) return;
    let live = true;

    void fetchWorkspaceImage(cacheKey, candidatesKey.split('\0')).then(res => {
      if (live) setState({key: cacheKey, result: res});
    });

    return () => {
      live = false;
    };
  }, [visible, state.key, state.result, cacheKey, candidatesKey]);

  const label = alt || rawPath;
  const imageState = state.result;

  if (imageState === 'pending') {
    return (
      <span
        ref={placeholderRef}
        className={cn(
          'my-2 inline-flex min-h-10 items-center rounded-[6px] border border-hairline-soft bg-surface-soft px-3 py-1.5 type-caption text-muted-soft',
          className,
        )}
      >
        {label}
      </span>
    );
  }

  if (imageState.status === 'error') {
    return (
      <span
        className={cn(
          'my-2 inline-flex items-center gap-1.5 rounded-[6px] border border-hairline-soft bg-surface-soft px-2.5 py-1 type-caption text-muted-ink',
          className,
        )}
        title={imageState.reason ?? `Could not load ${rawPath}`}
      >
        <ImageOffIcon size={13} className="shrink-0 text-muted-soft" />
        <span>{label}</span>
        {imageState.reason && (
          <span className="text-muted-soft">({imageState.reason})</span>
        )}
      </span>
    );
  }

  const isInline = Boolean(
    className && /\binline(?:-block)?\b/.test(className),
  );

  const image = (
    <img
      {...props}
      src={imageState.url}
      alt={alt ?? ''}
      title={title}
      className={cn(
        'block max-w-full rounded-[6px] border border-hairline-soft bg-surface shadow-(--shadow-xs)',
        !openFile && !isInline && 'my-2',
        className,
      )}
    />
  );

  if (!openFile) return image;

  return (
    <WithSplitMenu
      openLabel="Open image in tab"
      onOpen={() => openFile(imageState.path)}
      onSplit={canSplit ? edge => openFile(imageState.path, edge) : undefined}
    >
      <button
        type="button"
        title={title ?? 'Open image in tab'}
        onClick={e => {
          if (onClick) onClick(e as never);
          if (e.defaultPrevented || e.currentTarget.closest('a')) return;
          openFile(imageState.path);
        }}
        className={cn(
          'max-w-full cursor-zoom-in border-0 bg-transparent p-0 text-left focus-visible:rounded-[6px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
          isInline ? 'inline-block align-middle' : 'my-2 block',
        )}
      >
        {image}
      </button>
    </WithSplitMenu>
  );
}
