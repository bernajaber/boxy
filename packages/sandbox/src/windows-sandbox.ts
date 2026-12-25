import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {WINDOWS_SANDBOX_CS} from './windows-sandbox-source.mjs';

export {WINDOWS_SANDBOX_CS};

export interface WindowsSandboxOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  readOnlyMounts: boolean;
}

const HELPER_HASH = createHash('sha256')
  .update(WINDOWS_SANDBOX_CS)
  .digest('hex')
  .slice(0, 12);

const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

let cachedHelperPath: string | undefined;
let cachedLowTempDir: string | undefined;

export function findCsc(): string | undefined {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ...CSC_CANDIDATES,
  ];

  return candidates.find(p => existsSync(p));
}

function bundledHelperPath(): string | undefined {
  const fromEnv = process.env.WERK_WIN_SANDBOX_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const resourcesPath = (process as NodeJS.Process & {resourcesPath?: string})
    .resourcesPath;

  if (resourcesPath) {
    const candidate = path.join(
      resourcesPath,
      'win-sandbox',
      'werk-win-sandbox.exe',
    );

    if (existsSync(candidate)) return candidate;
  }

  return undefined;
}

/**
 * Returns the path to `werk-win-sandbox.exe`, preferring the build-time bundled binary
 * and falling back to an atomic one-time compilation via .NET Framework `csc.exe` in dev/tests.
 */
export function ensureWindowsSandboxHelper(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedHelperPath && existsSync(cachedHelperPath)) return cachedHelperPath;

  const bundled = bundledHelperPath();

  if (bundled) {
    cachedHelperPath = bundled;

    return bundled;
  }

  const cacheDir = path.join(tmpdir(), `werk-win-sandbox-${HELPER_HASH}`);
  const exePath = path.join(cacheDir, 'werk-win-sandbox.exe');

  if (existsSync(exePath)) {
    cachedHelperPath = exePath;

    return exePath;
  }

  const csc = findCsc();
  if (!csc) return undefined;

  const nonce = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const tmpCs = path.join(cacheDir, `werk-win-sandbox-${nonce}.cs`);
  const tmpExe = path.join(cacheDir, `werk-win-sandbox-${nonce}.exe`);

  try {
    mkdirSync(cacheDir, {recursive: true});
    writeFileSync(tmpCs, WINDOWS_SANDBOX_CS, 'utf8');
    execFileSync(
      csc,
      ['/nologo', '/optimize+', '/target:exe', `/out:${tmpExe}`, tmpCs],
      {stdio: 'ignore', windowsHide: true, timeout: 30_000},
    );

    if (existsSync(tmpExe)) {
      try {
        renameSync(tmpExe, exePath);
      } catch {
        // Another concurrent caller may have already placed exePath.
      }
    }

    if (existsSync(exePath)) {
      cachedHelperPath = exePath;

      return exePath;
    }
  } catch {
    // Do not permanently cache transient compilation failures.
  } finally {
    try {
      unlinkSync(tmpCs);
    } catch {}

    try {
      unlinkSync(tmpExe);
    } catch {}
  }

  return undefined;
}

export function windowsSandboxAvailable(): boolean {
  if (process.platform !== 'win32') return false;

  return Boolean(bundledHelperPath() || findCsc());
}

/** Dedicated Low-Integrity temp directory so read-only commands still have a writable TEMP/TMP. */
function ensureLowIntegrityTempDir(): string {
  if (cachedLowTempDir && existsSync(cachedLowTempDir)) {
    return cachedLowTempDir;
  }

  const dir = path.join(tmpdir(), 'werk-low-tmp');
  mkdirSync(dir, {recursive: true});

  try {
    execFileSync('icacls', [dir, '/setintegritylevel', '(OI)(CI)L'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
  } catch {
    // Best-effort: if icacls fails, the dir still exists for standard temp usage.
  }

  cachedLowTempDir = dir;

  return dir;
}

/** Builds the argument list passed to `werk-win-sandbox.exe`. */
export function windowsSandboxArgs(
  command: string,
  cwd: string,
  readOnlyMounts: boolean,
): string[] {
  return [readOnlyMounts ? 'ro' : 'rw', cwd, command];
}

export function spawnWindowsSandbox(
  command: string,
  opts: WindowsSandboxOptions,
): ChildProcess {
  const helper = ensureWindowsSandboxHelper();

  if (!helper) {
    throw new Error(
      'Windows sandbox helper is unavailable (bundled binary and .NET csc.exe both missing).',
    );
  }

  const env: NodeJS.ProcessEnv = {...opts.env};

  if (opts.readOnlyMounts) {
    const lowTmp = ensureLowIntegrityTempDir();
    env.TEMP = lowTmp;
    env.TMP = lowTmp;
  }

  return spawn(
    helper,
    windowsSandboxArgs(command, opts.cwd, opts.readOnlyMounts),
    {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
}
