import {readFileSync} from 'node:fs';
import {release as osRelease} from 'node:os';

import type {TelemetryDistribution} from './events.ts';

const SAFE_DISTRO_ID = /^[a-z0-9._-]{1,32}$/;
const COARSE_VERSION = /^(\d{1,4})(?:\.(\d{1,4}))?/;

export interface TelemetryOsInfo {
  os_version?: string;
  os_distro?: string;
  distribution?: TelemetryDistribution;
}

export interface DetectNodeOsInfoOptions {
  platform?: NodeJS.Platform | string;
  /** OS version string (e.g. Electron's `process.getSystemVersion()`). */
  systemVersion?: string;
  /** Kernel / OS release string (defaults to `os.release()`). */
  release?: string;
  /** Contents of `/etc/os-release` (pass `null` to skip reading disk). */
  osReleaseContent?: string | null;
  /** Process environment variables (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Whether this is a packaged desktop app. Omit for non-desktop runtimes (e.g. cloud-server). */
  isPackaged?: boolean;
  /** macOS App Store build flag (`process.mas`). */
  mas?: boolean;
  /** Windows Store / MSIX build flag (`process.windowsStore`). */
  windowsStore?: boolean;
}

let cachedLinuxOsRelease: string | null | undefined;

function readLinuxOsRelease(): string | null {
  if (cachedLinuxOsRelease !== undefined) return cachedLinuxOsRelease;

  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      cachedLinuxOsRelease = readFileSync(file, 'utf8');

      return cachedLinuxOsRelease;
    } catch {
      // Try next standard path.
    }
  }

  cachedLinuxOsRelease = null;

  return null;
}

function unquoteOsReleaseValue(raw: string): string {
  const trimmed = raw.trim();

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }

  return trimmed;
}

/** Extracts normalized `ID` and coarse `VERSION_ID` from an `/etc/os-release` file. */
export function parseLinuxOsRelease(content: string): {
  os_distro?: string;
  os_version?: string;
} {
  let id: string | undefined;
  let versionId: string | undefined;

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('ID=')) {
      const candidate = unquoteOsReleaseValue(trimmed.slice(3)).toLowerCase();
      if (SAFE_DISTRO_ID.test(candidate)) id = candidate;
    } else if (trimmed.startsWith('VERSION_ID=')) {
      const raw = unquoteOsReleaseValue(trimmed.slice(11));
      const match = COARSE_VERSION.exec(raw);

      if (match) {
        versionId = match[2] ? `${match[1]}.${match[2]}` : match[1];
      }
    }
  }

  return {
    ...(id ? {os_distro: id} : {}),
    ...(versionId ? {os_version: versionId} : {}),
  };
}

function parseWindowsVersion(version: string): string | undefined {
  const parts = version.trim().split('.');
  const major = Number(parts[0]);
  const minor = Number(parts[1] ?? 0);
  const build = Number(parts[2] ?? 0);

  if (!Number.isFinite(major) || major <= 0) return undefined;

  if (major === 10 && minor === 0) {
    return Number.isFinite(build) && build >= 22000 ? '11' : '10';
  }

  return Number.isFinite(minor) ? `${major}.${minor}` : String(major);
}

function parseCoarseMajorMinor(version: string): string | undefined {
  const match = COARSE_VERSION.exec(version.trim());
  if (!match) return undefined;

  return match[2] ? `${match[1]}.${match[2]}` : match[1];
}

function detectDistribution(options: {
  platform: string;
  isPackaged: boolean;
  env: Record<string, string | undefined>;
  mas: boolean;
  windowsStore: boolean;
}): TelemetryDistribution {
  if (!options.isPackaged) return 'dev';

  if (options.platform === 'darwin') {
    return options.mas ? 'mas' : 'dmg';
  }

  if (options.platform === 'win32') {
    return options.windowsStore ? 'msix' : 'nsis';
  }

  if (options.platform === 'linux') {
    if (options.env.APPIMAGE) return 'appimage';
    if (options.env.FLATPAK_ID) return 'flatpak';
    if (options.env.SNAP) return 'snap';

    return 'linux-other';
  }

  return 'dev';
}

function readElectronSystemVersion(): string | undefined {
  const proc = process as NodeJS.Process & {
    getSystemVersion?: () => string;
  };

  try {
    return typeof proc.getSystemVersion === 'function'
      ? proc.getSystemVersion()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detects coarse, privacy-safe OS metadata for Node / Electron processes:
 * - `os_version`: major.minor on macOS, '11'/'10' on Windows, VERSION_ID on Linux
 * - `os_distro`: normalized `ID` from `/etc/os-release` on Linux
 * - `distribution`: desktop packaging format when `isPackaged` is provided
 */
export function detectNodeOsInfo(
  options: DetectNodeOsInfoOptions = {},
): TelemetryOsInfo {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const proc = process as NodeJS.Process & {
    mas?: boolean;
    windowsStore?: boolean;
  };

  let os_version: string | undefined;
  let os_distro: string | undefined;

  if (platform === 'linux') {
    const content =
      options.osReleaseContent !== undefined
        ? options.osReleaseContent
        : readLinuxOsRelease();

    if (content) {
      const parsed = parseLinuxOsRelease(content);
      os_distro = parsed.os_distro;
      os_version = parsed.os_version;
    }
  } else if (platform === 'win32') {
    const raw =
      options.systemVersion ??
      readElectronSystemVersion() ??
      options.release ??
      osRelease();

    os_version = parseWindowsVersion(raw);
  } else if (platform === 'darwin') {
    const raw = options.systemVersion ?? readElectronSystemVersion();
    if (raw) os_version = parseCoarseMajorMinor(raw);
  }

  const distribution =
    options.isPackaged !== undefined
      ? detectDistribution({
          platform,
          isPackaged: options.isPackaged,
          env,
          mas: options.mas ?? Boolean(proc.mas),
          windowsStore: options.windowsStore ?? Boolean(proc.windowsStore),
        })
      : undefined;

  return {
    ...(os_version ? {os_version} : {}),
    ...(os_distro ? {os_distro} : {}),
    ...(distribution ? {distribution} : {}),
  };
}
