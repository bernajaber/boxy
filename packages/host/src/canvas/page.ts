import {existsSync, statSync} from 'node:fs';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {dirname, join, posix, resolve} from 'node:path';

import {
  type ExtraTools,
  fail,
  ok,
  type ToolImage,
  type ToolResult,
  toolFromDef,
} from '@n8n-werk/core';
import {displayText} from '@n8n-werk/protocol';
import {SHOW_PAGE} from '@n8n-werk/protocol/host-api/canvas';
import {
  DESKTOP_WIDTH,
  INLINE_WIDTH,
  MAX_PREVIEW_PAGES,
  pageFrameUrl,
  type PreviewPage,
  previewKey,
  previewUrl,
} from '@n8n-werk/protocol/host-api/preview';
import {CloudSandbox, type Mount, type Sandbox} from '@n8n-werk/sandbox';
import {z} from 'zod';

import type {BlobStore} from '../data/blob-store';
import {
  CHECK_SCRIPT,
  checkSource,
  looksLikeAppUi,
  PAGE_CHECK_SCRIPT,
  type PageInspection,
  type PageInspector,
} from './canvas-check';
import {canvasDocument} from './canvas-kit';
import {
  NAMED_THEMES,
  resolveTheme,
  type ThemeChoices,
  themeCss,
} from './canvas-theme';
import {deduplicatePreviewDir, uploadPreviewToBlobs} from './preview-cas';
import {
  ensurePagesIgnored,
  isInside,
  PAGES_DIR,
  projectPagesDir,
  PAGES_GITIGNORE,
  realish,
  snapshotFolder,
  snapshotRemoteFolder,
  threadPagesRoot,
} from './preview-files';

/** Large enough for a rich page, small enough to keep transcripts sane. */
const MAX_HTML = 200_000;

/** How much of a built page's text the result quotes, per page. */
const MAX_PAGE_TEXT = 1500;

const schema = z.object({
  title: displayText(100, {min: 1}).describe('Shown above the page.'),
  group: displayText(100)
    .optional()
    .describe(
      "Names one exploration, e.g. 'auth-flow'. Pass the same group to show a revised version; the chat keeps the newest and the user can flip back. Default: the title.",
    ),
  html: z
    .string()
    .min(1)
    .max(MAX_HTML)
    .optional()
    .describe(
      'A page you write: its body as HTML, with any <style> and <script> it needs. It sits inside your reply, on the design kit (see the canvas skill). Give this or dir.',
    ),
  theme: z
    .union([
      z.string().max(40),
      z.object({
        primary: z.string().max(40).describe('The one accent colour.'),
        surface: z.string().max(40).optional(),
        ink: z.string().max(40).optional(),
        muted: z.string().max(40).optional(),
        hairline: z.string().max(40).optional(),
        danger: z.string().max(40).optional(),
        radius: z.string().max(20).optional(),
        font: z
          .string()
          .max(120)
          .optional()
          .describe('Font family for text, e.g. "Geist, system-ui".'),
        dark: z
          .object({
            primary: z.string().max(40).optional(),
            surface: z.string().max(40).optional(),
            ink: z.string().max(40).optional(),
            muted: z.string().max(40).optional(),
            hairline: z.string().max(40).optional(),
            danger: z.string().max(40).optional(),
          })
          .optional()
          .describe("The design's dark-mode colours, when it has them."),
      }),
    ])
    .optional()
    .describe(
      `With html: this project's design, once you know it (see the canvas skill): its tokens as hex colours, or a named style (${Object.keys(NAMED_THEMES).join(', ')}), or "project" to go back to what's found in the project's stylesheets. Saved for the project and applied to every later page, so pass it once.`,
    ),
  dir: z
    .string()
    .optional()
    .describe(
      "A prototype: workspace path of a folder you built, inside this thread's pages folder, with an index.html (see the prototype skill). Give this or html.",
    ),
  pages: z
    .array(
      z.object({
        file: z
          .string()
          .describe('An HTML file in dir, e.g. index.html or option-b.html.'),
        label: displayText(60, {min: 1}).describe(
          'What the user chooses it by, e.g. "Now" or "B: labels".',
        ),
        width: z
          .number()
          .int()
          .min(160)
          .max(1600)
          .optional()
          .describe(
            "A fixed width in pixels, e.g. a sidebar's; default: laid out as a 1280x800 window.",
          ),
      }),
    )
    .min(1)
    .max(MAX_PREVIEW_PAGES)
    .optional()
    .describe(
      "With dir: several versions side by side, current first; the user can choose one. Default: dir's index.html.",
    ),
});

type Input = z.infer<typeof schema>;

const DESCRIPTION = `Show a page in the chat, for the user to read or try. Give html for a page you write yourself (a diagram, chart, table, walkthrough or any other visual explanation, no build): it appears inside your reply with nothing around it, in the app's light or dark mode and the design saved for the project. Or give dir for a prototype you built into this thread's pages folder (how an app, screen or component looks or behaves, design options, a designed page), shown as a card the user opens. Load the canvas or prototype skill first. The page is loaded out of sight first: one with problems is held back and the result says what to fix. Pages run sandboxed without network access.`;

/** Fixed, so it can sit in the system prompt; the how-to is in the app's canvas and prototype skills. */
const SECTION = `${SHOW_PAGE} shows a page in the chat: one you write as HTML, which appears inside your reply as part of it, to explain code, data or architecture; or a prototype you build from the project's own code to show how a UI looks or behaves. When a picture would teach faster than prose, or trying something would help the user decide, show a page instead of writing paragraphs, and never draw in ASCII. Before the first one in a thread, load the matching skill (canvas or prototype) and follow it.`;

/** What a held-back page's result starts with. */
const HELD =
  "Not shown to the user: the page was loaded out of sight first and has problems they'd see.";

/** Workspace path of a folder inside the first project folder, as the agent addresses it. */
function workspacePath(mounts: readonly Mount[], rel: string): string {
  return mounts.length > 1 ? `${mounts[0]!.name}/${rel}` : rel;
}

/** What the check found, as lines for the result; `what` names the page when there are several. */
function describeCheck(
  what: string,
  drawn: PageInspection | null,
): {lines: string[]; problems: boolean} {
  const errors = drawn?.errors ?? [];
  const issues = drawn?.issues ?? [];
  const lines: string[] = [];
  if (errors.length)
    lines.push(
      `${what}script errors:\n${errors.map(e => `- ${e}`).join('\n')}`,
    );
  if (issues.length)
    lines.push(
      `${what}problems the user will see:\n${issues.map(e => `- ${e}`).join('\n')}`,
    );

  return {lines, problems: errors.length + issues.length > 0};
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The page tool for one thread. A canvas's HTML is written onto the design kit and saved under the thread; a built
 * folder in the thread's pages folder in the project is copied there, so it shows again when the thread is reopened,
 * whatever happens to the project's copy. Either is then drawn out of sight to check it, where the desktop can.
 */
export function pageTools({
  threadId,
  threadDir,
  sandbox,
  designDir,
  projectKey,
  choices,
  inspect,
  blobs,
  deferred = false,
  onShown,
}: {
  threadId: string;
  threadDir: string;
  sandbox: Sandbox;
  /** A project folder on this computer, to find its design system for canvases; absent for none. */
  designDir?: string;
  /** Fallback key for saving/recalling canvas theme choices on cloud-only projects without a local folder. */
  projectKey?: string;
  choices?: ThemeChoices;
  /** Draws the page out of sight to check it; absent without a desktop. */
  inspect?: PageInspector;
  /** Optional cloud blob store: used when the sandbox runs in the cloud so previews are persisted there. */
  blobs?: BlobStore;
  deferred?: boolean;
  onShown?: (kind: 'page' | 'prototype') => void;
}): ExtraTools {
  const mounts = sandbox.mounts;
  const projectDir = mounts[0]?.path;
  // A cloud thread's files are on another machine: its paths aren't this computer's, and only its shell reaches them.
  const remote = sandbox instanceof CloudSandbox;

  if (projectDir && !remote) {
    try {
      ensurePagesIgnored(projectDir);
    } catch {
      // A folder the app can't write to can't hold pages either; the tool says so when it's used.
    }
  }

  let remoteIgnored = false;

  const ensureRemoteIgnored = async () => {
    if (!projectDir || !remote || remoteIgnored) return;
    remoteIgnored = true;
    const dir = posix.join(projectDir, PAGES_DIR);
    await sandbox
      .run(
        'sh',
        [
          '-c',
          `mkdir -p "$1" && { [ -f "$1/.gitignore" ] || printf '%s' "$2" > "$1/.gitignore"; }`,
          'sh',
          dir,
          PAGES_GITIGNORE,
        ],
        {cwd: projectDir},
      )
      .catch(() => {
        remoteIgnored = false;
      });
  };

  const root = !projectDir
    ? undefined
    : remote
      ? posix.join(projectDir, PAGES_DIR, threadId)
      : realish(threadPagesRoot(projectDir, threadId));

  const inside = remote
    ? (p: string, c: string) =>
        c === p || c.startsWith(p.endsWith('/') ? p : `${p}/`)
    : isInside;

  const folder = projectDir
    ? `${workspacePath(mounts, posix.join(remote ? PAGES_DIR : projectPagesDir(projectDir), threadId)).replace(/\\/g, '/')}/`
    : undefined;

  const check = (
    callId: string,
    page: PreviewPage,
    script: string,
    inline = false,
  ) => {
    if (!inspect) return Promise.resolve(null);
    const url = previewUrl(threadId, callId, page.file);

    // A page written as HTML is checked the way it's shown: in the chat's column.
    return inspect({
      url: inline ? pageFrameUrl(url, {mode: 'light', inline: true}) : url,
      width: page.width ?? (inline ? INLINE_WIDTH : DESKTOP_WIDTH),
      script,
      capture: !inline,
    }).catch(() => null);
  };

  /**
   * Groups whose page was held back for what the check found. A page that throws is always held back; one with
   * lesser problems is held back once, and shown the next time whatever is left, so a check that's wrong about a
   * page can't keep it from the user.
   */
  const held = new Set<string>();

  const holdBack = (group: string, broken: boolean): boolean => {
    if (!broken && held.has(group)) return false;
    held.add(group);

    return true;
  };

  async function showCanvas(
    input: Input & {html: string},
    callId: string,
  ): Promise<ToolResult> {
    if (looksLikeAppUi(input.html))
      return fail(
        `This looks like a mockup of an app's UI (controls and layout chrome, no diagram, chart or table), which a canvas isn't for. Load the prototype skill, build it as a page in this thread's pages folder${folder ? `, ${folder},` : ''} with the project's real components where you can or plain HTML for a quick mockup, and show it with dir.`,
      );
    const key = previewKey(callId);
    const dir = join(threadDir, 'previews', key);
    const dataDir = dirname(dirname(threadDir));
    const theme = await resolveTheme({
      choice: input.theme,
      choices,
      projectDir: designDir,
      projectKey,
    });

    try {
      await mkdir(dir, {recursive: true});
      await writeFile(
        join(dir, 'index.html'),
        canvasDocument(input.title, input.html, themeCss(theme.tokens)),
      );

      await deduplicatePreviewDir(dir, dataDir);
    } catch (err) {
      return fail((err as Error).message);
    }

    const source = checkSource(input.html);
    const drawn = await check(
      callId,
      {file: 'index.html', label: input.title},
      CHECK_SCRIPT,
      true,
    );

    const found = describeCheck('', {
      errors: drawn?.errors ?? [],
      issues: [...source, ...(drawn?.issues ?? [])],
    });

    const broken = (drawn?.errors.length ?? 0) > 0;

    if (
      found.problems &&
      holdBack(input.group?.trim() || input.title, broken)
    ) {
      await rm(dir, {recursive: true, force: true}).catch(() => {});

      return fail(
        [
          HELD,
          ...found.lines.map(capitalize),
          broken
            ? `Fix them and call ${SHOW_PAGE} again.`
            : `Fix them and call ${SHOW_PAGE} again. If the same call would only repeat these, it's shown as it is.`,
        ].join('\n\n'),
      );
    }

    if (remote && blobs) {
      await uploadPreviewToBlobs(dir, threadId, key, blobs, dataDir).catch(
        err => {
          console.error(
            `[page] failed to upload cloud preview ${threadId}/${key}:`,
            err,
          );
        },
      );
    }

    const lines = [
      `Showing the page inside your reply, styled with ${theme.source}.`,
      ...found.lines.map(capitalize),
    ];

    if (found.problems)
      lines.push('It was shown with these left; fix them if they matter.');
    else if (!drawn)
      lines.push(
        "It couldn't be drawn here to check, so ask the user if it looks right.",
      );
    else lines.push('It was drawn and checked: no problems found.');

    return ok(lines.join('\n\n'), input.title);
  }

  async function showBuilt(
    input: Input & {dir: string},
    callId: string,
    resolvePath: (p: string) => string,
  ): Promise<ToolResult> {
    if (!root || !folder)
      return fail(
        'This thread has no project folder to build pages in. Use html for a canvas instead.',
      );
    let dir: string;

    try {
      dir = resolvePath(input.dir);
    } catch (err) {
      return fail((err as Error).message);
    }

    if (!inside(root, dir))
      return fail(
        `Build pages in this thread's pages folder, ${folder}, and show them from there.`,
      );
    const isDir = remote
      ? (await sandbox.stat(dir).catch(() => undefined)) !== undefined &&
        (await sandbox.readDir(dir).then(
          () => true,
          () => false,
        ))
      : existsSync(dir) && statSync(dir).isDirectory();

    if (!isDir) return fail(`Folder not found: ${input.dir}`);
    const pages = input.pages ?? [{file: 'index.html', label: input.title}];

    for (const page of pages) {
      const file = remote
        ? posix.resolve(dir, page.file)
        : resolve(dir, page.file);

      const exists = remote
        ? (await sandbox.stat(file).catch(() => undefined)) !== undefined
        : existsSync(file);

      if (!inside(dir, file) || !/\.html?$/i.test(file) || !exists) {
        return fail(`${page.file} isn't an HTML file in ${input.dir}.`);
      }
    }

    const key = previewKey(callId);
    const dest = join(threadDir, 'previews', key);
    const dataDir = dirname(dirname(threadDir));

    try {
      await ensureRemoteIgnored();
      if (remote) await snapshotRemoteFolder(sandbox, dir, dest);
      else await snapshotFolder(dir, dest);
      await deduplicatePreviewDir(dest, dataDir);
    } catch (err) {
      await rm(dest, {recursive: true, force: true}).catch(() => {});

      return fail((err as Error).message);
    }

    const drawn = await Promise.all(
      pages.map(p => check(callId, p, PAGE_CHECK_SCRIPT)),
    );

    const lines: string[] = [];
    const images: ToolImage[] = [];
    let problems = false;

    pages.forEach((page, i) => {
      const result = drawn[i]!;
      const what = pages.length > 1 ? `${page.file} (${page.label}): ` : '';
      const found = describeCheck(what, result);
      problems ||= found.problems;
      // A file name keeps its case; only a line that starts with words is capitalized.
      lines.push(...(what ? found.lines : found.lines.map(capitalize)));
      const text = result?.text?.trim();
      if (text)
        lines.push(
          `${what}${what ? 'its' : 'Its'} text as rendered:\n${text.length > MAX_PAGE_TEXT ? `${text.slice(0, MAX_PAGE_TEXT)}…` : text}`,
        );

      if (result?.screenshot?.byteLength) {
        images.push({
          data: result.screenshot,
          mediaType: 'image/png',
        });
      }
    });

    const withImages = (res: ToolResult): ToolResult =>
      images.length > 0 ? {...res, images} : res;

    if (problems && holdBack(input.group?.trim() || input.title, false)) {
      await rm(dest, {recursive: true, force: true}).catch(() => {});

      return withImages(
        fail(
          [
            HELD,
            ...lines,
            `Fix them, rebuild, and call ${SHOW_PAGE} again. If the same call would only repeat these, it's shown as it is.`,
          ].join('\n\n'),
        ),
      );
    }

    if (remote && blobs) {
      await uploadPreviewToBlobs(dest, threadId, key, blobs, dataDir).catch(
        err => {
          console.error(
            `[page] failed to upload cloud preview ${threadId}/${key}:`,
            err,
          );
        },
      );
    }

    lines.unshift(
      pages.length > 1
        ? `Showing ${pages.length} versions side by side: ${pages.map(p => p.label).join(', ')}. The user can choose one; their pick arrives as a message.`
        : 'Showing the page in the chat.',
    );

    if (problems)
      lines.push('It was shown with these left; fix them if they matter.');
    else if (drawn.some(d => !d))
      lines.push(
        "It couldn't be loaded here to check, so ask the user if it looks right.",
      );
    else if (images.length > 0)
      lines.push(
        'It was loaded and checked: no errors. Inspect the attached screenshot(s) to make sure the layout, theme, proportions and copy look like the real app - if anything looks off, clipped or fake, fix it and call show_page again with the same group.',
      );
    else
      lines.push(
        'It was loaded and checked: no errors. Make sure the text above is what the user should see.',
      );

    return withImages(ok(lines.join('\n\n'), input.title));
  }

  const tool = toolFromDef({
    description: DESCRIPTION,
    schema,
    async run(input, ctx) {
      if (!ctx.callId)
        return fail('This call has no id to keep the page under.');
      if (input.html !== undefined && input.dir !== undefined)
        return fail(
          'Give html for a canvas or dir for a built page, not both.',
        );

      if (input.html !== undefined) {
        const res = await showCanvas({...input, html: input.html}, ctx.callId);
        if (res.ok) onShown?.('page');

        return res;
      }

      if (input.dir !== undefined) {
        const res = await showBuilt({...input, dir: input.dir}, ctx.callId, p =>
          ctx.sandbox.resolve(p),
        );

        if (res.ok) onShown?.('prototype');

        return res;
      }

      return fail(
        'Give html (a canvas on the design kit) or dir (a folder you built in the pages folder).',
      );
    },
  });

  return {
    tools: {[SHOW_PAGE]: tool},
    sections: [
      {
        slot: 'app',
        title: 'Pages',
        body: deferred
          ? SECTION.replace(
              'show_page shows',
              "show_page (in the tool catalog's display namespace) shows",
            )
          : SECTION,
        ...(folder && {
          context: `This thread's pages folder: \`${folder}\``,
          own: true,
        }),
      },
    ],
  };
}
