import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

/** Distros managed by Docker Desktop that are not interactive user environments. */
const IGNORED_DISTROS = new Set(['docker-desktop', 'docker-desktop-data']);

export interface WslDistro {
  /** Distro name as registered in WSL (e.g. `Ubuntu`, `Ubuntu-24.04`). */
  name: string;
  /** Current state (`Running`, `Stopped`, etc.). */
  state: string;
  /** WSL architecture version (1 or 2). */
  version: 1 | 2;
  /** Whether this is the user's default WSL distro (`*`). */
  isDefault: boolean;
  /** Only WSL 2 is supported (real Linux kernel for Bubblewrap, inotify, and native ext4 git speed). */
  supported: boolean;
  /** Actionable guidance when `supported` is false (WSL 1). */
  upgradeHint?: string;
}

export interface WslPathRef {
  distro: string;
  linuxPath: string;
}

/**
 * Decodes `wsl.exe` output, which is UTF-16LE by default on Windows unless `WSL_UTF8=1` is honored.
 * Strips BOMs and embedded NUL bytes safely so parsing works regardless of Windows build.
 */
export function decodeWslOutput(raw: string | Buffer): string {
  if (Buffer.isBuffer(raw)) {
    // Detect UTF-16LE by BOM or NUL-interleaved ASCII bytes.
    const looksUtf16 =
      (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) ||
      (raw.length >= 4 && raw[1] === 0x00 && raw[3] === 0x00);

    const text = raw.toString(looksUtf16 ? 'utf16le' : 'utf8');

    return text.replace(/^\uFEFF/, '').replaceAll('\u0000', '');
  }

  return raw.replace(/^\uFEFF/, '').replaceAll('\u0000', '');
}

/**
 * Parses `wsl.exe -l -v` output into structured distros:
 * - Filters out Docker Desktop internal distros (`docker-desktop`, `docker-desktop-data`).
 * - Marks WSL 2 as supported and WSL 1 as unsupported with an explicit `wsl --set-version` upgrade hint.
 */
export function parseWslList(raw: string | Buffer): WslDistro[] {
  const text = decodeWslOutput(raw);
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length <= 1) return [];

  const distros: WslDistro[] = [];

  // Skip the header row ("NAME STATE VERSION").
  for (const line of lines.slice(1)) {
    const match = /^\s*(\*?)\s*(\S.*?)\s{2,}(\S+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;

    const isDefault = match[1] === '*';
    const name = match[2]!.trim();
    const state = match[3]!.trim();
    const version = Number(match[4]);

    if (!name || IGNORED_DISTROS.has(name.toLowerCase())) continue;
    if (version !== 1 && version !== 2) continue;

    const supported = version === 2;

    distros.push({
      name,
      state,
      version,
      isDefault,
      supported,
      ...(supported
        ? {}
        : {
            upgradeHint: `${name} is using WSL 1, which is not supported. Upgrade it with "wsl --set-version ${name} 2" or open the project as a native Windows folder.`,
          }),
    });
  }

  return distros;
}

/**
 * Recognizes Windows UNC paths pointing into a WSL distro (`\\wsl.localhost\Ubuntu\home\me\app`
 * or legacy `\\wsl$\Ubuntu\home\me\app`) and extracts `{distro, linuxPath}` so the workspace
 * runs natively inside WSL 2 instead of crossing the slow 9P bridge.
 */
export function parseWslUncPath(winPath: string): WslPathRef | null {
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\/]+)(.*)$/i.exec(
    winPath.trim(),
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

/** Converts a `{distro, linuxPath}` reference into its Windows `\\wsl.localhost` UNC path. */
export function toWslUncPath(distro: string, linuxPath: string): string {
  const clean = linuxPath.replace(/^\/+/, '').replaceAll('/', '\\');

  return clean
    ? `\\\\wsl.localhost\\${distro}\\${clean}`
    : `\\\\wsl.localhost\\${distro}`;
}

const WSL_GIT_LOCALE_SCRIPT =
  'if [ -n "${LC_ALL:-}" ]; then export LC_CTYPE="$LC_ALL"; fi; unset LC_ALL; export LC_MESSAGES=C LANGUAGE=C; exec "$@"';

/**
 * Wraps a `git` invocation for WSL so messages stay in C/English while preserving any inherited `LC_ALL`
 * character locale as `LC_CTYPE` inside the distro.
 */
export function wslLocaleGitArgs(args: readonly string[]): string[] {
  return ['sh', '-c', WSL_GIT_LOCALE_SCRIPT, '--', 'git', ...args];
}

/**
 * Detects a Windows drive mounted inside WSL (`/mnt/c/Users/me/app`) and returns the equivalent
 * native Windows path (`C:\Users\me\app`), so we can steer users away from slow 9P mounts.
 */
export function parseWslWindowsMount(linuxPath: string): string | null {
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(linuxPath.trim());
  if (!match) return null;
  const drive = match[1]!.toUpperCase();
  const rest = (match[2] ?? '').replaceAll('/', '\\').replace(/\\+$/, '');

  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

/** Lists installed WSL distros on Windows; returns an empty array off Windows or when WSL is unavailable. */
export async function listWslDistros(
  platform: NodeJS.Platform = process.platform,
): Promise<WslDistro[]> {
  if (platform !== 'win32') return [];

  try {
    const {stdout} = await execFileAsync('wsl.exe', ['-l', '-v'], {
      encoding: 'buffer',
      timeout: 5_000,
      windowsHide: true,
      env: {...process.env, WSL_UTF8: '1'},
    });

    return parseWslList(stdout);
  } catch {
    return [];
  }
}
