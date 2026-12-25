import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';

import type {FeatureFlagId} from '@n8n-werk/protocol';
import type {CloudProvider, SandboxFactory} from '@n8n-werk/sandbox';
import type {TelemetryClient} from '@n8n-werk/telemetry';

import type {PageInspector} from './canvas/canvas-check';

/**
 * Encrypts secrets (API keys, MCP secrets and tokens) before they're saved in settings. The desktop app uses the OS
 * keychain; a headless host uses a key it's given (`KeyCipher`).
 */
export interface SecretCipher {
  /** Throws, saying why, when secrets can't be stored safely here. */
  encrypt(value: string): string;
  /** Undefined when the value can't be decrypted, e.g. it was saved by another machine. */
  decrypt(value: string): string | undefined;
}

/**
 * The machine the user sits at, for the few things a host does on it: opening files and folders and links. A headless
 * host has none, and the calls that need it are `local-only` in the contract.
 */
export interface DesktopShell {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
  openExternal(url: string): Promise<void>;
  /** Moves a file or folder to the trash (macOS Trash, Windows Recycle Bin, Linux trash). */
  trashItem?(path: string): Promise<void>;
  /** Asks the user for folders; empty when they cancel. */
  pickFolders(defaultPath: string): Promise<string[]>;
  /** Asks where to save a file, starting from `defaultPath`, under the dialog's `title`; null when they cancel. */
  pickSaveFile?(
    defaultPath: string,
    filter: {name: string; extensions: string[]},
    title: string,
  ): Promise<string | null>;
  /** Downloads a pending Open in Loop link once, or returns null if none was opened. */
  takeDevHubImport?(): Promise<Uint8Array | null>;
  /** Asks for one file to open; null when they cancel. */
  pickOpenFile?(filter: {
    name: string;
    extensions: string[];
  }): Promise<string | null>;
  /**
   * Shows a system notification. Clicking it brings the window to the front and, with `threadId`, tells the host
   * (`AppContext.notificationClicked`) so it opens that thread: a plain value rather than a callback, so it can cross
   * from the server process to main and back. Whether the window is focused is pushed to the host the same way
   * (`AppContext.windowFocus`) instead of asked for.
   */
  notify?(note: {title: string; body: string; threadId?: string}): void;
  /**
   * Whether any agent is working: a turn is running in some thread, not waiting on the user. Said each time it changes,
   * and `false` when the host stops, so the desktop can keep the computer awake meanwhile if the user asked it to.
   */
  agentsWorking?(working: boolean): void;
  /** Opens a file in the default web browser, whatever app its type would normally open in. */
  openInBrowser(path: string): Promise<void>;
  /** Draws a page in a hidden window and runs a check in it, so a canvas is checked before the user sees it. */
  inspectPage?: PageInspector;
  /**
   * The browser built into the app, which the user sees in tabs and the agent drives with the browser tools. Each
   * thread has its own tabs; the agent drives the one of its thread the user last looked at, or opens one.
   */
  browser?: {forThread(threadId: string): BrowserControl};
}

/** A page in the built-in browser, as the agent's tools report it. */
export interface BrowserPage {
  url: string;
  title: string;
}

/** A frame (main document or iframe) inside a browser tab. */
export interface BrowserFrame {
  /** Frame index within the tab (`0` is the main frame; `1..N` are subframes). */
  index: number;
  url: string;
  name: string;
}

/** Drives the app's built-in browser. Targets are refs from `read` (e.g. "12") or CSS selectors. */
export interface BrowserControl {
  /** Loads a URL and brings the thread's browser tab to the front; resolves once the page is ready. */
  open(url: string): Promise<BrowserPage>;
  /** The page's text (including cross-origin iframes when available), with links, buttons and fields numbered as refs. */
  read(selector?: string): Promise<{page: BrowserPage; text: string}>;
  click(target: string): Promise<BrowserPage>;
  /** Replaces a field's value with `text`; `submit` presses Enter after. */
  type(target: string, text: string, submit: boolean): Promise<BrowserPage>;
  go(where: 'back' | 'forward' | 'reload'): Promise<BrowserPage>;
  /** Waits for a CSS selector to match an element in the page, up to `timeoutMs`. */
  waitFor(selector: string, timeoutMs?: number): Promise<BrowserPage>;
  /** Runs a script in the page (or a target iframe by index or URL/name match) and returns its result as JSON text. */
  evaluate(script: string, frame?: number | string): Promise<string>;
  /** Lists the tab's frames (main frame at index 0, followed by subframes). */
  frames?(): Promise<BrowserFrame[]>;
  /** The visible part of the page as PNG; null when nothing is showing. */
  screenshot(): Promise<Buffer | null>;
}

/**
 * Image work for attachments: `sharpImages` (node/images.ts) in the desktop app and the CLI; `passthroughImages` does none.
 */
export interface ImageCodec {
  /**
   * The image no larger than `edge` on its longest side and, when it can, no heavier than `maxBytes`: in the same format
   * when that's light enough, as a JPEG when not (a photo or noise saved as PNG), a little smaller if it must be, but
   * never so small its text can't be read: then over `maxBytes`. The bytes as they were when it can't read them.
   */
  downscale(
    bytes: Buffer,
    mediaType: 'image/png' | 'image/jpeg',
    fit: {edge: number; maxBytes: number},
  ): Promise<{bytes: Buffer; mediaType: 'image/png' | 'image/jpeg'}>;
  /** A data URL of the image at a file, fitted within `edge` when given, or null when it isn't an image it can read. */
  dataUrl(file: string, edge?: number): Promise<string | null>;
}

const PASSTHROUGH_IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function sniffImageType(bytes: Buffer, file: string): string | null {
  const byExt = PASSTHROUGH_IMAGE_TYPES[extname(file).toLowerCase()];
  if (byExt) return byExt;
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

  return null;
}

/** No resizing: images are kept as they are, and previews return a data URL by extension or magic bytes. */
export const passthroughImages: ImageCodec = {
  downscale: async (bytes, mediaType) => ({bytes, mediaType}),
  dataUrl: async file => {
    const bytes = await readFile(file).catch(() => null);
    if (!bytes || bytes.length === 0) return null;
    const type = sniffImageType(bytes, file);

    return type ? `data:${type};base64,${bytes.toString('base64')}` : null;
  },
};

/** What a host needs from where it runs, so nothing below the edge depends on Electron. */
export interface HostEnv {
  /** Where settings, the workspace, threads, worktrees and caches live. */
  dataDir: string;
  /** The user's home folder, e.g. for the Personal project. */
  homeDir: string;
  /**
   * Data folders of earlier copies of the app that weren't moved to `dataDir` (it already existed). What can be
   * taken in from them without clashing is, once: today, long-term memory.
   */
  legacyDataDirs?: string[];
  cipher: SecretCipher;
  images: ImageCodec;
  /** Where threads run: seatbelt on the desktop, unisolated in tests, a container on a cloud host. */
  sandboxes: SandboxFactory;
  /** Where cloud threads' boxes come from; absent to use Daytona with the key saved in settings. */
  cloudProvider?: CloudProvider;
  /**
   * Every thread runs in the cloud and projects are repositories known by URL: a cloud host has no folders of its own to
   * offer threads.
   */
  cloudOnly?: boolean;
  /** Multi-tenant account id, used to tag server-managed cloud sandboxes so billing and cleanup can group them. */
  accountId?: string;
  /** Where OAuth callbacks for remote MCP servers return; defaults to a local 127.0.0.1 callback server. */
  mcpOAuthCallback?: import('@n8n-werk/mcp').OAuthCallback;
  /** Desktop only: allow threads to follow push events on managed MCP servers. */
  mcpEvents?: boolean;
  /** Override the host's MCP runtime: `'disabled'` for none, or a prebuilt runtime; absent opens the managed McpService. */
  mcp?: import('@n8n-werk/mcp').McpRuntime | 'disabled';
  /** Whether sessions receive Loop's own app-management tools (`loop_*`); defaults to true. */
  appTools?: boolean;
  /** Private in-memory headless CLI host (omits desktop UI surfaces and shares prompt caches by prefix hash). */
  ephemeral?: boolean;
  /** Compact read-only review defaults (200-line reads, 30-match searches, concise review role). */
  reviewProfile?: boolean;
  /**
   * Feature flags this environment starts on (or off) until the user picks: the dev build turns them all on. The user's
   * choice in Settings → Feature flags wins. Absent flags start off.
   */
  featureFlags?: Partial<Record<FeatureFlagId, boolean>>;
  /** Absent on a headless host. */
  desktop?: DesktopShell;
  /**
   * The skills shipped with the app (e.g. how to draw a canvas or build a prototype for `show_page`): the host package's
   * `skills` folder, copied into the installed app. Absent for none.
   */
  appSkillsDir?: string;
  /**
   * The folder watcher's thread (`dir-watch-thread.ts`) as the app's build wrote it: an app that bundles the host builds
   * that file as a program of its own. Absent where the host runs from source (tests, the server), which starts the file
   * itself.
   */
  watchThread?: string;
  /** Whether sessions load skills from the user's home folder (`~/.agents/skills`); defaults to true. */
  globalSkills?: boolean;
  /** Additional pre-resolved skills injected into every session (e.g. staged runner skills). */
  extraSkills?: readonly import('@n8n-werk/core').ExtraSkill[];
  /** The app running the host, named in thread exports; absent where there's no versioned app (tests). */
  app?: {version: string; electron?: string};
  /** Provider-agnostic telemetry client; defaults to a no-op client when absent (tests). */
  telemetry?: TelemetryClient;
}

/** Why a call that needs the app on the user's machine (a picker, Finder) was refused. */
export const DESKTOP_ONLY =
  'This only works in the desktop app on this computer.';

/** The desktop shell, or an error saying the call needs the machine the user sits at. */
export function requireDesktop(env: HostEnv): DesktopShell {
  if (!env.desktop) throw new Error(DESKTOP_ONLY);

  return env.desktop;
}
