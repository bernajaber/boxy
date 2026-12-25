import {type ChildProcess, spawn} from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  fstatSync,
} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

import {machineEnv} from './env.ts';
import type {NetworkMode} from './seatbelt.ts';

// AppRun probes both candidates before Electron starts. Never accept a path
// from the environment or search PATH (which can include workspace tools).
function bubblewrapPath() {
  if (process.env.LOOP_BWRAP === 'unavailable') throw new Error(LINUX_HELP);
  if (process.env.LOOP_BWRAP === 'bundled')
    return path.join(
      path.dirname(process.execPath),
      'resources/bubblewrap/bwrap',
    );

  return '/usr/bin/bwrap';
}

export function bubblewrapAvailable(): boolean {
  return (
    process.platform === 'linux' &&
    process.env.LOOP_BWRAP !== 'unavailable' &&
    existsSync(bubblewrapPath())
  );
}

export const LINUX_HELP =
  'Linux sandbox could not start. Check Bash and libcap, or install system Bubblewrap (0.9+). Check that your system permits unprivileged user namespaces. The command was not retried outside the sandbox.';

// Electron can leave non-CLOEXEC files and sockets on descriptors above stderr.
// Close them before executing any user code. The command itself is a positional
// argument, never interpolated into this fixed, privileged-mode Bash script.
const CLOSE_INHERITED = [
  'for file in /proc/self/fd/*; do',
  '  fd=${file##*/}',
  '  if ((fd > 2)); then exec {fd}>&-; fi',
  'done',
  'exec "$@"',
].join('\n');

function marker(file: string): string {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 8192) return '';

    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}

// A repository-controlled gitdir must never grant access by itself. Only expose
// the `.git` of a linked worktree whose record there points back, and never what
// that record's `commondir` names: a sandboxed command can change it.
export function worktreeMetadata(root: string): string | undefined {
  try {
    const file = path.join(root, '.git');
    const ref = /^gitdir: (.+)$/.exec(marker(file));
    if (!ref?.[1]) return;
    const dir = realpathSync(path.resolve(root, ref[1]));
    const common = path.dirname(path.dirname(dir));
    if (
      path.basename(common) !== '.git' ||
      path.basename(path.dirname(dir)) !== 'worktrees'
    )
      return;
    const back = marker(path.join(dir, 'gitdir'));
    if (back && path.resolve(dir, back) === file) return common;
  } catch {
    // Ordinary folders and unrecognized Git layouts get no additional mounts.
  }

  return;
}

export interface BubblewrapFolders {
  readonly mounts: readonly string[];
  readonly allowed?: readonly string[];
  readonly readOnly?: readonly string[];
  readonly readOnlyFiles?: readonly string[];
}

function isMissingDirError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

// Bind the opened directory rather than resolving a potentially swapped symlink
// a second time in the child. Bubblewrap consumes these descriptors at setup.
function bindDir(
  args: string[],
  fds: number[],
  dir: string,
  readOnly: boolean,
) {
  let fd: number;

  try {
    fd = openSync(
      dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (err) {
    if (!isMissingDirError(err)) throw err;
    if (readOnly) return;
    // A skipped writable bind could make mkdir -p succeed in private tmpfs
    // instead of persisting the command's output on the host.
    throw new Error(
      'Sandbox folder missing or changed: ' +
        dir +
        '. Restore the folder on the host or remove the stale folder approval before retrying.',
      {cause: err},
    );
  }

  fds.push(fd);
  if (readlinkSync('/proc/self/fd/' + fd) !== dir)
    throw new Error('Sandbox folder changed: ' + dir);
  args.push(
    readOnly ? '--ro-bind-fd' : '--bind-fd',
    String(2 + fds.length),
    dir,
  );
}

// Mount only host-selected regular files. Deleted logs and linked settings are
// not a reason to expose their parent directory or follow a replacement link.
function bindFile(args: string[], fds: number[], file: string) {
  let fd: number;

  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (err) {
    if (
      isMissingDirError(err) ||
      (err as NodeJS.ErrnoException).code === 'ELOOP'
    )
      return;
    throw err;
  }

  if (!fstatSync(fd).isFile() || readlinkSync('/proc/self/fd/' + fd) !== file) {
    closeSync(fd);

    return;
  }

  fds.push(fd);
  args.push('--ro-bind-fd', String(2 + fds.length), file);
}

function mountFolders(
  args: string[],
  fds: number[],
  folders: BubblewrapFolders,
) {
  const writable = new Set([...folders.mounts, ...(folders.allowed ?? [])]);
  const readOnly = new Set<string>();

  for (const root of writable) {
    if (root === '/')
      throw new Error(
        'Cannot expose the filesystem root as a sandbox workspace',
      );
    const git = worktreeMetadata(root);
    if (
      git &&
      ![...writable].some(dir => git === dir || git.startsWith(dir + path.sep))
    )
      readOnly.add(git);
  }

  for (const dir of folders.readOnly ?? []) {
    if (dir === '/')
      throw new Error(
        'Cannot expose the filesystem root as a sandbox workspace',
      );
    if (!writable.has(dir)) readOnly.add(dir);
  }

  // Keep common toolchains available without sharing the entire home directory,
  // host credentials, desktop session sockets or the host's temporary files.
  for (const name of [
    '.nvm/versions/node',
    '.local/bin',
    '.cargo/bin',
    '.rustup/toolchains',
    '.bun/bin',
    '.local/share/pnpm',
  ]) {
    const dir = path.join(homedir(), name);
    if (existsSync(dir) && realpathSync(dir) === dir && !writable.has(dir))
      readOnly.add(dir);
  }

  const appDir = process.env.APPDIR;

  if (appDir && path.isAbsolute(appDir) && existsSync(appDir)) {
    const real = realpathSync(appDir);
    if (!writable.has(real)) readOnly.add(real);
  }

  for (const dir of [...readOnly, ...writable].sort(
    (a, b) => a.length - b.length,
  )) {
    bindDir(args, fds, dir, !writable.has(dir));
  }

  bindFile(args, fds, path.join(homedir(), '.rustup/settings.toml'));
  for (const file of folders.readOnlyFiles ?? []) bindFile(args, fds, file);
}

// Bind-mount symlinked /etc/resolv.conf targets that live outside /etc
// (systemd-resolved under /run/ and WSL 2's generated file under /mnt/wsl/),
// without exposing arbitrary host paths such as /mnt/c/.
export function resolvConfBindTarget(resolvedPath: string): string | undefined {
  if (
    resolvedPath.startsWith('/run/') ||
    resolvedPath.startsWith('/mnt/wsl/')
  ) {
    return resolvedPath;
  }

  return undefined;
}

/** Runs a shell command, or a program given as its path and arguments, inside Bubblewrap. */
export function spawnBubblewrap(
  command: string | readonly string[],
  folders: BubblewrapFolders,
  cwd: string,
  network: NetworkMode,
  stdin: 'ignore' | 'pipe' = 'ignore',
): ChildProcess {
  const binary = bubblewrapPath();
  if (!existsSync(binary) || !existsSync('/bin/bash'))
    throw new Error(LINUX_HELP);
  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--cap-drop',
    'ALL',
  ];

  // A network namespace is all-or-nothing. Never widen Git-only to full access.
  if (network === 'full') args.push('--share-net');

  for (const dir of [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/opt',
    '/etc',
    '/nix',
  ]) {
    args.push('--ro-bind-try', dir, dir);
  }

  args.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/run',
    '--dir',
    homedir(),
  );

  if (network === 'full' && existsSync('/etc/resolv.conf')) {
    const dns = resolvConfBindTarget(realpathSync('/etc/resolv.conf'));
    if (dns) args.push('--ro-bind', dns, dns);
  }

  const fds: number[] = [];

  try {
    mountFolders(args, fds, folders);
    args.push(
      '--chdir',
      cwd,
      '--',
      '/bin/bash',
      '--noprofile',
      '--norc',
      '-epc',
      CLOSE_INHERITED,
      'loop',
      ...(typeof command === 'string' ? ['/bin/bash', '-c', command] : command),
    );

    return spawn(binary, args, {
      cwd: '/',
      detached: true,
      env: machineEnv(process.env, {
        TMPDIR: '/tmp',
        HOME: homedir(),
        SHELL: '/bin/bash',
        // The default store lives inside the read-only pnpm toolchain.
        // pnpm 11+ reads PNPM_CONFIG_*; older releases use npm_config_*.
        PNPM_CONFIG_STORE_DIR: '/tmp/pnpm-store',
        PNPM_CONFIG_CACHE_DIR: '/tmp/pnpm-cache',
        npm_config_store_dir: '/tmp/pnpm-store',
        npm_config_cache_dir: '/tmp/pnpm-cache',
      }),
      stdio: [stdin, 'pipe', 'pipe', ...fds],
    });
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
