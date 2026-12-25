import {existsSync, realpathSync, statSync} from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  sep,
} from 'node:path';

import type {
  CodeMatch,
  DirEntry,
  FileArtifact,
} from '@n8n-werk/protocol/host-api/artifacts';
import type {ListDirOptions} from '@n8n-werk/protocol/host-api/inputs';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';

import type {AppContext} from '../app-context';
import {editComments, readComments} from '../canvas/comments';
import {previewHasFile} from '../canvas/preview-cas';
import {isInside} from '../canvas/preview-files';
import {standalonePage} from '../canvas/save-page';
import type {Handlers} from '../dispatcher';
import {requireDesktop} from '../env';
import {locateFile} from '../locate-file';
import {safeFileName} from '../threads/attachments';
import {
  CloudWorkspaceFS,
  LocalWorkspaceFS,
  type WorkspaceFS,
} from '../workspace/workspace-fs';

/** Whether two paths are the same file on disk, as one file under two spellings of its name is. */
function sameFile(a: string, b: string) {
  const [x, y] = [statSync(a), statSync(b)];

  return x.dev === y.dev && x.ino === y.ino;
}

/** The path with links resolved as far as it exists; a new file's folders may not exist yet. */
function realPath(p: string): string {
  if (existsSync(p)) return realpathSync(p);
  const parent = dirname(p);

  return parent === p ? p : join(realPath(parent), basename(p));
}

/**
 * Files the agent mentions in its replies, opened from the transcript, plus workspace browsing and editing.
 * Placement-agnostic operations delegate to {@link WorkspaceFS} ({@link LocalWorkspaceFS} or {@link CloudWorkspaceFS}).
 */
export function fileHandlers(
  ctx: Pick<
    AppContext,
    'store' | 'cloud' | 'env' | 'fileWatch' | 'previewStage'
  > &
    Partial<Pick<AppContext, 'userEdits' | 'bots' | 'telemetry' | 'fileIndex'>>,
): Pick<
  Handlers,
  | 'findFile'
  | 'filePath'
  | 'openFile'
  | 'pagePath'
  | 'openPage'
  | 'savePage'
  | 'listComments'
  | 'editComments'
  | 'readFile'
  | 'saveFile'
  | 'saveFileAsset'
  | 'listDir'
  | 'searchCode'
  | 'watchFiles'
  | 'unwatchFiles'
  | 'searchFiles'
  | 'warmFileSearch'
  | 'createEntry'
  | 'renamePath'
  | 'duplicatePath'
  | 'deletePath'
> {
  const {store} = ctx;

  const isCloud = (threadId: string | null) =>
    Boolean(ctx.env.cloudOnly) || store.placement(threadId) === 'cloud';

  /** Resolves the active placement's WorkspaceFS, or null when no project is open. */
  function activeWorkspaceFS(): WorkspaceFS | null {
    const workspaceId = store.activeWorkspaceId;
    if (!workspaceId || !store.workspace(workspaceId)) return null;
    const threadId = store.activeThreadId;

    if (!ctx.bots?.ofWorkspace(workspaceId) && isCloud(threadId)) {
      return new CloudWorkspaceFS(
        ctx.cloud.sandbox(workspaceId, threadId),
        ctx.previewStage,
        ctx.fileIndex,
        `cloud:${workspaceId}:${threadId ?? 'main'}`,
      );
    }

    return new LocalWorkspaceFS(
      store.mounts(workspaceId, threadId),
      ctx.previewStage,
      ctx.fileIndex,
    );
  }

  /** A folder of the open local project, given as "folder-name/rest" ("" for none): its absolute path. */
  function folderPath(path: string) {
    const workspaceId = store.activeWorkspaceId;
    if (!workspaceId || !store.workspace(workspaceId)) return undefined;
    if (isCloud(store.activeThreadId))
      throw new Error("Browsing files in a cloud thread isn't supported yet.");
    const mounts = store.mounts(workspaceId, store.activeThreadId);
    const root = mounts.find(m => m.name === path)?.path;
    const abs = root ?? locateFile(mounts, path)?.absolute;
    if (!abs) throw new Error(`${path} isn't in this project.`);

    return abs;
  }

  /**
   * Refuses a change whose folder, once links are followed, is outside the open project's folders: a link inside the
   * project to a folder elsewhere would otherwise let the file tree create, move or delete files there.
   */
  function assertInProject(abs: string, path: string) {
    const workspaceId = store.activeWorkspaceId;
    const mounts = workspaceId
      ? store.mounts(workspaceId, store.activeThreadId)
      : [];

    const real = realPath(dirname(abs));

    const inside = mounts.some(m => {
      const rel = relative(realPath(m.path), real);

      return (
        rel === '' ||
        (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
      );
    });

    if (!inside) throw new Error(`${path} isn't in this project.`);
  }

  /** The folders a local watch covers: one given as for listDir, or (for "") every folder of the open project. */
  function watchDirs(path: string) {
    const workspaceId = store.activeWorkspaceId;

    return path
      ? [{name: path, abs: folderPath(path)}]
      : workspaceId && store.workspace(workspaceId)
        ? store
            .mounts(workspaceId, store.activeThreadId)
            .map(m => ({name: m.name, abs: m.path}))
        : [];
  }

  /** The file in the open local project, or null; one that isn't there yet only with `missingToo`. */
  function findLocal(path: string, missingToo = false) {
    const workspaceId = store.activeWorkspaceId;
    if (!workspaceId || !store.workspace(workspaceId)) return null;
    if (isCloud(store.activeThreadId)) return null;
    const mounts = store.mounts(workspaceId, store.activeThreadId);
    const file = locateFile(mounts, path);
    if (!file || (!missingToo && !existsSync(file.absolute))) return null;

    return {
      ...file,
      folder: mounts.find(m => m.path === file.root)?.name ?? '',
    };
  }

  /** One of the open local project's folders, given by its path or name: its absolute path, or undefined. */
  function projectFolder(path: string) {
    const workspaceId = store.activeWorkspaceId;
    if (!workspaceId || !store.workspace(workspaceId)) return undefined;

    return store
      .mounts(workspaceId, store.activeThreadId)
      .find(m => m.path === path || m.name === path)?.path;
  }

  /** The preview folder that has a saved `show_page` HTML page, or null when the thread or page isn't there. */
  function savedPage(
    threadId: string,
    callId: string,
    page: string,
  ): string | null {
    if (!store.thread(threadId)) return null;
    const root = join(
      store.attachmentsDir(threadId),
      'previews',
      previewKey(callId),
    );

    const file = join(root, normalize(page));
    if (!isInside(root, file) || !/\.html?$/i.test(file)) return null;

    return previewHasFile(root, page) ? root : null;
  }

  /**
   * A saved page as a file other apps can open, or null when it isn't there. Previews keep their files compressed in a
   * shared store, so the page is written out as one HTML file, in a new temporary folder.
   */
  async function pageFile(
    threadId: string,
    callId: string,
    page: string,
  ): Promise<string | null> {
    const root = savedPage(threadId, callId, page);
    if (!root) return null;
    const html = await standalonePage(root, page);
    const dir = await mkdtemp(join(tmpdir(), 'n8n-werk-page-'));
    const file = join(dir, basename(page));
    await writeFile(file, html, 'utf8');

    return file;
  }

  /** Nearest existing entry at or above `abs`, stopping at `floor` so revealing an unsaved file opens its folder. */
  function existingAtOrAbove(abs: string, floor: string): string {
    let cur = abs;

    while (!existsSync(cur) && cur !== floor) {
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    return cur;
  }

  return {
    async findFile(path) {
      const fs = activeWorkspaceFS();

      return fs ? fs.findFile(path) : null;
    },

    async readFile(path, mode): Promise<FileArtifact> {
      const fs = activeWorkspaceFS();
      if (!fs) throw new Error(`${path} isn't in this project.`);

      return fs.readFile(path, mode);
    },

    async saveFile(path, text, expected) {
      const fs = activeWorkspaceFS();
      if (!fs) throw new Error(`${path} isn't in this project.`);
      const result = await fs.saveFile(path, text, expected);
      if (!result.saved) return result;

      const threadId = store.activeThreadId;
      if (threadId)
        ctx.userEdits?.add(
          threadId,
          fs.folderCount > 1
            ? `${result.where.folder}/${result.where.relative}`
            : result.where.relative,
          expected === null,
        );

      return {saved: true};
    },

    async saveFileAsset(path, base64) {
      const fs = activeWorkspaceFS();
      if (!fs) throw new Error(`${path} isn't in this project.`);
      const where = await fs.saveFileAsset(path, base64);
      const savedPath =
        fs.folderCount > 1
          ? `${where.folder}/${where.relative}`
          : where.relative;

      const threadId = store.activeThreadId;
      if (threadId) ctx.userEdits?.add(threadId, savedPath, true);

      return {path: savedPath, relative: where.relative};
    },

    async listDir(path, options?: ListDirOptions): Promise<DirEntry[]> {
      const fs = activeWorkspaceFS();

      return fs ? fs.listDir(path, options) : [];
    },

    async searchCode(path, query, options): Promise<CodeMatch[]> {
      const fs = activeWorkspaceFS();

      return fs ? fs.searchCode(path, query, options) : [];
    },

    async watchFiles(path) {
      if (isCloud(store.activeThreadId))
        throw new Error(
          "Browsing files in a cloud thread isn't supported yet.",
        );
      const roots = watchDirs(path).flatMap(({name, abs}) =>
        abs ? [{name, abs}] : [],
      );

      ctx.fileWatch.start(roots);
    },

    unwatchFiles() {
      ctx.fileWatch.stop();
    },

    async searchFiles(path, query): Promise<string[]> {
      const fs = activeWorkspaceFS();

      return fs ? fs.searchFiles(path, query) : [];
    },

    warmFileSearch(path = ''): void {
      activeWorkspaceFS()?.warmFiles?.(path);
    },

    filePath(path) {
      return projectFolder(path) ?? findLocal(path, true)?.absolute ?? null;
    },

    async openFile(path, action) {
      const root = action === 'reveal' ? projectFolder(path) : undefined;
      if (root) return requireDesktop(ctx.env).showItemInFolder(root);

      const file = findLocal(path, action === 'reveal');
      if (!file) throw new Error(`${path} isn't in this project.`);
      const shell = requireDesktop(ctx.env);

      if (action === 'reveal') {
        shell.showItemInFolder(existingAtOrAbove(file.absolute, file.root));

        return;
      }

      if (action === 'default') {
        const error = await shell.openPath(file.absolute);
        if (error) throw new Error(error);

        return;
      }

      await shell.openInBrowser(file.absolute);
    },

    async createEntry(path, kind) {
      const abs = folderPath(path);
      if (!abs) throw new Error(`${path} isn't in this project.`);
      assertInProject(abs, path);
      if (existsSync(abs)) throw new Error(`${path} already exists.`);

      if (kind === 'folder') await mkdir(abs, {recursive: true});
      else {
        await mkdir(dirname(abs), {recursive: true});
        await writeFile(abs, '', {flag: 'wx'});
      }

      ctx.fileIndex?.notifyLocalChange(abs);
    },

    async renamePath(path, name) {
      if (name.includes('\\'))
        throw new Error("A name can't contain a backslash.");
      const file = findLocal(path);
      if (!file) throw new Error(`${path} isn't in this project.`);

      const dest = name.includes('/')
        ? folderPath(name)
        : join(dirname(file.absolute), name);

      if (!dest) throw new Error(`${name} isn't in this project.`);
      assertInProject(file.absolute, path);
      assertInProject(dest, name);
      if (dest === file.absolute || dest.startsWith(file.absolute + sep))
        throw new Error("Can't move a folder into itself.");
      if (existsSync(dest) && !sameFile(dest, file.absolute))
        throw new Error(`${name} already exists.`);
      await rename(file.absolute, dest);
      ctx.fileIndex?.notifyLocalRename(file.absolute, dest);
    },

    async duplicatePath(path) {
      const file = findLocal(path);
      if (!file) throw new Error(`${path} isn't in this project.`);
      assertInProject(file.absolute, path);
      const info = await stat(file.absolute);
      const dir = dirname(file.absolute);
      const ext = info.isDirectory() ? '' : extname(file.absolute);
      const base = basename(file.absolute, ext);

      let destName = `${base} copy${ext}`;
      for (let n = 2; existsSync(join(dir, destName)); n++)
        destName = `${base} copy ${n}${ext}`;

      const destAbs = join(dir, destName);
      await cp(file.absolute, destAbs, {recursive: true});
      ctx.fileIndex?.notifyLocalChange(destAbs);

      const slash = path.lastIndexOf('/');

      return slash < 0 ? destName : `${path.slice(0, slash + 1)}${destName}`;
    },

    async deletePath(path) {
      const file = findLocal(path);
      if (!file) throw new Error(`${path} isn't in this project.`);
      assertInProject(file.absolute, path);
      const trash = ctx.env.desktop?.trashItem;

      if (trash) await trash(file.absolute);
      else await rm(file.absolute, {recursive: true});
      ctx.fileIndex?.notifyLocalChange(file.absolute);
    },

    pagePath(threadId, callId, page) {
      return pageFile(threadId, callId, page);
    },

    async openPage(threadId, callId, page, action) {
      const shell = requireDesktop(ctx.env);
      const file = await pageFile(threadId, callId, page);
      if (!file) throw new Error("This page isn't saved on disk.");
      if (action === 'reveal') shell.showItemInFolder(file);
      else await shell.openInBrowser(file);
    },

    async listComments(threadId) {
      if (!store.thread(threadId)) return [];

      return readComments(store.attachmentsDir(threadId));
    },

    async editComments(threadId, op) {
      if (!store.thread(threadId)) throw new Error('That thread is gone.');
      const result = await editComments(store.attachmentsDir(threadId), op);

      if (op.op === 'add' || op.op === 'reply') {
        ctx.telemetry?.track('comment_created', {
          kind: 'page',
          action: op.op,
        });
      } else if (op.op === 'status') {
        ctx.telemetry?.track('comment_created', {
          kind: 'page',
          action: op.status === 'resolved' ? 'resolve' : 'reopen',
        });
      }

      return result;
    },

    async savePage(threadId, callId, page, title) {
      const root = savedPage(threadId, callId, page);
      if (!root) throw new Error("This page isn't saved on disk.");
      const shell = requireDesktop(ctx.env);
      if (!shell.pickSaveFile)
        throw new Error('Saving files needs the desktop app.');
      const html = await standalonePage(root, page);

      const name = safeFileName(title.replaceAll(/[/\\]/g, ' ')) || 'page';
      const path = await shell.pickSaveFile(
        join(ctx.env.homeDir, 'Downloads', `${name}.html`),
        {name: 'Web page', extensions: ['html']},
        'Save page',
      );

      if (!path) return null;
      await writeFile(path, html);

      return path;
    },
  };
}
