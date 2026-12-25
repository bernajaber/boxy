/**
 * What the watch thread runs: `fs.watch` for each folder it's told to open, by id. dir-watch.ts starts it and is the
 * only one that talks to it. It imports nothing but Node, so an app that bundles the host builds it as a small program
 * of its own (the desktop app's electron.vite.config.ts, the CLI's scripts/build.mjs).
 *
 * Names with one of `ignore` among their folders never leave the thread, so churn in node_modules and the like costs
 * the host's own thread nothing.
 */
import {type FSWatcher, lstatSync, readdirSync, watch} from 'node:fs';
import {join, relative} from 'node:path';
import {parentPort} from 'node:worker_threads';

/** To the thread: watch a folder under `id`, or without `open` stop watching it. */
export interface ToWatchThread {
  id: number;
  open?: {dir: string; recursive: boolean; ignore?: readonly string[]};
}

/** From the thread: a change in a watched folder, or a watch that couldn't start or broke (it's closed by then). */
export type WatchEventType = 'change' | 'rename';

export type FromWatchThread =
  | {id: number; name: string | null; eventType?: WatchEventType}
  | {id: number; failed: true};

if (!parentPort) throw new Error('dir-watch-thread runs as a thread only.');
const port = parentPort;
interface WatchEntry {
  map: Map<string, FSWatcher>;
  dead: boolean;
}

const watchers = new Map<number, WatchEntry>();
const post = (message: FromWatchThread) => port.postMessage(message);

/** Upper bound on per-directory inotify handles opened by a single pruned Linux watcher. */
const MAX_LINUX_DIR_WATCHES = 4096;

const close = (id: number) => {
  const entry = watchers.get(id);
  if (!entry) return;
  entry.dead = true;
  watchers.delete(id);

  for (const w of entry.map.values()) {
    try {
      w.close();
    } catch {}
  }
};

const ignored = (name: string, ignore: ReadonlySet<string>) =>
  ignore.size > 0 && name.split(/[\\/]/).some(part => ignore.has(part));

const isWatchLimitError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;

  return code === 'ENOSPC' || code === 'EMFILE';
};

port.on('message', ({id, open}: ToWatchThread) => {
  if (!open) {
    close(id);

    return;
  }

  close(id);

  const ignore = new Set(open.ignore);
  const entry: WatchEntry = {map: new Map<string, FSWatcher>(), dead: false};
  watchers.set(id, entry);

  const failed = () => {
    if (entry.dead) return;
    close(id);
    post({id, failed: true});
  };

  try {
    if (process.platform === 'linux' && open.recursive && ignore.size > 0) {
      // On Linux, Node's recursive fs.watch registers inotify watches on every subdirectory including node_modules
      // and .git, exhausting fs.inotify.max_user_watches. Walk the tree pruning ignored segments instead, and
      // dynamically attach/detach watchers when subdirectories are created or removed.
      const {map} = entry;

      const detachSubtree = (dir: string) => {
        const prefix = dir.endsWith('/') ? dir : `${dir}/`;

        for (const [key, w] of map) {
          if (key === dir || key.startsWith(prefix)) {
            map.delete(key);

            try {
              w.close();
            } catch {}
          }
        }
      };

      const attachTree = (startDir: string, emitExisting: boolean): boolean => {
        const stack = [startDir];

        while (stack.length > 0 && !entry.dead) {
          const dir = stack.pop()!;
          if (map.has(dir)) continue;

          if (map.size >= MAX_LINUX_DIR_WATCHES) {
            failed();

            return false;
          }

          const isRoot = dir === open.dir;
          const relDir = relative(open.dir, dir);
          let w: FSWatcher;

          try {
            w = watch(dir, {recursive: false}, (eventType, name) => {
              if (entry.dead) return;
              const full = name
                ? relDir
                  ? join(relDir, name)
                  : name
                : relDir || null;

              if (full && ignored(full, ignore)) return;
              post({id, name: full, eventType});

              if (eventType === 'rename' && name) {
                const childPath = join(dir, name);

                try {
                  const st = lstatSync(childPath);

                  if (st.isDirectory() && !st.isSymbolicLink()) {
                    // Detach any stale watcher bound to a deleted inode before re-attaching on recreate.
                    detachSubtree(childPath);
                    attachTree(childPath, true);
                  } else {
                    // Directory was replaced by a regular file or symlink; detach any stale watcher.
                    detachSubtree(childPath);
                  }
                } catch {
                  // Directory or file was removed; clean up any watcher on that subtree.
                  detachSubtree(childPath);
                }
              }
            });
          } catch (err) {
            if (isRoot || isWatchLimitError(err)) {
              failed();

              return false;
            }

            // Skip transient or unreadable subdirectories below root without killing the whole watch.
            continue;
          }

          w.on('error', err => {
            if (entry.dead) return;

            if (isRoot || isWatchLimitError(err)) {
              failed();
            } else if (map.get(dir) === w) {
              detachSubtree(dir);
            }
          });

          map.set(dir, w);

          try {
            for (const ent of readdirSync(dir, {withFileTypes: true})) {
              if (ent.isSymbolicLink() || ignore.has(ent.name)) continue;
              const childPath = join(dir, ent.name);

              if (ent.isDirectory()) {
                stack.push(childPath);
              } else if (emitExisting) {
                const relFile = relative(open.dir, childPath);
                post({id, name: relFile, eventType: 'rename'});
              }
            }
          } catch {}
        }

        return !entry.dead;
      };

      attachTree(open.dir, false);
    } else {
      const watcher = watch(
        open.dir,
        {recursive: open.recursive},
        (eventType, name) => {
          if (entry.dead) return;
          if (name && ignored(name, ignore)) return;
          post({id, name, eventType});
        },
      );

      watcher.on('error', failed);
      entry.map.set(open.dir, watcher);
    }
  } catch {
    failed();
  }
});
