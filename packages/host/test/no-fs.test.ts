import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

// What the host saves goes through Storage, so a database (and later the cloud) can keep it. Only these files may touch
// the disk, each for a reason that isn't the host's records: the file backend itself, blobs, git and worktrees, the
// user's own folders, or what only means something on this computer.
const ALLOWED: Record<string, string> = {
  // The file backend
  'data/file-documents.ts': 'file backend',
  'stores/durable-file.ts': 'file backend',
  'stores/file-version.ts': 'file backend',
  'stores/json-file.ts': 'file backend',
  'stores/workspace/workspace-file.ts': 'file backend',
  'stores/workspace/thread-log.ts': 'file backend',
  'data/pg/local-pg.ts':
    'database backend: manages the local embedded Postgres cluster directory and pid file',
  'data/pg/sysv-shm.ts':
    'database backend: reads Linux /proc/sysvipc/shm to verify orphaned embedded Postgres segments',
  'data/pg/open-storage.ts':
    'database backend: its folder and the mark saying it holds the newest data',
  'data/blob-store.ts': 'blobs: file-backed blob store',
  'threads/older-restart.ts':
    'this computer only: the note an older app left when it updated itself',
  'threads/process-socket.ts':
    "this computer only: a process's socket, which shows whether it is alive",
  'data/blob-sync.ts': 'blobs: syncing local data folder blobs',
  'data/snapshot.ts': 'blobs: exporting and importing data folder snapshots',
  'data/sync.ts': 'blobs: syncing local data folder records and blobs',

  // Blobs: attachments, pages, skills' folders, turn snapshots
  'threads/attachments.ts': 'blobs',
  'threads/archive-purge.ts':
    'blobs: purging expired thread files and worktrees',
  'threads/turn-history.ts': 'blobs',
  'threads/review.ts': 'blobs',
  'stores/workspace/thread-files.ts': 'blobs',
  'stores/skill-store.ts': "blobs: skills' folders the agent runs scripts from",
  'skills/skill-sources.ts':
    'git and local folders: clones skill repositories and scans local skill folders on disk',
  'mods/mod-manager.ts':
    "the user's and workspace's mod folders on disk: scans, loads, and removes local mods",
  'mods/mod-bundle.ts':
    "the user's mod folders on disk: packs and inspects .werkmod archives",
  'mods/mod-icon.ts':
    "the user's mod folders on disk: reads and validates custom SVG/PNG/WebP mod icon assets",
  'handlers/mod-handlers.ts':
    'blobs: .werkmod archives saved and opened via desktop file dialogs',
  'composition/bots.ts': "blobs: bots' attached files",
  'bots/move-automations.ts':
    "host: an older app's automations.json, moved into bots once",
  'canvas/canvas-assets.ts': 'blobs',
  'canvas/canvas-theme.ts': 'blobs',
  'canvas/code-guide.ts': 'blobs',
  'canvas/comments.ts':
    "blobs: a thread's page comments, kept next to its saved pages",
  'canvas/page.ts': 'blobs',
  'canvas/preview-cas.ts': 'blobs: content-addressed preview assets on disk',
  'canvas/preview-files.ts': 'blobs',
  'canvas/preview.ts': 'blobs',
  'thread-bundle/export.ts': 'blobs: a thread written out for the user',
  'thread-bundle/import.ts': 'blobs: a thread the user brings in',
  'handlers/bundle-handlers.ts': 'blobs: a thread written out for the user',

  // Git, worktrees and the user's folders
  'git/git-host.ts': 'git',
  'git/github-repos.ts':
    "git and the user's folders: creates new workspace folders and clones repositories to disk",
  'git/git-locks.ts': 'git',
  'git/ref-cache.ts': 'git',
  'git/thread-commit.ts': 'git',
  'git/thread-git/local.ts': 'git',
  'triggers/git-commit-watch.ts':
    'git: watches local .git refs for commit triggers',
  'worktrees/place-machine.ts': 'worktrees',
  'worktrees/thread-workspace.ts': 'worktrees',
  'worktrees/worktree-service.ts': 'worktrees',
  'stores/workspace-store.ts':
    "the project's folders: a deleted thread's pages and snapshots",
  'sources.ts': "the project's folders",
  'locate-file.ts': "the project's folders",
  'workspace/workspace-fs.ts':
    "the project's folders: LocalWorkspaceFS reads and writes project files",
  'handlers/file-handlers.ts': "the project's folders",
  'dir-watch.ts':
    "the project's folders: watched so the explorer shows changes",
  'dir-watch-thread.ts':
    "the project's folders: the thread that does the watching",
  'handlers/ports-handlers.ts':
    "the project's folders: matching a server's working folder to a checkout",
  'handlers/workspace-handlers.ts': 'the Personal folder',
  'cloud/cloud.ts': "the project's secret files, sent to its cloud machine",
  'cloud/cloud-move.ts': 'worktrees',
  'handlers/cloud-handlers.ts': 'worktrees',

  // This computer only
  'boot.ts':
    'host: reads local telemetry-disabled marker and settings.json before storage opens',
  'data-lock.ts': 'host: one app per data folder',
  'env.ts': 'host: data directory setup',
  'runtime.ts': 'host: local runtime environment and data folder',
  'host-id.ts': "host: this computer's id",
  'platform.ts': 'host',
  'browser.ts': 'host',
  'node/images.ts': 'host: an image file previewed as a data URL',
  'node/playwright-browser.ts':
    "host: the CLI browser's profile folder on this computer",
  'app-context.ts': "host: learned skills' state folder, opened to the sandbox",
  'stores/settings-store.ts':
    'host: whether the workspace folder it names exists',
  'import-sources.ts': "host: other apps' data, read once on import",
  'handlers/import-handlers.ts': "host: other apps' data, read once on import",
  'handlers/theme-handlers.ts':
    "host: the user's themes folder, which they edit by hand",
  'handlers/icon-theme-handlers.ts':
    "host: the user's icon-themes folder, which they install packs into by hand",
  'handlers/keymap-handlers.ts':
    "host: the user's keymap.json, which they edit by hand",
  'memory/memory-import.ts':
    "host: an earlier copy of the app's data, read once",
  'memory/memory-source.ts': "host: other apps' memory files, read once",
  'handlers/agent-sessions-import.ts':
    "host: other agents' session files, only read",
  'handlers/agent-sessions-scan.ts':
    "host: other agents' session files, only read",
  'data/optimize-storage.ts':
    'storage: compacts local Postgres and preview files on disk',
  'worktrees/unsaved-work.ts':
    'host: finds the git checkouts in a worktree folder before it is deleted',
  'handlers/feedback-handlers.ts':
    'host: reads local startup.log tail for opt-in feedback diagnostic reports',
};

// The file backend's own helpers count too: writing through them is writing to the disk.
const importsFs =
  /from\s+['"](?:(?:node:)?fs(?:\/promises)?|[./]*(?:stores\/)?(?:durable-file|json-file|file-version))['"]/;

const srcDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src',
);

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* sourceFiles(full);
    else if (name.endsWith('.ts')) yield full;
  }
}

test('only the file backend, blobs, git and host-only code touch the disk', () => {
  const found = [...sourceFiles(srcDir)]
    .filter(f =>
      importsFs.test(
        readFileSync(f, 'utf8').replaceAll(/^import type [^;]*;/gm, ''),
      ),
    )
    .map(f => path.relative(srcDir, f).split(path.sep).join('/'));

  assert.deepEqual(
    found.filter(f => !(f in ALLOWED)),
    [],
    'save through Storage, or add the file to ALLOWED with why it must use the disk',
  );

  assert.deepEqual(
    Object.keys(ALLOWED).filter(f => !found.includes(f)),
    [],
    'no longer uses the disk: take it off ALLOWED',
  );
});
