import {execFile} from 'node:child_process';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import {basename, delimiter, dirname, join} from 'node:path';

import type {Handlers} from '@n8n-werk/host';
import type {CliInstallStatus} from '@n8n-werk/protocol/host-api/ipc';
import {app} from 'electron';

/** Where `boxy` goes: on every Mac's PATH through `/etc/paths`, as VS Code's `code` does. */
const CLI_LINK_PATH = '/usr/local/bin/boxy';

/** The app's launcher for its agent CLI, inside the bundle (`resources/bin/boxy`, shipped by electron-builder.yml). */
const LAUNCHER = 'bin/boxy';

/**
 * Runs as root, with the paths as `$1`… so no path is ever pasted into the script. `-n` replaces a link to a folder
 * rather than writing into it.
 */
const INSTALL_SCRIPT = '/bin/mkdir -p "$3" && /bin/ln -sfn "$1" "$2"';

/** Removes the link only while it's still this app's, read again as root. */
const UNINSTALL_SCRIPT =
  'if [ "$(/usr/bin/readlink "$2")" = "$1" ]; then /bin/rm -f "$2"; fi';

/** AppleScript's "User canceled." at the password prompt. */
const USER_CANCELED = '(-128)';

/** The password prompt was dismissed: nothing ran. */
export class AdminCancelled extends Error {}

export interface CliInstallEnv {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  inApplications: boolean;
  /** This app's launcher, which the link points to. */
  launcher: string;
  /** Where the link goes. */
  target: string;
  /** The login shell's PATH, which a new terminal searches. */
  searchPath: () => string | undefined;
  /** Runs `script` with `args` as `$1`… as root, after the system's password prompt; rejects with `AdminCancelled`. */
  runAsAdmin: (script: string, args: string[]) => Promise<void>;
}

/** `boxy` on PATH: what's there, and putting this app's link there or taking it off. */
interface CliInstall {
  status(): CliInstallStatus;
  /** Rejects, with nothing written, when something else is there and `replace` is false. */
  install(replace: boolean): Promise<CliInstallStatus>;
  /** Rejects, with nothing removed, when what's there isn't this app's link. */
  uninstall(): Promise<CliInstallStatus>;
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

/** A write the user's account can't make, so it takes a password. */
const needsAdmin = (err: unknown) =>
  errorCode(err) === 'EACCES' || errorCode(err) === 'EPERM';

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);

    return !lstatSync(realpathSync(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Puts `boxy` on PATH as a link to this app's launcher, so it runs the agent CLI that ships in the app and follows it
 * through updates. Every call ends by reading the disk again, so callers show what's there, not what was meant.
 */
export function cliInstall(env: CliInstallEnv): CliInstall {
  const {launcher, target} = env;

  function unavailable(): CliInstallStatus | undefined {
    if (env.platform !== 'darwin')
      return {state: 'unavailable', reason: 'not-mac'};
    if (!env.isPackaged) return {state: 'unavailable', reason: 'not-packaged'};

    // A link into a DMG or a translocated copy breaks when it's ejected or moved.
    if (!env.inApplications)
      return {state: 'unavailable', reason: 'not-in-applications'};

    return undefined;
  }

  /** The first `boxy` a new terminal finds before the target, when it isn't the target. */
  function shadowedBy(): string | undefined {
    const commandName = basename(target);

    for (const dir of env.searchPath()?.split(delimiter) ?? []) {
      if (!dir) continue;
      const found = join(dir, commandName);
      if (found === target || dir === dirname(target)) return undefined;
      if (isExecutableFile(found)) return found;
    }

    return undefined;
  }

  function status(): CliInstallStatus {
    const off = unavailable();
    if (off) return off;

    let link: string | undefined;

    try {
      if (lstatSync(target).isSymbolicLink()) link = readlinkSync(target);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return {state: 'missing', path: target};
      throw err;
    }

    if (link !== launcher)
      return {state: 'other', path: target, ...(link && {target: link})};
    const shadow = shadowedBy();

    return {
      state: 'installed',
      path: target,
      ...(shadow && {shadowedBy: shadow}),
    };
  }

  async function asAdmin(script: string, args: string[], action: string) {
    try {
      await env.runAsAdmin(script, args);
    } catch (err) {
      if (err instanceof AdminCancelled)
        throw new Error(`${action} cancelled.`);
      throw new Error(
        `${action} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** `ln -sfn` as this user: a new link beside the target, renamed over it, so `boxy` is never missing midway. */
  function link(): void {
    const temp = `${target}.${process.pid}.tmp`;
    mkdirSync(dirname(target), {recursive: true});
    rmSync(temp, {force: true});
    symlinkSync(launcher, temp);

    try {
      renameSync(temp, target);
    } catch (err) {
      rmSync(temp, {force: true});
      throw err;
    }
  }

  async function install(replace: boolean): Promise<CliInstallStatus> {
    const before = status();

    if (before.state === 'unavailable')
      throw new Error(`Boxy can't install ${target} (${before.reason}).`);
    if (before.state === 'installed') return before;

    if (before.state === 'other') {
      if (lstatSync(target).isDirectory())
        throw new Error(`${target} is a folder, so Boxy won't replace it.`);
      if (!replace)
        throw new Error(`${target} already exists. Replace it to install.`);
    }

    try {
      link();
    } catch (err) {
      if (!needsAdmin(err)) throw err;
      await asAdmin(
        INSTALL_SCRIPT,
        [launcher, target, dirname(target)],
        'Installation',
      );
    }

    return status();
  }

  async function uninstall(): Promise<CliInstallStatus> {
    const before = status();
    if (before.state === 'missing' || before.state === 'unavailable')
      return before;
    if (before.state === 'other')
      throw new Error(`${target} isn't Boxy's, so it stays.`);

    try {
      unlinkSync(target);
    } catch (err) {
      if (!needsAdmin(err)) throw err;
      await asAdmin(UNINSTALL_SCRIPT, [launcher, target], 'Uninstall');
    }

    return status();
  }

  return {status, install, uninstall};
}

/**
 * Runs `script` as root through the system's password prompt. AppleScript quotes each argument itself (`quoted
 * form of`), so paths with spaces, like `n8n Werk.app`, pass through whole.
 */
function runAsAdmin(script: string, args: string[]): Promise<void> {
  const apple = [
    'on run argv',
    'set cmd to "/bin/sh -c " & quoted form of item 1 of argv & " boxy"',
    'repeat with arg in rest of argv',
    'set cmd to cmd & " " & quoted form of arg',
    'end repeat',
    'do shell script cmd with administrator privileges',
    'end run',
  ].flatMap(line => ['-e', line]);

  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/osascript',
      [...apple, script, ...args],
      (err, _out, stderr) => {
        if (!err) return resolve();
        reject(
          stderr.includes(USER_CANCELED)
            ? new AdminCancelled()
            : new Error(stderr.trim() || err.message),
        );
      },
    );
  });
}

type CliInstallHandlers = Pick<
  Handlers,
  'cliInstallStatus' | 'installCli' | 'uninstallCli'
>;

export function cliInstallHandlers(): CliInstallHandlers {
  const command = () =>
    cliInstall({
      platform: process.platform,
      isPackaged: app.isPackaged,
      inApplications:
        process.platform === 'darwin' && app.isInApplicationsFolder(),
      launcher: join(process.resourcesPath, LAUNCHER),
      target: CLI_LINK_PATH,
      // Main adopts the login shell's PATH at startup (index.ts), so this is what a new terminal searches.
      searchPath: () => process.env.PATH,
      runAsAdmin,
    });

  return {
    cliInstallStatus: () => command().status(),
    installCli: replace => command().install(replace),
    uninstallCli: () => command().uninstall(),
  };
}
