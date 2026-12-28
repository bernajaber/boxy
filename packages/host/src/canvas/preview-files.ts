import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {copyFile} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';

import {APP_DATA_DIR, LEGACY_APP_DATA_DIR} from '@n8n-werk/protocol/constants';
import type {Sandbox} from '@n8n-werk/sandbox';

/** Where threads build pages in a new project folder; ignored by git through the .gitignore the app puts there. */
export const PAGES_DIR = posix.join(APP_DATA_DIR, 'pages');

/** The project's folder from when the app was called Rokura; it moves to `.n8n-werk` the first time it's used. */
const LEGACY_DIR = '.rokura';

/**
 * Picks the per-project data folder: `.n8n-werk` for new projects, or an existing `.n8n-loop` kept in place so
 * existing repos and in-flight threads don't split pages across two folders.
 */
function projectAppDataDir(projectDir: string): string {
  if (
    !existsSync(join(projectDir, APP_DATA_DIR)) &&
    existsSync(join(projectDir, LEGACY_APP_DATA_DIR))
  ) {
    return LEGACY_APP_DATA_DIR;
  }

  return APP_DATA_DIR;
}

/** Relative pages folder for `projectDir` (`.n8n-werk/pages` or legacy `.n8n-loop/pages`). */
export function projectPagesDir(projectDir: string): string {
  return posix.join(projectAppDataDir(projectDir), 'pages');
}

function moveIfFree(from: string, to: string): void {
  if (existsSync(to) || !existsSync(from)) return;

  try {
    renameSync(from, to);
  } catch {
    // Left where it is; new pages go to the new folder.
  }
}

function migrateProjectFolder(projectDir: string): string {
  const dataDir = projectAppDataDir(projectDir);

  if (dataDir === APP_DATA_DIR) {
    moveIfFree(join(projectDir, LEGACY_DIR), join(projectDir, APP_DATA_DIR));
  }

  const pagesDir = join(dataDir, 'pages');
  moveIfFree(join(projectDir, dataDir, 'previews'), join(projectDir, pagesDir));

  return pagesDir;
}

/** The folder one thread's pages are built in, inside a project folder. */
export const threadPagesRoot = (
  projectDir: string,
  threadId: string,
): string => {
  const pagesDir = migrateProjectFolder(projectDir);

  return join(projectDir, pagesDir, threadId);
};

/** What the pages folder's .gitignore says. */
export const PAGES_GITIGNORE =
  "# Pages Boxy's agent builds: scratch files, never committed.\n*\n";

/** Keeps the pages folder out of git: its .gitignore ignores everything in it, itself included. */
export function ensurePagesIgnored(projectDir: string): void {
  const pagesDir = migrateProjectFolder(projectDir);
  const file = join(projectDir, pagesDir, '.gitignore');
  if (existsSync(file)) return;
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, PAGES_GITIGNORE);
}

/** Whether `child` is `parent` or inside it. Both should be absolute and symlink-resolved. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);

  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

const MAX_SYMLINK_DEPTH = 40;

/**
 * The real path of something that may not exist yet, resolving as much of it as does — including dangling symlinks and
 * canonical filesystem casing on macOS/Windows.
 */
export function realish(p: string, depth = 0): string {
  try {
    // realpathSync.native resolves symlinks, canonical APFS casing on macOS, and Windows 8.3 short names.
    return realpathSync.native(p);
  } catch {
    // A dangling symlink fails realpathSync with ENOENT even though the link itself exists; follow its target so
    // containment checks see where it actually points instead of treating it as a plain folder inside the parent.
    if (depth < MAX_SYMLINK_DEPTH) {
      try {
        const link = lstatSync(p, {throwIfNoEntry: false});

        if (link?.isSymbolicLink()) {
          const target = readlinkSync(p);
          const base = realish(dirname(p), depth + 1);

          return realish(resolve(base, target), depth + 1);
        }
      } catch {
        // Fall through to parent resolution on ELOOP, ENOTDIR, or concurrent removal.
      }
    }

    const parent = dirname(p);

    return parent === p ? p : join(realish(parent, depth), basename(p));
  }
}

const SNAPSHOT_LIMITS = {maxBytes: 50 * 1024 * 1024, maxFiles: 5000};

/**
 * Copies a built preview to where it's kept with the thread, replacing an earlier copy. Symlinks are skipped, so a
 * preview can't pull in files from outside its folder; a folder too large to keep throws.
 */
export async function snapshotFolder(
  src: string,
  dest: string,
  limits = SNAPSHOT_LIMITS,
): Promise<number> {
  const files: string[] = [];
  let bytes = 0;

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const path = join(dir, entry.name);

      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        bytes += lstatSync(path).size;
        files.push(relative(src, path));

        if (files.length > limits.maxFiles) {
          throw new Error(
            `The page's folder has more than ${limits.maxFiles} files; build only what the page needs.`,
          );
        }
      }
    }
  };

  walk(src);

  if (bytes > limits.maxBytes) {
    const mb = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`;
    throw new Error(
      `The page's folder is ${mb(bytes)}, over the ${mb(limits.maxBytes)} limit.`,
    );
  }

  rmSync(dest, {recursive: true, force: true});

  for (const file of files) {
    mkdirSync(dirname(join(dest, file)), {recursive: true});
    await copyFile(join(src, file), join(dest, file));
  }

  return files.length;
}

/**
 * Like `snapshotFolder`, for a folder on another machine (a cloud sandbox) that's only reachable through its shell.
 * Only regular files are copied, never through a symlink, and the limits are checked there before anything is sent.
 */
export async function snapshotRemoteFolder(
  sandbox: Pick<Sandbox, 'run'>,
  src: string,
  dest: string,
  limits = SNAPSHOT_LIMITS,
): Promise<number> {
  // The first line is the file count and total bytes; then each file is its path on one line and its base64 on the next.
  const script = `set -e
cd "$1"
n=$(find . -type f | wc -l)
b=$(find . -type f -exec cat {} + | wc -c)
echo "$n $b"
if [ "$n" -gt "$2" ] || [ "$b" -gt "$3" ]; then exit 0; fi
find . -type f | while IFS= read -r f; do printf '%s\\n' "$f"; base64 < "$f" | tr -d '\\n'; echo; done`;

  const res = await sandbox.run(
    'sh',
    ['-c', script, 'sh', src, String(limits.maxFiles), String(limits.maxBytes)],
    {cwd: src, timeoutMs: 300_000, maxBuffer: limits.maxBytes * 2},
  );

  if (res.exitCode !== 0)
    throw new Error(
      `Couldn't read the page's folder: ${(res.stderr || res.stdout).trim()}`,
    );
  const lines = res.stdout.split('\n');
  const [count, bytes] = (lines[0] ?? '').trim().split(/\s+/).map(Number);

  if (count! > limits.maxFiles)
    throw new Error(
      `The page's folder has more than ${limits.maxFiles} files; build only what the page needs.`,
    );

  if (bytes! > limits.maxBytes) {
    const mb = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`;
    throw new Error(
      `The page's folder is ${mb(bytes!)}, over the ${mb(limits.maxBytes)} limit.`,
    );
  }

  const files: {rel: string; data: Buffer}[] = [];

  for (let i = 1; i + 1 < lines.length; i += 2) {
    const rel = lines[i]!.replace(/^\.\//, '');
    if (!rel || !isInside(dest, join(dest, rel))) continue;
    files.push({rel, data: Buffer.from(lines[i + 1]!, 'base64')});
  }

  rmSync(dest, {recursive: true, force: true});

  for (const {rel, data} of files) {
    mkdirSync(dirname(join(dest, rel)), {recursive: true});
    writeFileSync(join(dest, rel), data);
  }

  return files.length;
}

export const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
};

/** Puts a script first in the page's head, before anything of the page's own runs. */
export function injectScript(html: string, script: string): string {
  const tag = `<script>${script}</script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head)
    return (
      html.slice(0, head.index + head[0].length) +
      tag +
      html.slice(head.index + head[0].length)
    );
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);

  return doctype
    ? doctype[0] + tag + html.slice(doctype[0].length)
    : tag + html;
}
