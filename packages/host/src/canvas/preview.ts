import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {basename, extname, join, normalize, relative, resolve} from 'node:path';
import {Readable} from 'node:stream';
import {gunzipSync} from 'node:zlib';

import {
  ATTACHMENT_KEY,
  DESKTOP_WIDTH,
  fileView,
  KIT_HOST,
  PREVIEW_HTTP_PATH,
  PREVIEW_SCHEME,
  splitPreviewTicket,
  THUMB_PATH,
} from '@n8n-werk/protocol/host-api/preview';

import {kitAsset} from './canvas-assets';
import {COMMENT_BRIDGE} from './comment-bridge';
import {previewHasFile, readPreviewCasAsset} from './preview-cas';
import {CONTENT_TYPES, injectScript, isInside} from './preview-files';

/** Captures a page as a PNG, cached at `cache`; null when it can't. Only the desktop app can. */
export type PageThumbnailer = (opts: {
  url: string;
  cache: string;
  width: number;
}) => Promise<Buffer | null>;

const HOST =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{16})$/;

// Pages post their height, errors and unhandled Escape presses to the app; the frame has no other way out.
const PAGE_REPORTER = `(() => {
  const post = (msg) => parent.postMessage({ source: "${PREVIEW_SCHEME}", ...msg }, "*");
  // Kept in the page too, for show_page's check (canvas-check.ts), which reads it once the page has loaded.
  const report = (window.__pageReport = { errors: [], failed: [], blocked: [] });
  const keep = (list, item) => list.length < 50 && list.push(item);
  window.__loopReport = (e) => {
    const message = String(e?.message ?? e);
    keep(report.errors, message);
    post({ type: "error", message });
  };
  addEventListener("error", (e) => {
    const el = e.target;
    // A file that didn't load fires on its element, not the window, and doesn't bubble: caught on the way down.
    if (el && el !== window && (el.src || el.href)) return keep(report.failed, el.src || el.href);
    window.__loopReport(e.error ?? e.message);
  }, true);
  addEventListener("unhandledrejection", (e) => window.__loopReport(e.reason));
  addEventListener("securitypolicyviolation", (e) => keep(report.blocked, e.blockedURI || e.violatedDirective));
  const consoleError = console.error;
  console.error = (...args) => {
    keep(report.errors, args.map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ").slice(0, 500));
    consoleError.apply(console, args);
  };
  // Keys go to the frame once it has focus; pass Escape on unless the page used it (closing its own menu, say).
  // Caught first, so a page that stops the event still passes it on; whether it handled it is known once it's dispatched.
  addEventListener("keydown", (e) => {
    if (e.key === "Escape") setTimeout(() => e.defaultPrevented || post({ type: "escape" }));
    // Cmd+S (Ctrl+S elsewhere) saves the page, as it would in a browser.
    const mac = /Mac/.test(navigator.platform);
    const mod = (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
    if (mod && e.code === "KeyS" && !e.shiftKey) {
      e.preventDefault();
      post({ type: "save" });
    } else if (mod && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      post({ type: "zoom", dir: "in" });
    } else if (mod && (e.key === "-" || e.key === "_")) {
      e.preventDefault();
      post({ type: "zoom", dir: "out" });
    } else if (mod && e.key === "0") {
      e.preventDefault();
      post({ type: "zoom", dir: "reset" });
    }
  }, true);
  // Pinch-to-zoom (trackpad pinch fires ctrl+wheel) steps the preview zoom instead of browser-zooming the frame.
  let pinch = 0;
  addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    pinch += e.deltaY;
    if (Math.abs(pinch) >= 24) {
      post({ type: "zoom", dir: pinch < 0 ? "in" : "out" });
      pinch = 0;
    }
  }, { passive: false });
  // A right-click the page doesn't handle itself opens the app's menu for it, where it was clicked — unless the user
  // right-clicked selected text, an editable field, or a link, where the app's fallback menu handles Copy/Paste/Link.
  const nonTextInputs = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);
  const hasNativeMenu = (target) => {
    if (getSelection()?.toString().length) return true;
    const el = target instanceof Element ? target : target?.parentElement;
    if (!el) return false;
    if (el.closest("a[href], area[href], textarea")) return true;
    const input = el.closest("input");
    if (input && !nonTextInputs.has((input.type || "text").toLowerCase())) return true;
    return el instanceof HTMLElement && el.isContentEditable;
  };
  addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented || hasNativeMenu(e.target)) return;
    if (!/(?:^|[#&])inline(?:=|&|$)/.test(location.hash)) e.preventDefault();
    post({ type: "contextmenu", x: e.clientX, y: e.clientY });
  });
  // The height of what the page holds, not of its frame, so a frame sized to it can shrink as well as grow.
  addEventListener("DOMContentLoaded", () => {
    const body = document.body;
    const measure = () => {
      const style = getComputedStyle(body);
      post({ type: "height", height: Math.ceil(body.getBoundingClientRect().height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)) });
    };
    new ResizeObserver(measure).observe(body);
  });
  // Chromium lets a frame's scrollIntoView and focus scroll the app around it too, so a page that scrolls to something
  // (a transcript following its last message, say) drags the chat to the preview and fights the chat's own scrolling.
  // Keep the page's scrolling inside its frame: scroll each of its own scroll containers, never past its viewport.
  const scrollIntoView = Element.prototype.scrollIntoView;
  const scrolls = (el) => {
    const style = getComputedStyle(el);
    return /auto|scroll|overlay/.test(style.overflowX + style.overflowY);
  };
  Element.prototype.scrollIntoView = function (arg) {
    const opts =
      arg && typeof arg === "object" ? arg : { block: arg === false ? "end" : "start", inline: "nearest" };
    scrollIntoView.call(this, { ...opts, container: "nearest" });
    for (let el = this.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (scrolls(el)) scrollIntoView.call(el, { ...opts, container: "nearest" });
    }
  };
  Element.prototype.scrollIntoViewIfNeeded = function () {
    this.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (opts) {
    focus.call(this, { ...opts, preventScroll: true });
    if (!opts?.preventScroll) this.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  // The sandbox's opaque origin makes localStorage and sessionStorage throw; give the page in-memory ones instead.
  const memoryStorage = () => {
    const items = new Map();
    return {
      get length() { return items.size; },
      key: (i) => [...items.keys()][i] ?? null,
      getItem: (k) => (items.has(String(k)) ? items.get(String(k)) : null),
      setItem: (k, v) => void items.set(String(k), String(v)),
      removeItem: (k) => void items.delete(String(k)),
      clear: () => items.clear(),
    };
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      window[name];
    } catch {
      Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
    }
  }
})();`;

/** Every page gets the reporter, and the comment bridge after it. */
const REPORTER = `${PAGE_REPORTER}\n${COMMENT_BRIDGE}`;

// Pages may load what's in their own preview, and nothing from the network. When served over HTTP instead of the
// custom scheme, `httpOrigin` restricts loads to `/_preview/` on the serving origin so a sandboxed page can't reach
// `/api/` or anywhere else on the network.
const cspFor = (httpOrigin?: string) =>
  httpOrigin
    ? `default-src ${httpOrigin}${PREVIEW_HTTP_PATH} data: blob: 'unsafe-inline' 'unsafe-eval'`
    : `default-src ${PREVIEW_SCHEME}: data: blob: 'unsafe-inline' 'unsafe-eval'`;

/**
 * Adds a `<base>` tag if there isn't one, or rewrites root-relative asset paths (`src="/..."`, `href="/..."`,
 * `url(/...)`)? No: built prototypes may use root-relative paths like `/assets/app.js` that work under
 * `rokura-preview://<host>/`, whereas under `/_preview/<host>/` they would resolve against `/` instead of
 * `/_preview/<host>/`. Adding `<base href="/_preview/<host>/">` doesn't help leading-`/` paths, so we rewrite
 * leading-`/` `src`/`href` attributes too when serving over HTTP.
 */
const rewriteForHttp = (
  html: string,
  httpOrigin?: string,
  previewRoot?: string,
  mount = PREVIEW_HTTP_PATH,
): string => {
  if (!httpOrigin) return html;
  let out = html.replaceAll(`${PREVIEW_SCHEME}://`, `${httpOrigin}${mount}`);

  if (previewRoot)
    out = out.replace(
      /\b(src|href)=(["'])\/(?!\/|_preview\/)/gi,
      `$1=$2${previewRoot}`,
    );

  return out;
};

const ATTACHMENT_HOST = new RegExp(
  `^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.${ATTACHMENT_KEY}$`,
);

/** An HTML file the user sent or is sending, sandboxed like a preview. */
const pageResponse = (
  html: string,
  httpOrigin?: string,
  mount?: string,
  previewRoot?: string,
): Response =>
  new Response(
    injectScript(
      rewriteForHttp(html, httpOrigin, previewRoot, mount),
      REPORTER,
    ),
    {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': cspFor(httpOrigin),
        'cache-control': 'no-store',
      },
    },
  );

/**
 * A PDF, video, audio or SVG file, from disk or memory. Byte ranges are honoured, so video and audio can seek. PDFs
 * get no CSP, since their viewer is Chromium's own page and a PDF runs no code; an SVG gets one that stops any script
 * in it should it be opened as a page.
 */
async function fileResponse(
  req: Request,
  source: {path: string} | {bytes: Uint8Array},
  type: string,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const size =
    'bytes' in source
      ? source.bytes.byteLength
      : await stat(source.path).then(
          s => (s.isFile() ? s.size : null),
          () => null,
        );

  if (size === null)
    return new Response('This file is no longer there.', {status: 404});

  const headers: Record<string, string> = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...(type === 'image/svg+xml'
      ? {
          'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        }
      : {}),
    ...extraHeaders,
  };

  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');

  if (range && (range[1] || range[2])) {
    // "bytes=-500" is the last 500 bytes; "bytes=100-" runs to the end.
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else start = Math.max(0, size - Number(range[2]));

    if (start > end || start >= size)
      return new Response(null, {
        status: 416,
        headers: {'content-range': `bytes */${size}`},
      });
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }

  headers['content-length'] = String(size === 0 ? 0 : end - start + 1);
  const status = headers['content-range'] ? 206 : 200;
  if (size === 0) return new Response(null, {status, headers});

  const body =
    'bytes' in source
      ? source.bytes.slice(start, end + 1)
      : (Readable.toWeb(
          createReadStream(source.path, {start, end}),
        ) as ReadableStream<Uint8Array>);

  return new Response(body, {status, headers});
}

/**
 * An attached file of a thread, as `rokura-preview://<threadId>.attachments/<id>`: an HTML page sandboxed like a
 * preview, or a PDF, video, audio or SVG file for Chromium to show (see fileView).
 */
async function serveAttachment(
  req: Request,
  dir: string,
  url: URL,
  httpOrigin?: string,
  mount?: string,
): Promise<Response> {
  let id: string;

  try {
    id = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return new Response(null, {status: 400});
  }

  const view = fileView(id);
  if (!id || basename(id) !== id || !view || view.kind === 'text')
    return new Response(null, {status: 404});

  if (view.kind !== 'page')
    return fileResponse(req, {path: join(dir, id)}, view.type);
  const body = await readFile(join(dir, id)).catch(() => null);
  if (!body)
    return new Response('This attachment is no longer there.', {status: 404});

  return pageResponse(body.toString('utf8'), httpOrigin, mount);
}

/** Options for staging an HTML page that may reference sibling static assets (e.g. a mod's HTML slot). */
export interface StagePageOptions {
  /** Directory relative paths inside the HTML resolve against. */
  assetsDir?: string;
  /** Security confinement root (defaults to `assetsDir`). */
  assetsRoot?: string;
  /** Absolute file paths inside `assetsRoot` that must never be served (e.g. a mod's host entrypoint). */
  exclude?: string[];
  /**
   * Stable slot key (e.g. `mod:<id>:<kind>:<slotId>`) that exempts this staged page from `MAX_STAGED` pruning
   * so long-lived open mod pages never lose access to sibling assets as other previews are staged.
   */
  pinKey?: string;
}

/**
 * How a staged file is served: a page, a file whose bytes were written beside this, or a project file read from where
 * it is when it's asked for.
 */
type StagedMeta =
  | {html: true; assetsDir?: string; assetsRoot?: string; exclude?: string[]}
  | {type: string}
  | {type: string; path: string};

const BLOCKED_ASSET_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

const MAX_STAGED = 30;
const MAX_PINNED_PER_KEY = 4;
const PENDING_HOST = `pending.${ATTACHMENT_KEY}`;
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where staged files are kept: inside the data folder, so the host and whatever serves the preview scheme agree. */
export const stagedDir = (dataDir: string): string => join(dataDir, 'staged');

/**
 * Files shown before they're part of a thread, each under a random name: HTML pages and other files the user is about
 * to send, and project files opened in a tab. Kept on disk rather than in memory, so the process that serves the
 * preview scheme (Electron's main) needn't be the one running the host. Only the last few are kept, and none survive
 * the host restarting.
 */
export class PreviewStage {
  /** Oldest first. Kept here since file times are too coarse to order files staged in quick succession. */
  private readonly keys: string[] = [];
  /** Pinned keys (e.g. open mod slots) kept outside the `MAX_STAGED` eviction queue (small ring per `pinKey`). */
  private readonly pinned = new Map<string, string[]>();

  constructor(readonly dir: string) {
    rmSync(dir, {recursive: true, force: true});
  }

  /** Holds a not-yet-sent HTML file and returns where it's served, sandboxed like an attachment. */
  page(html: string, opts?: StagePageOptions): string {
    const meta: StagedMeta = {
      html: true,
      ...(opts?.assetsDir ? {assetsDir: opts.assetsDir} : {}),
      ...(opts?.assetsRoot ? {assetsRoot: opts.assetsRoot} : {}),
      ...(opts?.exclude?.length ? {exclude: opts.exclude} : {}),
    };

    const url = this.stage(meta, html, opts?.pinKey);

    return opts?.assetsDir ? `${url}/` : url;
  }

  /** Holds a not-yet-sent PDF, video or audio file and returns where it's served; null for any other kind of file. */
  file(name: string, bytes: Uint8Array): string | null {
    const view = fileView(name);
    if (!view || !['pdf', 'video', 'audio'].includes(view.kind)) return null;

    return this.stage({type: view.type}, bytes);
  }

  /** Serves a project file (a PDF, video or audio file) from disk, and returns where; null for any other kind of file. */
  localFile(path: string): string | null {
    const view = fileView(path);
    if (!view || !['pdf', 'video', 'audio'].includes(view.kind)) return null;

    return this.stage({type: view.type, path});
  }

  private stage(
    meta: StagedMeta,
    body?: string | Uint8Array,
    pinKey?: string,
  ): string {
    const key = crypto.randomUUID();
    mkdirSync(this.dir, {recursive: true});
    if (body !== undefined) writeFileSync(join(this.dir, key), body);
    // Written last: a request finds the file once its description is there.
    writeFileSync(join(this.dir, `${key}.json`), JSON.stringify(meta));

    if (pinKey) {
      let ring = this.pinned.get(pinKey);

      if (!ring) {
        ring = [];
        this.pinned.set(pinKey, ring);
      }

      ring.push(key);

      while (ring.length > MAX_PINNED_PER_KEY) {
        const old = ring.shift()!;
        rmSync(join(this.dir, `${old}.json`), {force: true});
        rmSync(join(this.dir, old), {force: true});
      }
    } else {
      this.keys.push(key);
      this.prune();
    }

    return `${PREVIEW_SCHEME}://${PENDING_HOST}/${key}`;
  }

  /** Drops the oldest past `MAX_STAGED`. */
  private prune(): void {
    const extra = Math.max(0, this.keys.length - MAX_STAGED);

    for (const key of this.keys.slice(0, extra)) {
      rmSync(join(this.dir, `${key}.json`), {force: true});
      rmSync(join(this.dir, key), {force: true});
      // Only once its files are gone, so a deletion that failed is tried again next time.
      this.keys.shift();
    }
  }
}

function serveStagedAsset(
  req: Request,
  subpath: string,
  meta: {assetsDir?: string; assetsRoot?: string; exclude?: string[]},
  httpOrigin?: string,
): Promise<Response> | Response {
  const gone = () => new Response('Not found.', {status: 404});
  if (!meta.assetsDir) return gone();

  let decoded: string;

  try {
    decoded = decodeURIComponent(subpath);
  } catch {
    return new Response(null, {status: 400});
  }

  if (decoded.includes('\0')) return gone();
  const segments = decoded.split(/[/\\]+/).filter(Boolean);
  if (segments.length === 0) return gone();

  const isBlockedSegment = (seg: string) =>
    seg === '.' ||
    seg === '..' ||
    seg.startsWith('.') ||
    seg.toLowerCase() === 'node_modules';

  for (const seg of segments) {
    if (isBlockedSegment(seg)) {
      return gone();
    }
  }

  const root = resolve(meta.assetsRoot ?? meta.assetsDir);
  const baseDir = resolve(meta.assetsDir);
  if (!existsSync(root) || !existsSync(baseDir)) return gone();

  let realRoot: string;
  let realBase: string;

  try {
    realRoot = realpathSync(root);
    realBase = realpathSync(baseDir);
  } catch {
    return gone();
  }

  const candidate = resolve(realBase, ...segments);
  if (!isInside(realRoot, candidate) || !existsSync(candidate)) return gone();

  let realFile: string;

  try {
    realFile = realpathSync(candidate);
  } catch {
    return gone();
  }

  if (!isInside(realRoot, realFile)) return gone();

  // Re-check resolved path segments so internal symlinks cannot reach .env, .cache, or node_modules.
  const resolvedSegments = relative(realRoot, realFile)
    .split(/[/\\]+/)
    .filter(Boolean);

  for (const seg of resolvedSegments) {
    if (isBlockedSegment(seg)) return gone();
  }

  const lowerName = basename(realFile).toLowerCase();
  const ext = extname(realFile).toLowerCase();
  if (lowerName === 'mod.json' || BLOCKED_ASSET_EXTS.has(ext)) return gone();

  if (meta.exclude?.length) {
    for (const ex of meta.exclude) {
      try {
        const realEx = existsSync(ex) ? realpathSync(ex) : resolve(ex);

        if (
          process.platform === 'win32'
            ? realEx.toLowerCase() === realFile.toLowerCase()
            : realEx === realFile
        ) {
          return gone();
        }
      } catch {
        // Ignore unresolvable exclude entries.
      }
    }
  }

  const type = CONTENT_TYPES[ext] ?? 'application/octet-stream';

  return fileResponse(req, {path: realFile}, type, {
    'access-control-allow-origin': '*',
    ...(type === 'image/svg+xml'
      ? {}
      : {'content-security-policy': cspFor(httpOrigin)}),
  });
}

function serveStaged(
  req: Request,
  url: URL,
  dir: string | undefined,
  httpOrigin?: string,
  mount?: string,
): Promise<Response> | Response {
  const rest = url.pathname.slice(1);
  const slash = rest.indexOf('/');
  const key = slash < 0 ? rest : rest.slice(0, slash);
  const subpath = slash < 0 ? '' : rest.slice(slash + 1);
  const gone = () =>
    new Response('This file is no longer there.', {status: 404});

  if (!dir || !KEY.test(key)) return gone();
  let meta: StagedMeta;

  try {
    meta = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8'));
  } catch {
    return gone();
  }

  const body = join(dir, key);

  if ('html' in meta) {
    if (subpath) return serveStagedAsset(req, subpath, meta, httpOrigin);
    if (!existsSync(body)) return gone();

    const previewRoot =
      httpOrigin && meta.assetsDir
        ? `${httpOrigin}${mount ?? PREVIEW_HTTP_PATH}${PENDING_HOST}/${key}/`
        : undefined;

    return pageResponse(
      readFileSync(body, 'utf8'),
      httpOrigin,
      mount,
      previewRoot,
    );
  }

  if (subpath) return gone();

  return fileResponse(
    req,
    {path: 'path' in meta ? meta.path : body},
    meta.type,
  );
}

/** The kit's shared files, the same for every page; cacheable, and readable by fonts and scripts on opaque origins. */
async function serveKit(url: URL, kitDir?: string): Promise<Response> {
  const asset = await kitAsset(url.pathname.slice(1), kitDir);
  if (!asset) return new Response(null, {status: 404});

  return new Response(new Uint8Array(asset.body), {
    headers: {
      'content-type': asset.type,
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=86400',
    },
  });
}

/**
 * Serves the files of saved previews, each from its own host, as `rokura-preview://` requests, or over HTTP when
 * mounted at `/_preview/<host>/<path>`. A plain fetch handler, so the desktop app serves it through Electron's
 * protocol and a headless host serves it over HTTP. `kitDir` is where an installed app ships the design kit's files
 * (canvas-assets.ts); `stageDir` is the host's `PreviewStage` folder, read on every request since the dev build can
 * switch data folders.
 */
export function previewHandler(
  threadDir: (threadId: string) => string,
  thumbnail?: PageThumbnailer,
  kitDir?: string,
  stageDir?: () => string | undefined,
  ensureBlob?: (key: string) => Promise<boolean>,
): (req: Request) => Promise<Response> {
  return async req => {
    const raw = new URL(req.url);
    let url = raw;
    let httpOrigin: string | undefined;
    // Where this request was mounted: `/_preview/`, or `/_preview/~<ticket>/` when the server handed the page a ticket.
    let mount = PREVIEW_HTTP_PATH;

    if (raw.protocol === 'http:' || raw.protocol === 'https:') {
      if (!raw.pathname.startsWith(PREVIEW_HTTP_PATH))
        return new Response(null, {status: 404});
      let rest = raw.pathname.slice(PREVIEW_HTTP_PATH.length);
      const ticket = splitPreviewTicket(rest);

      if (ticket) {
        mount = `${PREVIEW_HTTP_PATH}~${ticket.ticket}/`;
        rest = ticket.rest;
      }

      const slash = rest.indexOf('/');
      const hostname = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
      if (!hostname) return new Response(null, {status: 404});
      const pathname = slash < 0 ? '/' : rest.slice(slash);
      url = new URL(`${PREVIEW_SCHEME}://${hostname}${pathname}${raw.search}`);
      httpOrigin = raw.origin;
    }

    if (url.hostname === KIT_HOST) return serveKit(url, kitDir);
    if (url.hostname === PENDING_HOST)
      return serveStaged(req, url, stageDir?.(), httpOrigin, mount);
    const attached = ATTACHMENT_HOST.exec(url.hostname);
    if (attached)
      return serveAttachment(
        req,
        threadDir(attached[1]!),
        url,
        httpOrigin,
        mount,
      );
    const host = HOST.exec(url.hostname);
    if (!host) return new Response(null, {status: 404});
    const root = join(threadDir(host[1]!), 'previews', host[2]!);
    let path: string;

    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return new Response(null, {status: 400});
    }

    if (path.startsWith(THUMB_PATH)) {
      if (!thumbnail) return new Response(null, {status: 404});
      const rel = normalize(path.slice(THUMB_PATH.length)).replace(
        /^[/\\]+/,
        '',
      );

      const page = join(root, rel);
      if (
        !isInside(root, page) ||
        !/\.html?$/i.test(page) ||
        !previewHasFile(root, rel)
      )
        return new Response(null, {status: 404});
      const width = Math.round(
        Math.min(
          1600,
          Math.max(160, Number(url.searchParams.get('w')) || DESKTOP_WIDTH),
        ),
      );

      const png = await thumbnail({
        url: `${url.protocol}//${url.host}/${rel.split(/[/\\]/).map(encodeURIComponent).join('/')}`,
        cache: join(`${root}.thumbs`, `${rel}.${width}.png`),
        width,
      });

      if (!png) return new Response(null, {status: 404});

      return new Response(new Uint8Array(png), {
        headers: {'content-type': 'image/png', 'cache-control': 'no-cache'},
      });
    }

    if (path.endsWith('/')) path += 'index.html';
    const file = join(root, normalize(path));
    if (!isInside(root, file)) return new Response(null, {status: 404});
    const type =
      CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';

    // Content-addressed preview assets: pre-gzipped in `<dataDir>/preview-assets/<sha256>.gz` with immutable caching.
    const cas = await readPreviewCasAsset(root, path, {ensureBlob});
    const isMedia = type.startsWith('video/') || type.startsWith('audio/');

    if (isMedia) {
      const mediaHeaders = {
        'content-security-policy': cspFor(httpOrigin),
        'access-control-allow-origin': '*',
      };

      if (cas) {
        return fileResponse(
          req,
          {bytes: new Uint8Array(gunzipSync(cas.gzipped))},
          type,
          mediaHeaders,
        );
      }

      return fileResponse(req, {path: file}, type, mediaHeaders);
    }

    if (cas) {
      if (type.startsWith('text/html')) {
        const html = gunzipSync(cas.gzipped).toString('utf8');
        const previewRoot = httpOrigin ? `${mount}${url.hostname}/` : undefined;

        return new Response(
          injectScript(
            rewriteForHttp(html, httpOrigin, previewRoot, mount),
            REPORTER,
          ),
          {
            headers: {
              'content-type': type,
              'content-security-policy': cspFor(httpOrigin),
              'access-control-allow-origin': '*',
              'cache-control': 'no-store',
            },
          },
        );
      }

      const etag = `"${cas.sha256}"`;
      const baseHeaders: Record<string, string> = {
        'content-type': type,
        'content-security-policy': cspFor(httpOrigin),
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=31536000, immutable',
        etag,
        vary: 'Accept-Encoding',
      };

      if (req.headers.get('if-none-match') === etag) {
        return new Response(null, {status: 304, headers: baseHeaders});
      }

      const acceptsGzip = /\bgzip\b/i.test(
        req.headers.get('accept-encoding') ?? '',
      );

      if (acceptsGzip) {
        return new Response(new Uint8Array(cas.gzipped), {
          headers: {...baseHeaders, 'content-encoding': 'gzip'},
        });
      }

      return new Response(new Uint8Array(gunzipSync(cas.gzipped)), {
        headers: baseHeaders,
      });
    }

    const body = await readFile(file).catch(() => null);
    if (!body) return new Response('Not found in this preview.', {status: 404});

    const headers = {
      'content-type': type,
      'content-security-policy': cspFor(httpOrigin),
      // Pages have opaque origins in their sandbox, and module scripts load with CORS.
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    };

    if (type.startsWith('text/html')) {
      const previewRoot = httpOrigin ? `${mount}${url.hostname}/` : undefined;

      return new Response(
        injectScript(
          rewriteForHttp(body.toString('utf8'), httpOrigin, previewRoot, mount),
          REPORTER,
        ),
        {headers},
      );
    }

    return new Response(new Uint8Array(body), {headers});
  };
}
