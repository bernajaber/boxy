import {randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {BUNDLE_EXTENSION} from '@n8n-werk/protocol/host-api/thread-bundle';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {type DesktopShell, requireDesktop} from '../env';
import {currentBranch, git} from '../git/git';
import {exportableRemote, refreshRepoIdentities} from '../git/repo-identity';
import {
  buildThreadExport,
  finishExport,
  type PreparedExport,
} from '../thread-bundle/export';
import {
  importPreview,
  importThreadBundle,
  matchImportProjects,
  type ReadBundle,
  readThreadBundle,
} from '../thread-bundle/import';
import {threadContext} from './thread-handlers';

type BundleHandlers = Pick<
  Handlers,
  | 'prepareThreadExport'
  | 'saveThreadExport'
  | 'readThreadExport'
  | 'discardThreadExport'
  | 'openThreadImport'
  | 'importThread'
  | 'discardThreadImport'
>;

/** How many prepared exports or opened imports are held at once; older ones are dropped. */
const HELD = 4;

const FILTER = {name: 'Boxy thread', extensions: [BUNDLE_EXTENSION]};

async function pickBundle(desktop: DesktopShell): Promise<Uint8Array | null> {
  if (!desktop.pickOpenFile)
    throw new Error('Opening files needs the desktop app.');
  const path = await desktop.pickOpenFile(FILTER);

  return path ? readFile(path) : null;
}

/** Exporting a thread to a `.loopthread` file, and importing one as a new thread. */
export function bundleHandlers(ctx: AppContext): BundleHandlers {
  const exports = new Held<PreparedExport>();
  const imports = new Held<{bundle: ReadBundle; source: 'file' | 'devhub'}>();

  return {
    async prepareThreadExport(threadId) {
      const meta = ctx.store.thread(threadId);
      if (!meta) throw new Error('Thread not found.');
      // turn.finished reaches clients before the final save reaches storage.
      await ctx.threads.flush(threadId);
      const prepared = await buildThreadExport(
        {
          store: ctx.store,
          settings: ctx.settings,
          catalog: ctx.catalog,
          mcp: ctx.mcp.view(),
          runSecrets: ctx.mcp.secretValues?.(),
          memory: ctx.memory,
          homeDir: ctx.env.homeDir,
          dataDir: ctx.env.dataDir,
          app: {
            version: ctx.env.app?.version ?? 'dev',
            os: process.platform,
            arch: process.arch,
            ...(ctx.env.app?.electron && {electron: ctx.env.app.electron}),
          },
          context: () => threadContext(ctx, threadId),
          repo: repoState,
        },
        threadId,
      );

      return {token: exports.add(prepared), ...prepared.summary};
    },

    async readThreadExport(token) {
      const prepared = exports.get(token);
      exports.drop(token);

      return finishExport(prepared, undefined);
    },

    async saveThreadExport(token, note) {
      const prepared = exports.get(token);
      const desktop = requireDesktop(ctx.env);
      if (!desktop.pickSaveFile)
        throw new Error('Saving files needs the desktop app.');
      const path = await desktop.pickSaveFile(
        join(
          ctx.env.homeDir,
          'Desktop',
          `${fileName(prepared.summary.title)}.${BUNDLE_EXTENSION}`,
        ),
        FILTER,
        'Export thread',
      );

      if (!path) return null;
      await writeFile(path, await finishExport(prepared, note));
      exports.drop(token);
      ctx.telemetry?.track('thread_bundle_used', {action: 'exported'});
      desktop.showItemInFolder(path);

      return path;
    },

    discardThreadExport(token) {
      exports.drop(token);
    },

    async openThreadImport(source) {
      const desktop = requireDesktop(ctx.env);
      const bytes =
        source === 'devhub'
          ? await desktop.takeDevHubImport?.()
          : await pickBundle(desktop);

      if (!bytes) return null;
      const bundle = readThreadBundle(bytes, source);
      await refreshRepoIdentities(ctx.store).catch(() => {});
      const matchedProjectIds = matchImportProjects(
        ctx.store.workspaces,
        bundle.manifest.repos,
      );

      return importPreview(
        ctx.settings,
        bundle,
        imports.add({bundle, source: source ?? 'file'}),
        matchedProjectIds,
      );
    },

    async importThread(token, workspaceId) {
      const {bundle, source} = imports.get(token);
      const meta = await importThreadBundle(
        {store: ctx.store, settings: ctx.settings, homeDir: ctx.env.homeDir},
        bundle,
        workspaceId,
      );

      imports.drop(token);
      ctx.telemetry?.track('thread_bundle_used', {
        action: 'imported',
        source,
      });

      ctx.activate(meta.workspaceId, meta.id);
    },

    discardThreadImport(token) {
      imports.drop(token);
    },
  };
}

/** Values held between two calls by a token the client gets, a few at a time. */
class Held<T> {
  private readonly items = new Map<string, T>();

  add(value: T): string {
    const token = randomUUID();
    this.items.set(token, value);

    for (const old of this.items.keys()) {
      if (this.items.size <= HELD) break;
      this.items.delete(old);
    }

    return token;
  }

  get(token: string): T {
    const value = this.items.get(token);
    if (!value) throw new Error('This has expired. Start again.');

    return value;
  }

  drop(token: string): void {
    this.items.delete(token);
  }
}

/** Where a folder's repository stands, or null when it isn't one. */
async function repoState(dir: string): Promise<{
  branch: string | null;
  commit: string | null;
  remote: string | null;
} | null> {
  const [commit, branch, origin] = await Promise.all([
    git(dir, ['rev-parse', '--verify', 'HEAD']).catch(() => null),
    currentBranch(dir),
    git(dir, ['remote', 'get-url', 'origin']).catch(() => ''),
  ]);

  const remote = exportableRemote(origin);
  if (!commit && !remote) return null;

  return {branch, commit: commit ? commit.trim() : null, remote};
}

/** The thread's title as a file name: no separators or characters Finder or Explorer refuse. */
function fileName(title: string): string {
  const safe = [...title]
    .map(c => (c.charCodeAt(0) < 32 || '/\\:*?"<>|'.includes(c) ? ' ' : c))
    .join('');

  return safe.replace(/\s+/g, ' ').trim().slice(0, 80) || 'thread';
}
