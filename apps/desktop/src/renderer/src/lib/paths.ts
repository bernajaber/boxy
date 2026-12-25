/** Whether `path` begins with a Windows drive letter (e.g. `C:\\foo` or `C:/foo`). */
export function isWindowsDrivePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}

/** Whether `path` is an absolute local filesystem path (POSIX, Windows drive, or UNC/WSL share). */
export function isAbsoluteLocalPath(path: string): boolean {
  return (
    path.startsWith('/') || isWindowsDrivePath(path) || path.startsWith('\\\\')
  );
}

/** Splits a POSIX or Windows path into non-empty segments. */
export function splitPath(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean);
}

/** Returns the last non-empty segment of a POSIX or Windows path, or `fallback` if empty. */
export function pathBaseName(path: string, fallback = ''): string {
  const parts = splitPath(path);

  return parts.at(-1) ?? fallback;
}

/**
 * Decodes a `file://` URL into a local path, stripping the leading `/` that URL parsers put
 * before Windows drive letters (`file:///C:/Users/me` -> `C:/Users/me`) and preserving
 * UNC/WSL hostnames (`file://wsl.localhost/Ubuntu/home/me` -> `\\\\wsl.localhost\\Ubuntu\\home\\me`).
 */
export function fileUrlToPath(href: string): string | null {
  if (!href.startsWith('file://')) return null;

  try {
    const parsed = new URL(href);
    const decoded = decodeURIComponent(parsed.pathname);
    if (!decoded) return null;

    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return `\\\\${parsed.hostname}${decoded.replaceAll('/', '\\')}`;
    }

    return decoded.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  } catch {
    return null;
  }
}

/** Extracts `{distro, linuxPath}` from a Windows WSL UNC path for UI badges and display. */
export function parseWslUncDisplay(
  path: string | undefined,
): {distro: string; linuxPath: string} | null {
  if (!path) return null;
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\/]+)(.*)$/i.exec(
    path.trim(),
  );

  if (!match) return null;
  const distro = match[1]!;
  const rest = (match[2] ?? '').replaceAll('\\', '/');
  const linuxPath = rest ? (rest.startsWith('/') ? rest : `/${rest}`) : '/';

  return {
    distro,
    linuxPath: linuxPath.length > 1 ? linuxPath.replace(/\/+$/, '') : linuxPath,
  };
}
