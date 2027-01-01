import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, createReadStream, existsSync} from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdtemp,
  rename,
  rm,
} from 'node:fs/promises';
import {dirname, isAbsolute, join, posix} from 'node:path';

import type {UpdateDownloadedEvent} from 'electron-updater';

/** electron-updater's AppImage installer unlinks the running image before moving the download.
 * Instead do all fallible file work while the app is still usable, preserving the launch path. */
export async function installAppImage(
  image: string,
  update: UpdateDownloadedEvent,
  relaunch: (image: string) => void,
): Promise<void> {
  if (!isAbsolute(image) || !(await lstat(image)).isFile()) {
    throw new Error('Expected an absolute path to a regular AppImage file.');
  }

  await access(image, constants.W_OK);
  // Creating the private staging directory also tests directory permissions and guarantees a local rename.
  const dir = await mkdtemp(join(dirname(image), '.werk-update-'));
  const staged = join(dir, 'new.AppImage');
  const backup = join(dir, 'previous.AppImage');
  let keepBackup = false;

  try {
    await copyFile(update.downloadedFile, staged);
    // The cache can change between update-downloaded and the user clicking Install.
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(staged)) hash.update(chunk);

    if (hash.digest('base64') !== update.sha512) {
      throw new Error(
        'AppImage update checksum mismatch. Check for updates again.',
      );
    }

    await chmod(staged, 0o755);
    await access(staged, constants.X_OK);

    // Portable drives may support atomic rename but not hard links.
    try {
      await link(image, backup);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS')
        throw error;
      await copyFile(image, backup, constants.COPYFILE_EXCL);
    }

    await rename(staged, image);

    try {
      relaunch(image);
    } catch (error) {
      try {
        await rename(backup, image);
      } catch {
        keepBackup = true;
        throw new Error(
          `Relaunch failed. Recover the previous AppImage from ${backup}`,
          {cause: error},
        );
      }

      throw error;
    }
  } finally {
    if (!keepBackup)
      await rm(dir, {recursive: true, force: true}).catch(() => undefined);
  }
}

/** Longest the relaunched AppImage waits for this process to exit before starting anyway. */
const RELAUNCH_WAIT_S = 60;

/**
 * Starts the AppImage at `image` again once this process has exited.
 *
 * Electron's `app.relaunch()` cannot relaunch an AppImage on Linux: it spawns its `--type=relauncher` helper via
 * Chromium's `base::LaunchProcess` with `allow_new_privs = false`, setting `PR_SET_NO_NEW_PRIVS`. Child processes
 * inherit that bit, which strips setuid from `fusermount` so the new AppImage fails to mount with `Operation not
 * permitted` (silently, since Electron's relauncher redirects stdio to `/dev/null`). Spawning a detached `/bin/sh`
 * directly avoids `no_new_privs` and survives both the quit and a closed terminal.
 */
export function relaunchAppImage(
  image: string,
  args: readonly string[] = [],
): void {
  // Prefer /bin/bash when present: bash supports multi-digit `exec N>&-` so every inherited FD >= 3 (including the
  // AppImage FUSE keep-alive pipe and any non-CLOEXEC sockets) is closed. POSIX /bin/sh (dash) only accepts single-
  // digit FD redirections and parses `exec 10>&-` as `exec "10"`, so fall back to closing [3-9] there.
  const useBash = existsSync('/bin/bash');
  const shell = useBash ? '/bin/bash' : '/bin/sh';
  const closeFds = useBash
    ? 'for f in /proc/$$/fd/*; do f=${f##*/}; case $f in [012]|*[!0-9]*) ;; *) eval "exec $f>&-" 2>/dev/null ;; esac; done; '
    : 'for f in /proc/$$/fd/*; do f=${f##*/}; case $f in [3-9]) eval "exec $f>&-";; esac; done; ';

  const child = spawn(
    shell,
    [
      '-c',
      closeFds +
        'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt "$2" ]; do sleep 1; i=$((i + 1)); done; shift 2; exec "$@"',
      'werk-relaunch',
      String(process.pid),
      String(RELAUNCH_WAIT_S),
      image,
      ...args,
    ],
    {
      detached: true,
      stdio: 'ignore',
      cwd: launchDir(),
      env: launchEnv(process.env),
    },
  );

  child.on('error', error =>
    console.error('Boxy: could not relaunch the AppImage:', error),
  );

  child.unref();
}

/** Where the user started the AppImage from, as the AppImage runtime records it; else the home folder. */
function launchDir(): string | undefined {
  const owd = process.env.OWD;
  if (owd && isAbsolute(owd) && existsSync(owd)) return owd;
  const home = process.env.HOME;

  return home && isAbsolute(home) && existsSync(home) ? home : undefined;
}

/**
 * The environment the user started the AppImage with: without the old mount's paths and the variables the AppImage
 * runtime, AppRun and Electron set for this run, which the new image sets again for its own.
 */
export function launchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = {...env};
  const appDir = env.APPDIR;

  if (appDir) {
    for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS']) {
      const value = next[key];
      if (value === undefined) continue;
      const kept = value
        .split(posix.delimiter)
        .filter(p => p !== appDir && !p.startsWith(appDir + '/'));

      if (kept.length) next[key] = kept.join(posix.delimiter);
      else delete next[key];
    }
  }

  for (const key of ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD', 'LOOP_BWRAP'])
    delete next[key];

  // Electron sets its own desktop name on Linux and keeps the user's here.
  if (env.ORIGINAL_XDG_CURRENT_DESKTOP !== undefined) {
    next.XDG_CURRENT_DESKTOP = env.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete next.ORIGINAL_XDG_CURRENT_DESKTOP;
  }

  return next;
}
