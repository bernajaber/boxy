import {fileUrlToPath, isWindowsDrivePath} from '../lib/paths';

/** "src/app.ts:42:7" or "src/app.ts#L42" names the file src/app.ts. */
export const stripLocation = (text: string) =>
  text.replace(/(?::\d+){1,2}$|#L\d+(?:-L?\d+)?$/, '');

/**
 * Whether text could be a file path: one word with a slash or a file extension, and not a URL.
 * Only a guess; the file is looked up before it is shown as openable.
 */
export function looksLikePath(text: string): boolean {
  const path = stripLocation(text.trim());
  if (
    !path ||
    path.length > 1024 ||
    /[\s`'"<>|*?]/.test(path) ||
    /^[a-z][\w+.-]*:\/\//i.test(path)
  )
    return false;

  return (
    path.includes('/') ||
    path.includes('\\') ||
    /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(path)
  );
}

/**
 * Whether inline code is just a web address to open: one http(s) URL and nothing else. One on this computer
 * (localhost, 127.x, ::1) is a value to paste, such as an OAuth callback, so it stays code.
 */
export function openableUrl(text: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;

  try {
    const host = new URL(text).hostname;

    return !(
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host.startsWith('127.')
    );
  } catch {
    return false;
  }
}

/** A local path from a link's href, or null for web and mail links. */
export function hrefPath(href: string | undefined): string | null {
  if (!href || href.startsWith('#')) return null;

  if (href.startsWith('file://')) {
    return fileUrlToPath(href);
  }

  // Treat Windows drive letters (C:\... or C:/...) as local paths rather than URI schemes.
  if (!isWindowsDrivePath(href) && /^[a-z][\w+.-]*:/i.test(href)) return null;

  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** The directory of a Markdown file, so relative images and links resolve beside it. */
export interface MarkdownBase {
  /** Workspace folder name (mount name), when known. */
  folder?: string;
  /** Directory of the Markdown file relative to `folder`, e.g. `.n8n-loop/evidence/run` or `""`. */
  dir: string;
  /** Changes when the thread or file reloads, so cached workspace images refresh. */
  cacheKey?: string;
}

/** The parent directory of a POSIX-style relative path, or "" for a top-level file. */
export function parentDir(path: string): string {
  const cut = path.lastIndexOf('/');

  return cut < 0 ? '' : path.slice(0, cut);
}

const LOCATION_SUFFIX = /((?::\d+){1,2}|#L\d+(?:-L?\d+)?)$/;

/** Normalizes POSIX path segments; returns null if `..` escapes above the root. */
function normalizePosix(path: string): string | null {
  const out: string[] = [];

  for (const part of path.split(/[\\/]/)) {
    if (!part || part === '.') continue;

    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }

  return out.join('/');
}

/**
 * Resolves a local Markdown path (from `hrefPath`) into candidate workspace paths to look up in order.
 * Relative paths resolve against `base.dir` first, with a folder-root fallback for repo-root-relative links.
 */
export function resolveMarkdownPaths(
  rawPath: string,
  base?: MarkdownBase,
): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];

  const loc = LOCATION_SUFFIX.exec(trimmed)?.[1] ?? '';
  const withoutLoc = loc ? trimmed.slice(0, -loc.length) : trimmed;
  // Drop query strings (?raw=1) and non-line fragments (#section) before looking up on disk.
  const clean = withoutLoc.replace(/[?#].*$/, '');
  if (!clean) return [];

  if (!base) return [clean + loc];

  const qualify = (rel: string) =>
    base.folder ? `${base.folder}/${rel}` : rel;

  const candidates: string[] = [];

  const push = (p: string) => {
    const withLoc = p + loc;
    if (!candidates.includes(withLoc)) candidates.push(withLoc);
  };

  if (isWindowsDrivePath(clean) || clean.startsWith('\\\\')) {
    push(clean);

    return candidates;
  }

  if (clean.startsWith('/')) {
    // In Markdown, a leading slash usually means repo-root-relative (/docs/logo.png); keep the raw path as a fallback
    // for genuine absolute workspace paths (/Users/..., /workspace/...).
    const stripped = normalizePosix(clean.replace(/^\/+/, ''));
    if (stripped) push(qualify(stripped));
    push(clean);

    return candidates;
  }

  const joined = base.dir ? `${base.dir}/${clean}` : clean;
  const resolved = normalizePosix(joined);
  if (resolved) push(qualify(resolved));

  // If the link wasn't explicitly ./ or ../, also allow folder-root-relative paths (e.g. apps/desktop/src/app.tsx).
  if (base.dir && !clean.startsWith('./') && !clean.startsWith('../')) {
    const rootRel = normalizePosix(clean);
    if (rootRel) push(qualify(rootRel));
  }

  return candidates;
}

/** Label for revealing a file or folder in the platform's file manager. */
export function revealLabel(platform?: string): string {
  if (platform === 'darwin') return 'Reveal in Finder';
  if (platform === 'win32') return 'Show in Explorer';

  return 'Show in folder';
}
