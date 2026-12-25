import {existsSync, realpathSync, statSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

import type {OtherPlace, ProjectHost} from '@n8n-werk/core';
import type {
  HookTrigger,
  ProjectUpdatePatch,
  ProposalChange,
} from '@n8n-werk/protocol';
import type {SourceInput} from '@n8n-werk/protocol/host-api/inputs';
import {isProjectGlyph} from '@n8n-werk/protocol/host-api/project-icons';
import {
  MAX_PROJECT_IMAGE_CHARS,
  PROJECT_COLORS,
  PROJECT_ICON_RASTER_SIZE,
  PROJECT_IMAGE_DATA_URL_RE,
  type ProjectColor,
  type ProjectIcon,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {refreshRepoIdentities, repoIdentity} from '../git/repo-identity';
import {sandboxMounts, type StoredWorktree} from '../sources';
import {nameOf, placementOf} from './worktree-service';

/** A path with its symlinks resolved, as far up as it exists: a file about to be written needn't exist yet. */
function real(p: string): string {
  if (existsSync(p)) {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }

  const parent = dirname(p);

  return parent === p ? p : join(real(parent), basename(p));
}

const inside = (dir: string, p: string) => {
  const rel = relative(dir, p);

  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** One checkout of a project on this computer: its main one (worktree null) or a local worktree. */
interface Place {
  projectId: string;
  worktree: StoredWorktree | null;
  dirs: string[];
}

const HOOK_TRIGGER_LABELS: Record<HookTrigger, string> = {
  'worktree:create': 'On worktree create',
  'worktree:archive': 'On worktree archive',
  'worktree:land': 'On worktree land',
  'agent:start': 'Before agent starts',
  'agent:finished': 'After agent finishes',
  'thread:create': 'On thread create',
  'thread:archive': 'On thread archive',
  'git:commit': 'On git commit',
};

const MAX_CHANGE_TEXT = 2000;

function capChangeText(text: string): string {
  return text.length <= MAX_CHANGE_TEXT
    ? text
    : `${text.slice(0, MAX_CHANGE_TEXT - 1)}…`;
}

function formatScripts(
  list: readonly {name: string; command: string}[],
): string {
  if (list.length === 0) return '(none)';

  return capChangeText(list.map(s => `${s.name}: ${s.command}`).join('\n'));
}

function formatHooks(
  list: readonly {trigger: HookTrigger; command: string; enabled: boolean}[],
): string {
  if (list.length === 0) return '(none)';

  return capChangeText(
    list
      .map(
        h =>
          `${HOOK_TRIGGER_LABELS[h.trigger] ?? h.trigger}: ${h.command}${h.enabled ? '' : ' (disabled)'}`,
      )
      .join('\n'),
  );
}

const REPO_URL_RE = /^(https?:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)\S+$/;

const ICON_IMAGE_EXT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

/** Sniff an image file's MIME type from its bytes or extension, for the formats project icons accept. */
function sniffIconImageType(bytes: Buffer, file: string): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')
  )
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';

  const byExt = ICON_IMAGE_EXT_TYPES[extname(file).toLowerCase()];

  if (byExt === 'image/svg+xml') {
    const head = bytes.subarray(0, 2048).toString('utf8').trimStart();
    if (head.includes('<svg')) return 'image/svg+xml';

    return null;
  }

  return byExt ?? null;
}

/** Max raw file size we'll read for a workspace icon (10 MB) before downscaling/checking. */
const MAX_ICON_SOURCE_BYTES = 10 * 1024 * 1024;

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));

  return trimmed;
}

function defaultRepoName(url: string): string {
  return (
    url
      .trim()
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
      .split(/[/:]/)
      .pop()
      ?.replace(/[^\w.-]/g, '') || 'repo'
  );
}

/**
 * What the agent's project tool reaches for one thread: where a path it worked in belongs, the user's projects,
 * registering new projects, and moving the thread (pointing the thread and its live sandbox at the new project's
 * folders at once). The session is rebuilt after the turn, so the project's rules, memory and skills apply from the
 * next message.
 */
export function threadProjectHost(
  ctx: AppContext,
  threadId: string,
): ProjectHost {
  const {store} = ctx;

  function here() {
    const t = store.thread(threadId);
    if (!t) throw new Error('Thread not found.');
    const p = store.project(t.projectId);
    if (!p) throw new Error("This thread's workspace is gone.");

    return {t, p};
  }

  /** Every checkout of every project on this computer, each with its folders symlink-resolved. */
  function places(): Place[] {
    return store.projects.flatMap(p => [
      {
        projectId: p.id,
        worktree: null,
        dirs: sandboxMounts(p.sources).map(m => real(m.path)),
      },
      ...(p.worktrees ?? [])
        .filter(w => placementOf(w) === 'local')
        .map(w => ({
          projectId: p.id,
          worktree: w,
          dirs: sandboxMounts(p.sources, w).map(m => real(m.path)),
        })),
    ]);
  }

  const folders = (
    projectId: string,
    placement: 'local' | 'cloud' = 'local',
  ) => {
    const p = store.project(projectId);
    if (!p) return [];

    if (placement === 'cloud') {
      if (
        !p.cloud &&
        !(ctx.env.cloudOnly && p.sources.some(s => s.kind === 'repo'))
      )
        return [];

      return p.sources.map(s => s.name);
    }

    return sandboxMounts(p.sources).map(m => m.path);
  };

  const sourceList = (projectId: string) => {
    const sources = store.project(projectId)?.sources ?? [];
    const list = sources.map(s => (s.kind === 'folder' ? s.path : s.url));

    return list.join(', ') || 'no folders';
  };

  function moveThreadTo(
    from: {id: string; name: string},
    target: {
      id: string;
      name: string;
      sources: Parameters<typeof sandboxMounts>[0];
    },
    beforeWorktreeId: string | null,
    placement: 'local' | 'cloud' = 'local',
  ): string {
    store.setThreadProject(threadId, target.id);

    if (placement === 'cloud') {
      // Each project has its own cloud machine, so rebuild the session on the new project's box for the next turn.
      ctx.threads.invalidate(threadId);

      if (store.activeThreadId === threadId) ctx.activate(target.id, threadId);
      else {
        ctx.broadcastWorkspace();
        ctx.broadcastSession();
      }

      const repos = folders(target.id, 'cloud');

      return [
        `This thread is now in the ${target.name} workspace (${repos.join(', ')}).`,
        `${target.name}'s cloud machine, rules, memory and skills apply from the user's next message.`,
      ].join('\n');
    }

    const mounts = sandboxMounts(target.sources);

    try {
      ctx.threads.retarget(threadId, mounts, {unrelated: true});
    } catch (err) {
      store.setThreadProject(threadId, from.id);
      store.setThreadsWorktree([threadId], beforeWorktreeId);
      throw new Error(`Couldn't move this thread: ${(err as Error).message}`);
    }

    // Rebuilt once the turn ends, with the new workspace's rules, memory and skills.
    ctx.threads.invalidate(threadId);

    // The open thread follows its workspace, or the sidebar would close it.
    if (store.activeThreadId === threadId) ctx.activate(target.id, threadId);
    else {
      ctx.broadcastWorkspace();
      ctx.broadcastSession();
    }

    return [
      `This thread is now in the ${target.name} workspace. Its folders: ${mounts.map(m => `${m.name} → ${m.path}`).join(', ')}.`,
      `Every path and command from here on is in these folders. ${target.name}'s rules, memory and skills apply from the user's next message. Paths into ${from.name} work as any folder outside the workspace does.`,
    ].join('\n');
  }

  const formatWorktreeCopy = (
    wc: {mode: 'add' | 'replace'; patterns: string[]} | null | undefined,
  ) =>
    !wc
      ? 'Account default'
      : `${wc.mode === 'add' ? 'Add' : 'Replace'}: ${wc.patterns.join(', ') || '(none)'}`;

  const formatIcon = (
    icon:
      | {glyph: string; color: string; image?: string; background?: boolean}
      | null
      | undefined,
    imageLabel?: string,
  ) =>
    !icon
      ? 'Default'
      : icon.image
        ? imageLabel
          ? `Custom image (${imageLabel})`
          : 'Custom image'
        : `${icon.glyph} (${icon.color}${icon.background === false ? ', no background' : ''})`;

  /**
   * Resolves a workspace icon image from either a data URL or a local file path (relative to the target workspace's
   * folders, the thread's current checkout, or absolute / `~`). Returns the validated data URL and a short label for
   * the proposal card.
   */
  async function loadIconImage(
    raw: string,
    targetProjectId: string,
  ): Promise<{dataUrl: string; label: string}> {
    const trimmed = raw.trim();
    if (!trimmed)
      throw new Error(
        'Icon image must be a file path or a base64 data URL (PNG, JPEG, WebP, GIF, or SVG).',
      );

    if (trimmed.startsWith('data:')) {
      if (trimmed.length > MAX_PROJECT_IMAGE_CHARS)
        throw new Error(
          'That image is too large to save as a workspace icon; keep it under 150 KB.',
        );
      if (!PROJECT_IMAGE_DATA_URL_RE.test(trimmed))
        throw new Error(
          'Unsupported image data URL. Use a base64 PNG, JPEG, WebP, GIF, or SVG data URL.',
        );

      return {dataUrl: trimmed, label: 'data URL'};
    }

    const expanded = expandHome(trimmed);
    let resolvedPath: string | undefined;

    if (isAbsolute(expanded)) {
      resolvedPath = resolve(expanded);
    } else {
      // Search candidate roots: the thread's own checkout (if editing this workspace), then the target's folders, then
      // this thread's folders.
      const candidates: string[] = [];
      const current = store.thread(threadId);
      const targetMounts = store
        .mounts(
          targetProjectId,
          current?.projectId === targetProjectId ? threadId : null,
        )
        .map(m => m.path);

      candidates.push(...targetMounts);

      if (current && current.projectId !== targetProjectId) {
        candidates.push(
          ...store.mounts(current.projectId, threadId).map(m => m.path),
        );
      }

      for (const root of candidates) {
        const candidate = resolve(root, expanded);

        if (existsSync(candidate)) {
          resolvedPath = candidate;
          break;
        }
      }

      if (!resolvedPath) {
        if (candidates.length === 0)
          throw new Error(
            `Relative image path "${trimmed}" cannot be resolved because this workspace has no local folders. Pass an absolute path or a base64 data URL.`,
          );

        throw new Error(
          `Icon image file not found: "${trimmed}" (looked in ${candidates.join(', ')}).`,
        );
      }
    }

    if (!existsSync(resolvedPath))
      throw new Error(`Icon image file does not exist: "${resolvedPath}".`);

    let st;

    try {
      st = statSync(resolvedPath);
    } catch {
      throw new Error(`Couldn't read icon image file: "${resolvedPath}".`);
    }

    if (!st.isFile())
      throw new Error(`Icon image path is not a file: "${resolvedPath}".`);
    if (st.size === 0)
      throw new Error(`Icon image file is empty: "${resolvedPath}".`);
    if (st.size > MAX_ICON_SOURCE_BYTES)
      throw new Error(
        `Icon image file is too large (${Math.round(st.size / (1024 * 1024))} MB): "${resolvedPath}".`,
      );

    const bytes = await readFile(resolvedPath);
    const mime = sniffIconImageType(bytes, resolvedPath);

    if (!mime)
      throw new Error(
        `Unsupported image format for "${basename(resolvedPath)}". Use a PNG, JPEG, WebP, GIF, or SVG.`,
      );

    let dataUrl: string;

    if (mime === 'image/svg+xml') {
      dataUrl = `data:image/svg+xml;base64,${bytes.toString('base64')}`;
      if (dataUrl.length > MAX_PROJECT_IMAGE_CHARS)
        throw new Error(
          `That SVG is too large to save as a workspace icon; keep it under 150 KB ("${basename(resolvedPath)}").`,
        );
    } else {
      // Scale raster images down to PROJECT_ICON_RASTER_SIZE (128px) via the host's image codec when available,
      // falling back to the raw bytes in headless/test hosts.
      const scaled = await ctx.env?.images
        ?.dataUrl(resolvedPath, PROJECT_ICON_RASTER_SIZE)
        .catch(() => null);

      dataUrl =
        scaled && PROJECT_IMAGE_DATA_URL_RE.test(scaled)
          ? scaled
          : `data:${mime};base64,${bytes.toString('base64')}`;

      if (dataUrl.length > MAX_PROJECT_IMAGE_CHARS)
        throw new Error(
          `That image is too large to save as a workspace icon; keep it under 150 KB ("${basename(resolvedPath)}").`,
        );
    }

    return {dataUrl, label: basename(resolvedPath)};
  }

  const describeSettings = (
    proj: NonNullable<ReturnType<typeof store.project>>,
  ) => {
    const lines = [
      `- Icon: ${formatIcon(proj.icon)}`,
      `- Warn about shared commits: ${proj.warnSharedCommits ? 'On' : 'Off'}`,
      `- Long-term memory: ${proj.memoryOff ? 'Off' : 'On'}`,
      `- Copy into new worktrees: ${formatWorktreeCopy(proj.worktreeCopy)}`,
      `- New thread placement: ${proj.defaultPlacement ?? 'Account default'}`,
      `- Cloud machine size: ${proj.machineSize ?? 'Account default'}`,
    ];

    if (proj.cloud) {
      lines.push(
        `- Cloud secret files: ${proj.cloud.secretFiles?.length ? proj.cloud.secretFiles.join(', ') : '(none)'}`,
      );
    }

    if (proj.scripts?.length) {
      lines.push(
        '- Scripts:',
        ...proj.scripts.map(
          s => `  - ${s.name}: \`${s.command}\` (id: ${s.id})`,
        ),
      );
    } else {
      lines.push('- Scripts: (none)');
    }

    if (proj.hooks?.length) {
      lines.push(
        '- Hooks:',
        ...proj.hooks.map(
          h =>
            `  - ${h.trigger}: \`${h.command}\`${h.enabled ? '' : ' [disabled]'} (id: ${h.id})`,
        ),
      );
    } else {
      lines.push('- Hooks: (none)');
    }

    return lines.join('\n');
  };

  return {
    show() {
      const {t, p} = here();
      const others = store.projects.filter(x => x.id !== p.id);
      const describe = (id: string) =>
        t.placement === 'cloud'
          ? folders(id, 'cloud').join(', ') || sourceList(id)
          : sourceList(id);

      return [
        `This thread is in the ${p.name} workspace: ${describe(p.id)}.`,
        `Settings:\n${describeSettings(p)}`,
        others.length
          ? `The user's other workspaces:\n${others.map(o => `- ${o.name}: ${describe(o.id)}`).join('\n')}`
          : 'The user has no other workspaces.',
      ].join('\n');
    },

    async plan(input) {
      const {t, p} = here();

      if (input.action === 'move') {
        const q = input.to.trim().toLowerCase();
        const target =
          store.projects.find(x => x.id === input.to) ??
          store.projects.find(x => x.name.toLowerCase() === q);

        if (!target)
          throw new Error(
            `No workspace is called "${input.to}". There are: ${store.projects.map(x => x.name).join(', ')}.`,
          );

        if (target.id === p.id)
          throw new Error(`This thread is already in ${p.name}.`);
        const dirs = folders(target.id, t.placement);

        if (dirs.length === 0)
          throw new Error(
            t.placement === 'cloud'
              ? `${target.name} has no cloud repositories set up.`
              : `${target.name} has no folders on this computer to work in.`,
          );

        return {
          action: 'move',
          projectId: target.id,
          from: p.name,
          to: target.name,
          folders: dirs,
        };
      }

      if (input.action === 'update') {
        const q = input.workspace?.trim();
        const target = q
          ? (store.projects.find(x => x.id === q) ??
            store.projects.find(x => x.name.toLowerCase() === q.toLowerCase()))
          : p;

        if (!target)
          throw new Error(
            `No workspace is called "${q}". There are: ${store.projects.map(x => x.name).join(', ')}.`,
          );

        const cloudOnly = Boolean(ctx.env?.cloudOnly);
        const changes: ProposalChange[] = [];
        const update: ProjectUpdatePatch = {};

        let nextName = target.name;

        if (input.name !== undefined) {
          const trimmed = input.name.trim();
          if (!trimmed) throw new Error('Workspace name cannot be empty.');

          if (trimmed !== target.name) {
            nextName = trimmed;
            update.name = trimmed;
            changes.push({label: 'Name', before: target.name, after: trimmed});
          }
        }

        if (input.icon !== undefined) {
          if (input.icon === null) {
            if (target.icon) {
              update.icon = null;
              changes.push({
                label: 'Icon',
                before: formatIcon(target.icon),
                after: 'Default',
              });
            }
          } else {
            const settingImage =
              typeof input.icon.image === 'string' &&
              input.icon.image.trim() !== '';

            const clearingImage =
              input.icon.image === null ||
              (input.icon.image === undefined &&
                (input.icon.glyph !== undefined ||
                  input.icon.color !== undefined ||
                  input.icon.background !== undefined));

            // Emoji are kept as typed; icon names are matched case-insensitively.
            const normalGlyph = (g: string) =>
              isProjectGlyph(g) ? g : g.toLowerCase();

            // A saved glyph Lucide no longer has is drawn as the stack, so a color-only change keeps that.
            const saved = target.icon?.glyph && normalGlyph(target.icon.glyph);
            const savedGlyph =
              saved && isProjectGlyph(saved) ? saved : undefined;

            const glyph = normalGlyph(
              input.icon.glyph?.trim() || savedGlyph || 'stack',
            );

            if (!isProjectGlyph(glyph))
              throw new Error(
                `Unknown icon glyph "${glyph}". Use a Lucide icon name in kebab-case (e.g. rocket, git-branch, chart-line; see lucide.dev/icons) or a single emoji.`,
              );
            const color = (
              input.icon.color?.trim() ||
              target.icon?.color ||
              'gray'
            ).toLowerCase();

            if (!(PROJECT_COLORS as readonly string[]).includes(color))
              throw new Error(
                `Unknown icon color "${color}". Pick one of: ${PROJECT_COLORS.join(', ')}.`,
              );

            let nextImage: string | undefined;
            let imageLabel: string | undefined;

            if (settingImage) {
              const loaded = await loadIconImage(input.icon.image!, target.id);

              nextImage = loaded.dataUrl;
              imageLabel = loaded.label;
            } else if (!clearingImage) {
              nextImage = target.icon?.image;
            }

            const background = nextImage
              ? undefined
              : (input.icon.background ?? target.icon?.background ?? true);

            const nextIcon: ProjectIcon = {
              glyph,
              color: color as ProjectColor,
              ...(nextImage ? {image: nextImage} : {}),
              ...(background !== undefined ? {background} : {}),
            };

            const cur = target.icon;

            const same =
              cur !== undefined &&
              cur.glyph === nextIcon.glyph &&
              cur.color === nextIcon.color &&
              (cur.image ?? undefined) === (nextIcon.image ?? undefined) &&
              Boolean(
                cur.image
                  ? true
                  : (cur.background ?? true) === (nextIcon.background ?? true),
              );

            if (!same) {
              update.icon = nextIcon;
              changes.push({
                label: 'Icon',
                before: formatIcon(cur),
                after: formatIcon(nextIcon, imageLabel),
              });
            }
          }
        }

        const touchesSources =
          Boolean(input.add_dirs?.length) ||
          Boolean(input.remove_dirs?.length) ||
          Boolean(input.add_repos?.length) ||
          Boolean(input.remove_repos?.length);

        if (touchesSources) {
          if (cloudOnly && input.add_dirs?.length)
            throw new Error(
              'This host runs every thread in the cloud, so workspaces use git repositories (add_repos), not local folders (add_dirs).',
            );

          let nextSources: NonNullable<ProjectUpdatePatch['sources']> =
            target.sources.map(s =>
              s.kind === 'folder'
                ? {kind: 'folder', path: s.path}
                : {
                    kind: 'repo',
                    url: s.url,
                    ...(s.branch ? {branch: s.branch} : {}),
                  },
            );

          const beforeList = nextSources.map(s =>
            s.kind === 'folder' ? s.path : s.url,
          );

          for (const raw of input.remove_dirs ?? []) {
            const abs = resolve(expandHome(raw));
            const canonical = real(abs);
            nextSources = nextSources.filter(
              s =>
                !(
                  s.kind === 'folder' &&
                  (real(s.path) === canonical || s.path === raw.trim())
                ),
            );
          }

          for (const rawUrl of input.remove_repos ?? []) {
            const key = rawUrl
              .trim()
              .replace(/\/+$/, '')
              .replace(/\.git$/, '')
              .toLowerCase();

            nextSources = nextSources.filter(
              s =>
                !(
                  s.kind === 'repo' &&
                  s.url
                    .replace(/\/+$/, '')
                    .replace(/\.git$/, '')
                    .toLowerCase() === key
                ),
            );
          }

          const seenDirs = new Set(
            nextSources.filter(s => s.kind === 'folder').map(s => real(s.path)),
          );

          for (const raw of input.add_dirs ?? []) {
            const expanded = expandHome(raw);
            if (!isAbsolute(expanded))
              throw new Error(`Folder path must be absolute: "${raw}".`);
            const abs = resolve(expanded);
            if (!existsSync(abs))
              throw new Error(`Folder does not exist: "${abs}".`);
            let isDir = false;

            try {
              isDir = statSync(abs).isDirectory();
            } catch {
              isDir = false;
            }

            if (!isDir) throw new Error(`Path is not a directory: "${abs}".`);
            const canonical = real(abs);

            if (!seenDirs.has(canonical)) {
              seenDirs.add(canonical);
              nextSources.push({kind: 'folder', path: abs});
            }
          }

          const seenRepos = new Set(
            nextSources
              .filter(s => s.kind === 'repo')
              .map(s =>
                s.url
                  .replace(/\/+$/, '')
                  .replace(/\.git$/, '')
                  .toLowerCase(),
              ),
          );

          for (const repo of input.add_repos ?? []) {
            const url = repo.url.trim();
            if (!REPO_URL_RE.test(url))
              throw new Error(
                `Repository URL must be an https or ssh URL: "${repo.url}".`,
              );
            const key = url
              .replace(/\/+$/, '')
              .replace(/\.git$/, '')
              .toLowerCase();

            if (!seenRepos.has(key)) {
              seenRepos.add(key);
              nextSources.push({
                kind: 'repo',
                url,
                ...(repo.branch?.trim() ? {branch: repo.branch.trim()} : {}),
              });
            }
          }

          if (nextSources.length === 0)
            throw new Error(
              'A workspace must keep at least one folder or repository.',
            );

          const afterList = nextSources.map(s =>
            s.kind === 'folder' ? s.path : s.url,
          );

          if (
            beforeList.length !== afterList.length ||
            beforeList.some((v, i) => v !== afterList[i])
          ) {
            update.sources = nextSources;
            changes.push({
              label: 'Folders & repos',
              before: beforeList.join('\n'),
              after: afterList.join('\n'),
            });
          }
        }

        if (input.warn_shared_commits !== undefined) {
          const cur = Boolean(target.warnSharedCommits);

          if (input.warn_shared_commits !== cur) {
            update.warnSharedCommits = input.warn_shared_commits;
            changes.push({
              label: 'Warn about shared commits',
              before: cur ? 'On' : 'Off',
              after: input.warn_shared_commits ? 'On' : 'Off',
            });
          }
        }

        if (input.memory !== undefined) {
          const cur = !target.memoryOff;

          if (input.memory !== cur) {
            update.memoryOff = !input.memory;
            changes.push({
              label: 'Long-term memory',
              before: cur ? 'On' : 'Off',
              after: input.memory ? 'On' : 'Off',
            });
          }
        }

        if (input.worktree_copy !== undefined) {
          const cur = target.worktreeCopy ?? null;
          const next =
            input.worktree_copy === null
              ? null
              : {
                  mode: input.worktree_copy.mode,
                  patterns: input.worktree_copy.patterns
                    .map(s => s.trim())
                    .filter(Boolean),
                };

          const same =
            cur === null && next === null
              ? true
              : cur !== null &&
                next !== null &&
                cur.mode === next.mode &&
                cur.patterns.length === next.patterns.length &&
                cur.patterns.every((v, i) => v === next.patterns[i]);

          if (!same) {
            update.worktreeCopy = next;
            changes.push({
              label: 'Copy into new worktrees',
              before: formatWorktreeCopy(cur),
              after: formatWorktreeCopy(next),
            });
          }
        }

        if (input.default_placement !== undefined) {
          const cur = target.defaultPlacement ?? null;

          if (input.default_placement !== cur) {
            update.defaultPlacement = input.default_placement;
            changes.push({
              label: 'New thread placement',
              before: cur ?? 'Account default',
              after: input.default_placement ?? 'Account default',
            });
          }
        }

        if (input.machine_size !== undefined) {
          const cur = target.machineSize ?? null;

          if (input.machine_size !== cur) {
            update.machineSize = input.machine_size;
            changes.push({
              label: 'Cloud machine size',
              before: cur ?? 'Account default',
              after: input.machine_size ?? 'Account default',
            });
          }
        }

        if (input.cloud_secret_files !== undefined) {
          if (cloudOnly)
            throw new Error(
              'Secret files are only copied from a desktop computer.',
            );
          if (!target.cloud)
            throw new Error(`Cloud isn't set up for ${target.name} yet.`);
          const next = input.cloud_secret_files
            .map(s => s.trim())
            .filter(Boolean);

          const cur = target.cloud.secretFiles ?? [];
          const same =
            cur.length === next.length && cur.every((v, i) => v === next[i]);

          if (!same) {
            update.cloudSecretFiles = next;
            changes.push({
              label: 'Cloud secret files',
              before: cur.length ? cur.join('\n') : '(none)',
              after: next.length ? next.join('\n') : '(none)',
            });
          }
        }

        if (input.scripts !== undefined) {
          const cur = target.scripts ?? [];
          const existingIds = new Set(cur.map(s => s.id));
          const seenIds = new Set<string>();
          const next = input.scripts.map(item => {
            const name = item.name.trim();
            const command = item.command.trim();
            if (!name) throw new Error('Script name cannot be empty.');
            if (!command)
              throw new Error(`Command for script "${name}" cannot be empty.`);
            const id = item.id?.trim() || undefined;

            if (id) {
              if (!existingIds.has(id))
                throw new Error(
                  `No script with id "${id}" exists in ${target.name}.`,
                );
              if (seenIds.has(id))
                throw new Error(`Duplicate script id "${id}".`);
              seenIds.add(id);
            }

            return {...(id && {id}), name, command};
          });

          const same =
            cur.length === next.length &&
            cur.every(
              (c, i) =>
                next[i]?.id === c.id &&
                next[i]?.name === c.name &&
                next[i]?.command === c.command,
            );

          if (!same) {
            update.scripts = next;
            changes.push({
              label: 'Scripts',
              ...(cur.length > 0 && {before: formatScripts(cur)}),
              after: formatScripts(next),
            });
          }
        }

        if (input.hooks !== undefined) {
          const cur = target.hooks ?? [];
          const existingIds = new Set(cur.map(h => h.id));
          const seenIds = new Set<string>();
          const next = input.hooks.map(item => {
            const command = item.command.trim();
            if (!command)
              throw new Error(
                `Command for hook "${item.trigger}" cannot be empty.`,
              );
            const id = item.id?.trim() || undefined;

            if (id) {
              if (!existingIds.has(id))
                throw new Error(
                  `No hook with id "${id}" exists in ${target.name}.`,
                );
              if (seenIds.has(id))
                throw new Error(`Duplicate hook id "${id}".`);
              seenIds.add(id);
            }

            return {
              ...(id && {id}),
              trigger: item.trigger,
              command,
              enabled: item.enabled ?? true,
            };
          });

          const same =
            cur.length === next.length &&
            cur.every(
              (c, i) =>
                next[i]?.id === c.id &&
                next[i]?.trigger === c.trigger &&
                next[i]?.command === c.command &&
                next[i]?.enabled === c.enabled,
            );

          if (!same) {
            update.hooks = next;
            changes.push({
              label: 'Hooks',
              ...(cur.length > 0 && {before: formatHooks(cur)}),
              after: formatHooks(next),
            });
          }
        }

        if (changes.length === 0)
          throw new Error(`Nothing would change on "${target.name}".`);

        return {
          action: 'update',
          projectId: target.id,
          from: target.name,
          to: nextName,
          folders: folders(target.id, t.placement),
          changes,
          update,
        };
      }

      // action === 'create'
      const cloudOnly = Boolean(ctx.env?.cloudOnly);
      const rawDirs = (input.dirs ?? []).map(d => d.trim()).filter(Boolean);
      const rawRepos = (input.repos ?? [])
        .map(r => ({
          url: r.url.trim(),
          ...(r.branch?.trim() ? {branch: r.branch.trim()} : {}),
        }))
        .filter(r => r.url);

      if (rawDirs.length === 0 && rawRepos.length === 0)
        throw new Error(
          cloudOnly
            ? 'create needs at least one repository URL in repos.'
            : 'create needs at least one folder in dirs or repository URL in repos.',
        );

      if (cloudOnly && rawDirs.length > 0)
        throw new Error(
          'This host runs every thread in the cloud, so workspaces are git repositories (repos), not local folders (dirs).',
        );

      const resolvedDirs: string[] = [];
      const seenDirs = new Set<string>();

      for (const raw of rawDirs) {
        const expanded = expandHome(raw);
        if (!isAbsolute(expanded))
          throw new Error(`Folder path must be absolute: "${raw}".`);
        const abs = resolve(expanded);
        if (!existsSync(abs))
          throw new Error(`Folder does not exist: "${abs}".`);
        let isDir = false;

        try {
          isDir = statSync(abs).isDirectory();
        } catch {
          isDir = false;
        }

        if (!isDir) throw new Error(`Path is not a directory: "${abs}".`);
        const canonical = real(abs);

        if (!seenDirs.has(canonical)) {
          seenDirs.add(canonical);
          resolvedDirs.push(abs);
        }
      }

      const validatedRepos: Array<{url: string; branch?: string}> = [];
      const seenRepos = new Set<string>();

      for (const repo of rawRepos) {
        if (!REPO_URL_RE.test(repo.url))
          throw new Error(
            `Repository URL must be an https or ssh URL: "${repo.url}".`,
          );
        const key = repo.url
          .replace(/\/+$/, '')
          .replace(/\.git$/, '')
          .toLowerCase();

        if (!seenRepos.has(key)) {
          seenRepos.add(key);
          validatedRepos.push(repo);
        }
      }

      // Check if a project with the exact same local folder already exists (single-folder common case).
      if (resolvedDirs.length === 1 && validatedRepos.length === 0) {
        const canonical = real(resolvedDirs[0]!);
        const existing = store.projects.find(
          proj =>
            proj.sources.length === 1 &&
            proj.sources[0]?.kind === 'folder' &&
            real(proj.sources[0].path) === canonical,
        );

        if (existing)
          throw new Error(
            `A workspace for "${resolvedDirs[0]}" already exists: "${existing.name}". Use action "move" with to: "${existing.name}" instead.`,
          );
      }

      const defaultName =
        (resolvedDirs[0] ? basename(resolvedDirs[0]) : undefined) ||
        (validatedRepos[0]
          ? defaultRepoName(validatedRepos[0].url)
          : undefined) ||
        'Untitled';

      const name = input.name?.trim() || defaultName;

      const canMove = t.placement !== 'cloud' && resolvedDirs.length > 0;
      const move = canMove ? Boolean(input.move) : false;

      return {
        action: 'create',
        from: p.name,
        to: name,
        folders: resolvedDirs,
        ...(validatedRepos.length > 0 && {repos: validatedRepos}),
        move,
        canMove,
      };
    },

    async apply(proposal) {
      const {t, p: from} = here();

      if (proposal.action === 'update') {
        const target = proposal.projectId
          ? store.project(proposal.projectId)
          : undefined;

        if (!target) throw new Error(`The ${proposal.from} workspace is gone.`);
        const patch = proposal.update;
        if (!patch) throw new Error('No workspace changes to apply.');

        const memoryWas = Boolean(target.memoryOff);
        const hasProjectFields =
          patch.name !== undefined ||
          patch.icon !== undefined ||
          patch.sources !== undefined ||
          patch.warnSharedCommits !== undefined ||
          patch.memoryOff !== undefined ||
          patch.worktreeCopy !== undefined ||
          patch.defaultPlacement !== undefined ||
          patch.machineSize !== undefined;

        if (hasProjectFields) {
          const sources: SourceInput[] =
            patch.sources ??
            target.sources.map(s =>
              s.kind === 'folder'
                ? ({kind: 'folder', path: s.path} as const)
                : ({
                    kind: 'repo',
                    url: s.url,
                    ...(s.branch ? {branch: s.branch} : {}),
                  } as const),
            );

          const icon =
            patch.icon === undefined
              ? undefined
              : patch.icon === null
                ? null
                : {
                    glyph: patch.icon.glyph,
                    color: patch.icon.color as ProjectColor,
                    ...(patch.icon.image !== undefined && {
                      image: patch.icon.image,
                    }),
                    ...(patch.icon.background !== undefined && {
                      background: patch.icon.background,
                    }),
                  };

          const sourcesChanged = store.updateProject(target.id, {
            name: patch.name ?? target.name,
            sources,
            ...(icon !== undefined && {icon}),
            ...(patch.warnSharedCommits !== undefined && {
              warnSharedCommits: patch.warnSharedCommits,
            }),
            ...(patch.memoryOff !== undefined && {memoryOff: patch.memoryOff}),
            ...(patch.worktreeCopy !== undefined && {
              worktreeCopy: patch.worktreeCopy,
            }),
            ...(patch.defaultPlacement !== undefined && {
              defaultPlacement: patch.defaultPlacement,
            }),
            ...(patch.machineSize !== undefined && {
              machineSize: patch.machineSize,
            }),
          });

          if (sourcesChanged) {
            void ctx.mcp?.closeProject?.(target.id);
            ctx.threads.invalidateAll?.(target.id);
            void refreshRepoIdentities(store, target.id).catch(err =>
              console.error('Repo identity refresh failed:', err),
            );
          } else if (
            Boolean(store.project(target.id)?.memoryOff) !== memoryWas
          ) {
            ctx.threads.invalidateAll?.(target.id);
          }
        }

        if (patch.cloudSecretFiles !== undefined) {
          if (ctx.env?.cloudOnly)
            throw new Error(
              'Secret files are only copied from a desktop computer.',
            );
          if (!store.project(target.id)?.cloud)
            throw new Error(`Cloud isn't set up for ${target.name} yet.`);
          store.updateCloud(target.id, {secretFiles: patch.cloudSecretFiles});
        }

        let scriptsChanged = false;
        let hooksChanged = false;

        if (patch.scripts !== undefined) {
          const {removedIds} = store.setProjectScripts(
            target.id,
            patch.scripts,
          );

          for (const id of removedIds) ctx.scripts?.removeItem(target.id, id);
          scriptsChanged = true;
        }

        if (patch.hooks !== undefined) {
          const {removedIds} = store.setProjectHooks(target.id, patch.hooks);
          for (const id of removedIds) ctx.scripts?.removeItem(target.id, id);
          scriptsChanged = true;
          hooksChanged = true;
        }

        if (scriptsChanged)
          ctx.events?.push('scriptsChanged', {projectId: target.id});
        if (hooksChanged) void ctx.commitWatch?.refresh();

        ctx.broadcastWorkspace();
        if (store.activeProjectId === target.id) ctx.broadcastSession(false);

        const changed = (proposal.changes ?? [])
          .map(c => `${c.label}: ${c.after}`)
          .join('; ');

        return `Updated ${proposal.to}'s settings (${changed}).`;
      }

      if (proposal.action === 'create') {
        const sources: SourceInput[] = [
          ...proposal.folders.map(
            dir => ({kind: 'folder', path: dir}) as const,
          ),
          ...(proposal.repos ?? []).map(
            r =>
              ({
                kind: 'repo',
                url: r.url,
                ...(r.branch !== undefined ? {branch: r.branch} : {}),
              }) as const,
          ),
        ];

        if (sources.length === 0)
          throw new Error(
            'A workspace needs at least one folder or repository.',
          );
        if (ctx.env?.cloudOnly && sources.some(s => s.kind === 'folder'))
          throw new Error(
            'This host runs every thread in the cloud, so workspaces are git repositories, not folders.',
          );

        // If the single folder is a checkout of an unbound account project, bind it instead of duplicating.
        let project = undefined as ReturnType<typeof store.project>;

        if (sources.length === 1 && sources[0]?.kind === 'folder') {
          const remote = (
            await repoIdentity(sources[0].path).catch(() => undefined)
          )?.remote;

          const unbound = remote ? store.unboundFolder(remote) : undefined;

          if (unbound) {
            store.bindFolder(
              unbound.projectId,
              unbound.sourceId,
              sources[0].path,
            );

            ctx.threads.invalidateAll?.(unbound.projectId);
            project = store.project(unbound.projectId);
          }
        }

        if (!project) {
          project = store.createProject({
            name: proposal.to,
            sources,
          });

          void refreshRepoIdentities(store, project.id).catch(err =>
            console.error('Repo identity refresh failed:', err),
          );
        }

        const shouldMove =
          Boolean(proposal.move) &&
          t.placement !== 'cloud' &&
          sandboxMounts(project.sources).length > 0;

        if (shouldMove) {
          const moved = moveThreadTo(from, project, t.worktreeId);

          return `Added the ${project.name} workspace.\n${moved}`;
        }

        ctx.broadcastWorkspace();

        const locs = project.sources
          .map(s => (s.kind === 'folder' ? s.path : s.url))
          .join(', ');

        return `Added the ${project.name} workspace (${locs}). This thread stays in ${from.name}.`;
      }

      const target = proposal.projectId
        ? store.project(proposal.projectId)
        : undefined;

      if (!target) throw new Error(`The ${proposal.to} workspace is gone.`);

      return moveThreadTo(from, target, t.worktreeId, t.placement);
    },

    placeOf(raw): OtherPlace | undefined {
      const t = store.thread(threadId);
      if (!t || t.placement === 'cloud') return undefined;
      const expanded =
        raw === '~' ? homedir() : raw.replace(/^~\//, `${homedir()}/`);

      // Workspace-relative paths are where the thread already works.
      if (!isAbsolute(expanded)) return undefined;
      const path = real(resolve(expanded));
      const all = places();
      const mine = all.find(
        x =>
          x.projectId === t.projectId &&
          (x.worktree?.id ?? null) === (t.worktreeId ?? null),
      );

      // The deepest folder holding the path decides, so a worktree kept inside its repository counts as itself.
      let best: {place: Place; depth: number} | undefined;

      for (const place of all)
        for (const dir of place.dirs)
          if (inside(dir, path) && (!best || dir.length > best.depth))
            best = {place, depth: dir.length};

      if (!best || best.place === mine) return undefined;
      const herePlace = t.worktreeId
        ? nameOf(mine?.worktree ?? {repos: []})
        : 'your main checkout';

      if (best.place.projectId === t.projectId) {
        const w = best.place.worktree;

        return {
          kind: 'worktree',
          path: raw,
          name: w ? `the ${nameOf(w)} worktree` : 'the main checkout',
          to: w ? nameOf(w) : 'main',
          here: t.worktreeId ? `the ${herePlace} worktree` : herePlace,
        };
      }

      // A project nested inside this thread's own folders is still this thread's work.
      if (mine?.dirs.some(d => inside(d, path))) return undefined;
      const p = store.project(best.place.projectId);
      const current = store.project(t.projectId);
      if (!p || !current) return undefined;

      return {
        kind: 'project',
        path: raw,
        name: p.name,
        here: `the ${current.name} workspace`,
      };
    },
  };
}
