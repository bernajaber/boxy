import {type ChildProcess, spawn} from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  fstatSync,
  rmdirSync,
  unlinkSync,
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

/** True where Linux sandboxing can run: Linux, not switched off, with a Bubblewrap binary in place. */
export function bubblewrapAvailable(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.LOOP_BWRAP === 'unavailable') return false;

  try {
    return existsSync(bubblewrapPath());
  } catch {
    return false;
  }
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

    return readFileSync(fd, 'utf8').replace(/[\r\n]+$/, '');
  } finally {
    closeSync(fd);
  }
}

export interface WorktreeWritableMetadata {
  readonly common: string;
  readonly worktreeDir: string;
  /** Safe directories inside `.git` needed for staging/committing in the active worktree. */
  readonly writableDirs: readonly string[];
  /** Existing files or directories inside `writableDirs` that must remain read-only (e.g. packfiles, sibling branch refs/reflogs). */
  readonly readOnlyPaths: readonly string[];
  /** Sensitive files inside `worktreeDir` (`commondir`, `gitdir`, `config.worktree`, `config.worktree.lock`) that must remain read-only even if absent. */
  readonly protectedWorktreeFiles: readonly string[];
}

function isRegularFileNoFollow(file: string): boolean {
  const stat = lstatSync(file, {throwIfNoEntry: false});

  return Boolean(stat?.isFile());
}

function isAbsentOrRegularFile(file: string): boolean {
  const stat = lstatSync(file, {throwIfNoEntry: false});

  return stat === undefined || stat.isFile();
}

function attachedBranchRef(worktreeDir: string): string | undefined {
  try {
    const head = marker(path.join(worktreeDir, 'HEAD'));
    const match = /^ref: (refs\/heads\/.+)$/.exec(head);
    const ref = match?.[1];
    if (!ref || ref.includes('\0') || ref.includes('\\')) return undefined;
    const parts = ref.split('/');
    if (parts.some(p => !p || p === '.' || p === '..')) return undefined;

    return ref;
  } catch {
    return undefined;
  }
}

function siblingEntriesInDir(dir: string, allowedName: string): string[] {
  try {
    const allowedLock = `${allowedName}.lock`;

    return readdirSync(dir)
      .filter(name => name !== allowedName && name !== allowedLock)
      .map(name => path.join(dir, name));
  } catch {
    return [];
  }
}

// A repository-controlled gitdir must never grant access by itself. Only expose
// the `.git` of a linked worktree whose record there points back, and never what
// that record's `commondir` names: a sandboxed command can change it.
export function worktreeWritableMetadata(
  root: string,
): WorktreeWritableMetadata | undefined {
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
    if (!back || path.resolve(dir, back) !== file) return;

    const commondirFile = path.join(dir, 'commondir');
    const gitdirFile = path.join(dir, 'gitdir');
    const configWorktreeFile = path.join(dir, 'config.worktree');
    const configWorktreeLockFile = path.join(dir, 'config.worktree.lock');

    // Fail closed if any sensitive worktree pointer is missing or non-regular,
    // or if config.worktree / config.worktree.lock is a symlink or directory.
    if (
      !isRegularFileNoFollow(commondirFile) ||
      !isRegularFileNoFollow(gitdirFile) ||
      !isAbsentOrRegularFile(configWorktreeFile) ||
      !isAbsentOrRegularFile(configWorktreeLockFile)
    ) {
      return;
    }

    const writableDirs: string[] = [];
    const readOnlyPaths: string[] = [];

    const objectsDir = path.join(common, 'objects');

    if (lstatSync(objectsDir, {throwIfNoEntry: false})?.isDirectory()) {
      writableDirs.push(objectsDir);

      for (const protectedSub of ['pack', 'info']) {
        const subPath = path.join(objectsDir, protectedSub);

        if (lstatSync(subPath, {throwIfNoEntry: false})?.isDirectory()) {
          readOnlyPaths.push(subPath);
        }
      }
    }

    const branchRef = attachedBranchRef(dir);

    if (branchRef) {
      const branchBase = path.basename(branchRef);
      const refDir = path.dirname(path.join(common, branchRef));

      if (lstatSync(refDir, {throwIfNoEntry: false})?.isDirectory()) {
        writableDirs.push(refDir);
        readOnlyPaths.push(...siblingEntriesInDir(refDir, branchBase));
      }

      const logDir = path.dirname(path.join(common, 'logs', branchRef));

      if (lstatSync(logDir, {throwIfNoEntry: false})?.isDirectory()) {
        writableDirs.push(logDir);
        readOnlyPaths.push(...siblingEntriesInDir(logDir, branchBase));
      }
    }

    writableDirs.push(dir);

    const protectedWorktreeFiles = [
      commondirFile,
      gitdirFile,
      configWorktreeFile,
      configWorktreeLockFile,
    ];

    return {
      common,
      worktreeDir: dir,
      writableDirs,
      readOnlyPaths,
      protectedWorktreeFiles,
    };
  } catch {
    // Ordinary folders and unrecognized Git layouts get no additional mounts.
  }

  return;
}

export function worktreeMetadata(root: string): string | undefined {
  return worktreeWritableMetadata(root)?.common;
}

type IsWritable = (dir: string) => boolean;

/**
 * Where `ref` leads from the folder `from`, one part at a time as the system goes. Throws where a command could lead it
 * elsewhere: at a link or a missing folder in a writable one, or at a `..` after the name of one.
 */
function follow(
  from: string,
  ref: string,
  isWritable: IsWritable,
): string | undefined {
  const parts = ref.split('/');
  let at = ref.startsWith('/') ? '/' : from;
  let named = false;
  let links = 0;

  while (parts.length > 0) {
    const part = parts.shift();
    if (!part || part === '.') continue;

    if (part === '..') {
      if (named && isWritable(at)) throw new Error(`Not a fixed path: ${ref}`);
      at = path.dirname(at);
      continue;
    }

    named = true;
    at = path.join(at, part);
    const stat = lstatSync(at, {throwIfNoEntry: false});

    if (stat?.isSymbolicLink() && !isWritable(at) && ++links < 40) {
      const link = readlinkSync(at);
      parts.unshift(...link.split('/'));
      at = link.startsWith('/') ? '/' : path.dirname(at);
    } else if (!stat?.isDirectory()) {
      if (isWritable(at)) throw new Error(`Not a fixed path: ${ref}`);

      return;
    }
  }

  return at;
}

/** Whether `dir` holds a repository's own files, as a bare one and a `.git` do. */
const isRepository = (dir: string) =>
  ['HEAD', 'objects', 'refs'].every(name => existsSync(path.join(dir, name)));

/** The writable folders that git goes on to from `.git` to read the repository of `root`. Throws as `follow` does. */
function gitFolders(root: string, isWritable: IsWritable): string[] {
  const found: string[] = [];
  let at = root;

  for (const [name, form] of [
    ['.git', /^gitdir: (.+)$/],
    ['commondir', /^(.+)$/],
  ] as const) {
    const file = path.join(at, name);
    let ref: string | undefined;

    try {
      ref = form.exec(marker(file))?.[1];
    } catch (err) {
      if (!isMissingDirError(err)) throw err;
      // A bare repository is its own `.git`.
      if (name === '.git' && isRepository(root)) continue;

      return found;
    }

    const dir = ref ? follow(at, ref, isWritable) : file;
    if (!dir) return found;
    if (ref && isWritable(dir)) found.push(dir);
    at = dir;
  }

  return found;
}

export interface BubblewrapFolders {
  readonly mounts: readonly string[];
  readonly allowed?: readonly string[];
  /** Makes the mounts and allowed folders read-only too. */
  readonly noWrites?: boolean;
  readonly readOnly?: readonly string[];
  readonly readOnlyFiles?: readonly string[];
}

function isMissingDirError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** How many commands need each empty `.git` that stands in for a missing one. */
const standIns = new Map<string, number>();

function releaseStandIns(dirs: readonly string[]) {
  for (const dir of dirs) {
    const left = (standIns.get(dir) ?? 1) - 1;

    if (left > 0) {
      standIns.set(dir, left);
      continue;
    }

    standIns.delete(dir);

    try {
      const stat = lstatSync(dir, {throwIfNoEntry: false});

      if (stat?.isDirectory()) {
        rmdirSync(dir);
      } else if (stat?.isFile() && stat.size === 0) {
        unlinkSync(dir);
      }
    } catch {
      // Not empty or already gone.
    }
  }
}

/**
 * Opens the `.git` of an opened folder, to bind it read-only: git on the host, run by the app and the user without the
 * sandbox, starts programs that it names. All of it, because a bind on its config alone is gone once git on the host
 * replaces that file, and a missing name can't be bound. So a missing `.git` is made, empty, which git takes for none.
 */
function openGit(folder: number): number | undefined {
  const dotGit = `/proc/self/fd/${folder}/.git`;

  try {
    mkdirSync(dotGit);
  } catch {
    // Most often it exists.
  }

  try {
    return openSync(
      dotGit,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    // The user can't make one there.
    return;
  }
}

// Bind the opened directory rather than resolving a potentially swapped symlink
// a second time in the child. Bubblewrap consumes these descriptors at setup.
// A writable one is bound with its `.git` read-only, or else is read-only itself.
function bindDir(
  args: string[],
  fds: number[],
  madeUp: string[],
  dir: string,
  readOnly: boolean,
  optional: boolean,
) {
  let fd: number;

  try {
    fd = openSync(
      dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (err) {
    if (!isMissingDirError(err)) throw err;
    if (optional) return;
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
  const git = readOnly ? undefined : openGit(fd);
  args.push(
    git === undefined ? '--ro-bind-fd' : '--bind-fd',
    String(2 + fds.length),
    dir,
  );

  if (git === undefined) return;
  const dotGit = path.join(dir, '.git');
  fds.push(git);
  args.push('--ro-bind-fd', String(2 + fds.length), dotGit);

  if (
    fstatSync(git).isDirectory() &&
    readdirSync(`/proc/self/fd/${git}`).length === 0
  ) {
    madeUp.push(dotGit);
    standIns.set(dotGit, (standIns.get(dotGit) ?? 0) + 1);
  }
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

// Bind a verified safe subdirectory inside a read-only `.git` (such as objects,
// refs, logs, or the active worktree's own metadata dir) without creating a
// `.git` stand-in inside it.
function bindWritableSubdir(args: string[], fds: number[], dir: string) {
  let fd: number;

  try {
    fd = openSync(
      dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (err) {
    if (
      isMissingDirError(err) ||
      (err as NodeJS.ErrnoException).code === 'ELOOP'
    )
      return;
    throw err;
  }

  if (readlinkSync('/proc/self/fd/' + fd) !== dir) {
    closeSync(fd);

    return;
  }

  fds.push(fd);
  args.push('--bind-fd', String(2 + fds.length), dir);
}

function bindReadOnlyEntry(args: string[], fds: number[], entry: string) {
  let fd: number;

  try {
    fd = openSync(
      entry,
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

  const stat = fstatSync(fd);

  if (
    (!stat.isFile() && !stat.isDirectory()) ||
    readlinkSync('/proc/self/fd/' + fd) !== entry
  ) {
    closeSync(fd);

    return;
  }

  fds.push(fd);
  args.push('--ro-bind-fd', String(2 + fds.length), entry);
}

/**
 * Opens a protected file inside an active worktree's metadata dir for read-only binding.
 * When `createIfMissing` is true (for `config.worktree` and `config.worktree.lock`), an
 * absent file is created as an empty read-only stand-in so sandboxed commands cannot create
 * or replace it; returns false to fail closed if the path is a symlink or directory.
 */
function openProtectedWorktreeFile(
  file: string,
  createIfMissing: boolean,
  madeUp: string[],
): number | undefined {
  let created = false;
  let fd: number;

  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (err) {
    if (!createIfMissing || !isMissingDirError(err)) return undefined;

    try {
      fd = openSync(
        file,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDONLY |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        0o444,
      );

      created = true;
    } catch {
      try {
        fd = openSync(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
      } catch {
        return undefined;
      }
    }
  }

  if (!fstatSync(fd).isFile() || readlinkSync('/proc/self/fd/' + fd) !== file) {
    closeSync(fd);

    if (created) {
      try {
        unlinkSync(file);
      } catch {}
    }

    return undefined;
  }

  if (created) {
    madeUp.push(file);
    standIns.set(file, (standIns.get(file) ?? 0) + 1);
  }

  return fd;
}

/** What to bind besides the writable folders, so that commands in them can't change what git on the host reads. */
function gitBinds(
  writable: ReadonlySet<string>,
  readOnly: ReadonlySet<string>,
) {
  const gitDirs = new Set<string>();
  const between = new Set<string>();
  let traced = true;

  const isWritable = (dir: string) =>
    [...writable].some(root => dir === root || dir.startsWith(root + path.sep));

  for (const root of writable) {
    const git = worktreeMetadata(root);
    if (git && !isWritable(git)) gitDirs.add(git);

    // One of a repository's own folders, such as its hooks, and not in a worktree that is kept in there.
    for (let dir = root; dir !== '/'; dir = path.dirname(dir)) {
      if (isRepository(dir)) gitDirs.add(root);
      if (isRepository(dir) || existsSync(path.join(dir, '.git'))) break;
    }

    try {
      for (const dir of gitFolders(root, isWritable)) gitDirs.add(dir);
    } catch {
      traced = false;
    }
  }

  // A mount point can't be renamed, but a folder above it in a writable one can, and another put in its place.
  for (const p of [...writable, ...gitDirs]) {
    let above: string[] = [];

    for (let dir = path.dirname(p); isWritable(dir); dir = path.dirname(dir)) {
      if (gitDirs.has(dir) || readOnly.has(dir)) above = [];
      if (writable.has(dir)) break;
      if (path.basename(dir) === '.git') above = [];
      else above.push(dir);
    }

    for (const dir of above) between.add(dir);
  }

  return {gitDirs, between, traced};
}

function mountFolders(
  args: string[],
  fds: number[],
  madeUp: string[],
  folders: BubblewrapFolders,
) {
  const writable = new Set([...folders.mounts, ...(folders.allowed ?? [])]);
  if (writable.has('/'))
    throw new Error('Cannot expose the filesystem root as a sandbox workspace');
  const readOnly = new Set<string>();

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

  const {gitDirs, between, traced} = gitBinds(writable, readOnly);
  const dirs = new Set([...readOnly, ...gitDirs, ...writable, ...between]);

  for (const dir of [...dirs].sort((a, b) => a.length - b.length)) {
    const extra = readOnly.has(dir);
    const locked = extra || gitDirs.has(dir) || !!folders.noWrites || !traced;
    bindDir(args, fds, madeUp, dir, locked, extra);
  }

  // Allow narrow Git staging/commit writes for active linked worktrees while keeping
  // `.git` itself, `config`, `hooks`, packfiles, sibling branch refs/reflogs, explicit
  // read-only mounts, and worktree pointers/configs (`commondir`, `gitdir`,
  // `config.worktree`, `config.worktree.lock`) read-only (including absent configs).
  if (!folders.noWrites && traced) {
    const overlapsReadOnly = (target: string) =>
      [...readOnly].some(
        ro =>
          target === ro ||
          target.startsWith(ro + path.sep) ||
          ro.startsWith(target + path.sep),
      );

    const seenDirs = new Set<string>();
    const seenReadOnly = new Set<string>();

    for (const root of writable) {
      if (gitDirs.has(root)) continue;
      const meta = worktreeWritableMetadata(root);
      if (!meta || overlapsReadOnly(meta.common)) continue;

      // Open all protected worktree files first so any failure fails closed
      // before binding `worktreeDir` writable.
      const protectedFds: Array<{file: string; fd: number}> = [];
      let protectedOk = true;

      for (const file of meta.protectedWorktreeFiles) {
        if (seenReadOnly.has(file)) continue;
        const base = path.basename(file);
        const createIfMissing =
          base === 'config.worktree' || base === 'config.worktree.lock';

        const fd = openProtectedWorktreeFile(file, createIfMissing, madeUp);

        if (fd === undefined) {
          protectedOk = false;
          break;
        }

        protectedFds.push({file, fd});
      }

      if (!protectedOk) {
        for (const {fd} of protectedFds) closeSync(fd);
        continue;
      }

      for (const dir of meta.writableDirs) {
        if (seenDirs.has(dir) || overlapsReadOnly(dir)) continue;
        seenDirs.add(dir);
        bindWritableSubdir(args, fds, dir);
      }

      for (const entry of meta.readOnlyPaths) {
        if (seenReadOnly.has(entry)) continue;
        seenReadOnly.add(entry);
        bindReadOnlyEntry(args, fds, entry);
      }

      for (const {file, fd} of protectedFds) {
        seenReadOnly.add(file);
        fds.push(fd);
        args.push('--ro-bind-fd', String(2 + fds.length), file);
      }
    }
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

export function spawnBubblewrap(
  command: string,
  folders: BubblewrapFolders,
  cwd: string,
  network: NetworkMode,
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
  const madeUp: string[] = [];

  try {
    mountFolders(args, fds, madeUp, folders);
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
      '/bin/bash',
      '-c',
      command,
    );

    const child = spawn(binary, args, {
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
      stdio: ['ignore', 'pipe', 'pipe', ...fds],
    });

    // The last processes in a sandbox can outlive Bubblewrap itself for a moment.
    child.once('close', () =>
      setTimeout(releaseStandIns, 1000, madeUp).unref(),
    );

    return child;
  } catch (err) {
    releaseStandIns(madeUp);
    throw err;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
